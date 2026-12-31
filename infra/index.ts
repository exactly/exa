// cspell:ignore memorystore
import {
  artifactregistry,
  certificatemanager,
  cloudrunv2,
  compute,
  kms,
  logging,
  monitoring,
  parametermanager,
  projects,
  secretmanager,
  serviceaccount,
} from "@pulumi/gcp";
import { automation, Config, getStack, interpolate } from "@pulumi/pulumi";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { array, ipv4, number, object, optional, parse, parseJson, picklist, pipe, regex, string, union } from "valibot";

import modules from "./utils/modules.ts";
import rejectSecrets from "./utils/rejectSecrets.ts";
import valkey from "./utils/valkey.ts";

import type { types } from "@pulumi/gcp";
import type { Output } from "@pulumi/pulumi";

const stack = getStack();
await rejectSecrets(stack, await automation.LocalWorkspace.create({ workDir: import.meta.dirname }));

const config = new Config();
const disabled = new Set(
  parse(
    optional(
      array(
        picklist(
          [...Object.keys({ ...modules.services, ...modules.workers }), ...modules.features, "indexer"],
          "unknown module",
        ),
      ),
      [],
    ),
    config.getObject("disabled"),
  ),
);
const stopped = new Set(
  parse(optional(array(picklist(Object.keys(modules.services), "unknown service")), []), config.getObject("stopped")),
);
const memorystore = config.getBoolean("valkeyStandby")
  ? undefined
  : parse(
      optional(union([pipe(string(), regex(/^[a-z][\da-z-]*$/)), pipe(string(), parseJson(), valkey)])),
      config.get("valkey"),
    );
const databases = parse(
  optional(
    union([
      pipe(string(), regex(/^[a-z][\da-z-]*$/)),
      pipe(
        string(),
        parseJson(),
        object({
          database: object({ connections: number(), tier: string() }),
          indexer: object({ connections: number(), tier: string() }),
        }),
      ),
    ]),
  ),
  config.get("databases"),
);
const features = modules.features.filter((feature) => disabled.has(feature));
const enabled = <Spec>(specs: Readonly<Record<string, Spec>>) =>
  Object.entries(specs).filter(([name]) => !disabled.has(name));
const guarded = disabled.has("api")
  ? []
  : enabled(modules.services)
      .filter(([name]) => name !== "api")
      .map(([name]) => ({
        name,
        sources: parse(optional(array(pipe(string(), ipv4("bad source ip"))), []), config.getObject(`${name}Sources`)),
      }))
      .filter(({ sources }) => sources.length > 0);
const enforced = new Set(
  parse(
    optional(
      array(
        picklist(
          guarded.map(({ name }) => name),
          "unknown hook",
        ),
      ),
      [],
    ),
    config.getObject("enforced"),
  ),
);
const project = new Config("gcp").require("project");
const location = config.get("location") ?? "us-west1";
const domain = config.get("domain") ?? `${stack}.exactly.app`;
const appOrigins = config.get("appOrigins");
const rollout = hash("sha256", `${config.require("serverImage")}:${config.require("rollout")}`).slice(0, 16);
const run = new projects.Service("run", { service: "run.googleapis.com" });
const engine = new projects.Service("compute", { service: "compute.googleapis.com" });
const registry = new projects.Service("artifactregistry", { service: "artifactregistry.googleapis.com" });
const parameterManager = new projects.Service("parametermanager", { service: "parametermanager.googleapis.com" });
const monitor = new projects.Service("monitoring", { service: "monitoring.googleapis.com" });

const network = new compute.Network(
  "network",
  { name: `${stack}-network`, autoCreateSubnetworks: false },
  { dependsOn: engine },
);
const subnet = new compute.Subnetwork("network", {
  region: location,
  network: network.id,
  name: `${stack}-network`,
  ipCidrRange: "10.0.0.0/20",
});
const address = new compute.Address(
  "egress",
  { name: `${stack}-egress`, region: location },
  { dependsOn: engine, protect: true },
);
const gateway = new compute.RouterNat("egress", {
  region: location,
  name: `${stack}-egress`,
  minPortsPerVm: 1024,
  natIps: [address.selfLink],
  natIpAllocateOption: "MANUAL_ONLY",
  router: new compute.Router("egress", { name: `${stack}-egress`, network: network.id, region: location }).name,
  sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS",
  subnetworks: [{ name: subnet.id, sourceIpRangesToNats: ["ALL_IP_RANGES"] }],
});
export const egressIp = address.address;

