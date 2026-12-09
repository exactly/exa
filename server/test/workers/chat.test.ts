import "../mocks/sentry";

import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { captureException } from "@sentry/node";
import { Queue, QueueEvents, UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import { parse, string } from "valibot";
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import appOrigin from "../../utils/appOrigin";
import createWhatsapp from "../../utils/whatsapp";
import { attempts } from "../../workers/chat/job";
import createChat from "../../workers/chat/queue";
import createChatWorker, { chat } from "../../workers/chat/worker";
import { connect } from "../../workers/worker";
import { finished, tip } from "../redis";

import type { Job } from "../../workers/chat/job";
import type { context } from "../../workers/chat/worker";
import type { InferPublicSchema } from "@mastra/core/schema";
import type { JobsOptions } from "bullmq";
import type { MockInstance } from "vitest";

const redisUrl = parse(string(), process.env.REDIS_URL);
const bullmq = connect(redisUrl);
const queue = new Queue<Job, void>("chat", { connection: bullmq });
const events = new QueueEvents("chat", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const publisher = createChat(bullmq);
const { agent, reply } = chat("anthropic");
const whatsapp = createWhatsapp({ from: "321", token: "token" });
const utm = "utm_source=whatsapp&utm_medium=chat&utm_campaign=meta_ads";
const welcome = `Hi, welcome to Exa!
With Exa you choose whether to pay for your purchases instantly with your balance or in fixed-rate installments, without selling your digital assets.
You also get access to a dollar account in the US, all 100% free.
Create your account and activate your card here: ${appOrigin}/?${utm}`;
const help = `Hi again. Almost everything you need to know about the Exa Card is in our help center: credit limit, identity verification, billing address, installments and payments.
Search for your topic here: https://help.exactly.app?${utm}
If you don't find the answer there, write to us from the support chat inside the Exa app: ${appOrigin}/?support&${utm}`;

const sender = "US.24681357";
const message = "Hey!";
const own = new Set<string>();

let worker: ReturnType<typeof createChatWorker>;
let connection: ReturnType<typeof connect>;
let serving = false;

afterAll(async () => {
  await Promise.all([publisher.close(), queue.close(), events.close()]);
  await bullmq.quit();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (serving) idle();
});

beforeAll(async () => {
  await events.waitUntilReady();
});

beforeEach(async () => {
  await bullmq.del(`whatsapp:seen:${sender}`);
});

describe("chat composition", () => {
  it("offers only the welcome to someone writing for the first time", async () => {
    await expect(listTools(false)).resolves.toStrictEqual(["welcome"]);
  });

  it("offers only the help to someone who wrote before", async () => {
    await expect(listTools(true)).resolves.toStrictEqual(["help"]);
  });

  it("asks the model for the script the redis key chose", async () => {
    expect(await agent.getInstructions({ requestContext: requestContext(false) })).toContain("calling welcome");
    expect(await agent.getInstructions({ requestContext: requestContext(true) })).toContain("calling help");
  });

  it.each(["en-US", "EN", "EN-US"])("welcomes in %s without translating", async (language) => {
    const translate = vi.spyOn(Agent.prototype, "generate");
    await expect(execute(false, language)).resolves.toStrictEqual({ text: welcome });
    expect(translate).not.toHaveBeenCalled();
  });

  it("sends the help center and support links in english", async () => {
    const translate = vi.spyOn(Agent.prototype, "generate");
    await expect(execute(true, "en")).resolves.toStrictEqual({ text: help });
    expect(translate).not.toHaveBeenCalled();
  });

  it("translates every block into the language the person wrote in", async () => {
    const translate = vi
      .spyOn(Agent.prototype, "generate")
      .mockResolvedValueOnce({ text: "  ¡Hola de nuevo!  " } as never) // cspell:ignore Hola nuevo
      .mockResolvedValueOnce({ text: "Escribinos por soporte:" } as never); // cspell:ignore Escribinos soporte
    await expect(execute(true, "es-AR")).resolves.toStrictEqual({
      text: `¡Hola de nuevo! https://help.exactly.app?${utm}\nEscribinos por soporte: ${appOrigin}/?support&${utm}`, // cspell:ignore Hola nuevo Escribinos soporte
    });
    expect(translate).toHaveBeenCalledTimes(2);
    expect(translate).toHaveBeenCalledWith(expect.stringContaining("Translate to es-AR:") as never);
  });

  it("replies with what the script composed", async () => {
    const generate = vi.spyOn(Agent.prototype, "generate").mockResolvedValue({
      toolResults: [{ payload: { result: { guidance: "nothing" } } }, { payload: { result: { text: "hola!" } } }], // cspell:ignore hola
    } as never);
    await expect(reply("hello", { requestContext: requestContext(false) }).then(({ text }) => text)).resolves.toBe(
      "hola!", // cspell:ignore hola
    );
    expect(generate).toHaveBeenCalledExactlyOnceWith("hello", {
      requestContext: requestContext(false),
      maxSteps: 1,
      toolChoice: "required",
    });
  });

  it("fails instead of replying with nothing when no script was composed", async () => {
    vi.spyOn(Agent.prototype, "generate").mockResolvedValue({ toolResults: [] } as never);
    await expect(reply("hi")).rejects.toThrow("no script composed");
  });
});

describe("chat queue", () => {
  it("publishes a retryable job", async () => {
    await publisher.enqueue({ contact: "John", from: "US.12345678", id: "whatsapp-queue", text: "Hi!" });
    const job = await queue.getJob("whatsapp-queue");
    if (!job) throw new Error("job not found");
    expect(job.name).toBe("chat");
    expect(job.data).toStrictEqual({
      contact: "John",
      from: "US.12345678",
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
      text: "Hi!",
    });
    expect(job.opts).toStrictEqual({
      attempts,
      backoff: { type: "exponential", delay: 1000 },
      jobId: "whatsapp-queue",
      removeOnComplete: true,
      removeOnFail: true,
    });
    await job.remove();
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    // eslint-disable-next-line exa/no-queue-mock -- legacy queue mock, predates the rule
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);
    await expect(publisher.enqueue({ from: "US.12345678", id: "whatsapp-failure", text: "Hi!" })).rejects.toThrow(
      error,
    );
  });
});

describe("chat worker", () => {
  afterAll(async () => {
    await worker.close();
    serving = false;
    vi.restoreAllMocks();
    await connection.quit();
  });

  beforeAll(async () => {
    serving = true;
    idle();
    connection = connect(redisUrl);
    worker = createChatWorker({
      anthropicKey: "anthropic",
      bullmq: connection,
      whatsapp,
    });
    await worker.ready;
  });

  it("replies to an unseen sender and records the message", async () => {
    const generate = vi
      .spyOn(Agent.prototype, "generate")
      .mockResolvedValue({ toolResults: [{ payload: { result: { text: "sure!" } } }] } as never);
    const send = vi.spyOn(whatsapp, "send").mockResolvedValue();
    await jobFinished("whatsapp-new");
    expect(generated(generate)).toStrictEqual([[message, options(false)]]);
    expect(sent(send)).toStrictEqual([[sender, "sure!"]]);
    await expect(bullmq.get(`whatsapp:seen:${sender}`)).resolves.toBe("whatsapp-new");
    expect(captured()).toStrictEqual([]);
  });

  it("uses the help script for a sender who wrote before", async () => {
    await bullmq.set(`whatsapp:seen:${sender}`, "whatsapp-first");
    const generate = vi
      .spyOn(Agent.prototype, "generate")
      .mockResolvedValue({ toolResults: [{ payload: { result: { text: "hi again!" } } }] } as never);
    vi.spyOn(whatsapp, "send").mockResolvedValue();
    await jobFinished("whatsapp-returning");
    expect(generated(generate)).toStrictEqual([[message, options(true)]]);
    await expect(bullmq.get(`whatsapp:seen:${sender}`)).resolves.toBe("whatsapp-first");
  });

  it("reports a model failure after the final attempt", async () => {
    vi.spyOn(Agent.prototype, "generate").mockRejectedValue(new Error("model down"));
    await expect(jobFinished("whatsapp-model-failure")).rejects.toThrow("model down");
    await vi.waitUntil(() => captured().length > 0);
    expect(captured()).toStrictEqual([
      [new Error("model down"), { extra: { attempts: 1, from: sender, id: "whatsapp-model-failure" }, level: "fatal" }],
    ]);
    await expect(bullmq.exists(`whatsapp:seen:${sender}`)).resolves.toBe(0);
  });

  it("reports a rejected WhatsApp delivery", async () => {
    vi.spyOn(Agent.prototype, "generate").mockResolvedValue({
      toolResults: [{ payload: { result: { text: "sure!" } } }],
    } as never);
    vi.spyOn(whatsapp, "send").mockRejectedValue(new Error("too many messages"));
    await expect(jobFinished("whatsapp-send-failure")).rejects.toThrow("too many messages");
    await vi.waitUntil(() => captured().length > 0);
    expect(captured()).toStrictEqual([
      [
        new Error("too many messages"),
        { extra: { attempts: 1, from: sender, id: "whatsapp-send-failure" }, level: "fatal" },
      ],
    ]);
  });

  it("does not retry an unrecoverable WhatsApp rejection", async () => {
    const error = new UnrecoverableError("invalid recipient");
    const generate = vi
      .spyOn(Agent.prototype, "generate")
      .mockResolvedValue({ toolResults: [{ payload: { result: { text: "sure!" } } }] } as never);
    const send = vi.spyOn(whatsapp, "send").mockRejectedValue(error);
    await expect(jobFinished("whatsapp-permanent-failure", { attempts })).rejects.toThrow("invalid recipient");
    await vi.waitUntil(() => captured().length > 0);
    expect(generated(generate)).toHaveLength(1);
    expect(sent(send)).toHaveLength(1);
    expect(captured()).toStrictEqual([
      [error, { extra: { attempts: 1, from: sender, id: "whatsapp-permanent-failure" }, level: "fatal" }],
    ]);
  });

  it("captures redis errors instead of crashing", async () => {
    const listen = vi.spyOn(Redis.prototype, "on");
    const dedicated = connect(redisUrl);
    const observed = createChatWorker({
      anthropicKey: "anthropic",
      bullmq: dedicated,
      whatsapp,
    });
    const listener = listen.mock.calls.find(([event]) => event === "error")?.[1];
    if (!listener) throw new Error("missing error listener");
    vi.mocked(captureException).mockClear();
    listener(new Error("socket closed"));
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("socket closed"));
    await observed.ready;
    await observed.close();
    await dedicated.quit();
  });

  it("closes in idempotent way", async () => {
    const dedicated = connect(redisUrl);
    const observed = createChatWorker({
      anthropicKey: "anthropic",
      bullmq: dedicated,
      whatsapp,
    });
    await observed.ready;
    await expect(Promise.all([observed.close(), observed.close()])).resolves.toStrictEqual([undefined, undefined]);
    await dedicated.quit();
  });
});

