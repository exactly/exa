import { parse } from "promptparse";

export default function parsePay(code: string) {
  if (!code.startsWith("000201")) return;
  const qr = parse(code, true);
  if (qr?.getTags().at(-1)?.id !== "63") return;
  const amount = qr.getTagValue("54");
  const currencyCode = qr.getTagValue("53");
  return {
    currency: currencies.get(currencyCode ?? ""),
    currencyCode,
    merchant: qr.getTagValue("59"),
    country: qr.getTagValue("58"),
    amount: amount && /^\d+(?:\.\d+)?$/.test(amount) && Number(amount) > 0 ? amount : undefined,
    open: amount === undefined,
  };
}

const currencies = new Map([
  ["032", "ARS"],
  ["068", "BOB"],
  ["152", "CLP"],
  ["170", "COP"],
  ["484", "MXN"],
  ["600", "PYG"],
  ["604", "PEN"],
  ["840", "USD"],
  ["858", "UYU"],
  ["926", "VED"],
  ["928", "VES"],
  ["986", "BRL"],
]);