const instance = (name: "database" | "indexer") =>
  `${project}:${location}:${typeof databases === "string" ? databases : stack}-${name}`;
const user = (email: Output<string>) => email.apply((value) => value.replace(/\.gserviceaccount\.com$/, ""));

const image = interpolate`${
  new artifactregistry.Repository(
    "ghcr",
    {
      location,
      format: "DOCKER",
      mode: "REMOTE_REPOSITORY",
      repositoryId: `${stack}-ghcr`,
      remoteRepositoryConfig: { commonRepository: { uri: "https://ghcr.io" } },
      cleanupPolicies: [{ action: "DELETE", condition: { olderThan: "1d" }, id: "delete-cached" }],
    },
    { dependsOn: registry },
  ).registryUri
}/exactly/exa-${stack}:${config.require("serverImage")}`;

function module(
  name: string,
  {
    env,
    indexer,
    postgres,
    secrets,
    signers,
  }: {
    [Modules in "services" | "workers"]: (typeof modules)[Modules][keyof (typeof modules)[Modules]];
  }["services" | "workers"],
  kind: "api" | "hook" | "worker",
) {
  const account = serviceaccount.getAccountOutput({
    accountId: `${stack}-${name}${kind === "api" ? "" : `-${kind}`}`,
  });
  const database = databases && postgres && indexer !== "only";
  const views = databases && indexer && (typeof databases === "string" || !disabled.has("indexer"));
  return {
    name,
    template: {
      serviceAccount: account.email,
      containers: [
        {
          image,
          resources: config.getObject<types.input.cloudrunv2.JobTemplateTemplateContainerResources>(`${name}Resources`),
          args: [
            {
              api: "dist/api/bin.cjs",
              hook: `dist/hooks/bin/${name}.cjs`,
              worker: `dist/workers/${name}/bin.cjs`,
            }[kind],
          ],
          envs: [
            { name: "APP_DOMAIN", value: domain },
            ...(database || views
              ? [
                  ...(database ? [{ name: "DATABASE_INSTANCE", value: instance("database") }] : []),
                  ...(typeof databases === "string" ? [{ name: "DATABASE_IP_TYPE", value: "PSC" }] : []),
                  { name: "DATABASE_USER", value: user(account.email) },
                  ...(views
                    ? [
                        { name: "INDEXER_DATABASE", value: typeof databases === "string" ? databases : stack },
                        { name: "INDEXER_INSTANCE", value: instance("indexer") },
                      ]
                    : []),
                ]
              : []),
            { name: "DEBUG", value: "exa:*" },
            ...(kind === "api" && appOrigins ? [{ name: "APP_ORIGINS", value: appOrigins }] : []),
            ...(features.length > 0 ? [{ name: "DISABLED_MODULES", value: features.join(",") }] : []),
            { name: "NODE_ENV", value: "production" },
            { name: "SENTRY_DSN", valueSource: { secretKeyRef: { secret: `${stack}-sentry-dsn`, version: "latest" } } },
            ...(signers.length > 0
              ? [
                  { name: "GCP_KMS_LOCATION", value: location },
                  ...signers.map((signer) => ({
                    name: `GCP_KMS_KEY_VERSION_${signer.toUpperCase()}`,
                    value: config.get(`${signer}Version`),
                  })),
                ]
              : []),
            ...Object.entries(env).map(([variable, key]) => ({ name: variable, value: config.require(key) })),
          ],
        },
      ],
      vpcAccess: { egress: "ALL_TRAFFIC", networkInterfaces: [{ network: network.id, subnetwork: subnet.id }] },
    },
    dependencies: [
      ...secrets.map(
        (secret) =>
          new secretmanager.SecretIamMember(`${name}${kind === "api" ? "" : `-${kind}`}-${secret}-access`, {
            member: interpolate`serviceAccount:${account.email}`,
            role: "roles/secretmanager.secretAccessor",
            secretId: `projects/${project}/secrets/${stack}-${secret}`,
          }),
      ),
      ...signers.map(
        (signer) =>
          new kms.CryptoKeyIAMMember(`${name}${kind === "api" ? "" : `-${kind}`}-${signer}-signer`, {
            cryptoKeyId: `projects/${project}/locations/${location}/keyRings/${stack}-signers/cryptoKeys/${stack}-${signer}`,
            member: interpolate`serviceAccount:${account.email}`,
            role: "roles/cloudkms.signerVerifier",
          }),
      ),
    ],
  };
}

