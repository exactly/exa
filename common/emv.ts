import { parse } from "promptparse";

export default function emv(code: string) {
  if (!code.startsWith("000201")) return;
  const qr = parse(code, true);
  if (qr?.getTags().at(-1)?.id !== "63") return;
  const amount = qr.getTagValue("54");
  return {
    currency: currencies.get(qr.getTagValue("53") ?? ""),
    merchant: qr.getTagValue("59"),
    dynamic: qr.getTagValue("01") === "12",
    amount: amount && /^\d+(?:\.\d+)?$/.test(amount) && Number(amount) > 0 ? amount : undefined,
  };
}

const currencies = new Map<string, "ARS" | "BRL">([
  ["032", "ARS"],
  ["986", "BRL"],
]);
