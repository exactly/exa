import { safeParse } from "valibot";

import { chainTypeOf, receiverSchema } from "./lifi";

export default function scannedReceiver(data: string) {
  const [locator = "", query = ""] = data.split("?");
  const [target = "", method] = locator.slice(locator.lastIndexOf(":") + 1).split("/");
  const [recipient = ""] = (
    method === "transfer"
      ? (/(?:^|&)address=([^&]*)/.exec(query)?.[1] ?? "")
      : method
        ? ""
        : target.replace(/^pay-/, "")
  ).split("@");
  const chainType = chainTypeOf(recipient);
  const result = chainType && safeParse(receiverSchema(chainType), recipient);
  return result?.success ? result.output : undefined;
}
