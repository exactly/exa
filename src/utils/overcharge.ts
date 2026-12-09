export default function overcharge(usdAmount: number, { low, high }: { high: number; low: number }, language: string) {
  const format = (rate: number) =>
    `$${((usdAmount * rate) / (1 + rate)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return { exact: low === high, low: format(low), high: format(high) };
}
