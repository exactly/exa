import { Platform } from "react-native";

import domain from "@exactly/common/domain";

import e2e from "./e2e";
import reportError from "./reportError";

import type { Address } from "@exactly/common/validation";
import type { AnalyticsBrowser } from "@segment/analytics-next";
import type { JsonMap, SegmentClient } from "@segment/analytics-react-native";

const writeKey =
  process.env.EXPO_PUBLIC_SEGMENT_WRITE_KEY || // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing -- ignore empty string
  (Platform.OS === "web"
    ? {
        "web.exactly.app": "FJTw4i9mgeV6Uh6iQMHsfnYN1TZ3qcha", // cspell:ignore hsfn qcha
        "base.exactly.app": "kic65cfve7aRYSJFEG3vXwpEVc1hd4k4", // cspell:ignore cfve rysjfeg
        "sandbox.exactly.app": "2KvNXndq43wKjJGtx62EUKQdIHbpUO11", // cspell:ignore xndq
        "base-sepolia.exactly.app": "AE0yTggpNTkI2l767HfMe2ltMdyJnMgu", // cspell:ignore tggp
      }[domain]
    : {
        "web.exactly.app": undefined, // TODO add react native source write key
        "sandbox.exactly.app": undefined, // TODO add react native source write key
      }[domain]);

const analytics: Promise<null | { segment: AnalyticsBrowser | SegmentClient }> | undefined =
  writeKey && !e2e
    ? Platform.OS === "web"
      ? typeof window === "undefined"
        ? undefined
        : new Promise<void>((resolve) => {
            if (document.readyState === "complete") resolve();
            else window.addEventListener("load", () => resolve(), { once: true });
          })
            .then(() => import("@segment/analytics-next"))
            .then(({ AnalyticsBrowser }) => ({ segment: AnalyticsBrowser.load({ writeKey }) }))
            .catch(() => null)
      : Promise.all([
          import("@segment/analytics-react-native"),
          import("@segment/analytics-react-native-plugin-facebook-app-events"),
        ])
          .then(([{ createClient }, { FacebookAppEventsPlugin }]) => {
            const segment = createClient({ writeKey, trackAppLifecycleEvents: true });
            segment.add({ plugin: new FacebookAppEventsPlugin() });
            return { segment };
          })
          .catch(() => null)
    : undefined;

export function identify(userId: Address) {
  analytics?.then((loaded): Promise<unknown> | undefined => loaded?.segment.identify(userId)).catch(reportError);
}

export function page(href: string) {
  analytics
    ?.then((loaded): Promise<unknown> | undefined => {
      if (!loaded) return;
      if (!("page" in loaded.segment)) return loaded.segment.screen(href);
      const url = new URL(href, location.origin);
      return loaded.segment.page({ path: url.pathname, url: url.href, search: url.search });
    })
    .catch(reportError);
}

export function track(event: string, properties?: JsonMap) {
  analytics
    ?.then((loaded): Promise<unknown> | undefined => loaded?.segment.track(event, properties))
    .catch(reportError);
}

export function reset() {
  analytics?.then((loaded) => loaded?.segment.reset()).catch(reportError);
}
