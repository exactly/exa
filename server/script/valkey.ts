// cspell:ignore pexpire retimed rpush smembers srem withscores zset

import { Queue } from "bullmq";
import { Redis, type ChainableCommander } from "ioredis";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { env } from "node:process";
import { parseArgs } from "node:util";
import {
  array,
  instance,
  is,
  literal,
  nonEmpty,
  nullable,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  regex,
  strictTuple,
  string,
  union,
  url,
} from "valibot";

/* eslint-disable n/no-process-exit, unicorn/no-process-exit, no-console, security/detect-non-literal-fs-filename -- cli */
async function valkey() {
  const { positionals, values } = parseArgs({ options: { state: { type: "string" } }, allowPositionals: true });
  const [command] = parse(strictTuple([picklist(["pause", "keys", "jobs", "resume"], usage)], usage), positionals);
  const urls = parse(
    object(
      {
        SOURCE_URL: pipe(string(), url(usage)),
        SOURCE_SERVERNAME: optional(pipe(string(), nonEmpty(usage))),
        TARGET_URL: pipe(string(), url(usage), regex(/\/\d+$/, usage)),
      },
      usage,
    ),
    env,
  );
  const file = command === "keys" ? parse(pipe(string(usage), nonEmpty(usage)), values.state) : undefined;
  const source = new Redis(urls.SOURCE_URL, {
    retryStrategy: () => null,
    ...(urls.SOURCE_SERVERNAME && { tls: { servername: urls.SOURCE_SERVERNAME } }),
  }).on("error", fail);
  const target = new Redis(urls.TARGET_URL, { retryStrategy: () => null }).on("error", fail);
  if (endpoint(source) === endpoint(target)) throw new Error("source and target are the same");
  console.log(`source ${endpoint(source)}, target ${endpoint(target)}`);
  const started = performance.now();
  if (file) {
    await keys(source, target, file);
  } else {
    const names = new Set<string>();
    for await (const page of source.scanStream({ match: "bull:*", count: 1000 })) {
      for (const key of parse(array(string()), page)) {
        const [, name] = key.split(":");
        if (name) names.add(name);
      }
    }
    const queues = [...names].toSorted().map((name) => ({
      name,
      from: new Queue<unknown>(name, { connection: source }),
      to: new Queue<unknown>(name, { connection: target }),
    }));
    switch (command) {
      case "pause":
        for (const { name, from, to } of queues) {
          await Promise.all([from.pause(), to.pause()]);
          console.log(name);
        }
        console.log(`paused ${queues.length} queues on source and target`);
        break;
      case "jobs":
        await jobs(source, target, queues);
        break;
      case "resume":
        for (const { name, to } of queues) {
          await to.resume();
          console.log(name);
        }
        console.log(`resumed ${queues.length} queues on target`);
        break;
    }
    await Promise.all(queues.flatMap(({ from, to }) => [from.close(), to.close()]));
  }
  console.log(`done in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  await Promise.all([source.quit(), target.quit()]);
}

async function keys(source: Redis, target: Redis, file: string) {
  const state = new Map(
    Object.entries(
      parse(
        record(
          string(),
          union([
            object({ members: record(string(), string()) }),
            object({ source: string(), target: string(), expires: optional(nullable(number())) }),
          ]),
        ),
        await readFile(file, "utf8").then(
          (json): unknown => JSON.parse(json),
          (error: unknown) => {
            if (is(object({ code: literal("ENOENT") }), error)) return {};
            throw error;
          },
        ),
      ),
    ),
  );
  const counts = {
    restored: 0,
    replaced: 0,
    retimed: 0,
    merged: 0,
    deleted: 0,
    unchanged: 0,
    adopted: 0,
    kept: 0,
    skipped: 0,
    expired: 0,
  };
  const kept: string[] = [];
  const seen = new Set<string>();
  let batches = 0;
  for await (const page of source.scanStream({ count: 1000 })) {
    const batch = parse(array(string()), page).filter((key) => !key.startsWith("bull:") && !seen.has(key));
    for (const key of batch) seen.add(key);
    await sync(batch);
  }
  const unseen = [...state.keys()].filter((key) => !seen.has(key));
  for (let index = 0; index < unseen.length; index += 1000) await sync(unseen.slice(index, index + 1000));
  await save();
  console.log(
    Object.entries(counts)
      .map(([name, count]) => `${name} ${count}`)
      .join(", "),
  );
  if (kept.length > 0) console.log(`kept ${kept.toSorted().join(" ")}`);

  async function sync(batch: string[]) {
    if (batch.length === 0) return;
    const [reads, current] = await Promise.all(
      [source, target].map(
        (redis) =>
          exec(batch.reduce((pipeline, key) => pipeline.type(key).pttl(key).dumpBuffer(key), redis.pipeline())), // cspell:ignore pttl
      ),
    );
    const collections: { fresh: boolean; key: string; kind: "set" | "zset"; ttl: number }[] = [];
    const probes: { expiry: number; key: string; now: Buffer; payload: Buffer }[] = [];
    const writes: {
      expected: Buffer;
      key: string;
      kind: "deleted" | "replaced" | "restored" | "retimed";
      payload: Buffer;
      ttl: number;
    }[] = [];
    for (const [index, key] of batch.entries()) {
      const type = parse(string(), reads?.[3 * index]);
      const ttl = parse(number(), reads?.[3 * index + 1]);
      const payload = ttl === -2 ? null : parse(nullable(instance(Buffer)), reads?.[3 * index + 2]);
      const holds = parse(string(), current?.[3 * index]);
      const expiry = parse(number(), current?.[3 * index + 1]);
      const now = parse(nullable(instance(Buffer)), current?.[3 * index + 2]);
      const entry = state.get(key);
      const kind = type === "set" || type === "zset" ? type : entry && "members" in entry ? holds : undefined;
      if (kind === "set" || kind === "zset") {
        if (holds === "none" || holds === kind) {
          collections.push({ key, kind, ttl, fresh: holds === "none" && !(entry && "members" in entry) });
        } else {
          kept.push(key);
          counts.kept += 1;
        }
      } else if (entry && "members" in entry) {
        state.delete(key);
        counts.unchanged += 1;
      } else if (!entry) {
        if (!payload) counts.skipped += 1;
        else if (ttl === 0) counts.expired += 1;
        else if (now) probes.push({ key, payload, now, expiry });
        else writes.push({ key, kind: "restored", expected: empty, payload, ttl: Math.max(ttl, 0) });
      } else if (!now) {
        if (payload && ttl !== 0 && entry.expires && Date.now() >= entry.expires) {
          writes.push({ key, kind: "restored", expected: empty, payload, ttl: Math.max(ttl, 0) });
        } else {
          kept.push(key);
          counts.kept += 1;
        }
      } else if (digest(now) !== entry.target) {
        kept.push(key);
        counts.kept += 1;
      } else if (!payload || ttl === 0) {
        writes.push({ key, kind: "deleted", expected: now, payload: empty, ttl: 0 });
      } else if (digest(payload) !== entry.source) {
        writes.push({ key, kind: "replaced", expected: now, payload, ttl: Math.max(ttl, 0) });
      } else if (ttl === -1 ? expiry !== -1 : expiry === -1 || Math.abs(ttl - expiry) > 1000) {
        writes.push({ key, kind: "retimed", expected: now, payload, ttl: Math.max(ttl, 0) });
      } else {
        counts.unchanged += 1;
      }
    }
    if (collections.length > 0) {
      const [members, existing] = await Promise.all(
        [source, target].map((redis) =>
          exec(
            collections.reduce(
              (pipeline, { key, kind }) =>
                kind === "zset" ? pipeline.zrange(key, 0, -1, "WITHSCORES") : pipeline.smembers(key),
              redis.pipeline(),
            ),
          ),
        ),
      );
      const pipeline = target.pipeline();
      for (const [index, { key, kind, ttl, fresh }] of collections.entries()) {
        const entry = state.get(key);
        const baseline = entry && "members" in entry ? entry.members : undefined;
        const from = collection(kind, members?.[index]);
        const to = collection(kind, existing?.[index]);
        const added = Object.entries(from).filter(([member, score]) =>
          baseline ? baseline[member] !== score : !(member in to),
        );
        const removed = baseline ? Object.keys(baseline).filter((member) => !(member in from)) : [];
        if (added.length > 0) {
          if (kind === "zset") pipeline.zadd(key, ...added.flatMap(([member, score]) => [score, member]));
          else pipeline.sadd(key, ...added.map(([member]) => member));
        }
        if (removed.length > 0) {
          if (kind === "zset") pipeline.zrem(key, ...removed);
          else pipeline.srem(key, ...removed);
        }
        if (fresh && added.length > 0 && ttl > 0) pipeline.pexpire(key, ttl);
        if (Object.keys(from).length === 0) state.delete(key);
        else state.set(key, { members: from });
        if (fresh && added.length > 0) counts.restored += 1;
        else if (added.length > 0 || removed.length > 0) counts.merged += 1;
        else counts.unchanged += 1;
      }
      await exec(pipeline);
    }
    if (probes.length > 0) {
      const results = await exec(
        probes.reduce(
          (pipeline, { payload }) => pipeline.callBuffer("eval", probe, 1, "valkey-copy:probe", payload),
          target.pipeline(),
        ),
      );
      for (const [index, { key, payload, now, expiry }] of probes.entries()) {
        if (digest(parse(instance(Buffer), results[index])) === digest(now)) {
          state.set(key, { source: digest(payload), target: digest(now), expires: deadline(expiry) });
          counts.adopted += 1;
        } else {
          kept.push(key);
          counts.kept += 1;
        }
      }
    }
    if (writes.length > 0) {
      const results = await exec(
        writes.reduce(
          (pipeline, { key, expected, payload, ttl }) =>
            pipeline.callBuffer("eval", swap, 1, key, expected, payload, ttl),
          target.pipeline(),
        ),
      );
      for (const [index, { key, kind, payload, ttl }] of writes.entries()) {
        const result = parse(nullable(instance(Buffer)), results[index]);
        if (!result) {
          kept.push(key);
          counts.kept += 1;
        } else if (kind === "deleted") {
          state.delete(key);
          counts.deleted += 1;
        } else {
          state.set(key, { source: digest(payload), target: digest(result), expires: deadline(ttl) });
          counts[kind] += 1;
        }
      }
    }
    batches += 1;
    if (batches % 10 === 0) await save();
  }

  async function save() {
    await writeFile(`${file}.tmp`, JSON.stringify(Object.fromEntries(state)));
    await rename(`${file}.tmp`, file);
  }
}

async function jobs(
  source: Redis,
  target: Redis,
  queues: { from: Queue<unknown>; name: string; to: Queue<unknown> }[],
) {
  const totals = { copied: 0, present: 0, scheduled: 0, gone: 0 };
  for (const { name, from, to } of queues) {
    const paused = await Promise.all([from.isPaused(), to.isPaused()]);
    const side = ["source", "target"][paused.indexOf(false)];
    if (side) throw new Error(`${name} is not paused on the ${side}: run pause first`);
    const lists = await exec(
      sets.reduce(
        (pipeline, set) =>
          set === "wait" || set === "paused"
            ? pipeline.lrange(from.toKey(set), 0, -1) // cspell:ignore lrange
            : pipeline.zrange(from.toKey(set), 0, -1, "WITHSCORES"),
        source.multi(),
      ),
    );
    const entries = sets.flatMap<{ id: string; score: string; set: Exclude<(typeof sets)[number], "paused"> }>(
      (set, index) => {
        const ids = parse(array(string()), lists[index]);
        if (set === "wait" || set === "paused") return ids.map((id) => ({ id, score: "", set: "wait" }));
        return ids.flatMap((id, position) => (position % 2 === 0 ? [{ id, score: ids[position + 1] ?? "", set }] : []));
      },
    );
    const schedulers = await exec(
      entries.reduce((pipeline, { id }) => pipeline.hget(from.toKey(id), "rjk"), source.pipeline()), // cspell:ignore hget rjk
    );
    const pending = entries.filter((_, index) => schedulers[index] === null);
    const dumps = await exec(
      pending.reduce(
        (pipeline, { id }) => pipeline.dumpBuffer(from.toKey(id)).dumpBuffer(from.toKey(`${id}:logs`)),
        source.pipeline(),
      ),
    );
    const copies = pending.flatMap(({ id, set, score }, index) => {
      const job = parse(nullable(instance(Buffer)), dumps[2 * index]);
      return job
        ? [{ id, set, score, job, logs: parse(nullable(instance(Buffer)), dumps[2 * index + 1]) ?? empty }]
        : [];
    });
    const copied = { wait: 0, prioritized: 0, delayed: 0, completed: 0, failed: 0 };
    let present = 0;
    for (let index = 0; index < copies.length; index += 1000) {
      const batch = copies.slice(index, index + 1000);
      const results = await exec(
        batch.reduce(
          (pipeline, { id, set, score, job, logs }) =>
            pipeline.callBuffer(
              "eval",
              copy,
              3,
              to.toKey(id),
              to.toKey(`${id}:logs`),
              to.toKey(set),
              job,
              logs,
              score,
              id,
            ),
          target.pipeline(),
        ),
      );
      for (const [position, { set }] of batch.entries()) {
        if (results[position] === 1) copied[set] += 1;
        else present += 1;
      }
    }
    const left = await from.getJobCounts("active", "waiting-children");
    const scheduled = entries.length - pending.length;
    const gone = pending.length - copies.length;
    console.log(
      `${name}: copied ${Object.entries(copied)
        .map(([set, count]) => `${set} ${count}`)
        .join(", ")}; ${present} already on target; ${scheduled} scheduler jobs skipped; ${gone} gone`,
    );
    if (left.active || left["waiting-children"]) {
      console.warn(
        `warning: ${name} left ${left.active ?? 0} active and ${left["waiting-children"] ?? 0} waiting-children jobs on the source: run jobs again once they finish`,
      );
    }
    totals.copied += Object.values(copied).reduce((total, count) => total + count, 0);
    totals.present += present;
    totals.scheduled += scheduled;
    totals.gone += gone;
  }
  console.log(
    `copied ${totals.copied}; ${totals.present} already on target; ${totals.scheduled} scheduler jobs skipped; ${totals.gone} gone`,
  );
}

async function exec(pipeline: ChainableCommander) {
  const results = await pipeline.exec();
  if (!results) throw new Error("pipeline discarded");
  return results.map(([error, result]) => {
    if (error) throw error;
    return result;
  });
}

function collection(kind: "set" | "zset", reply: unknown) {
  const items = parse(array(string()), reply);
  return Object.fromEntries(
    kind === "set"
      ? items.map((member) => [member, ""])
      : items.flatMap((member, index) => (index % 2 === 0 ? [[member, items[index + 1] ?? ""]] : [])),
  );
}

const digest = (payload: Buffer) => createHash("sha256").update(payload).digest("base64");

const deadline = (ttl: number) => (ttl > 0 ? Date.now() + ttl : null);

const endpoint = (redis: Redis) => `${redis.options.host}:${redis.options.port}/${redis.options.db}`;

const sets = ["wait", "paused", "prioritized", "delayed", "completed", "failed"] as const;

const usage =
  "usage: SOURCE_URL=rediss://… [SOURCE_SERVERNAME=…] TARGET_URL=redis://…/<db> tsx script/valkey.ts pause | keys --state <file> | jobs | resume"; // cspell:ignore rediss

const empty = Buffer.alloc(0);

const swap = `
local current = redis.call("DUMP", KEYS[1]) or ""
if current ~= ARGV[1] then return false end
if ARGV[2] == "" then
  redis.call("DEL", KEYS[1])
  return ""
end
redis.call("RESTORE", KEYS[1], ARGV[3], ARGV[2], "REPLACE")
return redis.call("DUMP", KEYS[1])
`;

const probe = `
redis.call("RESTORE", KEYS[1], 0, ARGV[1], "REPLACE")
local dumped = redis.call("DUMP", KEYS[1])
redis.call("DEL", KEYS[1])
return dumped
`;

const copy = `
if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
redis.call("RESTORE", KEYS[1], 0, ARGV[1])
if ARGV[2] ~= "" then redis.call("RESTORE", KEYS[2], 0, ARGV[2], "REPLACE") end
if ARGV[3] == "" then redis.call("RPUSH", KEYS[3], ARGV[4]) else redis.call("ZADD", KEYS[3], ARGV[3], ARGV[4]) end
return 1
`;

function fail(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

valkey().then(() => process.exit(0), fail);
/* eslint-enable n/no-process-exit, unicorn/no-process-exit, no-console, security/detect-non-literal-fs-filename */