const requestContext = (seen: boolean): RequestContext => new RequestContext([["seen", seen]]);
const options = (seen: boolean) => ({
  requestContext: new RequestContext<InferPublicSchema<typeof context>>([["seen", seen]]),
  maxSteps: 1,
  toolChoice: "required",
});

function listTools(seen: boolean) {
  return agent.listTools({ requestContext: requestContext(seen) }).then(Object.keys);
}

async function execute(seen: boolean, locale: string) {
  const [tool] = Object.values(
    (await agent.listTools({ requestContext: requestContext(seen) })) as unknown as Record<
      string,
      { execute: (input: { locale: string }) => Promise<{ text: string }> }
    >,
  );
  assert(tool);
  return tool.execute({ locale });
}

function idle() {
  vi.spyOn(Agent.prototype, "generate").mockRejectedValue(new Error("unexpected chat job"));
  vi.spyOn(whatsapp, "send").mockRejectedValue(new Error("unexpected chat job"));
}

function captured() {
  return vi
    .mocked(captureException)
    .mock.calls.filter(([, hint]) => own.has((hint as undefined | { extra?: { id?: string } })?.extra?.id ?? ""));
}

function generated(generate: MockInstance<Agent["generate"]>) {
  return generate.mock.calls.filter(([input]) => input === message);
}

function sent(send: MockInstance<ReturnType<typeof createWhatsapp>["send"]>) {
  return send.mock.calls.filter(([to]) => to === sender);
}

async function jobFinished(id: string, jobOptions?: JobsOptions) {
  own.add(id);
  const result = finished(events, id);
  await queue.add(
    "chat",
    { from: sender, text: message },
    { attempts: 1, jobId: id, removeOnComplete: true, removeOnFail: true, ...jobOptions },
  );
  return result;
}
