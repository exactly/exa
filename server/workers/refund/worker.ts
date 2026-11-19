import { captureException, setUser, withScope } from "@sentry/node";
import { UnrecoverableError } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { v5 } from "uuid";
import { number, object, optional, parse, string } from "valibot";
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  keccak256,
  parseAbi,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Chain,
  type LocalAccount,
} from "viem";

import chain, {
  alchemyChains,
  chains,
  issuerCheckerAbi,
  marketAbi,
  refunderAbi,
  refunderAddress as refunderContract,
  simple7702AccountAddress,
  usdcAddress,
} from "@exactly/common/generated/chain";
import revertReason from "@exactly/common/revertReason";
import { Address, Hex } from "@exactly/common/validation";

import { attempts, name, type Job } from "./job";
import { cards, transactions } from "../../database/schema";
import t, { f } from "../../i18n";
import { own } from "../../supervise";
import { emit } from "../../utils/events";
import { refresh } from "../../utils/liquidity";
import { home, programChain, Tenant } from "../../utils/panda";
import revertFingerprint from "../../utils/revertFingerprint";
import createWallet from "../../utils/wallet";
import { name as hookName } from "../hook/job";
import createHook from "../hook/queue";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type createOnesignal from "../../utils/onesignal";
import type createPanda from "../../utils/panda";
import type createSardine from "../../utils/sardine";
import type createSegment from "../../utils/segment";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function worker({
  bullmq,
  database,
  onesignal,
  panda,
  refunder,
  sardine,
  segment,
}: {
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
  onesignal: ReturnType<typeof createOnesignal>;
  panda: ReturnType<typeof createPanda>;
  refunder: LocalAccount;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
}) {
  const hook = createHook(bullmq);
  const prepared = new Map<
    number,
    Promise<{ asset: Address; contract: Hex; id: number; wallet: ReturnType<typeof createWallet> }>
  >();
  function network(id: number) {
    let found = prepared.get(id);
    if (!found) {
      found = (async () => {
        const contract = recipient(id);
        const target = id === chain.id ? chain : (alchemyChains.get(id) as Chain | undefined);
        if (!contract || !target) throw new Error(`unsupported network ${id}`);
        const wallet = createWallet(refunder, target);
        const [delegation, keeper, asset] = await Promise.all([
          wallet.getDelegation({ address: refunder.address }),
          wallet.readContract({
            address: contract,
            functionName: "hasRole",
            args: [keccak256(toHex("KEEPER_ROLE")), refunder.address],
            abi: refunderAbi,
          }),
          id === chain.id
            ? usdcAddress
            : wallet.readContract({
                address: parse(Address, chains.get(id)?.marketUSDC),
                abi: marketAbi,
                functionName: "asset",
              }),
        ]);
        if (!keeper) throw new Error("refunder is not keeper");
        if (delegation !== simple7702AccountAddress) {
          const authorization = await wallet.signAuthorization({
            account: refunder,
            contractAddress: simple7702AccountAddress,
            executor: "self",
          });
          const hash = await wallet.sendTransaction({ authorizationList: [authorization], to: refunder.address });
          await wallet.waitForTransactionReceipt({ hash });
        }
        return { asset: parse(Address, asset), contract, id, wallet };
      })();
      found.catch(() => prepared.delete(id));
      prepared.set(id, found);
    }
    return found;
  }
  const abi = [
    ...issuerCheckerAbi,
    ...marketAbi,
    ...refunderAbi,
    ...parseAbi(["error InvalidSignature()", "error UnderAdminThreshold()"]),
  ];
  return own(
    createWorker<Job>({
      attempts,
      bullmq,
      failed(job, raw) {
        const error = raw instanceof UnrecoverableError && raw.cause instanceof Error ? raw.cause : raw;
        const reason = revertReason(error, { fallback: "message" });
        const reasonName = revertReason(error, { fallback: "name" });
        const chainId = programChain(job?.data.tenant ?? home());
        withScope((scope) => {
          if (job) scope.setUser({ id: job.data.account });
          captureException(error, {
            extra: { attempts: job?.attemptsMade, chainId, id: job?.id, recipient: recipient(chainId) },
            level: "fatal",
            fingerprint: ["{{ default }}", "refund.exhausted", ...revertFingerprint(error).slice(1)],
            tags: { queue: name, job: job?.name, "panda.reason": reason, "panda.reasonName": reasonName },
          });
        });
        if (!job) return;
        Promise.resolve()
          .then(() => panda.program(job.data.tenant ?? home()).getWebhook(parse(string(), job.id)))
          .then(async ({ requestBody }) => {
            if (requestBody.resource !== "transaction") return;
            if (requestBody.action !== "completed" && requestBody.action !== "updated") return;
            const card = await database.query.cards.findFirst({
              columns: { mode: true },
              where: eq(cards.id, requestBody.body.spend.cardId),
              with: { credential: { columns: { source: true } } },
            });
            if (!card) return;
            segment.track({
              userId: job.data.account,
              event: "TransactionRejected",
              properties: {
                cardId: requestBody.body.spend.cardId,
                cardMode: card.mode,
                declinedReason: `refund:${reason}`,
                id: requestBody.body.id,
                reasonName,
                source: card.credential.source,
                updated: requestBody.action === "updated",
                usdAmount: requestBody.body.spend.amount / 100,
                merchant: {
                  name: requestBody.body.spend.merchantName,
                  category: requestBody.body.spend.merchantCategory,
                  city: requestBody.body.spend.merchantCity,
                  country: requestBody.body.spend.merchantCountry,
                },
              },
            });
          })
          .catch((error_: unknown) => captureException(error_, { level: "error" }));
      },
      name,
      ready: Promise.all([hook.ready(), network(chain.id)]).then(() => undefined),
      async process(job, span) {
        const webhookId = parse(string(), job.id);
        span.setAttribute("panda.event", webhookId);
        const { account, amount, signature, tenant, timestamp } = parse(
          object({
            account: Address,
            amount: number(),
            signature: Hex,
            tenant: optional(Tenant, home),
            timestamp: number(),
          }),
          job.data,
        );
        const program = panda.program(tenant);
        const { requestBody } = await program.getWebhook(webhookId);
        if (requestBody.resource !== "transaction") throw new Error("unexpected resource");
        if (requestBody.action !== "completed" && requestBody.action !== "updated")
          throw new Error("unexpected action");
        const { spend } = requestBody.body;
        const cents =
          spend.status === "reversed"
            ? -spend.authorizationUpdateAmount
            : spend.amount < 0
              ? -spend.amount
              : spend.authorizedAmount
                ? spend.authorizedAmount - spend.amount
                : undefined;
        if (cents === undefined || cents <= 0) throw new Error("refund amount not found");
        if (
          spend.status === "reversed" || spend.amount < 0
            ? cents * 10_000 !== amount
            : amount <= 0 || amount > cents * 10_000 || amount % 10_000 !== 0
        ) {
          throw new UnrecoverableError("amount mismatch");
        }
        const refund = amount / 10_000;
        span.setAttribute("refund.amount", amount);
        const card = await database.query.cards.findFirst({
          columns: { mode: true },
          where: eq(cards.id, spend.cardId),
          with: { credential: { columns: { account: true, id: true, source: true } } },
        });
        if (!card) throw new Error("card not found");
        setUser({ id: card.credential.account });
        const user = await program.getUser(spend.userId);
        if (!user.isActive) throw new Error("user is not active");
        const { asset, contract, id, wallet } = await network(programChain(tenant));
        const token = parse(Address, chain.testnet ? "0x29684075a3C86ea11D9964BcAf0F956e801396bD" : asset);
        const [{ parameters }, contracts] = await Promise.all([
          program.getWithdrawal(refund, parse(Address, contract), parse(Address, refunder.address), id, token),
          program.getContracts(),
        ]);
        const target = contracts.find(
          ({ chainId, contractVersion }) => chainId === id && contractVersion === 2,
        )?.controllerAddress;
        if (!target) throw new UnrecoverableError("controller not found");
        if (
          parameters[1] !== token ||
          BigInt(parameters[2]) !== BigInt(amount) ||
          parameters[3] !== parse(Address, contract)
        ) {
          throw new UnrecoverableError("withdrawal mismatch");
        }
        const receipt = await wallet
          .exaSend(
            { name: "panda.refund", op: "panda.refund", attributes: { account } },
            {
              address: refunder.address,
              functionName: "executeBatch",
              abi: [
                ...abi,
                ...parseAbi([
                  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
                  "error ExecuteError(uint256 index, bytes revertData)",
                ]),
              ],
              args: [
                [
                  {
                    data: encodeFunctionData({
                      abi: parseAbi([
                        "function withdrawAsset(address collateralProxy, address asset, uint256 amount, address recipient, uint256 expiresAt, bytes32 salt, bytes signature, bytes32[] adminSalts, bytes[] adminSignatures, bool directTransfer)",
                      ]),
                      args: [
                        parameters[0],
                        parameters[1],
                        BigInt(parameters[2]),
                        parameters[3],
                        BigInt(parameters[4]),
                        toHex(Buffer.from(parameters[5])),
                        parameters[6],
                        [zeroHash],
                        [
                          await refunder.signTypedData({
                            domain: {
                              chainId: id,
                              name: "Collateral",
                              salt: zeroHash,
                              verifyingContract: parameters[0],
                              version: "2",
                            },
                            types: {
                              Withdraw: [
                                { name: "user", type: "address" },
                                { name: "asset", type: "address" },
                                { name: "amount", type: "uint256" },
                                { name: "recipient", type: "address" },
                                { name: "nonce", type: "uint256" },
                              ],
                            },
                            primaryType: "Withdraw",
                            message: {
                              user: refunder.address,
                              asset: parameters[1],
                              amount: BigInt(parameters[2]),
                              recipient: parameters[3],
                              nonce: await wallet.readContract({
                                address: parameters[0],
                                abi: parseAbi(["function adminNonce() view returns (uint256)"]),
                                functionName: "adminNonce",
                              }),
                            },
                          }),
                        ],
                        true,
                      ],
                      functionName: "withdrawAsset",
                    }),
                    target,
                    value: 0n,
                  },
                  {
                    data: encodeFunctionData({
                      abi: refunderAbi,
                      args: [account, BigInt(amount), BigInt(timestamp), signature],
                      functionName: "refund",
                    }),
                    target: parse(Address, contract),
                    value: 0n,
                  },
                ],
              ],
            },
            {
              ...(id !== chain.id && { fees: "auto" as const }),
              ignore: (reason) => reason.includes(toFunctionSelector("Replay()")),
              level: false,
              async onHash(hash) {
                const body = {
                  ...requestBody,
                  refunded: String(amount),
                  createdAt:
                    requestBody.action === "completed"
                      ? requestBody.body.spend.postedAt
                      : requestBody.body.spend.authorizedAt,
                  chainId: id,
                };
                const stored = await database
                  .insert(transactions)
                  .values({
                    id: requestBody.body.id,
                    cardId: spend.cardId,
                    hashes: [hash],
                    payload: { bodies: [body], type: "panda" },
                  })
                  .onConflictDoUpdate({
                    target: transactions.id,
                    set: {
                      hashes: sql`${transactions.hashes} || ARRAY[${hash}]::text[]`,
                      payload: sql`jsonb_set(
                        ${transactions.payload},
                        '{bodies}',
                        COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) || ${JSON.stringify([body])}::jsonb
                      )`,
                    },
                    setWhere: sql`${transactions.cardId} = ${spend.cardId} AND NOT ${hash} = ANY(${transactions.hashes})`,
                  })
                  .returning({ id: transactions.id });
                if (stored.length > 0) return;
                const tx = await database.query.transactions.findFirst({
                  columns: { cardId: true },
                  where: eq(transactions.id, requestBody.body.id),
                });
                if (tx?.cardId !== spend.cardId) throw new Error("transaction card mismatch");
              },
              onReceipt({ blockNumber, status, transactionHash }) {
                if (status === "reverted") return;
                refresh(database, bullmq, account, [id], { holder: spend.userId });
                emit(bullmq, account, "card", id === chain.id ? { block: blockNumber } : undefined);
                return hook
                  .enqueue(
                    {
                      account: job.data.account,
                      receipt: { blockNumber: Number(blockNumber), chainId: id, transactionHash },
                      tenant,
                    },
                    webhookId,
                  )
                  .catch((error: unknown) =>
                    captureException(error, {
                      level: "error",
                      tags: { queue: hookName, job: hookName },
                      extra: { id: webhookId },
                    }),
                  );
              },
            },
          )
          .catch((error: unknown) => {
            const cause =
              error instanceof BaseError ? error.walk((r) => r instanceof ContractFunctionRevertedError) : undefined;
            if (!(cause instanceof ContractFunctionRevertedError) || cause.data?.errorName !== "ExecuteError")
              throw error;
            const [index, revertData] = cause.data.args as [bigint, Hex];
            const functionName = index === 0n ? "withdrawAsset" : "refund";
            const revert = new ContractFunctionExecutionError(
              new ContractFunctionRevertedError({ abi, data: revertData, functionName }),
              { abi, args: [], functionName },
            );
            if (!["Expired", "Unauthorized", "UnderAdminThreshold"].includes(revertReason(revert))) throw revert;
            throw Object.assign(new UnrecoverableError(revertReason(revert)), { cause: revert });
          });
        if (!receipt) return;
        const refundAmountUsd = refund / 100;
        onesignal
          .sendPushNotification({
            userId: account,
            headings: t("Refund processed"),
            contents: t("{{refundAmount}} USDC from {{merchantName}} have been refunded to your account", {
              refundAmount: f(refundAmountUsd),
              merchantName: spend.merchantName.trim(),
            }),
            idempotencyKey: v5(`https://exact.ly/refund/${webhookId}`, v5.URL),
          })
          .catch((error: unknown) => captureException(error));
        segment.track({
          userId: account,
          event: "TransactionRefund",
          properties: {
            cardId: spend.cardId,
            id: requestBody.body.id,
            type: spend.status === "reversed" ? "reversal" : spend.amount < 0 ? "refund" : "partial",
            source: card.credential.source,
            usdAmount: refundAmountUsd,
            merchant: {
              name: spend.merchantName,
              category: spend.merchantCategory,
              city: spend.merchantCity,
              country: spend.merchantCountry,
            },
          },
        });
        if (requestBody.action === "completed") {
          if (spend.amount < 0) {
            sardine
              .feedback({
                kind: "issuing",
                customer: { id: card.credential.id },
                transaction: { id: requestBody.body.id },
                feedback: { type: "settlement", status: "refund" },
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          } else {
            sardine
              .feedback({
                kind: "issuing",
                customer: { id: card.credential.id },
                transaction: { id: requestBody.body.id, amount: spend.amount / 100 },
                feedback: { type: "settlement", status: "settled" },
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          }
        }
      },
    }),
    () => hook.close(),
  );
}

function recipient(id: number) {
  return id === chain.id ? refunderContract : chains.get(id)?.refunder;
}
