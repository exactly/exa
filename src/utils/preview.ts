import { queryOptions } from "@tanstack/react-query";
import { getConnection, getPublicClient } from "@wagmi/core";
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  ethAddress,
  getAddress,
  hexToString,
  isAddress,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  stringToHex,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Call,
  type Hex,
} from "viem";
import { simulateBlocks, simulateCalls } from "viem/actions";
import { parseSiweMessage } from "viem/siwe";

import accountInit from "@exactly/common/accountInit";
import { upgradeableModularAccountAbi } from "@exactly/common/generated/chain";
import { maxV as max, sum } from "@exactly/lib";

import { estimateCalls } from "./accountClient";
import { clean, internal } from "./apps";
import queryClient, { isServer } from "./queryClient";
import reportError from "./reportError";
import exaConfig from "./wagmi/exa";

import type { CallsRequest, MessageRequest, TypedRequest } from "./apps";
import type { Spend } from "./lifi";
import type { Credential } from "@exactly/common/validation";

export function previewOptions({ calls, chainId, id }: CallsRequest) {
  return queryOptions({
    queryKey: ["apps", "preview", id, chainId, calls],
    staleTime: ({ state }) => (state.data && ["decoded", "simulated"].includes(state.data.status) ? Infinity : 0),
    gcTime: isServer ? Infinity : 60_000,
    queryFn: async (): Promise<Preview> => {
      const client = getPublicClient(exaConfig, { chainId });
      const { address: account } = getConnection(exaConfig);
      const credential = queryClient.getQueryData<Credential>(["credential"]);
      if (!client || !account || !credential) throw new Error("missing client");
      const deployed = !!(await client.getCode({ address: account }));
      const installed = {
        abi: upgradeableModularAccountAbi,
        functionName: "getInstalledPlugins",
      } as const;
      const reaches = (addresses: readonly Address[]) =>
        calls.some(({ to }) => addresses.some((address) => isAddressEqual(address, to)));
      if (reaches([account, ...(deployed ? await client.readContract({ address: account, ...installed }) : [])])) {
        return { status: "forbidden" as const };
      }
      if (
        calls.some(({ data = "0x", to, value }) => {
          const selector = data.slice(0, 10).toLowerCase();
          const receiver = receivers.get(selector);
          if (receiver !== undefined) return addressIn(data, receiver) !== account.toLowerCase();
          if (selector === transfer) return addressIn(data, 0) === zeroAddress;
          if (selector !== transferFrom) return !!value && to === zeroAddress;
          const ends = [addressIn(data, 0), addressIn(data, 1)];
          return ends[1] === zeroAddress || !ends.includes(account.toLowerCase());
        })
      ) {
        return { status: "restricted" as const };
      }
      const targets = [...new Set(calls.map(({ to }) => to))];
      const execution = {
        to: account,
        data: encodeFunctionData({
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [calls.map(({ to, data = "0x", value = 0n }) => ({ target: to, data, value }))],
        }),
      };
      const batch: Call[] = deployed ? [execution] : calls;
      const reads = targets.map((to) => ({
        to,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] }),
      }));
      try {
        const outcome = (entries: readonly { data: Hex; status: string }[]) => {
          const failure = entries.find(({ status }) => status !== "success");
          return (
            failure && {
              status: failure.data.startsWith(hookReverted) ? ("restricted" as const) : ("reverted" as const),
            }
          );
        };
        if (!deployed) {
          const [block] = await simulateBlocks(client, {
            blocks: [
              {
                calls: [
                  { to: credential.factory, data: accountInit(credential) },
                  { to: account, ...installed },
                  { account, ...execution },
                ],
              },
            ],
          });
          if (reaches(block?.calls[1].result ?? [])) return { status: "forbidden" as const };
          const failure = outcome(block?.calls ?? []);
          if (failure) return failure;
        }
        const { assetChanges, results } = await simulateCalls(client, {
          account,
          calls: [...batch, ...reads],
          traceAssetChanges: true,
        });
        const executed = results.slice(0, batch.length);
        const failure = outcome(executed);
        if (failure) return failure;
        const value = sum([0n, ...calls.map((call) => call.value ?? 0n)]);
        const emitted = executed.flatMap(({ logs = [] }) => logs);
        const sent = new Map([[zeroAddress as Address, value]]);
        const received = new Map<Address, bigint>();
        const payees = calls.map((call) => ({ token: zeroAddress as Address, to: call.to, amount: call.value ?? 0n }));
        for (const { address, args } of parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: emitted })) {
          const token = getAddress(address);
          if (isAddressEqual(args.from, account) && args.value > 0n) {
            sent.set(token, (sent.get(token) ?? 0n) + args.value);
            payees.push({ token, to: args.to, amount: args.value });
          }
          if (isAddressEqual(args.to, account)) received.set(token, (received.get(token) ?? 0n) + args.value);
        }
        const balances = assetChanges.map(({ token, value: { diff } }) =>
          isAddressEqual(token.address, ethAddress)
            ? { address: zeroAddress, diff, ...client.chain.nativeCurrency }
            : {
                address: getAddress(token.address),
                diff,
                decimals: scale(token.decimals),
                symbol: clean(token.symbol ?? "") || undefined,
              },
        );
        const changes = [
          ...balances,
          ...(await Promise.all(
            [...new Set([...sent.keys(), ...received.keys()])]
              .filter((token) => !balances.some(({ address }) => address === token))
              .map(async (address) => ({
                address,
                diff: (received.get(address) ?? 0n) - (sent.get(address) ?? 0n),
                ...(await queryClient.fetchQuery(tokenOptions(chainId, address)).catch(() => undefined)),
              })),
          )),
        ].flatMap(({ address, decimals, diff, symbol }) => {
          const out = max([sent.get(address) ?? 0n, -diff, 0n]);
          return [-out, diff + out]
            .filter((amount) => amount !== 0n)
            .map((amount) => ({
              address,
              amount,
              decimals,
              symbol,
              ...(amount < 0n && { payees: payeesOf(address, payees) }),
            }));
        });
        const unwrapped = sum([
          0n,
          ...calls.map(({ data = "0x" }) =>
            data.slice(0, 10).toLowerCase() === withdraw ? BigInt(`0x${data.slice(10, 74).padEnd(64, "0")}`) : 0n,
          ),
        ]);
        const paid = balances.find(({ address, diff }) => address !== zeroAddress && diff < 0n);
        const spend: Spend =
          value > 0n
            ? { token: zeroAddress, amount: value }
            : paid
              ? { token: paid.address, amount: -paid.diff }
              : { token: targets[0] ?? account, amount: 0n };
        const logs = parseEventLogs({
          abi: [...erc20Abi, ...operatorAbi],
          eventName: ["Approval", "ApprovalForAll"],
          logs: emitted,
        }).filter(({ args: { owner } }) => isAddressEqual(owner, account));
        const granted = new Map<string, { amount: bigint; spender: Address; token: Address }>();
        for (const log of logs) {
          if (log.eventName !== "Approval" || !("value" in log.args)) continue;
          const { spender, value: amount } = log.args;
          const key = `${log.address}${spender}`;
          granted.set(key, {
            token: getAddress(log.address),
            spender,
            amount: max([granted.get(key)?.amount ?? 0n, amount]),
          });
        }
        const allowances = [...granted.values()];
        const limits = allowances.map(({ spender, token }) => ({
          to: token,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [account, spender] }),
        }));
        const after =
          limits.length > 0 ? await simulateCalls(client, { account, calls: [...batch, ...limits] }) : undefined;
        const approvals = allowances.flatMap(({ amount: most, spender, token }, index) => {
          const amount = max([most, BigInt(after?.results[batch.length + index]?.data ?? 0)]);
          return amount > 0n ? [{ token, spender, amount }] : [];
        });
        const operators = logs.flatMap((log) =>
          log.eventName === "ApprovalForAll" && log.args.approved
            ? [{ token: getAddress(log.address), spender: log.args.operator }]
            : log.eventName === "Approval" && log.topics.length === 4 && log.args.spender !== zeroAddress
              ? [{ token: getAddress(log.address), spender: log.args.spender }]
              : [],
        );
        return {
          status: "simulated" as const,
          approvals: [...approvals, ...operators],
          changes,
          opaque:
            amountIn(changes, zeroAddress, false) < unwrapped ||
            calls.some(({ data = "0x" }) => {
              const selector = data.slice(0, 10).toLowerCase();
              return data !== "0x" && !receivers.has(selector) && !familiar.has(selector);
            }),
          spend,
        };
      } catch (error) {
        reportError(error, { level: "warning" });
        const value = sum([0n, ...calls.map((call) => call.value ?? 0n)]);
        const decoded = calls.flatMap(({ data, to }) =>
          data && data !== "0x" ? [{ token: getAddress(to), ...decodeFunctionData({ abi: erc20Abi, data }) }] : [],
        );
        if (decoded.some(({ functionName }) => functionName !== "approve" && functionName !== "transfer")) throw error;
        const spent = new Map<Address, bigint>();
        const payees = calls.map((call) => ({ token: zeroAddress as Address, to: call.to, amount: call.value ?? 0n }));
        for (const { args, functionName, token } of decoded) {
          if (functionName !== "transfer" || !args[1]) continue;
          spent.set(token, (spent.get(token) ?? 0n) + args[1]);
          payees.push({ token, to: args[0], amount: args[1] });
        }
        const [out] = spent;
        return {
          status: "decoded" as const,
          approvals: decoded.flatMap(({ args, functionName, token }) =>
            functionName === "approve" && args[1] > 0n ? [{ token, spender: args[0], amount: args[1] }] : [],
          ),
          changes: [
            ...(value > 0n
              ? [
                  {
                    address: zeroAddress,
                    amount: -value,
                    payees: payeesOf(zeroAddress, payees),
                    ...client.chain.nativeCurrency,
                  },
                ]
              : []),
            ...(await Promise.all(
              [...spent].map(async ([address, amount]) => ({
                address,
                amount: -amount,
                payees: payeesOf(address, payees),
                ...(await queryClient.fetchQuery(tokenOptions(chainId, address)).catch(() => undefined)),
              })),
            )),
          ],
          spend: (value > 0n || !out
            ? { token: value > 0n ? zeroAddress : (targets[0] ?? account), amount: value }
            : { token: out[0], amount: out[1] }) satisfies Spend,
        };
      }
    },
  });
}

