import { automation, CustomResource, getStack, runtime } from "@pulumi/pulumi";
import { createRequire } from "node:module";
import path from "node:path";
import { array, instance, object, parse } from "valibot";

import rejectSecrets from "../utils/rejectSecrets.ts";

import type { Inputs } from "@pulumi/pulumi";

await rejectSecrets(getStack(), await automation.LocalWorkspace.create({ workDir: import.meta.dirname }));

const version = "0.20.1";
const sentry = runtime.registerPackage({
  base64Parameter: Buffer.from(
    JSON.stringify({ remote: { url: "registry.opentofu.org/jianyuan/sentry", version } }), // cspell:ignore jianyuan opentofu
  ).toString("base64"),
  baseProviderDownloadUrl: "",
  baseProviderName: "terraform-provider",
  baseProviderVersion: "1.5.1",
  packageName: "sentry",
  packageVersion: version,
});
class Resource extends CustomResource {
  constructor(type: string, name: string, inputs: Inputs) {
    super(`sentry:index/${type}`, name, inputs, { replaceOnChanges: ["query"], version }, false, sentry);
  }
}

const { resolver } = parse(
  object({ resolver: object({ blockList: array(instance(RegExp)) }) }),
  (createRequire(import.meta.url)("../../metro.config.cjs") as () => unknown)(),
);

new Resource("alert:Alert", "pay-flags", {
  actionFilters: [
    { actions: [{ slack: { channelId: "C03SSRH0TGA", integrationId: "145418" } }], logicType: "all" }, // cspell:ignore SSRH
  ],
  frequencyMinutes: 1440,
  monitorIds: [
    new Resource("metricMonitor:MetricMonitor", "pay-flags", {
      aggregate: "count(span.duration)",
      conditionGroup: {
        conditions: [
          { comparison: 0, conditionResult: 50, type: "gt" },
          { comparison: 0, conditionResult: 0, type: "lte" },
        ],
        logicType: "any",
      },
      dataset: "events_analytics_platform",
      description:
        "pay is live in a country the app has no flag for, so users see an emoji instead. check every currency in pay.currencies and add each missing country to the flag-icons pattern in metro.config.cjs.",
      environment: "production",
      eventTypes: ["trace_item_span"],
      issueDetection: { type: "static" },
      name: "pay country without flag",
      organization: "exactly",
      project: "server",
      query: `pay.currencies:[${Intl.supportedValuesOf("currency")
        .filter((currency) =>
          resolver.blockList.some((pattern) =>
            pattern.test(
              path.join(
                import.meta.dirname,
                `../../node_modules/flag-icons/flags/1x1/${currency.slice(0, 2).toLowerCase()}.svg`,
              ),
            ),
          ),
        )
        .map((currency) => `*${currency}*`)
        .join(",")}]`,
      timeWindowSeconds: 86_400,
    }).id,
  ],
  name: "pay country without flag",
  organization: "exactly",
  triggerConditions: [{ firstSeenEvent: {} }, { reappearedEvent: {} }, { regressionEvent: {} }],
});
