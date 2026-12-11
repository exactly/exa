export default function overcharge(usdAmount: number, { low, high }: { high: number; low: number }, language: string) {
  const format = (value: number) =>
    `$${value.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return {
    exact: low === high,
    low: format(usdAmount - usdAmount / (1 + low)),
    high: format(usdAmount - usdAmount / (1 + high)),
    price: format(usdAmount / (1 + low)),
  };
}
