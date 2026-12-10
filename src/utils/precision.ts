import { formatUnits } from "viem";

import type { Token } from "@lifi/sdk";

export default function precision(token?: Token) {
  const price = Number(token?.priceUSD);
  return Math.min(
    digits,
    token?.decimals ?? digits,
    price > 0 ? Math.ceil(Math.log10(Math.max(1, price))) + 2 : digits,
  );
}

export function ceil(amount: bigint, token: Token) {
  const unit = 10n ** BigInt(token.decimals - precision(token));
  return ((amount + unit - 1n) / unit) * unit;
}

export function trim(amount: bigint, decimals: number) {
  const fine = decimals - digits;
  const scale = fine > 0 && amount < 10n ** BigInt(fine) ? String(amount).length - 2 : fine;
  if (scale <= 0) return amount;
  const unit = 10n ** BigInt(scale);
  return amount - (amount % unit);
}

export function format(amount: bigint, token: Token, language: string) {
  return display(ceil(amount, token), token.decimals, language);
}

export function display(amount: bigint, decimals: number, language: string) {
  return Number(formatUnits(trim(amount, decimals), decimals)).toLocaleString(language, {
    maximumFractionDigits: decimals,
    useGrouping: false,
  });
}

const digits = 8;
