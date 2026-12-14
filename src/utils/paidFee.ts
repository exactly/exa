import { decodeEventLog, encodeEventTopics, erc20Abi, formatUnits, isAddressEqual, zeroAddress } from "viem";
import { entryPoint06Abi } from "viem/account-abstraction";

import { alchemyChains } from "@exactly/common/generated/chain";

import { lifiChainsOptions, lifiTokensOptions } from "./lifi";
import queryClient from "./queryClient";

import type { Address, Hex } from "viem";

export default async function paidFee(
  chainId: number,
  account: Address | undefined,
  logs: readonly { address: Hex; data: Hex; topics: Hex[] }[],
) {
  if (!account) return;
  const [operationTopic] = encodeEventTopics({ abi: entryPoint06Abi, eventName: "UserOperationEvent" });
  const operation = logs
    .filter(({ topics: [topic] }) => topic === operationTopic)
    .map(({ data, topics }) =>
      decodeEventLog({
        abi: entryPoint06Abi,
        eventName: "UserOperationEvent",
        data,
        topics: topics as [Hex, ...Hex[]],
      }),
    )
    .find(({ args: { sender } }) => isAddressEqual(sender, account));
  if (!operation) return;
  const { actualGasCost, paymaster } = operation.args;
  if (paymaster === zeroAddress) {
    const currency = alchemyChains.get(chainId)?.nativeCurrency;
    if (!currency) return;
    const chains = await queryClient.query({ ...lifiChainsOptions, staleTime: "static" }).catch(() => undefined);
    const price = chains?.find(({ id }) => id === chainId)?.nativeToken.priceUSD;
    return { amount: Number(formatUnits(actualGasCost, currency.decimals)), symbol: currency.symbol, price };
  }
  const [transferTopic] = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer" });
  const charged = new Map<Address, bigint>();
  for (const { address, data, topics } of logs) {
    if (topics[0] !== transferTopic || topics.length !== 3) continue;
    const {
      args: { from, to, value },
    } = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", data, topics: topics as [Hex, ...Hex[]] });
    const token = address.toLowerCase() as Address;
    if (isAddressEqual(from, account) && isAddressEqual(to, paymaster)) {
      charged.set(token, (charged.get(token) ?? 0n) + value);
    } else if (isAddressEqual(from, paymaster) && isAddressEqual(to, account)) {
      charged.set(token, (charged.get(token) ?? 0n) - value);
    }
  }
  const transfer = [...charged].find(([, value]) => value > 0n);
  if (!transfer) return null;
  const tokens = await queryClient.query({ ...lifiTokensOptions, staleTime: "static" }).catch(() => undefined);
  const token = tokens?.find(
    ({ address, chainId: id }) => (id as number) === chainId && isAddressEqual(address as Address, transfer[0]),
  );
  if (!token) return;
  return {
    amount: Number(formatUnits(transfer[1], token.decimals)),
    symbol: token.symbol,
    price: token.priceUSD,
  };
}
