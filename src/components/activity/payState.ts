import type { ActivityItem } from "../../utils/queryClient";

export default function payState({
  refund,
  status,
}: Pick<Extract<ActivityItem, { type: "pay" }>, "refund" | "status">) {
  if (refund === "EXECUTED") return "refunded";
  if (refund === "PENDING") return "refunding";
  if (status === "COMPLETED") return "completed";
  if (refund === "CANCELLED") return "refundFailed";
  if (status === "CANCELLED") return "failed";
  if (status === "UNKNOWN") return "unconfirmed";
  return "processing";
}