export function worsened(shown: Preview, latest: Preview) {
  if (!("changes" in shown) || !("changes" in latest)) return true;
  return (
    [...shown.changes, ...latest.changes].some(({ address, amount }) => {
      const before = amountIn(shown.changes, address, amount < 0n);
      return amountIn(latest.changes, address, amount < 0n) < before - max([before, -before]) / 100n;
    }) ||
    latest.changes.some(({ address, payees }) =>
      payees?.some(({ amount, to }) => {
        const before =
          shown.changes
            .find((change) => change.address === address && change.payees)
            ?.payees?.find((payee) => payee.to === to)?.amount ?? 0n;
        return amount > before + before / 100n;
      }),
    ) ||
    latest.approvals.some(({ amount, spender, token }) => {
      const known = shown.approvals.find((approval) => approval.token === token && approval.spender === spender);
      return !known || (known.amount !== undefined && (amount === undefined || amount > known.amount));
    })
  );
}

export function costOptions({ calls, chainId, id }: CallsRequest, spend?: Spend) {
  return queryOptions({
    queryKey: ["apps", "cost", id, chainId, calls, spend],
    enabled: !!spend,
    staleTime: 15_000,
    gcTime: isServer ? Infinity : 60_000,
    queryFn: () => estimateCalls(exaConfig, chainId, calls, spend),
  });
}

