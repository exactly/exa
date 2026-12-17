import type { ActivityItem } from "../../utils/queryClient";

export default function offrampState({ status }: NonNullable<Extract<ActivityItem, { type: "sent" }>["offramp"]>) {
  if (status === "COMPLETED") return "completed";
  if (status === "CANCELLED") return "failed";
  return "processing";
}
