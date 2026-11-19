import { captureException, withScope } from "@sentry/node";
import { UnrecoverableError } from "bullmq";
import { and, eq, isNotNull, notExists, or } from "drizzle-orm";
import { parse, safeParse } from "valibot";
import { bytesToHex, encodeFunctionData, keccak256, parseAbi, toHex, zeroAddress } from "viem";

import chain, {
  activityChains,
  chains,
  exaPreviewerAbi,
  firewallAbi,
  simple7702AccountAddress,
} from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import { attempts, name, type Batch, type Job } from "./job";
import createAllow from "./queue";
import { credentials, organizations } from "../../database/schema";
import { own } from "../../supervise";
import wallet from "../../utils/wallet";
import createPoke from "../poke/queue";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { LocalAccount } from "viem";

export default function worker({
  allower,
  bullmq,
  database,
}: {
  allower: LocalAccount;
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
}) {
  const allow = createAllow(bullmq);
  const poke = createPoke(bullmq);
  return own(
    createWorker<Batch | Job>({
      attempts,
      bullmq,
      failed(job, error) {
        withScope((scope) => {
          const account = job && "account" in job.data ? job.data.account : undefined;
          if (account) scope.setUser({ id: account });
          captureException(error, {
            extra: { account, attempts: job?.attemptsMade, id: job?.id },
            level: "error",
            tags: { queue: name, job: job?.name, chainId: job?.data.chainId },
          });
        });
      },
      name,
      ready: Promise.all([allow.ready(), poke.ready()]).then(() =>
        database
          .select({
            account: credentials.account,
            factory: credentials.factory,
            otherPandaId: credentials.otherPandaId,
            pandaId: credentials.pandaId,
            publicKey: credentials.publicKey,
            salt: credentials.salt,
            source: credentials.source,
          })
          .from(credentials)
          .where(
            and(
              or(isNotNull(credentials.pandaId), isNotNull(credentials.otherPandaId)),
              notExists(
                database
                  .select({ id: organizations.id })
                  .from(organizations)
                  .where(eq(organizations.id, credentials.source)),
              ),
            ),
          )
          .then(async (rows) => {
            const candidates = rows.flatMap((credential) => {
              const account = safeParse(Address, credential.account);
              return account.success ? [{ ...credential, account: account.output }] : [];
            });
            const ids = [...chains.keys()];
            const results = await Promise.allSettled(
              ids.map(async (chainId) => {
                const client = wallet(allower, network(chainId));
                const address = await firewall(client, chainId);
                if (!address) return;
                const [role, balance] = await Promise.all([
                  client.readContract({
                    address,
                    functionName: "hasRole",
                    args: [keccak256(toHex("ALLOWER_ROLE")), client.account.address],
                    abi: firewallAbi,
                  }),
                  client.getBalance({ address: client.account.address }),
                ]);
                if (!role || balance === 0n) {
                  captureException(new Error("allower not ready"), {
                    level: "warning",
                    tags: { queue: name, chainId },
                    extra: { role, balance },
                  });
                  return;
                }
                const factories = new Map(
                  await Promise.all(
                    [...new Set(candidates.map(({ factory }) => factory))].map(
                      async (factory) => [factory, await client.getCode({ address: parse(Address, factory) })] as const,
                    ),
                  ),
                );
                await pending(
                  client,
                  address,
                  candidates.filter(({ factory }) => factories.get(factory)),
                ).then((accounts) =>
                  allow.backfill(
                    chainId,
                    accounts.map((credential) => ({
                      account: credential.account,
                      factory: parse(Address, credential.factory),
                      otherPandaId: credential.otherPandaId ?? undefined,
                      pandaId: credential.pandaId ?? undefined,
                      publicKey: bytesToHex(credential.publicKey),
                      salt: parse(Address, credential.salt),
                      source: credential.source,
                    })),
                  ),
                );
              }),
            );
            for (const [index, result] of results.entries()) {
              if (result.status === "rejected") {
                captureException(result.reason, { level: "error", tags: { queue: name, chainId: ids[index] } });
              }
            }
          })
          .catch((error: unknown) => {
            captureException(error, { level: "error", tags: { queue: name } });
          }),
      ),
      async process(job) {
        const client = wallet(allower, network(job.data.chainId));
        const address = await firewall(client, job.data.chainId);
        if (!address) return;
        if ("accounts" in job.data) {
          const accounts = await pending(client, address, job.data.accounts);
          if (accounts.length > 0) {
            if ((await client.getDelegation({ address: client.account.address })) !== simple7702AccountAddress) {
              await client.waitForTransactionReceipt({
                hash: await client.sendTransaction({
                  authorizationList: [
                    await client.signAuthorization({
                      account: client.account,
                      contractAddress: simple7702AccountAddress,
                      executor: "self",
                    }),
                  ],
                  to: client.account.address,
                }),
              });
              if ((await client.getDelegation({ address: client.account.address })) !== simple7702AccountAddress) {
                throw new Error("allower not delegated");
              }
            }
            await client.exaSend(
              {
                name: "firewall.allow",
                op: "exa.firewall",
                attributes: { accounts: accounts.length, chainId: job.data.chainId },
              },
              {
                address: client.account.address,
                functionName: "executeBatch",
                args: [
                  accounts.map(({ account }) => ({
                    target: address,
                    value: 0n,
                    data: encodeFunctionData({ abi: firewallAbi, functionName: "allow", args: [account, true] }),
                  })),
                ],
                abi: [
                  ...firewallAbi,
                  ...parseAbi([
                    "function executeBatch((address target, uint256 value, bytes data)[] calls)",
                    "error ExecuteError(uint256 index, bytes revertData)",
                  ]),
                ],
              },
              { ...(job.data.chainId !== chain.id && { fees: "auto" as const }) },
            );
          }
          await poke.backfill(
            job.data.accounts.map((account) => ({ ...account, chainId: job.data.chainId, origin: "allow" })),
          );
          return;
        }
        await client.exaSend(
          {
            name: "firewall.allow",
            op: "exa.firewall",
            attributes: { account: job.data.account, chainId: job.data.chainId },
          },
          {
            address,
            functionName: "allow",
            args: [job.data.account, true],
            abi: firewallAbi,
          },
          {
            ignore: [`AlreadyAllowed(${job.data.account})`],
            ...(job.data.chainId !== chain.id && { fees: "auto" as const }),
          },
        );
        const credential = await database.query.credentials.findFirst({
          columns: { otherPandaId: true, pandaId: true },
          where: eq(credentials.account, job.data.account),
        });
        const data = {
          account: job.data.account,
          assets: job.data.assets,
          chainId: job.data.chainId,
          factory: job.data.factory,
          origin: "allow" as const,
          otherPandaId: credential?.otherPandaId ?? job.data.otherPandaId,
          pandaId: credential?.pandaId ?? job.data.pandaId,
          publicKey: job.data.publicKey,
          salt: job.data.salt,
          source: job.data.source,
        };
        await poke.enqueue(data);
        await poke.promote(data);
      },
    }),
    () => allow.close(),
    () => poke.close(),
  );
}

function firewall(client: ReturnType<typeof wallet>, chainId: number) {
  return client
    .readContract({
      address: parse(Address, chains.get(chainId)?.exaPreviewer),
      functionName: "discover",
      args: [[]],
      abi: exaPreviewerAbi,
    })
    .then(({ firewall: address }) => (address === zeroAddress ? undefined : address));
}

async function pending<T extends { account: Address }>(
  client: ReturnType<typeof wallet>,
  address: `0x${string}`,
  candidates: T[],
) {
  const allowed = await client.multicall({
    contracts: candidates.map(({ account }) => ({
      address,
      functionName: "isAllowed" as const,
      args: [account],
      abi: firewallAbi,
    })),
    allowFailure: false,
    batchSize: 1000 * 36,
  });
  return candidates.filter((_, index) => !allowed[index]);
}

function network(id: number) {
  const found = activityChains.get(id);
  if (!found?.smartAccount) throw new UnrecoverableError(`unsupported chain ${id}`);
  return found;
}