export function tokenOptions(chainId: number, address: Address) {
  return queryOptions({
    queryKey: ["apps", "token", chainId, address],
    staleTime: Infinity,
    queryFn: async (): Promise<Pick<Balance, "decimals" | "symbol">> => {
      const client = getPublicClient(exaConfig, { chainId });
      if (!client) throw new Error("missing client");
      if (address === zeroAddress) return client.chain.nativeCurrency;
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address, abi: erc20Abi, functionName: "decimals" }).catch(() => undefined),
      ]);
      return { symbol: clean(symbol) || undefined, decimals: scale(decimals) };
    },
  });
}

export function readMessage({ message }: MessageRequest) {
  const text = hexToString(message);
  const { address, domain: target } = parseSiweMessage(text);
  return {
    text: stringToHex(text) === message.toLowerCase() ? plain(text) : message,
    login: target ? { address, domain: target, own: internal(target) } : undefined,
  };
}

export function permits({ data: { domain: scope, message, primaryType } }: TypedRequest) {
  const contract = scope.verifyingContract;
  if (typeof contract !== "string" || !isAddress(contract, { strict: false })) return [];
  const spender = message.spender;
  if (typeof spender !== "string" || !isAddress(spender, { strict: false })) return [];
  if (primaryType === "Permit") {
    if (message.allowed === false) return [];
    return [
      { token: getAddress(contract), spender: getAddress(spender), amount: amountOf(message.value ?? message.amount) },
    ];
  }
  if (!isAddressEqual(contract, permit2)) return [];
  return [primaryType.includes("TransferFrom") ? message.permitted : message.details].flat().flatMap((item) => {
    const { amount, token } = (item ?? {}) as { amount?: unknown; token?: unknown };
    return typeof token === "string" && isAddress(token, { strict: false })
      ? [{ token: getAddress(token), spender: getAddress(spender), amount: amountOf(amount) }]
      : [];
  });
}

export function payment({ data: { domain: scope, message, primaryType } }: TypedRequest) {
  const { to, value } = message;
  const contract = scope.verifyingContract;
  const amount = amountOf(value);
  if (
    !["ReceiveWithAuthorization", "TransferWithAuthorization"].includes(primaryType) ||
    typeof contract !== "string" ||
    !isAddress(contract, { strict: false }) ||
    typeof to !== "string" ||
    !isAddress(to, { strict: false }) ||
    amount === undefined
  ) {
    return;
  }
  return { token: getAddress(contract), to: getAddress(to), amount };
}