const pusher = typeof databases === "object" && serviceaccount.getAccountOutput({ accountId: `${stack}-db-push` });
const pushed = pusher
  ? [
      new cloudrunv2.Job(
        "db-push",
        {
          location,
          name: `${stack}-db-push`,
          runExecutionToken: rollout,
          template: {
            template: {
              serviceAccount: pusher.email,
              containers: [
                {
                  image,
                  args: ["dist/database/push.cjs"],
                  envs: [
                    { name: "APP_DOMAIN", value: domain },
                    { name: "DATABASE_INSTANCE", value: instance("database") },
                    { name: "DATABASE_USER", value: user(pusher.email) },
                    { name: "NODE_ENV", value: "production" },
                    {
                      name: "SENTRY_DSN",
                      valueSource: { secretKeyRef: { secret: `${stack}-sentry-dsn`, version: "latest" } },
                    },
                  ],
                },
              ],
              maxRetries: 0,
              timeout: "600s",
              vpcAccess: {
                egress: "ALL_TRAFFIC",
                networkInterfaces: [{ network: network.id, subnetwork: subnet.id }],
              },
            },
          },
        },
        {
          dependsOn: [
            run,
            gateway,
            new secretmanager.SecretIamMember("db-push-sentry-dsn-access", {
              member: interpolate`serviceAccount:${pusher.email}`,
              role: "roles/secretmanager.secretAccessor",
              secretId: `projects/${project}/secrets/${stack}-sentry-dsn`,
            }),
          ],
        },
      ),
    ]
  : [];

const targets = Object.fromEntries(
  enabled(modules.services).map(([name, fields]) => {
    const service = module(name, fields, name === "api" ? "api" : "hook");
    const target = new cloudrunv2.Service(
      name,
      {
        ingress: stopped.has(name)
          ? "INGRESS_TRAFFIC_INTERNAL_ONLY"
          : name === "api" || enforced.has(name)
            ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
            : "INGRESS_TRAFFIC_ALL",
        location,
        name: `${stack}-${name}`,
        scaling: {
          minInstanceCount: stopped.has(name) ? 0 : config.getNumber(`${name}Minimum`),
          maxInstanceCount: config.getNumber(`${name}Maximum`) ?? 1,
        },
        template: {
          ...service.template,
          ...(stopped.has(name) && { healthCheckDisabled: true }),
          containers: service.template.containers.map((container) => ({
            ...container,
            ports: { containerPort: 3000 },
            resources: { ...container.resources, cpuIdle: false, startupCpuBoost: true },
          })),
          maxInstanceRequestConcurrency: fields.concurrency,
          timeout: fields.timeout,
        },
      },
      { dependsOn: [run, gateway, ...pushed, ...service.dependencies] },
    );
    new cloudrunv2.ServiceIamMember(`${name}-invoker`, {
      location,
      member: "allUsers",
      role: "roles/run.invoker",
      name: target.name,
    });
    return [name, target] as const;
  }),
);
export const services = Object.fromEntries(Object.entries(targets).map(([name, { uri }]) => [name, uri]));
export let balancer:
  | undefined
  | {
      addresses: Record<string, compute.GlobalAddress["address"]>;
      records: Record<string, certificatemanager.DnsAuthorization["dnsResourceRecords"]>;
    };
