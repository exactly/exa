import { captureException } from "@sentry/node";
import { deserialize, serialize } from "@wagmi/core";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { chains, exaPreviewerAbi, previewerAbi } from "@exactly/common/generated/chain";
import ProposalType, { decodeBorrowAtMaturity } from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";
import {
  borrowLimit,
  fixedRate,
  fixedUtilization,
  floatingUtilization,
  globalUtilization,
  MATURITY_INTERVAL,
  min,
  mulDivUp,
  ONE_YEAR,
  splitInstallments,
  sum,
  WAD,
  withdrawLimit,
} from "@exactly/lib";

import { clients } from "./publicClient";
import { credentials } from "../database/schema";

import type * as schema from "../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { ReadContractReturnType } from "viem";

export default async function remember(
  redis: Redis,
  users: readonly string[] | string,
  account: Address,
  chainId: number,
  markets?: Promise<Markets>,
) {
  const positions = await read(account, chainId, markets);
  await (
    typeof users === "string"
      ? store(redis, users, chainId, positions)
      : Promise.all(users.map((user) => store(redis, user, chainId, positions)))
  ).catch((error: unknown) => captureException(error, { level: "warning", tags: { chainId } }));
  return positions;
}

export function renew(redis: Redis, user: string, account: Address, chainId: number) {
  return read(account, chainId).then((positions) => {
    store(redis, user, chainId, positions).catch((error: unknown) =>
      captureException(error, { level: "warning", tags: { chainId } }),
    );
    return positions;
  });
}

async function read(account: Address, chainId: number, known?: Promise<Markets>) {
  const source = chains.get(chainId);
  const reader = clients.get(chainId);
  if (!source || !reader) throw new Error(`unsupported network ${chainId}`);
  const [markets, proposals] = await Promise.all([
    known ??
      reader.readContract({
        address: source.previewer,
        abi: previewerAbi,
        functionName: "exactly",
        args: [account],
      }),
    reader.readContract({
      address: source.exaPreviewer,
      abi: exaPreviewerAbi,
      functionName: "pendingProposals",
      args: [account],
    }),
  ]);
  const positions = v.parse(
    Positions,
    markets.map((market) =>
      proposals.reduce((position, { proposal: { amount, data, market: address, proposalType } }) => {
        if (address.toLowerCase() !== position.market.toLowerCase()) return position;
        const type = proposalType as ProposalType;
        switch (type) {
          case ProposalType.RollDebt:
            return { ...position, floatingBorrowAssets: position.floatingBorrowAssets + amount };
          case ProposalType.BorrowAtMaturity:
            return {
              ...position,
              floatingBorrowAssets: position.floatingBorrowAssets + decodeBorrowAtMaturity(data).maxAssets,
            };
          default: {
            const assets =
              type === ProposalType.Redeem && market.floatingDepositShares > 0n
                ? (amount * market.floatingDepositAssets) / market.floatingDepositShares
                : amount;
            return {
              ...position,
              floatingDepositAssets:
                position.floatingDepositAssets > assets ? position.floatingDepositAssets - assets : 0n,
            };
          }
        }
      }, market),
    ),
  );
  return positions;
}

function store(redis: Redis, user: string, chainId: number, positions: Positions) {
  return Promise.all([
    redis.hset(key(user), {
      [chainId]: serialize(positions),
      [`${chainId}:at`]: String(Math.floor(Date.now() / 1000)),
    }),
    redis.expire(key(user), 2_592_000),
  ]);
}

export const key = (user: string) => `liquidity:${user}`;

export function refresh(
  database: NodePgDatabase<typeof schema>,
  redis: Redis,
  account: Address,
  chainIds: readonly number[],
  { holder, markets }: { holder?: string; markets?: ReadonlyMap<number, Promise<Markets>> } = {},
) {
  database.query.credentials
    .findFirst({ columns: { otherPandaId: true, pandaId: true }, where: eq(credentials.account, account) })
    .then(async (credential) => {
      const users = [...new Set([credential?.pandaId, credential?.otherPandaId, holder])].flatMap((user) =>
        user ? [user] : [],
      );
      if (users.length === 0) return;
      await Promise.all(
        chainIds.map((chainId) =>
          remember(redis, users, account, chainId, markets?.get(chainId)).catch((error: unknown) =>
            captureException(error, { level: "warning", tags: { chainId } }),
          ),
        ),
      );
    })
    .catch((error: unknown) => captureException(error, { level: "warning" }));
}

type Markets = ReadContractReturnType<typeof previewerAbi, "exactly">;

