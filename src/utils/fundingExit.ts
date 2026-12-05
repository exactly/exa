import type { Href } from "expo-router";

let target: Href | undefined;

export default function fundingExit(fallback: Href) {
  return target ?? fallback;
}

export function returnAfterFunding(href?: Href) {
  target = href;
}