if (targets.api) {
  const certificateManager = new projects.Service("certificatemanager", {
    service: "certificatemanager.googleapis.com",
  });
  const authorizations = Object.fromEntries(
    [domain, ...(appOrigins?.split(",").map((origin) => new URL(origin).hostname) ?? [])].map(
      (hostname) =>
        [
          hostname,
          new certificatemanager.DnsAuthorization(
            hostname,
            { domain: hostname, name: `${stack}-${hostname.replaceAll(".", "-")}` },
            { dependsOn: certificateManager },
          ),
        ] as const,
    ),
  );
  const map = new certificatemanager.CertificateMap("api", { name: `${stack}-api` }, { dependsOn: certificateManager });
  for (const [hostname, { id, name }] of Object.entries(authorizations)) {
    new certificatemanager.CertificateMapEntry(hostname, {
      certificates: [
        new certificatemanager.Certificate(hostname, {
          managed: { dnsAuthorizations: [id], domains: [hostname] },
          name,
        }).id,
      ],
      hostname,
      map: map.name,
      name,
    });
  }
  const api = new compute.BackendService("api", {
    backends: [
      {
        group: new compute.RegionNetworkEndpointGroup("api", {
          cloudRun: { service: targets.api.name },
          name: `${stack}-api`,
          networkEndpointType: "SERVERLESS",
          region: location,
        }).id,
      },
    ],
    cdnPolicy: {
      cacheKeyPolicy: { includeHost: true, includeProtocol: true, includeQueryString: true },
      cacheMode: "USE_ORIGIN_HEADERS",
      negativeCaching: false,
    },
    compressionMode: "AUTOMATIC",
    customRequestHeaders: ["client-ip:{client_ip_address}"],
    enableCdn: true,
    loadBalancingScheme: "EXTERNAL_MANAGED",
    name: `${stack}-api`,
    securityPolicy: new compute.SecurityPolicy(
      "api",
      {
        name: `${stack}-api`,
        rules: [
          ...(
            [
              [
                1000,
                {
                  expr: {
                    expression: [
                      "request.path.urlDecode().lower().matches('^/api/auth/authentication|^/api/auth/registration')",
                      String.raw`request.path.urlDecode().matches('/[.]{1,2}/|/[.]{1,2}$') || request.path.urlDecode().contains('//') || request.path.urlDecode().contains('\\')`,
                    ].join(" || "),
                  },
                },
                60,
                false,
              ],
              [2000, { expr: { expression: "request.path.urlDecode().startsWith('/api/')" } }, 1200, true],
              [3000, { config: { srcIpRanges: ["*"] }, versionedExpr: "SRC_IPS_V1" }, 3000, true],
            ] satisfies [number, types.input.compute.SecurityPolicyRuleMatch, number, boolean][]
          ).map(([priority, match, count, ban]) => ({
            action: ban ? "rate_based_ban" : "throttle",
            match,
            priority,
            rateLimitOptions: {
              ...(ban && {
                banDurationSec: 300,
                banThreshold: { count: Math.min(count * 10, 10_000), intervalSec: 60 },
              }),
              conformAction: "allow",
              enforceOnKey: "IP",
              exceedAction: "deny(429)",
              rateLimitThreshold: { count, intervalSec: 60 },
            },
          })),
          {
            action: "allow",
            match: { config: { srcIpRanges: ["*"] }, versionedExpr: "SRC_IPS_V1" },
            priority: 2_147_483_647,
          },
        ],
        type: "CLOUD_ARMOR",
      },
      { dependsOn: engine },
    ).id,
  });
  const routes = guarded.map(({ name, sources }) => {
    const target = targets[name];
    if (!target) throw new Error(`missing ${name} service`);
    return {
      paths: [`/hooks/${name}`],
      routeAction: { urlRewrite: { pathPrefixRewrite: "/" } },
      service: new compute.BackendService(name, {
        backends: [
          {
            group: new compute.RegionNetworkEndpointGroup(name, {
              cloudRun: { service: target.name },
              name: `${stack}-${name}`,
              networkEndpointType: "SERVERLESS",
              region: location,
            }).id,
          },
        ],
        loadBalancingScheme: "EXTERNAL_MANAGED",
        logConfig: { enable: true, sampleRate: 1 },
        name: `${stack}-${name}`,
        securityPolicy: new compute.SecurityPolicy(
          name,
          {
            name: `${stack}-${name}`,
            rules: [
              ...Array.from({ length: Math.ceil(sources.length / 10) }, (_, index) => ({
                action: "allow",
                match: {
                  config: {
                    srcIpRanges: sources.slice(index * 10, index * 10 + 10).map((ip) => `${ip}/32`),
                  },
                  versionedExpr: "SRC_IPS_V1",
                },
                priority: 1000 + index,
              })),
              ...(enforced.has(name)
                ? []
                : [
                    {
                      action: "deny(403)",
                      match: { config: { srcIpRanges: ["*"] }, versionedExpr: "SRC_IPS_V1" },
                      preview: true,
                      priority: 2_147_483_646,
                    },
                  ]),
              {
                action: enforced.has(name) ? "deny(403)" : "allow",
                match: { config: { srcIpRanges: ["*"] }, versionedExpr: "SRC_IPS_V1" },
                priority: 2_147_483_647,
              },
            ],
            type: "CLOUD_ARMOR",
          },
          { dependsOn: engine },
        ).id,
      }).id,
    };
  });
  const https = new compute.TargetHttpsProxy("api", {
    certificateMap: interpolate`//certificatemanager.googleapis.com/${map.id}`,
    name: `${stack}-api`,
    quicOverride: "ENABLE",
    sslPolicy: new compute.SSLPolicy(
      "api",
      { minTlsVersion: "TLS_1_2", name: `${stack}-api`, profile: "MODERN" },
      { dependsOn: engine },
    ).id,
    urlMap: new compute.URLMap("api", {
      defaultService: api.id,
      ...(routes.length > 0
        ? {
            hostRules: [{ hosts: ["*"], pathMatcher: "hooks" }],
            pathMatchers: [
              {
                defaultService: api.id,
                name: "hooks",
                pathRules: routes,
              },
            ],
          }
        : {}),
      name: `${stack}-api`,
    }).id,
  });
  const http = new compute.TargetHttpProxy("redirect", {
    name: `${stack}-redirect`,
    urlMap: new compute.URLMap(
      "redirect",
      {
        defaultUrlRedirect: {
          httpsRedirect: true,
          redirectResponseCode: "MOVED_PERMANENTLY_DEFAULT",
          stripQuery: false,
        },
        name: `${stack}-redirect`,
      },
      { dependsOn: engine },
    ).id,
  });
  balancer = {
    addresses: Object.fromEntries(
      (["ipv4", "ipv6"] as const).map((version) => {
        const ip = new compute.GlobalAddress(
          version,
          { ipVersion: version.toUpperCase(), name: `${stack}-${version}` },
          { dependsOn: engine, protect: true },
        );
        for (const [port, target] of Object.entries({ 80: http, 443: https })) {
          new compute.GlobalForwardingRule(`${version}-${port}`, {
            ipAddress: ip.address,
            ipAddresses: [],
            loadBalancingScheme: "EXTERNAL_MANAGED",
            name: `${stack}-${version}-${port}`,
            portRange: port,
            target: target.id,
          });
        }
        return [version, ip.address] as const;
      }),
    ),
    records: Object.fromEntries(
      Object.entries(authorizations).map(
        ([hostname, { dnsResourceRecords }]) => [hostname, dnsResourceRecords] as const,
      ),
    ),
  };
}

