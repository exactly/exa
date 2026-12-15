import { safeParse } from "valibot";

import { chainTypeOf, receiverSchema } from "./lifi";

export default function scannedReceiver(data: string) {
  const [locator = "", query = ""] = data.split("?", 2);
  const [target = "", method] = locator.slice(locator.lastIndexOf(":") + 1).split("/", 2);
  const [recipient = ""] = (
    method === "transfer"
      ? (/(?:^|&)address=([^&]*)/.exec(query)?.[1] ?? "")
      : method
        ? ""
        : target.replace(/^pay-/, "")
  ).split("@", 1);
  const chainType = chainTypeOf(recipient);
  const result = chainType && safeParse(receiverSchema(chainType), recipient);
  const [, network] = target.split("@", 2);
  if (!result?.success || (network !== undefined && !/^\d+$/.test(network))) return;
  return { receiver: result.output, network };
}
