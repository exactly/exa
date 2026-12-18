// cspell:ignore autoresize cloudsql cloudsqlsuperuser maxmemory memorystore noeviction rrdatas serviceconsumermanagement servicedirectory servicenetworking sqladmin
import {
  compute,
  dns,
  iam,
  kms,
  logging,
  memorystore,
  networkconnectivity,
  orgpolicy,
  projects,
  Provider,
  secretmanager,
  serviceaccount,
  servicenetworking,
  sql,
  storage,
} from "@pulumi/gcp";
import { automation, interpolate, runtime } from "@pulumi/pulumi";
import { readdir } from "node:fs/promises";
import process, { argv, stdout } from "node:process";
import {
  array,
  boolean,
  minValue,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  regex,
  string,
  toNumber,
  transform,
  union,
} from "valibot";

import modules from "./utils/modules.ts";
import rejectSecrets from "./utils/rejectSecrets.ts";
import valkey from "./utils/valkey.ts";

process.on("uncaughtException", (error) => {
  console.error(error.message); // eslint-disable-line no-console
  process.exitCode = 1;
});

if (argv[2] !== "preview" && argv[2] !== "up") throw new Error("expected preview or up");
if (argv[3] === undefined) throw new Error("expected stack");

const workspace = await automation.LocalWorkspace.create({ workDir: import.meta.dirname });
const meta = await rejectSecrets("meta", workspace);
const disabled: unknown = meta.config?.["pulumi:disable-default-providers"];
if (!Array.isArray(disabled) || disabled.length !== 1 || disabled[0] !== "*") throw new Error("invalid meta config");
const files = await readdir(import.meta.dirname); // eslint-disable-line security/detect-non-literal-fs-filename -- module directory
const stacks = await Promise.all(
  files
    .map((file) => /^Pulumi\.(.+)\.yaml$/.exec(file)?.[1])
    .filter((stack): stack is string => stack !== undefined && stack !== "meta")
    .map(async (name) => {
      const settings = await workspace.stackSettings(name);
      const disabledModules = parse(
        optional(
          array(
            picklist(
              [...Object.keys({ ...modules.services, ...modules.workers }), ...modules.features, "indexer"],
              `unknown module in ${name}`,
            ),
          ),
          [],
        ),
        settings.config?.["exa:disabled"],
      );
      const location: unknown = settings.config?.["exa:location"] ?? "us-west1";
      const project: unknown = settings.config?.["gcp:project"];
      if (typeof location !== "string" || location.length === 0) throw new Error(`invalid exa:location in ${name}`);
      if (typeof project !== "string" || project.length === 0) throw new Error(`missing gcp:project in ${name}`);
      return {
        databases: parse(
          optional(
            union([
              pipe(string(), regex(/^[a-z][\da-z-]*$/)),
              object({
                database: object({ connections: number(), tier: string() }),
                indexer: object({ connections: number(), tier: string() }),
              }),
            ]),
          ),
          settings.config?.["exa:databases"],
        ),
        indexer: !disabledModules.includes("indexer"),
        location,
        name,
        project,
        services: Object.fromEntries(
          Object.entries(modules.services)
            .filter(([key]) => !disabledModules.includes(key))
            .map(([key, spec]) => [
              key,
              {
                ...spec,
                maximum: parse(
                  optional(pipe(union([number(), pipe(string(), toNumber())]), minValue(1)), 1),
                  settings.config?.[`exa:${key}Maximum`],
                ),
              },
            ]),
        ),
        valkey: parse(
          optional(union([pipe(string(), regex(/^[a-z][\da-z-]*$/)), valkey])),
          settings.config?.["exa:valkey"],
        ),
        valkeyStandby: parse(
          optional(
            union([
              boolean(),
              pipe(
                picklist(["false", "true"]),
                transform((value) => value === "true"),
              ),
            ]),
            false,
          ),
          settings.config?.["exa:valkeyStandby"],
        ),
        workers: Object.fromEntries(Object.entries(modules.workers).filter(([key]) => !disabledModules.includes(key))),
      };
    }),
);
for (const stack of stacks) {
  if (typeof stack.valkey !== "string") continue;
  const owner = stacks.find(({ name }) => name === stack.valkey);
  if (!owner || typeof owner.valkey !== "object") throw new Error(`${stack.name} shares valkey of a stack without it`);
  if (owner.project !== stack.project || owner.location !== stack.location) {
    throw new Error(`${stack.name} shares valkey of ${owner.name} in another project or location`);
  }
  if (stack.valkeyStandby !== owner.valkeyStandby) {
    throw new Error(`${stack.name} and ${owner.name} must switch valkey together`);
  }
  if (stacks.some((other) => other !== stack && other.valkey === owner.name)) {
    throw new Error(`${owner.name} shares valkey with more than one stack`);
  }
}
for (const stack of stacks) {
  if (typeof stack.databases !== "string") continue;
  const owner = stacks.find(({ name }) => name === stack.databases);
  if (!owner || typeof owner.databases !== "object") {
    throw new Error(`${stack.name} shares databases of a stack without them`);
  }
  if (owner.project !== stack.project || owner.location !== stack.location) {
    throw new Error(`${stack.name} shares databases of ${owner.name} in another project or location`);
  }
}
for (const owner of stacks) {
  if (typeof owner.databases !== "object") continue;
  const tenants = stacks.filter((stack) => stack === owner || stack.databases === owner.name);
  for (const kind of ["database", "indexer"] as const) {
    const needed = tenants.reduce((total, stack) => total + connections(stack, kind), 0);
    if (needed > owner.databases[kind].connections) {
      throw new Error(`${owner.name}-${kind} needs ${needed} connections, max is ${owner.databases[kind].connections}`);
    }
  }
}
const target = stacks.find(({ name }) => name === argv[3]);
if (!target) throw new Error(`unknown stack ${argv[3]}`);
const selected = await automation.LocalWorkspace.selectStack(
  {
    projectName: "exa",
    stackName: "meta",
    program() {
      runtime.registerStackTransformation(({ opts, props }) => ({
        opts: { ...opts, protect: opts.protect ?? true },
        props,
      }));
      const stateProvider = new Provider("state", {
        project: "eexxxaa",
        billingProject: "eexxxaa",
        userProjectOverride: true,
      });
      const stateServices = ["iam", "iamcredentials", "sts", "storage"].map(
        (api) =>
          new projects.Service(`state-${api}`, { service: `${api}.googleapis.com` }, { provider: stateProvider }),
      );
      const valkeyApis = ["memorystore", "networkconnectivity", "serviceconsumermanagement"];
      const valkeyServices = valkeyApis.map(
        (api) =>
          new projects.Service(
            `billing-${api}`,
            { disableOnDestroy: false, service: `${api}.googleapis.com` },
            { provider: stateProvider },
          ),
      );
      const billingServices = ["dns", "servicenetworking", "sqladmin"].map(
        (api) =>
          new projects.Service(
            `billing-${api}`,
            { disableOnDestroy: false, service: `${api}.googleapis.com` },
            { provider: stateProvider },
          ),
      );
      const stateBucket = new storage.Bucket(
        "state",
        {
          location: "US",
          name: "exa-pulumi-state",
          publicAccessPrevention: "enforced",
          uniformBucketLevelAccess: true,
        },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const objects = new projects.IAMCustomRole(
        "state-objects",
        {
          permissions: ["create", "delete", "get", "update"].map((permission) => `storage.objects.${permission}`),
          roleId: "pulumiState",
          title: "pulumi state objects",
        },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const list = new projects.IAMCustomRole(
        "state-list",
        { permissions: ["storage.objects.list"], roleId: "pulumiStateList", title: "pulumi state list" },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const pool = new iam.WorkloadIdentityPool(
        "github",
        { workloadIdentityPoolId: "github" },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const federation = new iam.WorkloadIdentityPoolProvider(
        "github",
        {
          attributeCondition: `assertion.job_workflow_ref == 'exactly/exa/.github/workflows/server-deploy.yaml@' + assertion.ref && (assertion.environment in ['production', 'base'] ? assertion.ref.startsWith('refs/tags/@exactly/server@') : assertion.ref == 'refs/heads/' + (assertion.environment == 'base-sepolia' ? 'sandbox' : assertion.environment)) && assertion.repository_id == '715321557' && assertion.repository_owner_id == '83888950'`,
          attributeMapping: { "attribute.environment": "assertion.environment", "google.subject": "assertion.sub" },
          oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
          workloadIdentityPoolId: pool.workloadIdentityPoolId,
          workloadIdentityPoolProviderId: "github",
        },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const read = new projects.IAMCustomRole(
        "state-read",
        { permissions: ["storage.objects.get"], roleId: "pulumiStateRead", title: "pulumi state read" },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const previewPool = new iam.WorkloadIdentityPool(
        "github-preview",
        { workloadIdentityPoolId: "github-preview" },
        { dependsOn: stateServices, provider: stateProvider },
      );
      const previewFederation = new iam.WorkloadIdentityPoolProvider(
        "github-preview",
        {
          attributeCondition: `assertion.workflow_ref.startsWith('exactly/exa/.github/workflows/infra-preview.yaml@refs/pull/') && assertion.event_name == 'pull_request' && assertion.repository_id == '715321557' && assertion.repository_owner_id == '83888950'`,
          attributeMapping: { "google.subject": "assertion.sub" },
          oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
          workloadIdentityPoolId: previewPool.workloadIdentityPoolId,
          workloadIdentityPoolProviderId: "github",
        },
        { dependsOn: stateServices, provider: stateProvider },
      );
      for (const [project, projectStacks] of Map.groupBy(stacks, (stack) => stack.project)) {
        const provider = new Provider(project, { project, billingProject: "eexxxaa", userProjectOverride: true });
        const cloudKms = new projects.Service(
          `${project}-cloudkms`,
          { service: "cloudkms.googleapis.com" },
          { provider },
        );
        const service = new projects.Service(`${project}-iam`, { service: "iam.googleapis.com" }, { provider });
        const secretManager = new projects.Service(
          `${project}-secretmanager`,
          { service: "secretmanager.googleapis.com" },
          { provider },
        );
        const orgPolicy = new projects.Service(
          `${project}-orgpolicy`,
          { service: "orgpolicy.googleapis.com" },
          { provider },
        );
        new orgpolicy.Policy(
          `${project}-default-accounts`,
          {
            name: `projects/${project}/policies/iam.automaticIamGrantsForDefaultServiceAccounts`,
            parent: `projects/${project}`,
            spec: { rules: [{ enforce: "TRUE" }] },
          },
          { dependsOn: orgPolicy, provider },
        );
        const polls = {
          description: "crema polling cycle",
          filter: `resource.type="cloud_run_revision" AND resource.labels.service_name=~"-crema$" AND (${Object.entries(
            {
              "METRIC-PROVIDER": [
                "Starting metric collection cycle",
                "Sending scale request",
                "Received scale response",
                "Successfully fetched metric and target values",
              ],
              SCALER: [
                "Received ScaleRequest: ",
                "Current instances for ",
                "Recommendation for .+ based on scaling trigger ",
                "Recommended instances for ",
              ],
            },
          )
            .map(([component, messages]) => ({ component, cycle: messages.join("|") }))
            .map(
              ({ component, cycle }) =>
                `textPayload=~"^[[]INFO[]] [[]${component}[]] (${cycle})" OR (severity=INFO AND jsonPayload.component=~"(?i)^${component}$" AND jsonPayload.message=~"^(${cycle})")`,
            )
            .join(" OR ")})`,
          name: "crema-info",
        };
        new logging.ProjectExclusion(`${project}-crema-info`, polls, { provider });
        new logging.ProjectBucketConfig(
          `${project}-default-logs`,
          { project, location: "global", bucketId: "_Default", retentionDays: 365 },
          { provider },
        );
        const archive = new storage.Bucket(
          `${project}-logs`,
          {
            location: "US-WEST1",
            name: `${project}-logs`,
            publicAccessPrevention: "enforced",
            storageClass: "ARCHIVE",
            uniformBucketLevelAccess: true,
          },
          { provider },
        );
        new storage.BucketIAMMember(
          `${project}-archive-writer`,
          {
            bucket: archive.name,
            member: new logging.ProjectSink(
              `${project}-archive`,
              {
                destination: interpolate`storage.googleapis.com/${archive.name}`,
                exclusions: [polls],
                uniqueWriterIdentity: true,
              },
              { provider },
            ).writerIdentity,
            role: "roles/storage.objectCreator",
          },
          { provider },
        );
        new projects.IAMCustomRole(
          `${project}-crema-scaler`,
          {
            permissions: ["run.workerpools.get", "run.workerpools.update"],
            roleId: "cremaScaler",
            title: "crema scaler",
          },
          { dependsOn: service, provider },
        );
        const operations = new projects.IAMCustomRole(
          `${project}-crema-operations`,
          { permissions: ["run.operations.get"], roleId: "cremaOperations", title: "crema operations" },
          { dependsOn: service, provider },
        );
        const secretAccess = new projects.IAMCustomRole(
          `${project}-secrets`,
          {
            permissions: "get getIamPolicy list setIamPolicy"
              .split(" ")
              .map((permission) => `secretmanager.secrets.${permission}`),
            roleId: "pulumiSecrets",
            title: "pulumi secret access",
          },
          { dependsOn: service, provider },
        );
        const signerAccess = new projects.IAMCustomRole(
          `${project}-signers`,
          {
            permissions: ["getIamPolicy", "setIamPolicy"].map((permission) => `cloudkms.cryptoKeys.${permission}`),
            roleId: "pulumiSigners",
            title: "pulumi signer access",
          },
          { dependsOn: service, provider },
        );
        const deployment = new projects.IAMCustomRole(
          `${project}-deployment`,
          {
            permissions: [
              ...["delete", "get", "update"].map((permission) => `parametermanager.parameters.${permission}`),
              ...["create", "delete", "get", "update"].map(
                (permission) => `parametermanager.parameterVersions.${permission}`,
              ),
            ],
            roleId: "pulumiDeployment",
            title: "pulumi deployment",
          },
          { dependsOn: service, provider },
        );
        const workerPools = new projects.IAMCustomRole(
          `${project}-worker-pools`,
          {
            permissions: ["getIamPolicy", "setIamPolicy"].map((permission) => `run.workerpools.${permission}`),
            roleId: "pulumiWorkerPools",
            title: "pulumi worker pools",
          },
          { dependsOn: service, provider },
        );
        const endpointGroups = new projects.IAMCustomRole(
          `${project}-endpoint-groups`,
          {
            permissions: ["create", "delete"].map((permission) => `compute.regionNetworkEndpointGroups.${permission}`),
            roleId: "pulumiEndpointGroups",
            title: "pulumi endpoint groups",
          },
          { dependsOn: service, provider },
        );
        const securityPolicies = new projects.IAMCustomRole(
          `${project}-security-policies`,
          {
            permissions: ["create", "delete", "get", "setLabels", "update", "use"].map(
              (permission) => `compute.securityPolicies.${permission}`,
            ),
            roleId: "pulumiSecurityPolicies",
            title: "pulumi security policies",
          },
          { dependsOn: service, provider },
        );
        const parameters = new projects.IAMCustomRole(
          `${project}-parameters`,
          {
            permissions: ["parametermanager.parameters.create"],
            roleId: "pulumiParameters",
            title: "pulumi parameter creation",
          },
          { dependsOn: service, provider },
        );
        const services = new projects.IAMCustomRole(
          `${project}-services`,
          {
            permissions: ["getIamPolicy", "setIamPolicy"].map((permission) => `run.services.${permission}`),
            roleId: "pulumiServices",
            title: "pulumi services",
          },
          { dependsOn: service, provider },
        );
        const logs = new projects.IAMCustomRole(
          `${project}-logging`,
          {
            permissions: ["logMetrics", "notificationRules"].flatMap((resource) =>
              ["create", "delete", "get", "update"].map((permission) => `logging.${resource}.${permission}`),
            ),
            roleId: "pulumiLogging",
            title: "pulumi logging",
          },
          { dependsOn: service, provider },
        );
        const preview = new projects.IAMCustomRole(
          `${project}-preview`,
          {
            permissions: [
              "cloudsql.instances.get",
              "iam.serviceAccounts.get",
              "memorystore.instances.get",
              "monitoring.notificationChannels.get",
              "monitoring.notificationChannels.list",
            ],
            roleId: "pulumiPreview",
            title: "pulumi preview",
          },
          { dependsOn: service, provider },
        );
        for (const stack of projectStacks.filter(({ name }) => name === target.name)) {
          const keyRing = new kms.KeyRing(
            `${stack.name}-signers`,
            { location: stack.location, name: `${stack.name}-signers` },
            { dependsOn: cloudKms, provider },
          );
          for (const key of new Set(
            [...Object.values(stack.services), ...Object.values(stack.workers)].flatMap(({ signers }) => signers),
          )) {
            new kms.CryptoKey(
              `${stack.name}-${key}`,
              {
                keyRing: keyRing.id,
                name: `${stack.name}-${key}`,
                purpose: "ASYMMETRIC_SIGN",
                versionTemplate: { algorithm: "EC_SIGN_SECP256K1_SHA256", protectionLevel: "HSM" },
              },
              { provider, retainOnDelete: true },
            );
          }
          const cremaSecrets: readonly string[] = modules.crema;
          for (const secret of new Set([
            ...cremaSecrets,
            ...modules.indexer,
            ...Object.values(stack.services).flatMap((fields) => fields.secrets),
            ...Object.values(stack.workers).flatMap((worker) => worker.secrets),
          ])) {
            new secretmanager.Secret(
              `${stack.name}-${secret}`,
              { secretId: `${stack.name}-${secret}`, replication: { auto: {} } },
              { dependsOn: secretManager, protect: cremaSecrets.includes(secret), provider },
            );
          }
          const github = new serviceaccount.Account(
            stack.name,
            { accountId: `github-${stack.name}` },
            { dependsOn: service, provider },
          );
          const member = interpolate`serviceAccount:${github.email}`;
          const crema = new serviceaccount.Account(
            `${stack.name}-crema`,
            { accountId: `${stack.name}-crema` },
            { dependsOn: service, provider },
          );
          const cremaMember = interpolate`serviceAccount:${crema.email}`;
          new serviceaccount.IAMMember(
            `${stack.name}-identity`,
            {
              member: interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.environment/${stack.name}`,
              role: "roles/iam.workloadIdentityUser",
              serviceAccountId: github.name,
            },
            { provider },
          );
          new serviceaccount.IAMMember(
            `${stack.name}-crema`,
            { member, role: "roles/iam.serviceAccountUser", serviceAccountId: crema.name },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-crema-config`,
            {
              condition: {
                expression: `resource.name.startsWith("projects/${project}/locations/global/parameters/${stack.name}-crema/versions/")`,
                title: `${stack.name} crema config`,
              },
              member: cremaMember,
              project,
              role: "roles/parametermanager.parameterViewer",
            },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-crema-operations`,
            { member: cremaMember, project, role: operations.name },
            { provider },
          );
          const indexer = new serviceaccount.Account(
            `${stack.name}-indexer`,
            { accountId: `${stack.name}-indexer` },
            { dependsOn: service, provider },
          );
          new serviceaccount.IAMMember(
            `${stack.name}-indexer`,
            { member, role: "roles/iam.serviceAccountUser", serviceAccountId: indexer.name },
            { provider },
          );
          const users: { account: serviceaccount.Account; database?: string[]; id: string; indexer?: string[] }[] = [
            ...(stack.indexer
              ? [{ account: indexer, id: `${stack.name}-indexer`, indexer: ["cloudsqlsuperuser"] }]
              : []),
          ];
          if (typeof stack.databases === "object") {
            const push = new serviceaccount.Account(
              `${stack.name}-db-push`,
              { accountId: `${stack.name}-db-push` },
              { dependsOn: service, provider },
            );
            new serviceaccount.IAMMember(
              `${stack.name}-db-push`,
              { member, role: "roles/iam.serviceAccountUser", serviceAccountId: push.name },
              { provider },
            );
            users.push({ account: push, database: ["cloudsqlsuperuser"], id: `${stack.name}-db-push` });
          }
          for (const [name, spec] of Object.entries(stack.services)) {
            const identity = `${stack.name}-${name === "api" ? name : `${name}-hook`}`;
            const account = new serviceaccount.Account(
              identity,
              { accountId: identity },
              { dependsOn: service, protect: false, provider },
            );
            new serviceaccount.IAMMember(
              identity,
              { member, role: "roles/iam.serviceAccountUser", serviceAccountId: account.name },
              { protect: false, provider },
            );
            users.push({ account, id: identity, ...access(spec) });
          }
          for (const [name, spec] of Object.entries(stack.workers)) {
            const identity = `${stack.name}-${name}-worker`;
            const account = new serviceaccount.Account(
              identity,
              { accountId: identity },
              { dependsOn: service, protect: false, provider },
            );
            for (const [suffix, principal] of [
              ["", member],
              ["-crema", cremaMember],
            ] as const) {
              new serviceaccount.IAMMember(
                `${identity}${suffix}`,
                { member: principal, role: "roles/iam.serviceAccountUser", serviceAccountId: account.name },
                { protect: false, provider },
              );
            }
            users.push({ account, id: identity, ...access(spec) });
          }
          const directory =
            typeof stack.databases === "string" || typeof stack.valkey === "string"
              ? new projects.Service(
                  `${stack.name}-servicedirectory`,
                  { disableOnDestroy: false, service: "servicedirectory.googleapis.com" },
                  { protect: false, provider },
                )
              : undefined;
          if (typeof stack.databases === "string") {
            const network = `projects/${project}/global/networks/${stack.name}-network`;
            const zones = new projects.Service(
              `${stack.name}-dns`,
              { disableOnDestroy: false, service: "dns.googleapis.com" },
              { dependsOn: billingServices, protect: false, provider },
            );
            for (const kind of ["database", "indexer"] as const) {
              const instance = sql.getDatabaseInstanceOutput(
                { name: `${stack.databases}-${kind}`, project },
                { dependsOn: billingServices, provider },
              );
              const host = instance.apply(({ dnsName, dnsNames }) => {
                const [psc] = dnsNames
                  .filter(
                    ({ connectionType, dnsScope }) =>
                      connectionType === "PRIVATE_SERVICE_CONNECT" && dnsScope === "INSTANCE",
                  )
                  .map(({ name }) => name.toLowerCase().replace(/\.$/, ""))
                  .toSorted(
                    (a, b) =>
                      Number(b.endsWith(".sql-psc.goog")) - Number(a.endsWith(".sql-psc.goog")) || a.localeCompare(b),
                  );
                return psc ? `${psc}.` : dnsName;
              });
              const endpoint = new compute.Address(
                `${stack.name}-${kind}`,
                {
                  addressType: "INTERNAL",
                  name: `${stack.name}-${kind}`,
                  region: stack.location,
                  subnetwork: `projects/${project}/regions/${stack.location}/subnetworks/${stack.name}-network`,
                },
                { protect: false, provider },
              );
              new compute.ForwardingRule(
                `${stack.name}-${kind}`,
                {
                  ipAddress: endpoint.selfLink,
                  loadBalancingScheme: "",
                  name: `${stack.name}-${kind}`,
                  network,
                  region: stack.location,
                  target: instance.pscServiceAttachmentLink,
                },
                { dependsOn: directory, protect: false, provider },
              );
              new dns.RecordSet(
                `${stack.name}-${kind}`,
                {
                  managedZone: new dns.ManagedZone(
                    `${stack.name}-${kind}`,
                    {
                      dnsName: host,
                      name: `${stack.name}-${kind}`,
                      privateVisibilityConfig: { networks: [{ networkUrl: network }] },
                      visibility: "private",
                    },
                    { dependsOn: zones, protect: false, provider },
                  ).name,
                  name: host,
                  rrdatas: [endpoint.address],
                  ttl: 300,
                  type: "A",
                },
                { protect: false, provider },
              );
              if (kind === "indexer" && stack.indexer) {
                new sql.Database(
                  `${stack.name}-indexer-${stack.name}`,
                  { instance: instance.name, name: stack.name },
                  { protect: false, provider },
                );
              }
              for (const { id, [kind]: roles } of users) {
                if (!roles) continue;
                new sql.User(
                  `${id}-${kind}`,
                  {
                    databaseRoles: roles,
                    deletionPolicy: "ABANDON",
                    instance: instance.name,
                    name: `${id}@${project}.iam`,
                    type: "CLOUD_IAM_SERVICE_ACCOUNT",
                  },
                  { protect: false, provider },
                );
              }
            }
          } else if (stack.databases) {
            const databaseServices = ["servicenetworking", "sqladmin"].map(
              (api) =>
                new projects.Service(
                  `${stack.name}-${api}`,
                  { disableOnDestroy: false, service: `${api}.googleapis.com` },
                  { dependsOn: billingServices, provider },
                ),
            );
            const network = `projects/${project}/global/networks/${stack.name}-network`;
            const range = new compute.GlobalAddress(
              `${stack.name}-database`,
              {
                addressType: "INTERNAL",
                name: `${stack.name}-database`,
                network,
                prefixLength: 24,
                purpose: "VPC_PEERING",
              },
              { provider },
            );
            const peering = new servicenetworking.Connection(
              `${stack.name}-database`,
              { network, reservedPeeringRanges: [range.name], service: "servicenetworking.googleapis.com" },
              { dependsOn: databaseServices, provider },
            );
            for (const [kind, database] of [
              ["database", "exa"],
              ["indexer", "indexer"],
            ] as const) {
              const instance = new sql.DatabaseInstance(
                `${stack.name}-${kind}`,
                {
                  databaseVersion: "POSTGRES_18",
                  deletionProtection: true,
                  name: `${stack.name}-${kind}`,
                  region: stack.location,
                  settings: {
                    availabilityType: "ZONAL",
                    backupConfiguration:
                      kind === "database" ? { enabled: true, pointInTimeRecoveryEnabled: true } : { enabled: false },
                    databaseFlags: [
                      { name: "cloudsql.iam_authentication", value: "on" },
                      { name: "max_connections", value: String(stack.databases[kind].connections) },
                    ],
                    deletionProtectionEnabled: true,
                    diskAutoresize: true,
                    diskType: "PD_SSD",
                    edition: "ENTERPRISE",
                    ipConfiguration: {
                      ipv4Enabled: false,
                      privateNetwork: network,
                      ...(stacks.some(({ databases: shared }) => shared === stack.name) && {
                        pscConfigs: [{ allowedConsumerProjects: [project], pscEnabled: true }],
                      }),
                      sslMode: "TRUSTED_CLIENT_CERTIFICATE_REQUIRED",
                    },
                    tier: stack.databases[kind].tier,
                  },
                },
                { dependsOn: [...databaseServices, peering], provider },
              );
              new sql.Database(
                `${stack.name}-${kind}-${database}`,
                { instance: instance.name, name: database },
                { provider },
              );
              if (kind === "indexer" && stack.indexer) {
                new sql.Database(
                  `${stack.name}-indexer-${stack.name}`,
                  { instance: instance.name, name: stack.name },
                  { provider },
                );
              }
              for (const { id, [kind]: roles } of users) {
                if (!roles) continue;
                new sql.User(
                  `${id}-${kind}`,
                  {
                    databaseRoles: roles,
                    deletionPolicy: "ABANDON",
                    instance: instance.name,
                    name: `${id}@${project}.iam`,
                    type: "CLOUD_IAM_SERVICE_ACCOUNT",
                  },
                  { protect: false, provider },
                );
              }
            }
          }
          if (stack.databases) {
            const owner = typeof stack.databases === "string" ? stack.databases : stack.name;
            for (const role of ["roles/cloudsql.client", "roles/cloudsql.instanceUser"]) {
              for (const { account, id, ...roles } of users) {
                const kinds = (["database", "indexer"] as const).filter((kind) => roles[kind]);
                if (kinds.length === 0) continue;
                new projects.IAMMember(
                  `${id}-${role.slice(role.indexOf(".") + 1)}`,
                  {
                    condition: {
                      expression: kinds
                        .map((kind) => `resource.name.startsWith("projects/${project}/instances/${owner}-${kind}")`)
                        .join(" || "),
                      title: `${owner} ${kinds.join(" and ")}`,
                    },
                    member: interpolate`serviceAccount:${account.email}`,
                    project,
                    role,
                  },
                  { protect: false, provider },
                );
              }
            }
          }
          if (typeof stack.valkey === "string") {
            const network = `projects/${project}/global/networks/${stack.name}-network`;
            const attachments = memorystore
              .getInstanceOutput(
                { instanceId: `${stack.valkey}-valkey`, location: stack.location, project },
                { dependsOn: valkeyServices, provider },
              )
              .apply(({ instanceId, pscAttachmentDetails }) => {
                const primary = pscAttachmentDetails.find(({ connectionType }) =>
                  ["CONNECTION_TYPE_PRIMARY", "CONNECTION_TYPE_DISCOVERY"].includes(connectionType),
                );
                if (!primary) throw new Error(`${instanceId} has no primary attachment`);
                const reader = pscAttachmentDetails.find((detail) => detail !== primary);
                if (!reader) throw new Error(`${instanceId} has no reader attachment`);
                return { primary: primary.serviceAttachment, reader: reader.serviceAttachment };
              });
            new memorystore.InstanceDesiredUserCreatedEndpoints(
              `${stack.name}-valkey`,
              {
                desiredUserCreatedEndpoints: [
                  {
                    connections: (["primary", "reader"] as const).map((kind) => {
                      const endpoint = new compute.Address(
                        `${stack.name}-valkey-${kind}`,
                        {
                          addressType: "INTERNAL",
                          name: `${stack.name}-valkey-${kind}`,
                          region: stack.location,
                          subnetwork: `projects/${project}/regions/${stack.location}/subnetworks/${stack.name}-network`,
                        },
                        { protect: false, provider },
                      );
                      const rule = new compute.ForwardingRule(
                        `${stack.name}-valkey-${kind}`,
                        {
                          ipAddress: endpoint.selfLink,
                          loadBalancingScheme: "",
                          name: `${stack.name}-valkey-${kind}`,
                          network,
                          region: stack.location,
                          target: attachments[kind],
                        },
                        { dependsOn: directory, protect: false, provider },
                      );
                      return {
                        pscConnection: {
                          forwardingRule: rule.id,
                          ipAddress: endpoint.address,
                          network,
                          projectId: project,
                          pscConnectionId: rule.pscConnectionId,
                          serviceAttachment: attachments[kind],
                        },
                      };
                    }),
                  },
                ],
                name: `${stack.valkey}-valkey`,
                project,
                region: stack.location,
              },
              { protect: false, provider },
            );
          } else if (stack.valkey) {
            const apis = valkeyApis.map(
              (api) =>
                new projects.Service(
                  `${stack.name}-${api}`,
                  { disableOnDestroy: false, service: `${api}.googleapis.com` },
                  { dependsOn: valkeyServices, provider },
                ),
            );
            const network = `projects/${project}/global/networks/${stack.name}-network`;
            new memorystore.Instance(
              `${stack.name}-valkey`,
              {
                authorizationMode: "TOKEN_AUTH",
                deletionProtectionEnabled: true,
                desiredAutoCreatedEndpoints: [{ network, projectId: project }],
                engineConfigs: { "maxmemory-policy": "noeviction" },
                engineVersion: "VALKEY_9_0",
                instanceId: `${stack.name}-valkey`,
                location: stack.location,
                maintenancePolicy: { weeklyMaintenanceWindows: [{ day: "SATURDAY", startTime: { hours: 7 } }] },
                mode: "CLUSTER_DISABLED",
                nodeType: stack.valkey.nodeType,
                persistenceConfig: { aofConfig: { appendFsync: "EVERY_SEC" }, mode: "AOF" },
                replicaCount: 0,
                shardCount: 1,
                transitEncryptionMode: "TRANSIT_ENCRYPTION_DISABLED",
              },
              {
                dependsOn: [
                  ...apis,
                  new networkconnectivity.ServiceConnectionPolicy(
                    `${stack.name}-memorystore`,
                    {
                      location: stack.location,
                      name: `${stack.name}-memorystore`,
                      network,
                      pscConfig: {
                        subnetworks: [
                          `projects/${project}/regions/${stack.location}/subnetworks/${stack.name}-network`,
                        ],
                      },
                      serviceClass: "gcp-memorystore",
                    },
                    { dependsOn: apis, provider },
                  ),
                ],
                provider,
              },
            );
          }
          for (const [name, role] of [
            ["artifact-registry", "roles/artifactregistry.editor"],
            ["certificate-manager", "roles/certificatemanager.editor"],
            ["compute-network", "roles/compute.networkAdmin"],
            ["monitoring-alerts", "roles/monitoring.alertPolicyEditor"],
            ["monitoring-channels", "roles/monitoring.notificationChannelViewer"],
            ["run", "roles/run.developer"],
            ["service-usage", "roles/serviceusage.serviceUsageAdmin"],
          ] as const) {
            new projects.IAMMember(`${stack.name}-${name}`, { member, project, role }, { provider });
          }
          new projects.IAMMember(
            `${stack.name}-signers`,
            {
              condition: {
                expression: `resource.type == "cloudkms.googleapis.com/CryptoKey" && resource.name.extract("/keyRings/{keyRing}/") == "${stack.name}-signers"`,
                title: `${stack.name} signers`,
              },
              member,
              project,
              role: signerAccess.name,
            },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-secrets`,
            {
              condition: {
                expression: `resource.type != "secretmanager.googleapis.com/Secret" || resource.name.extract("/secrets/{secret}").startsWith("${stack.name}-")`,
                title: `${stack.name} secrets`,
              },
              member,
              project,
              role: secretAccess.name,
            },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-deployment`,
            {
              condition: {
                expression: `resource.type == "cloud.googleapis.com/Location" || resource.name == "projects/${project}/locations/global/parameters/${stack.name}-crema" || resource.name.startsWith("projects/${project}/locations/global/parameters/${stack.name}-crema/versions/")`,
                title: `${stack.name} deployment`,
              },
              member,
              project,
              role: deployment.name,
            },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-endpoint-groups`,
            { member, project, role: endpointGroups.name },
            { provider },
          );
          new projects.IAMMember(`${stack.name}-parameters`, { member, project, role: parameters.name }, { provider });
          new projects.IAMMember(
            `${stack.name}-security-policies`,
            { member, project, role: securityPolicies.name },
            { provider },
          );
          new projects.IAMMember(`${stack.name}-services`, { member, project, role: services.name }, { provider });
          new projects.IAMMember(`${stack.name}-logging`, { member, project, role: logs.name }, { provider });
          new projects.IAMMember(
            `${stack.name}-worker-pools`,
            { member, project, role: workerPools.name },
            { provider },
          );
          new storage.BucketIAMMember(
            `${stack.name}-state`,
            {
              bucket: stateBucket.name,
              condition: {
                expression: `resource.name.startsWith("projects/_/buckets/exa-pulumi-state/objects/${stack.name}/")`,
                title: `${stack.name} state`,
              },
              member,
              role: objects.name,
            },
            { provider: stateProvider },
          );
          new storage.BucketIAMMember(
            `${stack.name}-list`,
            { bucket: stateBucket.name, member, role: list.name },
            { provider: stateProvider },
          );
          const previewer = new serviceaccount.Account(
            `${stack.name}-preview`,
            { accountId: `preview-${stack.name}` },
            { dependsOn: service, provider },
          );
          const previewMember = interpolate`serviceAccount:${previewer.email}`;
          new serviceaccount.IAMMember(
            `${stack.name}-preview`,
            {
              member: interpolate`principalSet://iam.googleapis.com/${previewPool.name}/*`,
              role: "roles/iam.workloadIdentityUser",
              serviceAccountId: previewer.name,
            },
            { provider },
          );
          new projects.IAMMember(
            `${stack.name}-preview`,
            { member: previewMember, project, role: preview.name },
            { provider },
          );
          if (project !== "eexxxaa") {
            new projects.IAMMember(
              `${stack.name}-preview-billing`,
              { member: previewMember, project: "eexxxaa", role: "roles/serviceusage.serviceUsageConsumer" },
              { provider: stateProvider },
            );
          }
          new storage.BucketIAMMember(
            `${stack.name}-preview-state`,
            {
              bucket: stateBucket.name,
              condition: {
                expression: `resource.name.startsWith("projects/_/buckets/exa-pulumi-state/objects/${stack.name}/") || resource.name.startsWith("projects/_/buckets/exa-pulumi-state/objects/meta/")`,
                title: `${stack.name} preview state`,
              },
              member: previewMember,
              role: read.name,
            },
            { provider: stateProvider },
          );
          new storage.BucketIAMMember(
            `${stack.name}-preview-list`,
            { bucket: stateBucket.name, member: previewMember, role: list.name },
            { provider: stateProvider },
          );
        }
      }
      return Promise.resolve({ preview: previewFederation.name, provider: federation.name });
    },
  },
  {
    envVars: { PULUMI_BACKEND_URL: "gs://exa-pulumi-state/meta", PULUMI_CONFIG_PASSPHRASE: "" },
    workDir: import.meta.dirname,
  },
);
const owners = stacks.map(({ name }) => name).toSorted((a, b) => b.length - a.length);
const state = await selected.exportStack();
const { resources } = parse(object({ resources: optional(array(object({ urn: string() })), []) }), state.deployment);
await selected[argv[2]]({
  exclude: resources
    .map(({ urn }) => urn)
    .filter((urn) => {
      const name = urn.slice(urn.lastIndexOf("::") + 2);
      const owner = owners.find((stack) => name === stack || name.startsWith(`${stack}-`));
      return owner !== undefined && owner !== target.name;
    }),
  ...(argv[4] === "--json"
    ? { onEvent: (event: automation.EngineEvent) => stdout.write(`${JSON.stringify(event)}\n`) }
    : { onOutput: (output: string) => stdout.write(output) }),
});

function access({ indexer, postgres }: { indexer?: "only" | "views"; postgres: boolean }) {
  return {
    ...(postgres && indexer !== "only" && { database: ["pg_read_all_data", "pg_write_all_data"] }),
    ...(indexer && { indexer: ["pg_read_all_data"] }),
  };
}

function connections(
  { databases: shared, indexer, services, workers }: (typeof stacks)[number],
  kind: "database" | "indexer",
) {
  const pool = 5;
  const ponder = 8;
  return (
    Object.values(services).reduce((total, spec) => total + (access(spec)[kind] ? spec.maximum * pool : 0), 0) +
    Object.values(workers).reduce((total, spec) => total + (access(spec)[kind] ? 2 * pool : 0), 0) +
    (kind === "database" && typeof shared === "object" ? pool : 0) +
    (kind === "indexer" && indexer ? 2 * ponder + 1 : 0)
  );
}