const workers = enabled(modules.workers).map(([name, w]) => ({ ...module(name, w, "worker"), timeout: w.timeout }));
const pools = workers.map(({ dependencies, name, template, timeout }) => {
  const check = new cloudrunv2.Job(
    `${name}-check`,
    {
      location,
      name: `${stack}-${name}-check`,
      runExecutionToken: rollout,
      template: {
        template: {
          ...template,
          containers: template.containers.map((container) => ({
            ...container,
            args: [...container.args, "--check"],
          })),
          maxRetries: 0,
          timeout,
        },
      },
    },
    { dependsOn: [run, gateway, ...pushed, ...dependencies] },
  );
  return {
    name,
    target: new cloudrunv2.WorkerPool(
      name,
      { location, name: `${stack}-${name}`, scaling: { manualInstanceCount: 0 }, template },
      { dependsOn: [run, ...dependencies, check], ignoreChanges: ["scaling.manualInstanceCount"] },
    ),
  };
});

if (!disabled.has("indexer")) {
  const indexer = serviceaccount.getAccountOutput({ accountId: `${stack}-indexer` });
  const indexerSources = execFileSync("git", [
    "rev-parse",
    "HEAD:common",
    "HEAD:contracts",
    "HEAD:indexer",
    "HEAD:pnpm-lock.yaml",
    "HEAD:server/Dockerfile",
  ]);
  const indexerDeployment = `${stack}-indexer-${hash("sha256", indexerSources).slice(0, 16)}`;
  const indexerTimeout = config.getNumber("indexerTimeout") ?? 3600;
  const indexerTemplate = {
    serviceAccount: indexer.email,
    vpcAccess: { egress: "ALL_TRAFFIC", networkInterfaces: [{ network: network.id, subnetwork: subnet.id }] },
  };
  const indexerContainer = {
    image,
    workingDir: "/prod/indexer",
    envs: [
      { name: "APP_STACK", value: stack },
      ...(databases
        ? [
            ...(typeof databases === "string" ? [{ name: "DATABASE_IP_TYPE", value: "PSC" }] : []),
            { name: "DATABASE_USER", value: user(indexer.email) },
            { name: "INDEXER_INSTANCE", value: instance("indexer") },
          ]
        : []),
    ],
  };
  const indexerAccess = (databases ? [] : modules.indexer).map(
    (secret) =>
      new secretmanager.SecretIamMember(`indexer-${secret}-access`, {
        member: interpolate`serviceAccount:${indexer.email}`,
        role: "roles/secretmanager.secretAccessor",
        secretId: `projects/${project}/secrets/${stack}-${secret}`,
      }),
  );
  const indexerPool = new cloudrunv2.WorkerPool(
    indexerDeployment,
    {
      deletionProtection: false,
      location,
      name: indexerDeployment,
      scaling: { manualInstanceCount: 1 },
      template: {
        ...indexerTemplate,
        containers: [
          {
            ...indexerContainer,
            commands: ["dumb-init", "node", "run.ts"],
            args: ["node_modules/.bin/ponder", "start", "--schema", indexerDeployment, "--log-format", "json"],
            resources: { limits: { memory: "1Gi" } },
          },
        ],
      },
    },
    { dependsOn: [run, gateway, ...indexerAccess], ignoreChanges: ["template.containers[0].image"] },
  );
  new cloudrunv2.Job(
    "indexer-promote",
    {
      location,
      name: `${stack}-indexer-promote`,
      runExecutionToken: rollout,
      template: {
        template: {
          ...indexerTemplate,
          containers: [
            {
              ...indexerContainer,
              commands: ["node", "run.ts"],
              args: ["node", "promote.ts", indexerDeployment],
            },
          ],
          maxRetries: 0,
          timeout: `${indexerTimeout}s`,
        },
      },
    },
    {
      dependsOn: [run, gateway, ...indexerAccess, indexerPool],
      customTimeouts: { create: `${indexerTimeout + 600}s`, update: `${indexerTimeout + 600}s` },
    },
  );
  const indexerChannel = monitoring.getNotificationChannelOutput(
    { type: "slack", labels: { channel_name: config.require("alertChannel") } },
    { dependsOn: monitor },
  );
  const indexed = new logging.Metric("indexer-indexed", {
    name: `${stack}-indexer-indexed`,
    filter: `resource.type="cloud_run_worker_pool" AND resource.labels.worker_pool_name=~"^${stack}-indexer-" AND jsonPayload.msg="Indexed block"`,
    metricDescriptor: { metricKind: "DELTA", valueType: "INT64" },
  });
  new monitoring.AlertPolicy(
    "indexer-stalled",
    {
      displayName: `${stack} indexer stalled`,
      combiner: "OR",
      conditions: [
        {
          displayName: "no block indexed for 5 min",
          conditionAbsent: {
            filter: interpolate`resource.type="cloud_run_worker_pool" AND metric.type="logging.googleapis.com/user/${indexed.name}"`,
            duration: "300s",
            aggregations: [{ alignmentPeriod: "60s", perSeriesAligner: "ALIGN_SUM", crossSeriesReducer: "REDUCE_SUM" }],
          },
        },
      ],
      documentation: {
        subject: `${stack} indexer stopped: no block indexed in 5 minutes`,
        mimeType: "text/markdown",
        content: `no ${stack} indexer pool indexed a block in the last 5 minutes. ${stack} activity is stale until one does.`,
      },
      notificationChannels: [indexerChannel.name],
    },
    { dependsOn: monitor },
  );
  new monitoring.AlertPolicy(
    "indexer-errors",
    {
      displayName: `${stack} indexer errors`,
      combiner: "OR",
      conditions: [
        {
          displayName: "error logged",
          conditionMatchedLog: {
            filter: `resource.type="cloud_run_worker_pool" AND resource.labels.worker_pool_name=~"^${stack}-indexer-" AND (jsonPayload.level>=50 OR (log_id("run.googleapis.com/varlog/system") AND severity>=ERROR))`, // cspell:ignore varlog
            labelExtractors: {
              message: "EXTRACT(jsonPayload.msg)",
              error: "EXTRACT(jsonPayload.error.message)",
              system: "EXTRACT(textPayload)",
            },
          },
        },
      ],
      documentation: {
        subject: `${stack} indexer error: \${log.extracted_label.message}\${log.extracted_label.system}`,
        mimeType: "text/markdown",
        content: [
          `the ${stack} indexer pool \${resource.label.worker_pool_name} logged an error.`,
          "",
          "- message: ${log.extracted_label.message}${log.extracted_label.system}",
          "- error: ${log.extracted_label.error}",
        ].join("\n"),
      },
      alertStrategy: { notificationRateLimit: { period: "300s" }, autoClose: "1800s" },
      notificationChannels: [indexerChannel.name],
    },
    { dependsOn: monitor },
  );
}

