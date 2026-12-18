import { Platform } from "react-native";

import { noop, queryOptions } from "@tanstack/react-query";
import { alpha3ToAlpha2 } from "i18n-iso-countries/index";

import queryClient from "./queryClient";
import reportError from "./reportError";

type Subdivision = { label: string; value: string };

export const subdivisionsOptions = queryOptions({
  queryKey: ["subdivisions"],
  queryFn: async () => {
    const { iso31662 } = await import("iso-3166/2.js");
    const byAlpha2: Partial<Record<string, Subdivision[]>> = {};
    for (const { code, name, parent } of iso31662) {
      (byAlpha2[parent] ??= []).push({ value: code.slice(code.indexOf("-") + 1), label: name });
    }
    for (const list of Object.values(byAlpha2)) list?.sort((a, b) => a.label.localeCompare(b.label));
    return byAlpha2;
  },
  staleTime: Infinity,
  gcTime: Infinity,
});

export default function subdivisions(byAlpha2: Partial<Record<string, Subdivision[]>> | undefined, alpha3: string) {
  const alpha2 = alpha3ToAlpha2(alpha3);
  return alpha2 ? (byAlpha2?.[alpha2] ?? []) : [];
}

if (typeof window !== "undefined") {
  new Promise<void>((resolve) => {
    if (Platform.OS !== "web" || document.readyState === "complete") resolve();
    else window.addEventListener("load", () => resolve(), { once: true });
  })
    .then(() => queryClient.query(subdivisionsOptions).catch(noop))
    .catch(reportError);
}