export function fields(value: unknown, path: string[] = []): { path: string; text: string }[] {
  if (typeof value !== "object" || value === null) {
    return [{ path: plain(path.join(" › ")), text: plain(String(value)).trim() || "–" }];
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return [{ path: plain(path.join(" › ")), text: "–" }];
  return entries.flatMap(([key, item]) => fields(item, [...path, key]));
}

export function unlimited(amount: bigint) {
  return amount >= 2n ** 96n - 1n;
}

function amountIn(changes: Balance[], address: Address, out: boolean) {
  return changes.find((change) => change.address === address && change.amount < 0n === out)?.amount ?? 0n;
}

function payeesOf(address: Address, transfers: { amount: bigint; to: Address; token: Address }[]) {
  const payees = new Map<Address, bigint>();
  for (const { amount, to, token } of transfers) {
    if (token !== address || amount === 0n || to === zeroAddress) continue;
    payees.set(getAddress(to), (payees.get(getAddress(to)) ?? 0n) + amount);
  }
  return [...payees].map(([to, amount]) => ({ to, amount })).toSorted((a, b) => (a.amount > b.amount ? -1 : 1));
}

function addressIn(data: Hex, index: number) {
  return `0x${data.slice(34 + 64 * index, 74 + 64 * index).toLowerCase()}`;
}

function scale(decimals?: number) {
  return decimals !== undefined && decimals >= 0 && decimals <= 255 ? decimals : undefined;
}

function plain(text: string) {
  return text.replaceAll(/[\u202A-\u202E\u2066-\u2069]/gu, replacement);
}

function amountOf(value: unknown) {
  try {
    return typeof value === "string" || typeof value === "number" || typeof value === "bigint"
      ? BigInt(value)
      : undefined;
  } catch {} // eslint-disable-line no-empty -- untrusted value
}

const receivers = new Map(
  Object.entries({
    "borrow(uint256,address,address)": 1,
    "borrow(address,uint256,uint256[],uint256,address)": 4,
    "borrowAtMaturity(uint256,uint256,uint256,address,address)": 3,
    "claim((address,bool[])[],address,address[])": 1,
    "claimAll(address)": 0,
    "deposit(uint256,address)": 1,
    "depositAtMaturity(uint256,uint256,uint256,address)": 3,
    "depositATokens(uint256,address)": 1,
    "mint(uint256,address)": 1,
    "redeem(uint256,address,address)": 1,
    "redeemATokens(uint256,address,address)": 1,
    "refund(uint256,address)": 1,
    "repay(uint256,address)": 1,
    "repayAtMaturity(uint256,uint256,uint256,address)": 3,
    "vest(uint128,address,uint256,uint256)": 1,
    "vest(uint128,address,uint256,uint256,(uint256,uint256,uint8,bytes32,bytes32))": 1,
    "withdraw(uint256,address,address)": 1,
    "withdrawAtMaturity(uint256,uint256,uint256,address,address)": 3,
  }).map(([signature, index]) => [toFunctionSelector(signature) as string, index]),
);
const familiar = new Set<string>(
  [
    "approve(address,uint256)",
    "cancel(uint256[])",
    "decreaseAllowance(address,uint256)",
    "deposit()",
    "enterMarket(address)",
    "increaseAllowance(address,uint256)",
    "transfer(address,uint256)",
    "transferFrom(address,address,uint256)",
    "unwrap(uint256)",
    "withdraw(uint256)",
    "withdrawMax(uint256[])",
    "wrap(uint256)",
  ].map((signature) => toFunctionSelector(signature)),
);
const transfer: string = toFunctionSelector("transfer(address,uint256)");
const transferFrom: string = toFunctionSelector("transferFrom(address,address,uint256)");
const withdraw: string = toFunctionSelector("withdraw(uint256)");
const hookReverted = toFunctionSelector("PreExecHookReverted(address,uint8,bytes)");
const replacement = "\u{FFFD}"; // cspell:ignore FFFD
const permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const operatorAbi = [
  ...parseAbi(["event ApprovalForAll(address indexed owner, address indexed operator, bool approved)"]),
  ...erc721Abi.filter((item) => item.type === "event" && item.name === "Approval"),
];

type Preview =
  | { approvals: Approval[]; changes: Balance[]; opaque?: boolean; spend: Spend; status: "decoded" | "simulated" }
  | { status: "forbidden" | "restricted" | "reverted" };
type Balance = {
  address: Address;
  amount: bigint;
  decimals?: number;
  payees?: { amount: bigint; to: Address }[];
  symbol?: string;
};
export type Approval = { amount?: bigint; spender: Address; token: Address };
