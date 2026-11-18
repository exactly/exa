# infra (`infra`)

- **ux first**: users feel infra as uptime, fast cold starts and deploys that never break a live flow.

## infra is code

- **code first**: gcp resources are declared in this package. a change that needs one declares it next to the code that uses it, so pulumi creates it the same way on every stack.
- **preview**: the `infra/preview` check posts what each stack would change. the posted diff shows what a change really does.
- **names**: resource names, stacks and state backends are derived in `index.ts`, `meta.ts`, `utils/modules.ts` and `server-deploy.yaml`. read them there before any command, never guess one.
- **commands**: a command for a human runs from the repo root without `cd`, passes `--non-interactive` to pulumi and stops at the first failure.

## stacks

- **one file per stack**: `Pulumi.<stack>.yaml` holds plain config for `production`, `base`, `base-sepolia` and `sandbox`. testnet stacks live in the `exa-dev` gcp project.
- **deploys**: `server-deploy.yaml` runs `pulumi up --refresh` with the commit's server image. a push to `sandbox` deploys `sandbox` and `base-sepolia`, and a server release tag deploys `production` and `base`.
- **meta**: `meta.ts` (`pnpm nx meta infra <preview|up> <stack>`, its own stack `meta` on the backend it sets) owns what every stack needs before its first deploy: state bucket, github identity, service accounts, kms signer keys and empty secrets. everything in it is protected. it reads every stack file, so a stack setting it doesn't accept breaks it for all stacks.
- **modules**: `utils/modules.ts` declares every service, worker and feature, and the indexer. `exa:disabled` in a stack file turns any of them off on that stack.

## names

- **secrets**: a module's own secret is `<stack>-<module>-<secret>` (`sandbox-subscribe-postgres-url`), a shared one is `<stack>-<secret>` (`sandbox-redis-url`), and the indexer's is `<stack>-indexer-postgres-url`. there is no stack-wide `postgres-url`.
- **service accounts**: `<stack>-api`, `<stack>-<module>-hook`, `<stack>-<module>-worker`, `<stack>-indexer`.

## rollout

- **checks gate pools**: each worker has a `<stack>-<worker>-check` job that runs its bin with `--check` on every rollout. a failing check fails the deploy before the pool changes.
- **egress**: every stack leaves through one static ip (`<stack>-egress`). allowlists outside gcp use it.
- **alerts**: alert policies post to the stack's `exa:alertChannel`.

## indexer

- **one pool per indexer build**: the worker pool and its schema are named `<stack>-indexer-<hash>`, hashed from what the indexer runs (`common`, `contracts`, `indexer`, the lockfile and `server/Dockerfile`). a deploy that changes none of it leaves the live pool running untouched, since the pool ignores new images, so only indexer changes restart or reindex it. the `indexer-promote` job waits until the pool is ready, points the `indexer` views at it and drops older schemas.
- **new database url, roll the pool by hand**: the pool reads `indexer-postgres-url` only at startup, and a deploy that keeps its hash doesn't restart it. after a new version of that secret, roll the pool before the next deploy, or the pool keeps writing to the old database while `indexer-promote` waits on the new one until it times out.
- **failed deploys leak pools**: only a successful `pulumi up` deletes the previous pools. a deploy that fails after creating its pool leaves it running, and it keeps alerting until a deploy goes green.
- **one indexer per database**: promote drops every other ponder schema in its database, so stacks that share a database run a single indexer. the testnet stacks share one, and `base-sepolia` disables its indexer.

## secrets

- **no secrets in env vars**: no real secret reaches a gcp container through an env var. a module lists its secrets in `utils/modules.ts`, its service account gets read access to each one, and its bin reads them from secret manager at startup. env vars carry plain config only, from the stack files, which `rejectSecrets` keeps free of secrets. the one exception is `SENTRY_DSN`, which sentry needs before anything else runs and which isn't really secret.

## signers

- **signers stay enabled**: meta creates a module's signer keys when the module leaves `exa:disabled`, and protects them. gcp never frees a key name, so a module whose keys exist never goes back to `exa:disabled`: list a service in `exa:stopped`, which keeps it in place, closed to outside traffic and scaled to zero. to re-enable one whose keys were dropped from state, `pulumi import` them first.

## databases

- **network first**: meta creates a stack's cloud sql databases and its valkey on `<stack>-network`, which the deploy owns. a new stack runs meta and deploys once without `exa:databases` and `exa:valkey`, then sets them, runs meta and deploys again.
- **switch by secret**: a service stays on its `postgres-url` secret while the latest version is enabled. to move it to cloud sql, copy the data, disable that version and restart the service. enabling it again moves the service back, without the rows written since.

@../common/AGENTS.md