export function limit(
  positions: Positions | string | undefined,
  market: string,
  maturity: bigint | undefined,
  timestamp: number,
  installments = 1,
) {
  if (positions === undefined) return;
  try {
    const data = typeof positions === "string" ? v.parse(Positions, deserialize(positions)) : positions;
    const position = data.find(({ market: address }) => address.toLowerCase() === market.toLowerCase());
    if (!position) throw new Error("market not found");
    if (maturity === undefined) {
      const available = position.floatingAssets - position.floatingDebt - position.floatingBackupBorrowed;
      const withdrawable = withdrawLimit(data, market, WAD, timestamp);
      return available <= 0n ? 0n : min(withdrawable, available);
    }
    const principal = borrowLimit(data, market, WAD, timestamp);
    if (principal === 0n || maturity <= BigInt(timestamp)) return principal;
    const last = timestamp - (timestamp % MATURITY_INTERVAL) + position.maxFuturePools * MATURITY_INTERVAL;
    const pool =
      position.fixedPools.find((fixed) => fixed.maturity === maturity) ??
      (maturity <= BigInt(last) ? { borrowed: 0n, supplied: 0n } : undefined);
    if (!pool) return 0n;
    const time = maturity - BigInt(timestamp);
    const backup = (borrowed: bigint) => (borrowed > pool.supplied ? borrowed - pool.supplied : 0n);
    const uFloating = floatingUtilization(position.floatingAssets, position.floatingDebt);
    if (installments > 1) {
      const first = maturity - BigInt((installments - 1) * MATURITY_INTERVAL);
      const debt = splitInstallments(
        principal,
        position.floatingAssets,
        Number(first),
        position.maxFuturePools,
        Array.from({ length: installments }, (_, index) => {
          const { borrowed, supplied } = position.fixedPools.find(
            (fixed) => fixed.maturity === first + BigInt(index * MATURITY_INTERVAL),
          ) ?? { borrowed: 0n, supplied: 0n };
          return fixedUtilization(supplied, borrowed, position.floatingAssets);
        }),
        uFloating,
        globalUtilization(position.floatingAssets, position.floatingDebt, position.floatingBackupBorrowed),
        position.interestRateModel.parameters,
        timestamp,
      );
      return (principal * principal) / sum(debt.installments);
    }
    const fee = (assets: bigint) => {
      const borrowed = pool.borrowed + assets;
      const rate = fixedRate(
        Number(maturity),
        position.maxFuturePools,
        fixedUtilization(pool.supplied, borrowed, position.floatingAssets),
        uFloating,
        globalUtilization(
          position.floatingAssets,
          position.floatingDebt,
          position.floatingBackupBorrowed + backup(borrowed) - backup(pool.borrowed),
        ),
        position.interestRateModel.parameters,
        timestamp,
      );
      return mulDivUp(assets, rate * time, WAD * ONE_YEAR);
    };
    let low = 0n;
    let high = principal;
    while (low < high) {
      const assets = (low + high + 1n) / 2n;
      if (assets + fee(assets) <= principal) low = assets;
      else high = assets - 1n;
    }
    return low;
  } catch (error: unknown) {
    captureException(error, { level: "warning" });
  }
}

const Positions = v.array(
  v.object({
    market: Address,
    decimals: v.number(),
    usdPrice: v.bigint(),
    adjustFactor: v.bigint(),
    isCollateral: v.boolean(),
    floatingBorrowAssets: v.bigint(),
    floatingDepositAssets: v.bigint(),
    fixedBorrowPositions: v.array(
      v.object({ maturity: v.bigint(), position: v.object({ principal: v.bigint(), fee: v.bigint() }) }),
    ),
    penaltyRate: v.bigint(),
    maxFuturePools: v.number(),
    floatingAssets: v.bigint(),
    floatingDebt: v.bigint(),
    floatingBackupBorrowed: v.bigint(),
    interestRateModel: v.object({
      parameters: v.object({
        minRate: v.bigint(),
        naturalRate: v.bigint(),
        maxUtilization: v.bigint(),
        naturalUtilization: v.bigint(),
        growthSpeed: v.bigint(),
        sigmoidSpeed: v.bigint(),
        spreadFactor: v.bigint(),
        maturitySpeed: v.bigint(),
        timePreference: v.bigint(),
        fixedAllocation: v.bigint(),
        maxRate: v.bigint(),
      }),
    }),
    fixedPools: v.array(v.object({ maturity: v.bigint(), borrowed: v.bigint(), supplied: v.bigint() })),
  }),
);

type Positions = v.InferOutput<typeof Positions>;
