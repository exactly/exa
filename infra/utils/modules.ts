const persona = [
  "34.41.116.165",
  "34.66.30.174",
  "34.67.4.225",
  "34.69.131.123",
  "34.105.58.25",
  "34.105.116.226",
  "34.123.74.158",
  "34.145.62.98",
  "34.168.249.74",
  "35.199.156.187",
  "35.230.80.200",
  "35.232.44.140",
] as const;

export default define({
  common: ["sentry-dsn"],
  crema: ["redis-address", "redis-password", "redis-username"],
  features: ["business", "maturity", "pax"],
  indexer: ["indexer-postgres-url"],
  services: {
    api: {
      concurrency: 1000,
      indexer: "views",
      secrets: [
        "auth-secret",
        "bridge-api-key",
        "events-redis-urls",
        "intercom-identity-key",
        "manteca-api-key",
        "onesignal-api-keys",
        "panda-api-key",
        "panda-base-api-key",
        "pax-api-key",
        "persona-api-key",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
        "wallet-extension-secret",
      ],
      shared: [
        "bridge-api-url",
        "manteca-api-url",
        "panda-api-url",
        "panda-base-api-url",
        "pax-api-url",
        "pax-associate-id-key",
        "persona-api-url",
        "redis-url",
        "sardine-api-url",
      ],
      timeout: "360s",
    },
    activity: {
      secrets: ["alchemy-webhooks-key", "onesignal-api-key", "onesignal-api-keys", "postgres-url", "sardine-api-key"],
      shared: ["redis-url", "sardine-api-url"],
    },
    block: {
      indexer: "views",
      secrets: [
        "alchemy-webhooks-key",
        "manteca-api-key",
        "onesignal-api-key",
        "onesignal-api-keys",
        "persona-api-key",
        "postgres-url",
        "segment-write-key",
      ],
      shared: ["manteca-api-url", "persona-api-url", "redis-url"],
      signers: ["executor"],
    },
    bridge: {
      secrets: [
        "bridge-api-key",
        "onesignal-api-key",
        "onesignal-api-keys",
        "persona-api-key",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
        "webhook-public-key",
      ],
      shared: ["bridge-api-url", "persona-api-url", "redis-url", "sardine-api-url"],
    },
    chat: {
      env: { WHATSAPP_PHONE_NUMBER_ID: "whatsappPhoneNumberId" },
      secrets: ["whatsapp-app-secret", "whatsapp-verify-token"],
      shared: ["redis-url"],
    },
    manteca: {
      secrets: [
        "manteca-api-key",
        "onesignal-api-key",
        "onesignal-api-keys",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
        "webhooks-key",
      ],
      shared: ["manteca-api-url", "redis-url", "sardine-api-url"],
    },
    mockfi: { indexer: "only", secrets: ["postgres-url"] },
    panda: {
      secrets: [
        "onesignal-api-key",
        "onesignal-api-keys",
        "panda-api-key",
        "panda-base-api-key",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
        "webhooks-key",
      ],
      shared: ["panda-api-url", "panda-base-api-url", "redis-url", "sardine-api-url"],
      signers: ["settler", "issuer"],
      sources: {
        production: ["34.59.253.55", "34.67.3.60", "35.202.8.202"],
        sandbox: ["34.29.33.187", "34.46.88.124", "34.66.230.233"],
      },
    },
    persona: {
      secrets: [
        "panda-api-key",
        "panda-base-api-key",
        "pax-api-key",
        "persona-api-key",
        "persona-webhook-secret",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
      ],
      shared: [
        "panda-api-url",
        "panda-base-api-url",
        "pax-api-url",
        "pax-associate-id-key",
        "persona-api-url",
        "redis-url",
        "sardine-api-url",
      ],
      sources: { production: persona, sandbox: persona },
    },
    sponsor: { secrets: ["postgres-url", "token"] },
  },
  workers: {
    allow: { secrets: ["postgres-url"], shared: ["redis-url"], signers: ["allower"], timeout: "300s" },
    chat: {
      env: { WHATSAPP_PHONE_NUMBER_ID: "whatsappPhoneNumberId" },
      secrets: ["anthropic-api-key", "whatsapp-access-token"],
      shared: ["redis-url"],
    },
    credit: { secrets: ["onesignal-api-key", "onesignal-api-keys", "postgres-url"], shared: ["redis-url"] },
    hook: {
      secrets: ["panda-api-key", "panda-base-api-key", "postgres-url"],
      shared: ["panda-api-url", "panda-base-api-url", "redis-url"],
    },
    mockfi: { indexer: "only", secrets: ["postgres-url"], shared: ["redis-url"], signers: ["bridger"] },
    pay: { secrets: ["manteca-api-key"], shared: ["manteca-api-url", "redis-url"] },
    poke: {
      secrets: ["onesignal-api-key", "onesignal-api-keys", "segment-write-key"],
      shared: ["redis-url"],
      signers: ["poker"],
    },
    refund: {
      secrets: [
        "panda-api-key",
        "panda-base-api-key",
        "onesignal-api-key",
        "onesignal-api-keys",
        "postgres-url",
        "sardine-api-key",
        "segment-write-key",
      ],
      shared: ["panda-api-url", "panda-base-api-url", "redis-url", "sardine-api-url"],
      signers: ["refunder"],
    },
    subscribe: { secrets: ["alchemy-webhooks-key", "postgres-url"], shared: ["redis-url"], timeout: "1800s" },
  },
});

