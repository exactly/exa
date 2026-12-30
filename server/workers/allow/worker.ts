import { captureException, withScope } from "@sentry/node";
import { and, eq, isNotNull, notExists } from "drizzle-orm";
import { parse, safeParse } from "valibot";
import {
  bytesToHex,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseAbi,
  toHex,
  TransactionNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";

import chain, {
  activityChains,
  chains,
  exaPreviewerAbi,
  firewallAbi,
  marketAbi,
  simple7702AccountAddress,
} from "@exactly/common/generated/chain";
import { Address, Hash } from "@exactly/common/validation";

import { attempts, name, type Batch, type Job, type Removal } from "./job";
import createAllow from "./queue";
import { credentials, organizations } from "../../database/schema";
import { own } from "../../supervise";
import { BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE, BUSINESS_TEMPLATE, PANDA_TEMPLATE } from "../../utils/persona";
import { tenant } from "../../utils/segment";
import wallet from "../../utils/wallet";
import createPoke from "../poke/queue";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type createPersona from "../../utils/persona";
import type createSardine from "../../utils/sardine";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { LocalAccount } from "viem";

export default function worker({
  allower,
  bullmq,
  database,
  persona,
  sardine,
}: {
  allower: LocalAccount;
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
  persona: ReturnType<typeof createPersona>;
  sardine: ReturnType<typeof createSardine>;
}) {
  const allow = createAllow(bullmq);
  const poke = createPoke(bullmq);
  return own(
    createWorker<Batch | Job | Removal>({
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
            publicKey: credentials.publicKey,
            salt: credentials.salt,
            source: credentials.source,
          })
          .from(credentials)
          .where(
            and(
              isNotNull(credentials.pandaId),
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
                    args: [ALLOWER_ROLE, client.account.address],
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
      async process(job, span) {
        const client = wallet(allower, network(job.data.chainId));
        const address = await firewall(client, job.data.chainId);
        if (!address) return;
        if ("remove" in job.data) {
          const { account, chainId } = job.data;
          const last = typeof job.progress === "string" ? parse(Hash, job.progress) : undefined;
          const settled =
            last &&
            (await client.waitForTransactionReceipt({ hash: last, confirmations: 0 }).catch(async (error: unknown) => {
              if (!(error instanceof WaitForTransactionReceiptTimeoutError)) throw error;
              const known = await client.getTransaction({ hash: last }).catch((error_: unknown) => {
                if (!(error_ instanceof TransactionNotFoundError)) throw error_;
              });
              if (known) throw error;
            }));
          const credential = await find(account);
          if (!credential) return;
          const restore = async (removed?: bigint) => {
            const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
            if (Number(blockNumber) < Number(removed)) throw new Error("rpc behind block");
            const allowed = await client.readContract({
              address,
              functionName: "isAllowed",
              args: [account],
              abi: firewallAbi,
              blockNumber,
            });
            if (allowed) return;
            await client.exaSend(
              { name: "firewall.allow", op: "exa.firewall", attributes: { account, chainId } },
              { address, functionName: "allow", args: [account, true], abi: firewallAbi },
              { fees: "auto" },
            );
          };
          const declined = await rejected(credential);
          const clean = await empty(client, account, chainId, settled?.blockNumber);
          if (!declined || !clean) {
            if (settled && (!clean || (await clear(account)))) await restore(settled.blockNumber);
            if (declined) report(account, chainId);
            return;
          }
          const owner = await client.readContract({
            address,
            functionName: "allowlist",
            args: [account],
            abi: firewallAbi,
          });
          if (owner === zeroAddress) return;
          if (
            !isAddressEqual(owner, client.account.address) &&
            (await client.readContract({
              address,
              functionName: "hasRole",
              args: [ALLOWER_ROLE, owner],
              abi: firewallAbi,
            }))
          ) {
            throw new Error("declined account allowed elsewhere");
          }
          const receipt = await client.exaSend(
            { name: "firewall.remove", op: "exa.firewall", attributes: { account, chainId } },
            { address, functionName: "allow", args: [account, false], abi: firewallAbi },
            { fees: "auto", onHash: (hash) => job.updateProgress(hash) },
          );
          if (await empty(client, account, chainId, receipt?.blockNumber)) return;
          await restore(receipt?.blockNumber);
          report(account, chainId);
          return;
        }
        if ("accounts" in job.data) {
          const candidates = await pending(client, address, job.data.accounts);
          const checks = await Promise.allSettled(candidates.map(({ account }) => clear(account)));
          const passed = checks.map((check) => check.status === "fulfilled" && check.value);
          const accounts = candidates.filter((_, index) => passed[index]);
          const rest = new Set(candidates.filter((_, index) => !passed[index]).map(({ account }) => account));
          const failed = checks.filter((check) => check.status === "rejected");
          span.setAttribute("exa.skipped", rest.size - failed.length);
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
            job.data.accounts
              .filter(({ account }) => !rest.has(account))
              .map((account) => ({ ...account, chainId: job.data.chainId, origin: "allow" })),
          );
          if (failed[0]) throw failed[0].reason;
          return;
        }
        const [candidate] = await pending(client, address, [job.data]);
        if (candidate) {
          if (!(await clear(job.data.account))) {
            span.setAttribute("exa.skipped", 1);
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
        }
        await poke.enqueue({
          account: job.data.account,
          assets: job.data.assets,
          chainId: job.data.chainId,
          factory: job.data.factory,
          origin: "allow",
          publicKey: job.data.publicKey,
          salt: job.data.salt,
          source: job.data.source,
        });
        await poke.promote(job.data);
      },
    }),
    () => allow.close(),
    () => poke.close(),
  );

  async function clear(account: Address) {
    const credential = await find(account);
    if (!credential) return false;
    const [risk, declined] = await Promise.all([
      sardine.customer({
        flow: { name: "firewall.allow", type: "other" },
        checkpoints: ["customer"],
        customer: { id: credential.id },
      }),
      rejected(credential),
    ]);
    if (risk.status !== "Success") throw new Error("sardine timeout");
    return risk.level !== "very_high" && !declined;
  }

  function rejected({ id, salt }: { id: string; salt: string }) {
    return Promise.all(
      (tenant(salt) === "business"
        ? [BUSINESS_TEMPLATE, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE]
        : [PANDA_TEMPLATE]
      ).map((template) => persona.getDecision(id, template)),
    ).then((decisions) => decisions.includes("declined"));
  }

  function find(account: Address) {
    return database.query.credentials.findFirst({
      columns: { id: true, salt: true },
      where: eq(credentials.account, account),
    });
  }
}

function report(account: Address, chainId: number) {
  withScope((scope) => {
    scope.setUser({ id: account });
    captureException(new Error("declined account not empty"), {
      extra: { account },
      fingerprint: ["{{ default }}", account],
      level: "warning",
      tags: { queue: name, chainId },
    });
  });
}

const ALLOWER_ROLE = keccak256(toHex("ALLOWER_ROLE"));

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

async function empty(client: ReturnType<typeof wallet>, account: Address, chainId: number, blockNumber?: bigint) {
  const assets = await client.readContract({
    address: parse(Address, chains.get(chainId)?.exaPreviewer),
    functionName: "assets",
    abi: exaPreviewerAbi,
    blockNumber,
  });
  const positions = await client.multicall({
    contracts: assets.flatMap(({ market }) => [
      { address: market, functionName: "balanceOf" as const, args: [account] as const, abi: marketAbi },
      { address: market, functionName: "accounts" as const, args: [account] as const, abi: marketAbi },
      { address: market, functionName: "lockedAssets" as const, args: [account] as const, abi: marketAbi },
    ]),
    allowFailure: false,
    batchSize: 0,
    blockNumber,
  });
  return positions.flat().every((balance) => balance === 0n);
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
  if (!found?.smartAccount) throw new Error(`unsupported chain ${id}`);
  return found;
}
