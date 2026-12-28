# infra (`infra`)

- **ux first**: users feel infra as uptime, fast cold starts and deploys that never break a live flow.

## infra is code

- **code first**: gcp resources are declared in this package. a change that needs one declares it next to the code that uses it, so pulumi creates it the same way on every stack.
- **preview**: the `infra/preview` check posts what each stack would change. the posted diff shows what a change really does.
- **names**: resource names are derived in `index.ts`, `meta.ts` and `utils/modules.ts`. look them up there.

## secrets

- **no secrets in env vars**: no real secret reaches a gcp container through an env var. a module lists its secrets in `utils/modules.ts`, its service account gets read access to each one, and its bin reads them from secret manager at startup. env vars carry plain config only, from the stack files, which `rejectSecrets` keeps free of secrets. the one exception is `SENTRY_DSN`, which sentry needs before anything else runs and which isn't really secret.

## sentry alerts

- **alerts are code**: sentry monitors and alerts are declared in `sentry/`, and each production release applies them. add or change one there, never in sentry.
- **one source**: an alert derives its lists from the code that owns them, never from a copy.

## signers

- **signers stay enabled**: meta creates a module's signer keys when the module leaves `exa:disabled`, and protects them. gcp never frees a key name, so a module whose keys exist never goes back to `exa:disabled`. to re-enable one whose keys were dropped from state, `pulumi import` them first.

## databases

- **network first**: meta creates a stack's cloud sql databases and its valkey on `<stack>-network`, which the deploy owns. a new stack runs meta and deploys once without `exa:databases` and `exa:valkey`, then sets them, runs meta and deploys again.
- **switch by secret**: a service stays on its `postgres-url` secret while the latest version is enabled. to move it to cloud sql, copy the data, disable that version and restart the service. enabling it again moves the service back, without the rows written since.

@../common/AGENTS.md