function define<
  const Common extends readonly string[],
  const Crema extends readonly string[],
  const Features extends readonly string[],
  const Indexer extends readonly string[],
  const Services extends Configs = Configs,
  const Workers extends Configs = Configs,
>({
  common,
  crema,
  features,
  indexer,
  services,
  workers,
}: {
  readonly common: Common;
  readonly crema: Crema;
  readonly features: Features;
  readonly indexer: Indexer;
  readonly services?: Exact<Services>;
  readonly workers?: Exact<Workers>;
}): {
  readonly crema: Crema;
  readonly features: Features;
  readonly indexer: Indexer;
  readonly services: { readonly [Name in keyof Services]: Module<Name & string, Services[Name], Common> };
  readonly workers: { readonly [Name in keyof Workers]: Module<Name & string, Workers[Name], Common> };
};
function define({
  common,
  crema,
  features,
  indexer,
  services = {},
  workers = {},
}: {
  readonly common: readonly string[];
  readonly crema: readonly string[];
  readonly features: readonly string[];
  readonly indexer: readonly string[];
  readonly services?: Configs;
  readonly workers?: Configs;
}) {
  return { crema, features, indexer, services: modules(services, common), workers: modules(workers, common) };
}

function modules(specs: Configs, common: readonly string[]) {
  return Object.fromEntries(
    Object.entries(specs).map(
      ([
        name,
        {
          concurrency,
          env = {},
          indexer,
          secrets = [],
          shared = [],
          signers = [],
          sources = { production: [], sandbox: [] },
          timeout = "300s",
        },
      ]) => [
        name,
        {
          concurrency,
          env,
          indexer,
          postgres: secrets.includes("postgres-url"),
          secrets: [...secrets.map((secret) => `${name}-${secret}`), ...shared, ...common],
          signers,
          sources,
          timeout,
        },
      ],
    ),
  );
}

type Config = {
  readonly concurrency?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly indexer?: "only" | "views";
  readonly secrets?: readonly string[];
  readonly shared?: readonly string[];
  readonly signers?: readonly string[];
  readonly sources?: Readonly<Record<"production" | "sandbox", readonly `${number}.${number}.${number}.${number}`[]>>;
  readonly timeout?: string;
};
type Configs = Readonly<Record<string, Config>>;
type Exact<Specs extends Configs> = Specs & {
  readonly [Name in keyof Specs]: Record<Exclude<keyof Specs[Name], keyof Config>, never>;
};
type Module<Name extends string, Spec extends Config, Common extends readonly string[]> = {
  readonly concurrency: Config["concurrency"];
  readonly env: NonNullable<Config["env"]>;
  readonly indexer: Config["indexer"];
  readonly postgres: boolean;
  readonly secrets: readonly [
    ...(Spec["secrets"] extends infer Secrets extends readonly string[]
      ? { readonly [Index in keyof Secrets]: Secrets[Index] extends string ? `${Name}-${Secrets[Index]}` : never }
      : readonly []),
    ...(Spec extends { readonly shared: infer Shared extends readonly string[] } ? Shared : readonly []),
    ...Common,
  ];
  readonly signers: NonNullable<Config["signers"]>;
  readonly sources: NonNullable<Config["sources"]>;
  readonly timeout: NonNullable<Config["timeout"]>;
} extends infer Result
  ? { [Key in keyof Result]: Result[Key] } & {}
  : never;