const crema = serviceaccount.getAccountOutput({ accountId: `${stack}-crema` });
const cremaConfig = JSON.stringify({
  apiVersion: "crema/v1",
  kind: "CremaConfig",
  spec: {
    pollingInterval: 2,
    triggerAuthentications: [
      {
        metadata: { name: "redis" },
        spec: {
          gcpSecretManager: {
            secrets: [
              { parameter: "address", id: `${stack}-redis-address` },
              { parameter: "password", id: `${stack}-redis-password` },
              { parameter: "username", id: `${stack}-redis-username` },
            ],
          },
        },
      },
    ],
    scaledObjects: workers.map(({ name }) => ({
      spec: {
        scaleTargetRef: { name: `projects/${project}/locations/${location}/workerpools/${stack}-${name}` },
        minReplicaCount: config.getNumber(`${name}Minimum`),
        maxReplicaCount: 1,
        advanced: { horizontalPodAutoscalerConfig: { behavior: { scaleDown: { stabilizationWindowSeconds: 900 } } } },
        triggers: (["wait", "active", "delayed", "prioritized"] as const).map((state) => ({
          type: "redis",
          name: state,
          metadata: {
            ...(typeof memorystore === "string" && { databaseIndex: "1" }),
            ...(!memorystore && { enableTLS: "true" }),
            listLength: "1",
            listName: `bull:${name}:${state}`,
          },
          authenticationRef: { name: "redis" },
        })),
      },
    })),
  },
});
new cloudrunv2.Service(
  "crema",
  {
    location,
    name: `${stack}-crema`,
    scaling: { scalingMode: "MANUAL", manualInstanceCount: 1 },
    ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
    template: {
      serviceAccount: crema.email,
      vpcAccess: { egress: "ALL_TRAFFIC", networkInterfaces: [{ network: network.id, subnetwork: subnet.id }] },
      containers: [
        {
          envs: [
            {
              name: "CREMA_CONFIG",
              value: new parametermanager.ParameterVersion("crema", {
                parameter: new parametermanager.Parameter(
                  "crema",
                  { format: "JSON", parameterId: `${stack}-crema` },
                  { dependsOn: parameterManager },
                ).id,
                parameterData: cremaConfig,
                parameterVersionId: hash("sha256", cremaConfig).slice(0, 16),
              }).name,
            },
          ],
          image: "us-central1-docker.pkg.dev/cloud-run-oss-images/crema-v1/autoscaler:1.2",
          baseImageUri: "us-central1-docker.pkg.dev/serverless-runtimes/google-24/runtimes/java25",
          resources: { cpuIdle: false },
        },
      ],
    },
  },
  {
    dependsOn: [
      run,
      ...pools.map(
        ({ name, target }) =>
          new cloudrunv2.WorkerPoolIamMember(`crema-${name}`, {
            location,
            name: target.name,
            member: interpolate`serviceAccount:${crema.email}`,
            role: `projects/${project}/roles/cremaScaler`,
          }),
      ),
      ...modules.crema.map(
        (secret) =>
          new secretmanager.SecretIamMember(`crema-${secret}-access`, {
            secretId: `projects/${project}/secrets/${stack}-${secret}`,
            member: interpolate`serviceAccount:${crema.email}`,
            role: "roles/secretmanager.secretAccessor",
          }),
      ),
    ],
  },
);
