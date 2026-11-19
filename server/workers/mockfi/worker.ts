import { captureException } from "@sentry/node";
import { UnrecoverableError } from "bullmq";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { parse } from "valibot";
import {
  decodeAbiParameters,
  erc20Abi,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  zeroAddress,
  type Hash,
  type Hex,
  type LocalAccount,
  type Log,
} from "viem";

import chain, { alchemyChains, allowlists, chains, mockSwapperAbi, peers } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import { attempts, name, type Job } from "./job";
import { bridgeCompletions, bridges, tokens as indexed, markets } from "../../database/indexer";
import { bridgeMessage } from "../../hooks/mockfi";
import { own } from "../../supervise";
import listen from "../../utils/listen";
import { alchemyClient } from "../../utils/publicClient";
import revertFingerprint from "../../utils/revertFingerprint";
import createWallet from "../../utils/wallet";
import createQueue from "../queue";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { Pool } from "pg";

export default function worker({
  bridger,
  bullmq,
  database,
  testnets,
}: {
  bridger: LocalAccount;
  bullmq: Redis;
  database: NodePgDatabase<typeof schema> & { $client: Pool };
  testnets?: boolean;
}) {
  if (!chain.testnet) throw new Error("mockfi outside testnets");
  const destinations = new Map(
    [...alchemyChains.values()].flatMap((network) => {
      const contracts = chains.get(network.id) ?? (testnets ? peers.get(network.id) : undefined);
      return network.smartAccount && contracts
        ? [[network.id, { swapper: contracts.swapper, wallet: createWallet(bridger, network) }] as const]
        : [];
    }),
  );
  const origins = new Map<
    number,
    { client: { getTransactionReceipt: (args: { hash: Hash }) => Promise<{ logs: Log[] }> }; swapper: `0x${string}` }
  >([
    ...[...destinations].map(([id, { swapper, wallet }]) => [id, { client: wallet, swapper }] as const),
    ...[...alchemyChains.values()].flatMap(({ swapper, ...network }) =>
      network.mockfi && swapper && !destinations.has(network.id)
        ? [
            [
              network.id,
              { client: alchemyClient({ nativeCurrency: chain.nativeCurrency, ...network }), swapper },
            ] as const,
          ]
        : [],
    ),
  ]);
  const home = [...chains.keys()];
  const deliverable = [
    ...[...destinations.keys()].map((id) => `${id}:${zeroAddress}`),
    ...Object.entries(allowlists).flatMap(([id, list = []]) => list.map((address) => `${id}:${address.toLowerCase()}`)),
  ];
  const sendable = [
    ...[...origins.keys()].map((id) => `${id}:${zeroAddress}`),
    ...Object.entries(allowlists).flatMap(([id, list = []]) => list.map((address) => `${id}:${address.toLowerCase()}`)),
  ];
  const queue = createQueue<Job>(name, attempts, bullmq);
  const listener = listen(database.$client, scan, { queue: name });
  return own(
    createWorker<Job>({
      attempts,
      bullmq,
      failed(job, error) {
        captureException(error, {
          level: "error",
          fingerprint: revertFingerprint(error),
          tags: { queue: name },
          extra: { attempts: job?.attemptsMade, id: job?.id },
        });
      },
      name,
      async process({ data: { amount, asset, chainId, receiver, source, transactionId } }) {
        const destination = destinations.get(chainId);
        if (!destination) throw new UnrecoverableError(`unsupported chain ${chainId}`);
        const origin = origins.get(source.chainId);
        if (!origin) throw new UnrecoverableError(`unsupported chain ${source.chainId}`);
        const { swapper, wallet } = destination;
        if (
          await wallet.readContract({
            address: swapper,
            abi: mockSwapperAbi,
            functionName: "completed",
            args: [transactionId],
          })
        ) {
          return;
        }
        const native = isAddressEqual(asset, zeroAddress);
        const balance = native
          ? BigInt(amount)
          : await wallet.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [swapper] });
        if (balance < BigInt(amount)) {
          await wallet.exaSend(
            { name: "mint bridged asset", op: "exa.mint", attributes: { asset, transactionId } },
            { address: asset, abi: mintAbi, functionName: "mint", args: [swapper, BigInt(amount) - balance] },
            { fees: "auto" },
          );
        }
        const [call] = parseEventLogs({
          abi: mockSwapperAbi,
          eventName: "BridgeMessage",
          args: { transactionId },
          logs: await origin.client
            .getTransactionReceipt({ hash: source.hash })
            .then(({ logs }) => logs.filter(({ address }) => isAddressEqual(address, origin.swapper))),
        });
        const message =
          call && !native && (await confined(chainId, swapper, asset, BigInt(amount), call.args.message))
            ? call.args.message
            : undefined;
        await wallet.exaSend(
          { name: "complete bridge", op: "exa.bridge", attributes: { account: receiver, transactionId } },
          message
            ? {
                address: swapper,
                abi: mockSwapperAbi,
                functionName: "completeBridgeTokensAndCallViaMock",
                args: [transactionId, asset, BigInt(amount), message],
              }
            : {
                address: swapper,
                abi: mockSwapperAbi,
                functionName: "completeBridgeTokensViaMock",
                args: [transactionId, asset, receiver, BigInt(amount)],
                value: native ? BigInt(amount) : 0n,
              },
          { fees: "auto", gas: 5_000_000n },
        );
      },
      ready: listener.ready,
    }),
    () => listener.close(),
    () => queue.close(),
  );

  async function scan() {
    const delivered = sql<string>`left(${bridges.transactionId}, 42)`;
    const pending = await database
      .select({
        amount: bridges.amount,
        asset: delivered,
        chainId: bridges.destinationChainId,
        receiver: bridges.receiver,
        sourceChainId: bridges.chainId,
        hash: bridges.hash,
        transactionId: bridges.transactionId,
      })
      .from(bridges)
      .leftJoin(markets, and(eq(markets.chainId, bridges.destinationChainId), eq(markets.asset, delivered)))
      .leftJoin(sources, and(eq(sources.chainId, bridges.chainId), eq(sources.asset, bridges.asset)))
      .leftJoin(sent, and(eq(sent.chainId, bridges.chainId), eq(sent.address, bridges.asset)))
      .leftJoin(received, and(eq(received.chainId, bridges.destinationChainId), eq(received.address, delivered)))
      .leftJoin(
        bridgeCompletions,
        and(
          eq(bridgeCompletions.chainId, bridges.destinationChainId),
          eq(bridgeCompletions.transactionId, bridges.transactionId),
        ),
      )
      .where(
        and(
          isNull(bridgeCompletions.hash),
          inArray(bridges.destinationChainId, [...destinations.keys()].map(BigInt)),
          or(inArray(bridges.destinationChainId, home.map(BigInt)), inArray(bridges.chainId, home)),
          or(isNotNull(markets.asset), inArray(sql`${bridges.destinationChainId} || ':' || ${delivered}`, deliverable)),
          or(isNotNull(sources.asset), inArray(sql`${bridges.chainId} || ':' || ${bridges.asset}`, sendable)),
          or(
            and(eq(delivered, zeroAddress), eq(bridges.asset, zeroAddress)),
            and(
              ne(delivered, zeroAddress),
              eq(kind(sent.symbol), kind(sql`coalesce(${markets.symbol}, ${received.symbol})`)),
            ),
          ),
        ),
      );
    await queue.bulk(
      pending.map(({ amount, asset, chainId, hash, receiver, sourceChainId, transactionId }) => ({
        data: {
          amount: String(amount),
          asset: parse(Address, asset),
          chainId: Number(chainId),
          receiver: parse(Address, receiver),
          source: { chainId: sourceChainId, hash },
          transactionId,
        },
        id: `${chainId}-${transactionId}`,
      })),
    );
  }

  async function confined(chainId: number, swapper: Hex, asset: Hex, amount: bigint, message: Hex) {
    let calls: ReturnType<typeof decodeAbiParameters<typeof bridgeMessage>>[1];
    try {
      [, calls] = decodeAbiParameters(bridgeMessage, message);
    } catch {
      return false;
    }
    const listed = await database.select({ asset: markets.asset }).from(markets).where(eq(markets.chainId, chainId));
    const tokens = new Set(
      [swapper, asset, ...(allowlists[String(chainId)] ?? []), ...listed.map((market) => market.asset)].map((address) =>
        address.toLowerCase(),
      ),
    );
    let total = 0n;
    for (const { approveTo, callTo, fromAmount, sendingAssetId } of calls) {
      total += fromAmount;
      if (
        !isAddressEqual(sendingAssetId, asset) ||
        tokens.has(callTo.toLowerCase()) ||
        tokens.has(approveTo.toLowerCase())
      ) {
        return false;
      }
    }
    return total <= amount;
  }
}

function kind(symbol: SQLWrapper) {
  return sql`case ${symbol} when 'WETH' then 'ETH' when 'USDC.e' then 'USDC' else ${symbol} end`;
}

const sources = alias(markets, "sources");
const sent = alias(indexed, "sent");
const received = alias(indexed, "received");
const mintAbi = parseAbi(["function mint(address to, uint256 value)"]);
