<!-- cspell:ignore memorystore pttl rediss retime retimed upserts zset -->

# valkey copy script (runbook step 9)

`valkey.ts` copies one DigitalOcean Valkey into one Memorystore database. It lives only on this branch, stacked on exa#2702, and never merges to main (no one-off scripts in exa PRs).

## setup per stack (shown for production)

The Mac reaches both sides through an IAP tunnel to a small VM in the stack's own network. The VM leaves through the stack's Cloud NAT IP, which DO's trusted sources already allow. Delete the VM and the rule afterwards. For a partner (base, base-sepolia), use its own network and its own `<stack>-valkey-primary` address.

```sh
gcloud compute firewall-rules create production-iap-ssh --project eexxxaa --network production-network --allow tcp:22 --source-ranges 35.235.240.0/20
gcloud compute instances create production-valkey-copy --project eexxxaa --zone us-west1-a --machine-type e2-micro --subnet production-network --no-address
gcloud memorystore instances describe production-valkey --project eexxxaa --location us-west1 --format=json | jq -r '[.pscAutoConnections[]?, .endpoints[]?.connections[]?.pscAutoConnection? | select(. != null and .connectionType == "CONNECTION_TYPE_PRIMARY") | .ipAddress] | unique[]'   # owner's primary ip
gcloud compute addresses describe base-valkey-primary --project eexxxaa --region us-west1 --format='value(address)'   # a partner's primary ip
gcloud compute ssh production-valkey-copy --project eexxxaa --zone us-west1-a --tunnel-through-iap -- -N -L 6380:<primary ip>:6379 -L 6381:<DO valkey host>:<DO port>
```

## run

From a checkout of this branch, rebased on the release being deployed, with `pnpm install` done, in a second terminal per stack. Keep the state file: every `keys` run needs the previous one's.

```sh
cd server
read -rs SOURCE_URL # rediss://<DO user>:<DO password>@127.0.0.1:6381
read -rs TARGET_URL # redis://production:<token>@127.0.0.1:6380/0   (the /<db> path is required: owner /0, partner /1)
export SOURCE_URL TARGET_URL SOURCE_SERVERNAME=<DO valkey host>
node_modules/.bin/tsx script/valkey.ts keys --state production.json   # 0. optional, hours before, while everything runs
node_modules/.bin/tsx script/valkey.ts pause                          # 1. pause every queue on DO and on Memorystore
node_modules/.bin/tsx script/valkey.ts keys --state production.json   # 2. copy keys
node_modules/.bin/tsx script/valkey.ts jobs                           #    and jobs
# 3. switch release (runbook 9.3); wait until no service of the stack is connected to DO
node_modules/.bin/tsx script/valkey.ts keys --state production.json   # 3b. copy what DO changed during the switch
node_modules/.bin/tsx script/valkey.ts jobs                           #     and the jobs added during it
node_modules/.bin/tsx script/valkey.ts resume                         # 4. resume the queues on Memorystore only
```

Then roll the block hook revision once more, so it re-reads the `withdraw` and `proposals` sets it only reads at startup.

## commands

- `pause`: pauses every `bull:*` queue on DO and on Memorystore. Workers stop taking jobs; producers can still add them.
- `keys --state <file>`: copies every key outside bullmq. Plain keys go by DUMP, PTTL and RESTORE inside one compare-and-swap Lua script, so a key the target changed since the last run is never overwritten (`kept`, names printed at the end). Sets and sorted sets are merged by member: the first run records DO's members, later runs add what DO added since and remove what DO removed since, and leave the target's own changes alone. A later run also: copies a key DO changed (`replaced`), copies a TTL-only change (`retimed`), restores a key that expired on the target after its recorded deadline while DO still has it, deletes keys gone from DO, and adopts a key the target already holds with the same value (a crash between a write and saving the state file). Run it any number of times.
- `jobs`: refuses to run unless both sides are paused. Copies DO's waiting, prioritized, delayed, completed and failed jobs as raw job hashes (with their logs) and puts each id in the same list or set with the same score, so ids, attempts, timestamps, return values and failure reasons are kept. Older DO jobs go after the target's own waiting jobs in processing order. Skips ids already on the target and scheduler jobs (maturity upserts its schedulers when it starts). Warns about active jobs left on DO: run it again once they finish. A second run copies nothing.
- `resume`: resumes the queues on the target only.

The script prints `host:port/db`, never credentials.

## known limits

- During the switch rollout, live events published on one side don't reach sse clients on the other side for those minutes (pub/sub isn't copied). Clients refetch.
- Memorystore supports DUMP, RESTORE and EVAL; whether RESTORE runs inside Lua there is proved by the first `keys` run on sandbox.
- RESTORE needs a target version at least as new as the source: DO runs 8.1, the target 9.0.

## verification

A local harness, kept outside the repo, ran the script against two local redis servers with bullmq 6.7.15 (source db 0, target db 1): 38 checks passed, covering both `keys` runs (replace, retime, zset and set merge with changes on both sides, restore after target expiry, target deletion kept, crash adoption, third run idempotent), `jobs` (wait order, prioritized and delayed scores, completed return value and finish time, failed attempts and reason, logs, scheduler skipped, target job with the same id kept, second run idempotent), `resume` and processing on the target, and the required db path. The earlier version's harness (TLS source, password, failure cases) was lost with its container.
