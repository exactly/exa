import type { Href } from "expo-router";

import queryClient from "./queryClient";

export default function fundingExit(fallback: Href): Href;
export default function fundingExit(): Href | undefined;
export default function fundingExit(fallback?: Href) {
  return queryClient.getQueryData<Href>(["funding"]) ?? fallback;
}

export function returnAfterFunding(href?: Href) {
  if (href) queryClient.setQueryData<Href>(["funding"], href);
  else queryClient.removeQueries({ queryKey: ["funding"] });
}
