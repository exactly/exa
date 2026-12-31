import "../mocks/panda";
import * as pax from "../mocks/pax";
import "../mocks/persona";
import * as sardine from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";
import "../mocks/wallet";

import { SENTRY_OP } from "@sentry/conventions/attributes";
import {
  captureException,
  captureMessage,
  getActiveSpan,
  getClient,
  setUser,
  spanToJSON,
  startSpan,
} from "@sentry/node";
import { Queue, type Job } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { v5 } from "uuid";
import { hexToBytes, padHex, zeroAddress, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import { chains, exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { CLASSIC_PRODUCT_ID, PHYSICAL_SIGNATURE_PRODUCT_ID } from "@exactly/common/panda";
import { business } from "@exactly/common/tenants";

import database, { cards, credentials } from "../../database";
import createPersonaHook from "../../hooks/persona";
import createPanda from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona, {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_CASE_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
} from "../../utils/persona";
import redis, { bullmq } from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import { name as allowName, type Job as Allow } from "../../workers/allow/job";
import createAllow from "../../workers/allow/queue";
import createCredit from "../../workers/credit/queue";
import listen, { flush } from "../events";

import type * as C from "@exactly/common/generated/chain";

const queue = createAllow(redis);
const allow = { ...queue, enqueue: vi.fn(queue.enqueue.bind(queue)) };
const creditQueue = createCredit(redis);
const credit = { ...creditQueue, enqueue: vi.fn(creditQueue.enqueue.bind(creditQueue)) };
const pandaConfig = { key: "panda", url: "https://panda.test" };
const paxConfig = { associateKey: "pax", key: "pax", url: "https://pax.test" };
const personaConfig = { key: "persona", url: "https://persona.test" };
const panda = createPanda(pandaConfig);
const persona = createPersona(personaConfig.key, personaConfig.url);
const sardineConfig = { key: "sardine", url: "https://api.sardine.ai" };
const personaHook = createPersonaHook({
  allow,
  credit,
  database,
  panda,
  pax: createPax(paxConfig),
  persona,
  personaWebhookSecret: "persona",
  redis,
  sardine: createSardine(sardineConfig.key, sardineConfig.url),
  segment: createSegment("segment"),
});
const app = personaHook.app;
const appClient = testClient(app);
const mocks = vi.hoisted(() => ({ isBase: vi.fn<(base: boolean) => boolean>() }));

vi.mock("@sentry/node", { spy: true });
vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  return {
    ...original,
    get isBase() {
      return mocks.isBase(original.isBase);
    },
  };
});

beforeEach(() => {
  mocks.isBase.mockReset().mockImplementation((base) => base);
  allow.enqueue.mockReset();
  credit.enqueue.mockReset();
});

afterAll(() => Promise.all([allow.close(), credit.close()]));
describe("with reference", () => {
  const referenceId = "hook-persona";
  const owner = privateKeyToAddress(padHex("0x123"));
  const factory = exaAccountFactoryAddress;
  const account = deriveAddress(factory, { x: padHex(owner), y: zeroHash });
  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: referenceId,
        publicKey: new Uint8Array(hexToBytes(owner)),
        account,
        factory,
        pandaId: null,
        salt: zeroAddress,
      },
    ]);
  });

  afterEach(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    vi.resetAllMocks();
    await database.delete(cards).where(eq(cards.credentialId, referenceId));
    await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, referenceId));
  });

  it("creates a panda account", async () => {
    const events = await listen(account);
    vi.spyOn(panda, "createUser").mockResolvedValueOnce({ id: "pandaId" });
    vi.spyOn(sardine, "customer").mockResolvedValueOnce({ sessionKey: "test", status: "Success", level: "low" });
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_123" } });
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              included: [...personaPayload.json.data.attributes.payload.included],
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId,
                },
              },
            },
          },
        },
      },
    });
    const p = await database.query.credentials.findFirst({
      where: eq(credentials.id, referenceId),
      columns: { pandaId: true },
    });

    expect(p?.pandaId).toBe("pandaId");

    expect(sardine.customer.mock.calls.at(-1)?.[0]).toMatchObject({
      flow: { name: "inquiry.approved", type: "onboarding" },
      checkpoints: ["customer", "onboarding"],
      customer: { id: referenceId },
    });
    expect(sardine.customer.mock.calls.at(-1)?.[0].customer).not.toHaveProperty("isEmailVerified");
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory,
          publicKey: owner.toLowerCase(),
          salt: zeroAddress,
          source: null,
        },
      ]),
    );
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
  });

  it("publishes a kyc event after adding the manteca document", async () => {
    const events = await listen(account);
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_manteca" } });

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...mantecaPayload.data,
          attributes: {
            payload: {
              data: {
                ...mantecaPayload.data.attributes.payload.data,
                attributes: { ...mantecaPayload.data.attributes.payload.data.attributes, referenceId },
              },
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.addDocument).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
  });

  it.each(["declined", "expired", "failed", "needs_review"] as const)(
    "publishes a kyc event when an inquiry is %s",
    async (status) => {
      const events = await listen(account);

      const response = await appClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: {
          data: {
            ...mantecaPayload.data,
            attributes: {
              payload: {
                data: {
                  ...mantecaPayload.data.attributes.payload.data,
                  attributes: { status, referenceId },
                },
              },
            },
          },
        } as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
      expect(segment.track).not.toHaveBeenCalled();
    },
  );

  it("publishes a kyc event when a pay inquiry is declined", async () => {
    const events = await listen(account);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...payPayload.data,
          attributes: {
            payload: {
              data: { ...payPayload.data.attributes.payload.data, attributes: { status: "declined", referenceId } },
            },
          },
        },
      } as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("publishes a kyc event when a panda inquiry is declined", async () => {
    const events = await listen(account);
    const payload = ignoredPayload(PANDA_TEMPLATE);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...payload.data,
          attributes: {
            payload: {
              data: { ...payload.data.attributes.payload.data, attributes: { status: "declined", referenceId } },
            },
          },
        },
      } as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("traces the status of an inquiry", async () => {
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const response = await startSpan({ name: "hook" }, () =>
      appClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: {
          data: {
            ...payPayload.data,
            attributes: {
              payload: {
                data: { ...payPayload.data.attributes.payload.data, attributes: { status: "declined", referenceId } },
              },
            },
          },
        } as never,
      }),
    );
    const data = spans.find(
      ({ attributes }) => attributes["sentry.origin"] === "auto.http.hono.internal_request",
    )?.attributes;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      "exa.inquiryId": payPayload.data.attributes.payload.data.id,
      "persona.status": "declined",
      "sentry.op": "persona.inquiry.status",
    });
  });

  it("ignores status changes of inquiries without credential", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...mantecaPayload.data,
          attributes: {
            payload: {
              data: {
                ...mantecaPayload.data.attributes.payload.data,
                attributes: { status: "declined", referenceId: "missing-reference" },
              },
            },
          },
        },
      } as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("sends the latest and starting kyc ips to sardine", async () => {
    vi.spyOn(pax, "addCapita").mockResolvedValue({});
    vi.spyOn(panda, "createUser").mockResolvedValueOnce({ id: "pandaId" });
    vi.spyOn(sardine, "customer").mockResolvedValueOnce({ sessionKey: "test", status: "Success", level: "low" });
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_123" } });

    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              included: [
                inquirySession("2023-01-01T00:02:00.000Z", "2001:db8::7", "2023-01-01T00:09:00.000Z"),
                inquirySession("2023-01-01T00:00:00.000Z", "198.51.100.4", "2023-01-01T00:00:00.000Z"),
                inquirySession("2022-12-31T23:03:00-01:00", "203.0.113.7"),
                inquirySession("2023-01-01T00:01:00.000Z", "203.0.113.7"),
              ],
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: { ...personaPayload.json.data.attributes.payload.data.attributes, referenceId },
              },
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(sardine.customer.mock.calls.at(-1)?.[0]).toMatchObject({
      flow: { name: "inquiry.approved", type: "onboarding" },
      device: { ip: "2001:db8::7" },
      customString: { kycStartIP: "198.51.100.4" },
      customNumber: { kycIPSessions: 4, kycIPs: 3 },
    });
    expect(panda.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ ipAddress: "198.51.100.4" }),
      expect.anything(),
    );
    expect(pax.addCapita).toHaveBeenCalledOnce();
    expect(persona.addDocument).toHaveBeenCalledOnce();
    await expect(vi.mocked(persona.addDocument).mock.results[0]?.value).resolves.toStrictEqual({
      data: { id: "doc_123" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates persona account documents when creating a panda user", async () => {
    const id = "panda-id";
    vi.spyOn(pax, "addCapita").mockResolvedValue({});
    vi.spyOn(panda, "createUser").mockResolvedValueOnce({ id });
    vi.spyOn(sardine, "customer").mockResolvedValueOnce({
      sessionKey: "test-session-123",
      status: "Success",
      level: "low",
    });
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_123" } });
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId,
                },
              },
              included: [...personaPayload.json.data.attributes.payload.included],
            },
          },
        },
      },
    });
    const p = await database.query.credentials.findFirst({
      where: eq(credentials.id, referenceId),
      columns: { pandaId: true },
    });

    expect(p?.pandaId).toBe(id);
    expect(persona.addDocument).toHaveBeenCalledWith(referenceId, {
      id_class: { value: "pp" },
      id_number: { value: "333333333" },
      id_issuing_country: { value: "TW" },
      id_document_id: { value: "doc_yc294YWhCZi7YKxPnoxCGMmCH111" },
    });
    expect(response.status).toBe(200);
  });

  it("should return 200 if adding the document to the account fails", async () => {
    const id = "panda-id";
    vi.spyOn(pax, "addCapita").mockResolvedValue({});
    vi.spyOn(panda, "createUser").mockResolvedValueOnce({ id });
    vi.spyOn(sardine, "customer").mockResolvedValueOnce({
      sessionKey: "test-session-123",
      status: "Success",
      level: "low",
    });
    vi.spyOn(persona, "addDocument").mockRejectedValueOnce(new Error("failed to add document"));
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId,
                },
              },
              included: [...personaPayload.json.data.attributes.payload.included],
            },
          },
        },
      },
    });
    const p = await database.query.credentials.findFirst({
      where: eq(credentials.id, referenceId),
      columns: { pandaId: true },
    });

    expect(p?.pandaId).toBe(id);
    expect(persona.addDocument).toHaveBeenCalledWith(referenceId, {
      id_class: { value: "pp" },
      id_number: { value: "333333333" },
      id_issuing_country: { value: "TW" },
      id_document_id: { value: "doc_yc294YWhCZi7YKxPnoxCGMmCH111" },
    });
    expect(response.status).toBe(200);
  });

  it("returns 200 if already created", async () => {
    const events = await listen(account);
    await database
      .update(credentials)
      .set({ otherPandaId: "otherPandaId", pandaId: "pandaId" })
      .where(eq(credentials.id, referenceId));
    onTestFinished(async () => {
      await database.update(credentials).set({ otherPandaId: null }).where(eq(credentials.id, referenceId));
    });
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId,
                },
              },
              included: [...personaPayload.json.data.attributes.payload.included],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory,
          otherPandaId: "otherPandaId",
          pandaId: "pandaId",
          publicKey: owner.toLowerCase(),
          salt: zeroAddress,
          source: null,
        },
      ]),
    );
    expect(panda.createUser).not.toHaveBeenCalled();
  });

  it("ignores the inquiry of a business credential", async () => {
    const businessId = "hook-persona-business";
    const setAttribute = vi.fn();
    vi.mocked(getActiveSpan).mockReturnValue({ setAttribute } as unknown as ReturnType<typeof getActiveSpan>);
    await database.insert(credentials).values([
      {
        id: businessId,
        publicKey: new Uint8Array(hexToBytes(owner)),
        account: deriveAddress(factory, { salt: business, x: padHex(owner), y: zeroHash }),
        factory,
        pandaId: null,
        salt: business,
      },
    ]);
    try {
      const response = await appClient.index.$post({
        ...personaPayload,
        json: {
          ...personaPayload.json,
          data: {
            ...personaPayload.json.data,
            attributes: {
              ...personaPayload.json.data.attributes,
              payload: {
                ...personaPayload.json.data.attributes.payload,
                data: {
                  ...personaPayload.json.data.attributes.payload.data,
                  attributes: {
                    ...personaPayload.json.data.attributes.payload.data.attributes,
                    referenceId: businessId,
                  },
                },
                included: [...personaPayload.json.data.attributes.payload.included],
              },
            },
          },
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "not personal" });
      expect(captureMessage).toHaveBeenCalledExactlyOnceWith("personal inquiry on business credential", {
        level: "warning",
        contexts: { credential: { referenceId: businessId } },
      });
      expect(setAttribute).toHaveBeenLastCalledWith(SENTRY_OP, "persona.inquiry.business");
      expect(sardine.customer).not.toHaveBeenCalled();
      expect(allow.enqueue).not.toHaveBeenCalled();
      expect(panda.createUser).not.toHaveBeenCalled();
      await expect(
        database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, businessId) }),
      ).resolves.toStrictEqual({ pandaId: null });
    } finally {
      vi.mocked(getActiveSpan).mockReset();
      await database.delete(credentials).where(eq(credentials.id, businessId));
    }
  });

  it.each([null, domain])("returns 200 if no credential with %s note", async (note) => {
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId: "missing",
                  note,
                },
              },
              included: [...personaPayload.json.data.attributes.payload.included],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "no credential" }),
      expect.anything(),
    );
    expect(panda.createUser).not.toHaveBeenCalled();
  });

  it("ignores an unknown reference from another domain", async () => {
    const response = await appClient.index.$post({
      ...personaPayload,
      json: {
        ...personaPayload.json,
        data: {
          ...personaPayload.json.data,
          attributes: {
            ...personaPayload.json.data.attributes,
            payload: {
              ...personaPayload.json.data.attributes.payload,
              data: {
                ...personaPayload.json.data.attributes.payload.data,
                attributes: {
                  ...personaPayload.json.data.attributes.payload.data.attributes,
                  referenceId: "missing",
                  note: "other.exactly.app",
                },
              },
              included: [...personaPayload.json.data.attributes.payload.included],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "other domain" });
    expect(captureException).not.toHaveBeenCalled();
    expect(panda.createUser).not.toHaveBeenCalled();
  });

  describe("handles invalid payload", () => {
    it.each([
      [
        "no inquiry session",
        () => {
          const payload = personaPayload.json.data.attributes.payload;
          return {
            ...personaPayload.json,
            data: {
              ...personaPayload.json.data,
              attributes: {
                ...personaPayload.json.data.attributes,
                payload: {
                  ...payload,
                  included: payload.included.filter((session) => session.type !== "inquiry-session"),
                },
              },
            },
          };
        },
        "Invalid length: Expected >=1 but received 0",
      ],
      [
        "no value for annual-salary or annual-salary-ranges-us-150000",
        () => withFields({ annualSalary: { value: null }, annualSalaryRangesUs150000: undefined }),
        "Either annualSalary or annualSalaryRangesUs150000 must have a value",
      ],
      [
        "no value for monthly-purchases-range or expected-monthly-volume",
        () => withFields({ monthlyPurchasesRange: undefined, expectedMonthlyVolume: { value: null } }),
        "Either monthlyPurchasesRange or expectedMonthlyVolume must have a value",
      ],
    ])("returns 200 if %s", async (_case, body, message) => {
      const response = await appClient.index.$post({ ...personaPayload, json: body() });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad persona"), {
        fingerprint: ["{{ default }}", "bad persona"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            issues: [
              expect.objectContaining({
                issues: expect.arrayContaining([expect.objectContaining({ message })]) as unknown,
              }),
            ],
          }) as unknown,
        },
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad persona" });
      expect(panda.createUser).not.toHaveBeenCalled();
    });
  });
});

describe("persona hook", () => {
  const account = deriveAddress(exaAccountFactoryAddress, {
    x: padHex(privateKeyToAddress(padHex("0x420"))),
    y: zeroHash,
  });
  beforeAll(async () => {
    await database.insert(credentials).values({
      id: "persona-ref",
      publicKey: new Uint8Array(),
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      account,
      pandaId: null,
    });
  });

  beforeEach(() => {
    vi.spyOn(panda, "createUser").mockResolvedValue({ id: "new-panda-id" });
    vi.spyOn(pax, "addCapita").mockResolvedValue({});
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_123" } });
    vi.spyOn(sardine, "customer").mockResolvedValueOnce({ sessionKey: "test", status: "Success", level: "low" });
  });

  afterEach(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await database
      .update(credentials)
      .set({ account, pandaId: null, otherPandaId: null })
      .where(eq(credentials.id, "persona-ref"));
    vi.restoreAllMocks();
  });

  it("creates panda and pax user on valid inquiry", async () => {
    const response = await appClient.index.$post({
      header: {
        "persona-signature": "t=1733865120,v1=debbacfe1b0c5f8797a1d68e8428fba435aa4ca3b5d9a328c3c96ee4d04d84df",
      },
      json: {
        ...validPayload,
        data: {
          ...validPayload.data,
          attributes: {
            ...validPayload.data.attributes,
            payload: {
              ...validPayload.data.attributes.payload,
              included: [...validPayload.data.attributes.payload.included],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory: exaAccountFactoryAddress,
          publicKey: "0x",
          salt: zeroAddress,
          source: null,
        },
      ]),
    );
    expect(panda.createUser).toHaveBeenCalledExactlyOnceWith(
      {
        accountPurpose: "business",
        annualSalary: "100000",
        expectedMonthlyVolume: "1000",
        ipAddress: "127.0.0.1",
        isTermsOfServiceAccepted: true,
        occupation: "engineer",
        personaShareToken: "inq_123",
      },
      "evt_123",
    );
    expect(pax.addCapita).toHaveBeenCalledWith({
      birthdate: "1990-01-01",
      document: "DOC123",
      firstName: "John",
      lastName: "Doe",
      email: "john@example.com",
      phone: "+1234567890",
      internalId: pax.deriveAssociateId(
        deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex("0x420"))), y: zeroHash }),
      ),
      product: "travel insurance",
    });
  });

  it.each([
    {
      name: "traces inquiry, review and hook times",
      times: {
        startedAt: "2026-12-18T18:36:43.000Z",
        completedAt: "2026-12-18T18:41:08.000Z",
        decisionedAt: "2026-12-18T18:41:10.500Z",
      },
      expected: { inquiry: 265, review: 2.5, hook: 1.5 },
    },
    {
      name: "creates panda user with malformed times",
      times: { startedAt: "yesterday", completedAt: "2026-12-18 18:41", decisionedAt: null },
      expected: { inquiry: undefined, review: undefined, hook: undefined },
    },
  ])("$name", async ({ times, expected }) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-18T18:41:12.000Z"));

    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const response = await startSpan({ name: "hook" }, () =>
      appClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: {
          data: {
            ...validPayload.data,
            attributes: {
              payload: {
                ...validPayload.data.attributes.payload,
                included: [...validPayload.data.attributes.payload.included],
                data: {
                  ...validPayload.data.attributes.payload.data,
                  attributes: { ...validPayload.data.attributes.payload.data.attributes, ...times },
                },
              },
            },
          },
        },
      }),
    );
    const data = spans.find(
      ({ attributes }) => attributes["sentry.origin"] === "auto.http.hono.internal_request",
    )?.attributes;

    expect(response.status).toBe(200);
    expect(panda.createUser).toHaveBeenCalledOnce();
    expect(data?.["exa.inquiryId"]).toBe("inq_123");
    expect({
      inquiry: data?.["persona.inquiry.seconds"],
      review: data?.["persona.review.seconds"],
      hook: data?.["persona.hook.seconds"],
    }).toStrictEqual(expected);
  });

  it("creates panda user without pax config", async () => {
    const response = await postInquiry(
      testClient(
        createPersonaHook({
          allow,
          credit,
          database,
          panda,
          persona,
          personaWebhookSecret: "persona",
          redis,
          sardine: createSardine(sardineConfig.key, sardineConfig.url),
          segment: createSegment("segment"),
        }).app,
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ id: "new-panda-id" });
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory: exaAccountFactoryAddress,
          publicKey: "0x",
          salt: zeroAddress,
          source: null,
        },
      ]),
    );
    expect(panda.createUser).toHaveBeenCalledExactlyOnceWith(
      {
        accountPurpose: "business",
        annualSalary: "100000",
        expectedMonthlyVolume: "1000",
        ipAddress: "127.0.0.1",
        isTermsOfServiceAccepted: true,
        occupation: "engineer",
        personaShareToken: "inq_123",
      },
      "evt_123",
    );
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, "persona-ref") }),
    ).resolves.toStrictEqual({ pandaId: "new-panda-id" });
    expect(pax.addCapita).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { isBase: false, own: "panda_id", other: "bamboo_id" },
    { isBase: true, own: "bamboo_id", other: "panda_id" },
  ])("keeps the panda id in $own when base is $isBase", async ({ isBase, own, other }) => {
    mocks.isBase.mockReturnValue(isBase);
    vi.resetModules();
    const { default: tenantDatabase } = await import("../../database");
    const { default: createTenantHook } = await import("../../hooks/persona");
    const client = testClient(
      createTenantHook({
        allow,
        credit,
        database: tenantDatabase,
        panda,
        persona,
        personaWebhookSecret: "persona",
        redis,
        sardine: createSardine(sardineConfig.key, sardineConfig.url),
        segment: createSegment("segment"),
      }).app,
    );
    await database.execute(sql`update credentials set ${sql.identifier(other)} = 'other' where id = 'persona-ref'`);

    const created = await postInquiry(client);
    const repeated = await postInquiry(client);
    const stored = await database.execute(sql`select panda_id, bamboo_id from credentials where id = 'persona-ref'`);
    await tenantDatabase.$client.end();

    expect(created.status).toBe(200);
    await expect(repeated.json()).resolves.toStrictEqual({ code: "already created" });
    expect(panda.createUser).toHaveBeenCalledOnce();
    expect(stored.rows).toStrictEqual([{ [own]: "new-panda-id", [other]: "other" }]);
  });

  it("does not allow very high risk accounts", async () => {
    const events = await listen(account);
    vi.mocked(sardine.customer).mockReset().mockResolvedValueOnce({
      sessionKey: "test",
      status: "Success",
      level: "very_high",
    });

    const response = await appClient.index.$post({
      header: {
        "persona-signature": "t=1733865120,v1=debbacfe1b0c5f8797a1d68e8428fba435aa4ca3b5d9a328c3c96ee4d04d84df",
      },
      json: {
        ...validPayload,
        data: {
          ...validPayload.data,
          attributes: {
            ...validPayload.data.attributes,
            payload: {
              ...validPayload.data.attributes.payload,
              included: [...validPayload.data.attributes.payload.included],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "very high risk" });
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(panda.createUser).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
  });

  it("skips allow for invalid credential accounts", async () => {
    await database.update(credentials).set({ account: "invalid" }).where(eq(credentials.id, "persona-ref"));

    const response = await postInquiry();

    expect(response.status).toBe(200);
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(panda.createUser).toHaveBeenCalledOnce();
  });

  it("fails before panda creation when allow cannot be queued", async () => {
    const error = new Error("redis unavailable");
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    allow.enqueue.mockRejectedValueOnce(error);

    const response = await postInquiry();

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(error);
    expect(allow.enqueue).toHaveBeenCalledTimes(chains.size);
    expect(panda.createUser).not.toHaveBeenCalled();
  });

  it.each([
    ["manteca", mantecaPayload],
    ["pay", payPayload],
  ] as const)("handles %s template and adds document", async (_, payload) => {
    vi.spyOn(persona, "addDocument").mockResolvedValueOnce({ data: { id: "doc_manteca" } });
    vi.spyOn(panda, "createUser").mockResolvedValue({ id: "should-not-be-called" });

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: payload,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.addDocument).toHaveBeenCalledWith("manteca-ref", {
      id_class: { value: "dl" },
      id_number: { value: "ID12345" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_gov_123" },
    });
    expect(panda.createUser).not.toHaveBeenCalled();
  });

  it.each(["approved", "completed", "declined"] as const)(
    "publishes a kyc event when a manteca extra fields inquiry is %s",
    async (status) => {
      const events = await listen(account);
      const payload = ignoredPayload("itmpl_gjYZshv7bc1DK8DNL8YYTQ1muejo");
      const response = await appClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: {
          data: {
            ...payload.data,
            attributes: {
              payload: {
                data: { ...payload.data.attributes.payload.data, attributes: { status, referenceId: "persona-ref" } },
              },
            },
          },
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(panda.createUser).not.toHaveBeenCalled();
      expect(persona.addDocument).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
      expect(segment.track).not.toHaveBeenCalled();
    },
  );

  it.each([
    [BUSINESS_TEMPLATE, "kyb", "created"],
    [BUSINESS_TEMPLATE, "kyb", "approved"],
    [PANDA_BUSINESS_CHECKBOX_TEMPLATE, "terms", "pending"],
    [PANDA_BUSINESS_CHECKBOX_TEMPLATE, "terms", "approved"],
  ] as const)("publishes a kyc event and tracks the %s inquiry as %s when %s", async (template, flow, status) => {
    mocks.isBase.mockReturnValue(true);
    const events = await listen(account);
    const payload = ignoredPayload(template);
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...payload.data,
          attributes: {
            payload: {
              data: { ...payload.data.attributes.payload.data, attributes: { status, referenceId: "persona-ref" } },
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
    expect(pax.addCapita).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "VerificationUpdated",
      messageId: v5(`https://exact.ly/persona-inquiry/inq_ignored_123/${status}`, v5.URL),
      properties: { flow, source: null, status, tenant: "personal" },
    });
  });

  it.each([
    [BUSINESS_TEMPLATE, "kyb"],
    [PANDA_BUSINESS_CHECKBOX_TEMPLATE, "terms"],
  ] as const)("publishes a kyc event and tracks the %s inquiry outside base", async (template, flow) => {
    mocks.isBase.mockReturnValue(false);
    const events = await listen(account);
    const payload = ignoredPayload(template);
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: {
        data: {
          ...payload.data,
          attributes: {
            payload: {
              data: {
                ...payload.data.attributes.payload.data,
                attributes: { status: "approved", referenceId: "persona-ref" },
              },
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
    expect(pax.addCapita).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "VerificationUpdated",
      messageId: v5(`https://exact.ly/persona-inquiry/${payload.data.attributes.payload.data.id}/approved`, v5.URL),
      properties: { flow, source: null, status: "approved", tenant: "personal" },
    });
  });
});

describe("ignored template", () => {
  beforeEach(() => {
    vi.spyOn(panda, "createUser");
    vi.spyOn(persona, "addDocument");
  });

  afterEach(() => vi.restoreAllMocks());

  it("returns ok for address template", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: ignoredPayload("itmpl_FTHNSXqJjoMvUTBc85QECGHogrZx"),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
  });

  it("returns ok for cryptomate template", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: ignoredPayload("itmpl_8uim4FvD5P3kFpKHX37CW817"),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
  });

  it("returns ok for business template", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: ignoredPayload(BUSINESS_TEMPLATE),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
  });
});

const cardLimitUpdateResponse = { data: { id: "acct_case" } };
const cardUpdateResponse = {
  id: "case-card",
  userId: "pandaId",
  type: "virtual",
  status: "active",
  limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
  last4: "1234",
  expirationMonth: "9",
  expirationYear: "2029",
} as const;

describe("card limit case", () => {
  const referenceId = "case-persona-ref";
  const owner = privateKeyToAddress(padHex("0x456"));
  const factory = exaAccountFactoryAddress;
  const account = deriveAddress(factory, { x: padHex(owner), y: zeroHash });

  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: referenceId,
        publicKey: new Uint8Array(hexToBytes(owner)),
        account,
        factory,
        pandaId: null,
        salt: zeroAddress,
      },
    ]);
  });

  beforeEach(() => {
    vi.spyOn(persona, "getCardLimitCases").mockResolvedValue([cardLimitCase()]);
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await database.delete(cards).where(eq(cards.credentialId, referenceId));
    await database
      .update(credentials)
      .set({ otherPandaId: null, pandaId: null })
      .where(eq(credentials.id, referenceId));
  });

  afterAll(async () => {
    await database.delete(credentials).where(eq(credentials.id, referenceId));
  });

  it("updates card with dynamic limit when approved", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.getCardLimitCases).toHaveBeenCalledExactlyOnceWith(referenceId);
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates frozen card limit on panda", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234", status: "FROZEN" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { isBase: false, own: "OP", other: "BASE" },
    { isBase: true, own: "BASE", other: "OP" },
  ] as const)("updates the card limit of $own tenant", async ({ isBase, own, other }) => {
    mocks.isBase.mockReturnValue(isBase);
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database.insert(cards).values([
      { id: "case-card-other", credentialId: referenceId, tenant: other, lastFour: "4321" },
      { id: "case-card", credentialId: referenceId, tenant: own, lastFour: "1234" },
    ]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates the card limit of a base program card on the op stack", async () => {
    await database.update(credentials).set({ otherPandaId: "basePandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card-base", credentialId: referenceId, tenant: "BASE", lastFour: "4321" }]);
    vi.spyOn(panda, "tenants").mockReturnValue(["OP", "BASE"]);
    const program = vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card-base",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates the card limit of every program card", async () => {
    await database
      .update(credentials)
      .set({ otherPandaId: "basePandaId", pandaId: "pandaId" })
      .where(eq(credentials.id, referenceId));
    await database.insert(cards).values([
      { id: "case-card-op", credentialId: referenceId, tenant: "OP", lastFour: "1234" },
      { id: "case-card-base", credentialId: referenceId, tenant: "BASE", lastFour: "4321" },
    ]);
    vi.spyOn(panda, "tenants").mockReturnValue(["OP", "BASE"]);
    const program = vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValue(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(program.mock.calls).toStrictEqual([["OP"], ["BASE"]]);
    expect(panda.updateCard).toHaveBeenCalledTimes(2);
    expect(panda.updateCard).toHaveBeenCalledWith({
      id: "case-card-op",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(panda.updateCard).toHaveBeenCalledWith({
      id: "case-card-base",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not update the card limit of another tenant without its panda id", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card-other", credentialId: referenceId, tenant: "BASE", lastFour: "4321" }]);
    vi.spyOn(panda, "tenants").mockReturnValue(["OP", "BASE"]);
    const program = vi.spyOn(panda, "program");
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(program).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates the limit of a virtual and a physical card", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database.insert(cards).values([
      { id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" },
      {
        id: "case-card-physical",
        credentialId: referenceId,
        tenant: "OP",
        lastFour: "5678",
        status: "FROZEN",
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      },
    ]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValue(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).toHaveBeenCalledTimes(2);
    expect(panda.updateCard).toHaveBeenCalledWith({
      id: "case-card",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(panda.updateCard).toHaveBeenCalledWith({
      id: "case-card-physical",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures and skips limit updates when credential has multiple cards", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database.insert(cards).values([
      { id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" },
      { id: "case-card-frozen", credentialId: referenceId, tenant: "OP", lastFour: "5678", status: "FROZEN" },
    ]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "multiple cards" });
    expect(persona.updateCardLimit).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "multiple cards" }), {
      level: "error",
      contexts: { credential: { referenceId } },
    });
  });

  it("updates persona account when credential has no pandaId", async () => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("updates persona account when no active card exists", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 500 and captures drift context when updateCard fails after updateCardLimit succeeds", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockRejectedValueOnce(new Error("panda api error"));
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(500);
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card",
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "panda api error" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          cardLimitDrift: { referenceId, limitUsd: 20_000, pandaId: "pandaId", cardId: "case-card" },
        },
      }),
    );
  });

  it("returns 500 when updateCardLimit fails before updateCard", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockRejectedValueOnce(new Error("persona api error"));
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(500);
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "persona api error" }),
      {
        level: "error",
        contexts: {
          cardLimitDrift: { referenceId, limitUsd: 20_000, pandaId: "pandaId", cardId: "case-card" },
        },
      },
    );
  });

  it("returns ok without updating card when declined", async () => {
    const response = await postCase(casePayload({ status: "Declined", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.getCardLimitCases).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns no limit when card-limit-usd field is missing", async () => {
    const response = await postCase(casePayload({ status: "Approved" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no limit" });
    expect(persona.getCardLimitCases).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns no limit when card-limit-usd value is null", async () => {
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: null }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no limit" });
    expect(persona.getCardLimitCases).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([null, domain])("captures exception when no credential found with %s note", async (note) => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": "nonexistent", note } },
    });
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    expect(persona.updateCardLimit).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "no credential" }),
      expect.objectContaining({ level: "error", contexts: { credential: { referenceId: "nonexistent" } } }),
    );
    expect(panda.updateCard).not.toHaveBeenCalled();
  });

  it("ignores an unknown reference from another domain", async () => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": "nonexistent", note: "other.exactly.app" } },
    });
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "other domain" });
    expect(persona.updateCardLimit).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
  });

  it("skips panda when pandaId set but no active card exists", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("falls through to bad persona for unknown case template", async () => {
    const payload = casePayload({ status: "Approved", cardLimitUsd: 20_000 });
    payload.data.attributes.payload.data.relationships.caseTemplate.data.id = "ctmpl_unknown"; // cspell:ignore ctmpl
    const response = await postCase(payload);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bad persona" }),
      expect.anything(),
    );
    expect(panda.updateCard).not.toHaveBeenCalled();
  });

  it("returns no inquiry when inquiries array is empty", async () => {
    const payload = casePayload({ status: "Approved", cardLimitUsd: 20_000 });
    payload.data.attributes.payload.data.relationships.inquiries.data = [];
    const response = await postCase(payload);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no inquiry" });
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects fractional card-limit-usd values as bad persona", async () => {
    const payload = casePayload({ status: "Approved", cardLimitUsd: 1234 });
    payload.data.attributes.payload.data.attributes.fields.cardLimitUsd = {
      type: "integer" as const,
      value: 1234.56,
    };
    const response = await postCase(payload);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bad persona" }),
      expect.anything(),
    );
    expect(panda.updateCard).not.toHaveBeenCalled();
  });

  it("returns 500 when getInquiryById fails", async () => {
    vi.spyOn(persona, "getInquiryById").mockRejectedValueOnce(new Error("persona api error"));
    const updateCardLimit = vi.spyOn(persona, "updateCardLimit");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(500);
    expect(updateCardLimit).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
  });

  it.each([
    ["the current limit of the case", [cardLimitCase({ limitUsd: 1000 })], 1000],
    [
      "the limit of a later approved case",
      [
        cardLimitCase({ id: "case_later", limitUsd: 1000, resolvedAt: "2026-12-03T00:00:00.000Z" }),
        cardLimitCase({ resolvedAt: "2026-12-02T00:00:00.000Z" }),
      ],
      1000,
    ],
    [
      "the limit of the case approved last, not created last",
      [
        cardLimitCase({ id: "case_later", limitUsd: 1000, createdAt: "2026-12-02T00:00:00.000Z" }),
        cardLimitCase({ resolvedAt: "2026-12-04T00:00:00.000Z" }),
      ],
      20_000,
    ],
    [
      "the creation time of a case without resolution time",
      [
        cardLimitCase(),
        cardLimitCase({ id: "case_later", limitUsd: 1000, createdAt: "2026-12-04T00:00:00.000Z", resolvedAt: null }),
      ],
      1000,
    ],
    [
      "its own limit when later cases are not approved or have no limit",
      [
        cardLimitCase({
          id: "case_open",
          limitUsd: 1000,
          status: "Open",
          createdAt: "2026-12-05T00:00:00.000Z",
          resolvedAt: null,
        }),
        cardLimitCase({ id: "case_empty", limitUsd: null, resolvedAt: "2026-12-04T00:00:00.000Z" }),
        cardLimitCase({
          id: "case_missing",
          fields: { "card-limit-usd": null },
          resolvedAt: "2026-12-04T00:00:00.000Z",
        }),
        cardLimitCase(),
      ],
      20_000,
    ],
  ])("applies %s", async (_, cases, limitUsd) => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card", credentialId: referenceId, tenant: "OP", lastFour: "1234" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "getCardLimitCases").mockResolvedValueOnce(cases);
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce(cardUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, limitUsd);
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "case-card",
      limit: { amount: limitUsd * 100, frequency: "per7DayPeriod" },
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["with a limit", cardLimitCase({ status: "Open" })],
    ["without a valid limit", cardLimitCase({ status: "Declined", fields: { "card-limit-usd": null } })],
  ])("skips a case that is no longer approved %s", async (_, current) => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "getCardLimitCases").mockResolvedValueOnce([current, cardLimitCase({ id: "case_earlier" })]);
    const updateCardLimit = vi.spyOn(persona, "updateCardLimit");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(updateCardLimit).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith("card limit case no longer approved", {
      level: "warning",
      contexts: { cardLimitCase: { caseId: "case_abc123" } },
    });
  });

  it("returns no limit when no approved case has a limit", async () => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "getCardLimitCases").mockResolvedValueOnce([cardLimitCase({ limitUsd: null })]);
    const updateCardLimit = vi.spyOn(persona, "updateCardLimit");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no limit" });
    expect(updateCardLimit).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith("approved card limit case without limit", {
      level: "warning",
      contexts: { cardLimitCase: { caseId: "case_abc123" } },
    });
  });

  it("returns 500 when the case list fails", async () => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "getCardLimitCases").mockRejectedValueOnce(new Error("persona api error"));
    const updateCardLimit = vi.spyOn(persona, "updateCardLimit");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(500);
    expect(updateCardLimit).not.toHaveBeenCalled();
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the event limit when the case is not listed",
      [cardLimitCase({ id: "case_other", limitUsd: 1000 })],
      20_000,
      "card limit case not listed",
    ],
    [
      "the event limit when the case has no valid limit",
      [
        cardLimitCase({ fields: { "card-limit-usd": null } }),
        cardLimitCase({ id: "case_earlier", limitUsd: 1000, resolvedAt: "2026-12-01T00:00:00.000Z" }),
      ],
      20_000,
      "invalid card limit",
    ],
    [
      "a later limit when the case has no valid limit",
      [
        cardLimitCase({ fields: { "card-limit-usd": null } }),
        cardLimitCase({ id: "case_later", limitUsd: 1000, resolvedAt: "2026-12-04T00:00:00.000Z" }),
      ],
      1000,
      "invalid card limit",
    ],
  ])("reports and applies %s", async (_, cases, limitUsd, message) => {
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "getCardLimitCases").mockResolvedValueOnce(cases);
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, limitUsd);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }), {
      level: "error",
      contexts: { cardLimitCase: { caseId: "case_abc123" } },
    });
    expect(captureMessage).not.toHaveBeenCalled();
  });
});

describe("business representative", () => {
  const referenceId = "hook-representative";
  const owner = privateKeyToAddress(padHex("0x789"));
  const factory = exaAccountFactoryAddress;
  const salt = business;
  const account = deriveAddress(factory, { salt, x: padHex(owner), y: zeroHash });
  const card = { ...cardUpdateResponse, id: "business-card", userId: "authorized-user", last4: "4321" };
  const address = { line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", countryCode: "US" };
  const user = {
    id: "authorized-user",
    firstName: "authorized",
    lastName: "user",
    email: "authorized@example.com",
    isActive: true,
    applicationStatus: "approved" as const,
  };

  beforeAll(async () => {
    await database
      .insert(credentials)
      .values([
        { id: referenceId, publicKey: new Uint8Array(hexToBytes(owner)), account, factory, pandaId: null, salt },
      ]);
  });

  beforeEach(() => {
    mocks.isBase.mockReturnValue(true);
    vi.spyOn(panda, "createCard");
    vi.spyOn(panda, "createCompanyUser");
    vi.spyOn(panda, "getCards").mockResolvedValue([]);
    vi.spyOn(panda, "getCompany").mockResolvedValue({ address });
    vi.spyOn(panda, "getCompanyApplication");
    vi.spyOn(panda, "getCompanyUsers");
    vi.spyOn(panda, "updateCompanyUser").mockImplementation((id) => Promise.resolve({ ...user, id, address }));
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await database.delete(cards).where(eq(cards.credentialId, referenceId));
    await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, referenceId));
  });

  afterAll(async () => {
    await database.delete(credentials).where(eq(credentials.id, referenceId));
  });

  it("creates the card for the authorized user", async () => {
    const events = await listen(account);
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers)
      .mockResolvedValueOnce([
        { id: "other-user", email: "other@example.com", walletAddress: zeroAddress },
        { id: "business-user", email: "owner@example.com", walletAddress: account.toLowerCase() },
      ])
      .mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockImplementationOnce(async () => {
      await flush();
      expect(events).not.toHaveBeenCalled();
      return card;
    });

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(panda.getCompanyApplication).toHaveBeenCalledExactlyOnceWith(referenceId);
    expect(panda.getCompanyUsers).toHaveBeenCalledTimes(2);
    expect(panda.getCompanyUsers).toHaveBeenNthCalledWith(1, "company-id");
    expect(panda.getCompanyUsers).toHaveBeenNthCalledWith(2, "company-id", { email: "authorized@example.com" });
    expect(panda.getCompany).toHaveBeenCalledExactlyOnceWith("company-id");
    expect(panda.createCompanyUser).toHaveBeenCalledExactlyOnceWith(
      "company-id",
      { address, email: "authorized@example.com", firstName: "authorized", lastName: "user" },
      "evt_representative_123",
    );
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, 200_000, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory,
          pandaId: "business-user",
          publicKey: owner.toLowerCase(),
          salt,
          source: null,
        },
      ]),
    );
    expect(credit.enqueue.mock.calls).toStrictEqual([[account]]);
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "VerificationUpdated",
      messageId: v5("https://exact.ly/persona-inquiry/inq_representative_123/approved", v5.URL),
      properties: { flow: "representative", source: null, status: "approved", tenant: "business" },
    });
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: "business-user" });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, lastFour: true, productId: true, status: true, tenant: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([
      { id: "business-card", lastFour: "4321", productId: CLASSIC_PRODUCT_ID, status: "ACTIVE", tenant: "BASE" },
    ]);
  });

  it("captures a failed credit enqueue after issuing the card", async () => {
    const error = new Error("credit unavailable");
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);
    credit.enqueue.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(credit.enqueue.mock.calls).toStrictEqual([[account]]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "credit", job: "credit" },
      extra: { account },
    });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([{ id: "business-card", status: "ACTIVE" }]);
  });

  it.each([
    { base: true, ids: { otherPandaId: "other-user", pandaId: "business-user" } },
    { base: false, ids: { otherPandaId: "business-user", pandaId: "other-user" } },
  ])("keeps the other program id in the allow jobs (base $base)", async ({ base, ids }) => {
    mocks.isBase.mockReturnValue(base);
    if (!base) vi.spyOn(panda, "program").mockReturnValue(panda);
    await database
      .update(credentials)
      .set(base ? { otherPandaId: "other-user" } : { pandaId: "other-user" })
      .where(eq(credentials.id, referenceId));
    onTestFinished(async () => {
      await database.update(credentials).set({ otherPandaId: null }).where(eq(credentials.id, referenceId));
    });
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers)
      .mockResolvedValueOnce([{ id: "business-user", email: "owner@example.com", walletAddress: account }])
      .mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory,
          ...ids,
          publicKey: owner.toLowerCase(),
          salt,
          source: null,
        },
      ]),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("adopts the active card of the authorized user", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([user]);
    vi.mocked(panda.getCards).mockResolvedValueOnce([{ ...card, status: "active" }]);
    const updateCard = vi.spyOn(panda, "updateCard").mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(updateCard).toHaveBeenCalledExactlyOnceWith({
      id: "business-card",
      limit: { amount: 200_000, frequency: "per7DayPeriod" },
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "orphan card adopted" }),
      {
        level: "warning",
        fingerprint: ["orphan-card-adopted"],
        extra: { credentialId: referenceId, pandaId: "authorized-user", cardId: "business-card" },
      },
    );
    await expect(
      database.query.cards.findMany({
        columns: { id: true, lastFour: true, productId: true, status: true, tenant: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([
      { id: "business-card", lastFour: "4321", productId: CLASSIC_PRODUCT_ID, status: "ACTIVE", tenant: "BASE" },
    ]);
  });

  it("creates the card with the default limit when the weekly card limit is null", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: null }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findMany({ columns: { id: true }, where: eq(cards.credentialId, referenceId) }),
    ).resolves.toStrictEqual([{ id: "business-card" }]);
  });

  it("transliterates the card name with the company user country", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([
      { id: "authorized-user", email: "authorized@example.com", address: { countryCode: "EG" } },
    ]);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", name: "محمد", lastName: "المصري" }), // cspell:ignore محمد المصري
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCompany).not.toHaveBeenCalled();
    expect(panda.updateCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      [
        "authorized-user",
        CLASSIC_PRODUCT_ID,
        undefined,
        "evt_representative_123",
        undefined,
        "Mohamed El-Masry", // cspell:ignore Masry
        undefined,
      ],
    ]);
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findMany({ columns: { id: true }, where: eq(cards.credentialId, referenceId) }),
    ).resolves.toStrictEqual([{ id: "business-card" }]);
  });

  it("transliterates the card name with the company country for a new user", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({
      id: "company-id",
      applicationStatus: "approved",
      address: { countryCode: "EG" },
    });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", name: "محمد", lastName: "المصري" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(vi.mocked(panda.createCompanyUser).mock.calls).toStrictEqual([
      [
        "company-id",
        { address, email: "authorized@example.com", firstName: "محمد", lastName: "المصري" },
        "evt_representative_123",
      ],
    ]);
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      [
        "authorized-user",
        CLASSIC_PRODUCT_ID,
        undefined,
        "evt_representative_123",
        undefined,
        "Mohamed El-Masry",
        undefined,
      ],
    ]);
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findMany({ columns: { id: true }, where: eq(cards.credentialId, referenceId) }),
    ).resolves.toStrictEqual([{ id: "business-card" }]);
  });

  it("rounds the weekly card limit to cents", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 1.15 }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, 115, "evt_representative_123", undefined, undefined, undefined],
    ]);
  });

  it("rejects a non-positive weekly card limit", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 0 }),
    });

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bad persona" }),
      expect.anything(),
    );
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("rejects an invalid authorized user email", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ email: "not an email", referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad persona" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad persona"), {
      fingerprint: ["{{ default }}", "bad persona"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          issues: [
            expect.objectContaining({
              issues: expect.arrayContaining([
                expect.objectContaining({
                  message: 'Invalid email: Received "not an email"',
                  path: expect.arrayContaining([expect.objectContaining({ key: "authUserEmail" })]) as unknown,
                }),
              ]) as unknown,
            }),
          ],
        }) as unknown,
      },
    });
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it.each([
    ["name", { name: "   " }, "authUserName"],
    ["last name", { lastName: "   " }, "authUserLastName"],
  ])("rejects a blank authorized user %s", async (_, override, field) => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ ...override, referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad persona" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad persona"), {
      fingerprint: ["{{ default }}", "bad persona"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          issues: [
            expect.objectContaining({
              issues: expect.arrayContaining([
                expect.objectContaining({
                  message: "Invalid length: Expected !0 but received 0",
                  path: expect.arrayContaining([expect.objectContaining({ key: field })]) as unknown,
                }),
              ]) as unknown,
            }),
          ],
        }) as unknown,
      },
    });
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("ignores the representative inquiry of a personal credential", async () => {
    const personalId = "hook-representative-personal";
    await database.insert(credentials).values([
      {
        id: personalId,
        publicKey: new Uint8Array(hexToBytes(owner)),
        account: deriveAddress(factory, { salt: zeroAddress, x: padHex(owner), y: zeroHash }),
        factory,
        pandaId: null,
        salt: zeroAddress,
      },
    ]);
    try {
      const response = await appClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: representativePayload({ referenceId: personalId, status: "approved", weeklyCardLimit: 2000 }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "not business" });
      expect(captureMessage).toHaveBeenCalledExactlyOnceWith("representative inquiry on personal credential", {
        level: "warning",
        contexts: { credential: { referenceId: personalId } },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(panda.getCompanyApplication).not.toHaveBeenCalled();
      expect(panda.createCard).not.toHaveBeenCalled();
      expect(allow.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      await expect(database.query.cards.findMany({ where: eq(cards.credentialId, personalId) })).resolves.toStrictEqual(
        [],
      );
    } finally {
      await database.delete(credentials).where(eq(credentials.id, personalId));
    }
  });

  describe("outside base", () => {
    const queued = createAllow(bullmq);
    const queuedClient = testClient(
      createPersonaHook({
        allow: queued,
        credit,
        database,
        panda,
        pax: createPax(paxConfig),
        persona,
        redis,
        personaWebhookSecret: "persona",
        sardine: createSardine(sardineConfig.key, sardineConfig.url),
        segment: createSegment("segment"),
      }).app,
    );

    afterAll(() => queued.close());

    it("creates the base program card and publishes the allow jobs", async () => {
      mocks.isBase.mockReturnValue(false);
      const program = vi.spyOn(panda, "program").mockReturnValue(panda);
      vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
      vi.mocked(panda.getCompanyUsers)
        .mockResolvedValueOnce([{ id: "business-user", email: "owner@example.com", walletAddress: account }])
        .mockResolvedValueOnce([]);
      vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
      vi.mocked(panda.createCard).mockResolvedValueOnce(card);
      const add = vi.spyOn(Queue.prototype, "add");
      onTestFinished(() => add.mockRestore());

      const response = await queuedClient.index.$post({
        header: { "persona-signature": "t=1,v1=sha256" },
        json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
      expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
      expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
        ["authorized-user", CLASSIC_PRODUCT_ID, 200_000, "evt_representative_123", undefined, undefined, undefined],
      ]);
      await expect(
        database.query.credentials.findFirst({
          columns: { otherPandaId: true, pandaId: true },
          where: eq(credentials.id, referenceId),
        }),
      ).resolves.toStrictEqual({ otherPandaId: "business-user", pandaId: null });
      await expect(
        database.query.cards.findMany({
          columns: { id: true, tenant: true },
          where: eq(cards.credentialId, referenceId),
        }),
      ).resolves.toStrictEqual([{ id: "business-card", tenant: "BASE" }]);
      await expect(
        Promise.all(add.mock.results.map(({ value }) => value as Promise<Job<Allow>>)).then((jobs) =>
          jobs
            .filter(({ data, name }) => name === allowName && data.account === account)
            .map(({ data, id, name }) => ({ data, id, name })),
        ),
      ).resolves.toEqual(
        [...chains.keys()].map((chainId) => ({
          data: {
            account,
            chainId,
            factory,
            otherPandaId: "business-user",
            publicKey: owner.toLowerCase(),
            salt,
            source: null,
            sentryBaggage: expect.any(String) as string,
            sentryTrace: expect.any(String) as string,
          },
          id: `${chainId}-${account}`,
          name: allowName,
        })),
      );
    });
  });

  it("only publishes kyc for a representative inquiry that is not approved", async () => {
    const events = await listen(account);
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "completed" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.getCompanyUsers).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "VerificationUpdated",
      messageId: v5("https://exact.ly/persona-inquiry/inq_representative_123/completed", v5.URL),
      properties: { flow: "representative", source: null, status: "completed", tenant: "business" },
    });
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it.each([null, domain])("captures an unknown reference with %s note", async (note) => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ note, referenceId: "unknown-representative", status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "no credential" }), {
      level: "error",
      contexts: { credential: { referenceId: "unknown-representative" } },
    });
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.getCompanyUsers).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("ignores an unknown reference from another domain", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({
        note: "other.exactly.app",
        referenceId: "unknown-representative",
        status: "approved",
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "other domain" });
    expect(captureException).not.toHaveBeenCalled();
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("ignores an unknown reference from another domain without a base program", async () => {
    mocks.isBase.mockReturnValue(false);
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({
        note: "other.exactly.app",
        referenceId: "unknown-representative",
        status: "approved",
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "other domain" });
    expect(captureException).not.toHaveBeenCalled();
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
  });

  it("returns already created when an active card exists", async () => {
    await database
      .insert(cards)
      .values([{ id: "business-card", credentialId: referenceId, tenant: "BASE", lastFour: "4321" }]);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "already created" });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.getCompanyUsers).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: null });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([{ id: "business-card", status: "ACTIVE" }]);
  });

  it("reuses a stored panda user", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockResolvedValueOnce(card);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCompanyApplication).toHaveBeenCalledExactlyOnceWith(referenceId);
    expect(panda.getCompanyUsers).toHaveBeenCalledExactlyOnceWith("company-id", { email: "authorized@example.com" });
    expect(panda.createCompanyUser).toHaveBeenCalledExactlyOnceWith(
      "company-id",
      { address, email: "authorized@example.com", firstName: "authorized", lastName: "user" },
      "evt_representative_123",
    );
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(allow.enqueue).toHaveBeenCalledTimes(chains.size);
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: "business-user" });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, lastFour: true, productId: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([{ id: "business-card", lastFour: "4321", productId: CLASSIC_PRODUCT_ID }]);
  });

  it("returns card limit reached when panda rejects with the max cards error", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        400,
        '{"message":"User has reached the maximum number of cards allowed: 1","error":"BadRequestError","statusCode":400}',
      ),
    );

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "card limit reached" });
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["card-limit-reached"],
      extra: { referenceId, pandaId: "business-user" },
    });
    expect(credit.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("fails when card creation fails with an unrelated error", async () => {
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockResolvedValueOnce(user);
    vi.mocked(panda.createCard).mockRejectedValueOnce(
      new ServiceError("Panda", 400, '{"message":"Invalid request","error":"BadRequestError","statusCode":400}'),
    );

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(500);
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("authorized-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(errorConsole).toHaveBeenCalledWith(expect.any(ServiceError));
    expect(captureException).not.toHaveBeenCalled();
    expect(credit.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it.each([
    ["missing", undefined],
    ["pending", { id: "company-id", applicationStatus: "pending" as const }],
  ])("returns not approved when the company application is %s", async (_, application) => {
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce(application);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
    expect(panda.getCompanyApplication).toHaveBeenCalledExactlyOnceWith(referenceId);
    expect(panda.getCompanyUsers).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: null });
  });

  it("fails when the company user is not found", async () => {
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([{ id: "other-user", email: "other@example.com" }]);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(expect.objectContaining({ message: "company user not found" }));
    expect(panda.getCompanyUsers).toHaveBeenCalledExactlyOnceWith("company-id");
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: null });
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("fails when the authorized user creation fails", async () => {
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.createCompanyUser).mockRejectedValueOnce(
      new ServiceError("Panda", 400, '{"message":"Invalid request","error":"BadRequestError","statusCode":400}'),
    );

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(expect.any(ServiceError));
    expect(panda.createCompanyUser).toHaveBeenCalledExactlyOnceWith(
      "company-id",
      { address, email: "authorized@example.com", firstName: "authorized", lastName: "user" },
      "evt_representative_123",
    );
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: "business-user" });
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("fails when the company read fails", async () => {
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([]);
    vi.mocked(panda.getCompany).mockRejectedValueOnce(
      new ServiceError("Panda", 403, '{"message":"Forbidden","error":"ForbiddenError","statusCode":403}'),
    );

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved" }),
    });

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(expect.any(ServiceError));
    expect(panda.getCompany).toHaveBeenCalledExactlyOnceWith("company-id");
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.updateCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("reuses the company user with the authorized user email", async () => {
    await database.update(credentials).set({ pandaId: "business-user" }).where(eq(credentials.id, referenceId));
    vi.mocked(panda.getCompanyApplication).mockResolvedValueOnce({ id: "company-id", applicationStatus: "approved" });
    vi.mocked(panda.getCompanyUsers).mockResolvedValueOnce([
      { id: "other-user", email: "other@example.com" },
      { id: "business-user", email: "Authorized@Example.com" },
    ]);
    vi.mocked(panda.createCard).mockResolvedValueOnce({ ...card, userId: "business-user" });

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.getCompanyUsers).toHaveBeenCalledExactlyOnceWith("company-id", { email: "authorized@example.com" });
    expect(panda.getCompany).toHaveBeenCalledExactlyOnceWith("company-id");
    expect(panda.updateCompanyUser).toHaveBeenCalledExactlyOnceWith("business-user", address);
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.getCards).toHaveBeenCalledExactlyOnceWith("business-user");
    expect(vi.mocked(panda.createCard).mock.calls).toStrictEqual([
      ["business-user", CLASSIC_PRODUCT_ID, 200_000, "evt_representative_123", undefined, undefined, undefined],
    ]);
    expect(allow.enqueue).toHaveBeenCalledTimes(chains.size);
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findMany({
        columns: { id: true, lastFour: true, productId: true, status: true },
        where: eq(cards.credentialId, referenceId),
      }),
    ).resolves.toStrictEqual([
      { id: "business-card", lastFour: "4321", productId: CLASSIC_PRODUCT_ID, status: "ACTIVE" },
    ]);
  });
});

describe("ignored card limit inquiry template", () => {
  beforeEach(() => {
    vi.spyOn(panda, "createUser");
    vi.spyOn(persona, "addDocument");
  });

  afterEach(() => vi.restoreAllMocks());

  it("returns ok for card limit inquiry template", async () => {
    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: ignoredPayload(CARD_LIMIT_TEMPLATE),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(panda.createUser).not.toHaveBeenCalled();
    expect(persona.addDocument).not.toHaveBeenCalled();
  });
});

function cardLimitCase({
  id = "case_abc123",
  status = "Approved",
  createdAt = "2026-12-01T00:00:00.000Z",
  resolvedAt = "2026-12-02T00:00:00.000Z",
  limitUsd = 20_000,
  fields = { "card-limit-usd": { value: limitUsd } },
}: {
  createdAt?: string;
  fields?: { "card-limit-usd"?: null | { value: null | number } };
  id?: string;
  limitUsd?: null | number;
  resolvedAt?: null | string;
  status?: "Approved" | "Declined" | "Open" | "Pending";
} = {}) {
  return {
    id,
    attributes: {
      status,
      "created-at": createdAt,
      "resolved-at": resolvedAt,
      fields,
    },
  };
}
function casePayload({
  status,
  cardLimitUsd,
}: {
  cardLimitUsd?: null | number;
  status: "Approved" | "Declined" | "Open" | "Pending";
}) {
  return {
    data: {
      id: "evt_case_123",
      attributes: {
        payload: {
          data: {
            type: "case" as const,
            id: "case_abc123",
            attributes: {
              status,
              fields:
                cardLimitUsd === undefined ? {} : { cardLimitUsd: { type: "integer" as const, value: cardLimitUsd } },
            },
            relationships: {
              caseTemplate: { data: { id: CARD_LIMIT_CASE_TEMPLATE } },
              inquiries: { data: [{ type: "inquiry" as const, id: "inq_case_inquiry_123" }] },
            },
          },
        },
      },
    },
  };
}
function postCase(json: ReturnType<typeof casePayload>) {
  // @ts-expect-error hono client can't discriminate nested union for case payloads
  return appClient.index.$post({ header: { "persona-signature": "t=1,v1=sha256" }, json });
}
function representativePayload({
  email = "authorized@example.com",
  lastName = "user",
  name = "authorized",
  note = null,
  referenceId,
  status,
  weeklyCardLimit,
}: {
  email?: string;
  lastName?: string;
  name?: string;
  note?: null | string;
  referenceId: string;
  status: string;
  weeklyCardLimit?: null | number;
}) {
  return {
    data: {
      id: "evt_representative_123",
      attributes: {
        payload: {
          data: {
            id: "inq_representative_123",
            attributes: {
              status,
              referenceId,
              note,
              fields: {
                authUserEmail: { type: "string", value: email },
                authUserLastName: { type: "string", value: lastName },
                authUserName: { type: "string", value: name },
                ...(weeklyCardLimit === undefined
                  ? {}
                  : { weeklyCardLimit: { type: "number", value: weeklyCardLimit } }),
              },
            },
            relationships: { inquiryTemplate: { data: { id: BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE } } },
          },
        },
      },
    },
  } as const;
}
function ignoredPayload<T extends string>(templateId: T) {
  return {
    data: {
      id: "evt_ignored_123",
      attributes: {
        payload: {
          data: {
            id: "inq_ignored_123",
            attributes: { status: "approved", referenceId: "ignored-ref" },
            relationships: { inquiryTemplate: { data: { id: templateId } } },
          },
        },
      },
    },
  } as const;
}

const validPayload = {
  data: {
    id: "evt_123",
    attributes: {
      payload: {
        data: {
          id: "inq_123",
          attributes: {
            status: "approved",
            referenceId: "persona-ref",
            emailAddress: "john@example.com",
            phoneNumber: "+1234567890",
            birthdate: "1990-01-01",
            nameFirst: "John",
            nameMiddle: null,
            nameLast: "Doe",
            addressStreet1: "123 Main St",
            addressStreet2: null,
            addressCity: "New York",
            addressSubdivision: "NY",
            addressSubdivisionAbbr: "NY",
            addressPostalCode: "10001",
            fields: {
              accountPurpose: { value: "business" },
              annualSalary: { value: "100000" },
              expectedMonthlyVolume: { value: "1000" },
              inputSelect: { value: "engineer" },
              birthdate: { value: "1990-01-01" },
              identificationNumber: { value: "DOC123" },
              nameFirst: { value: "John" },
              nameLast: { value: "Doe" },
              emailAddress: { value: "john@example.com" },
              phoneNumber: { value: "+1234567890" },
              addressCountryCode: { value: "US" },
              identificationClass: { value: "pp" },
              currentGovernmentId: { value: { id: "doc_yc294YWhCZi7YKxPnoxCGMmCH111" } },
              selectedCountryCode: { value: "TW" },
            },
          },
          relationships: {
            inquiryTemplate: {
              data: {
                type: "inquiry-template",
                id: "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2",
              },
            },
          },
        },
        included: [
          {
            type: "inquiry-session",
            attributes: {
              createdAt: "2023-01-01T00:00:00.000Z",
              ipAddress: "127.0.0.1",
            },
          },
        ],
      },
    },
  },
} as const;

function inquirySession(createdAt: string, ipAddress: string, startedAt?: string) {
  return { type: "inquiry-session", attributes: { createdAt, startedAt, ipAddress } };
}

const personaPayload = {
  header: { "persona-signature": "t=1733865120,v1=debbacfe1b0c5f8797a1d68e8428fba435aa4ca3b5d9a328c3c96ee4d04d84df" },
  json: {
    data: {
      type: "event",
      id: "evt_nbYaPYyaDyKnPZc2ube6bbbbbbbb",
      attributes: {
        name: "inquiry.approved",
        createdAt: "2024-12-13T14:50:57.553Z",
        redactedAt: null,
        context: {
          inquiryPreviousStepName: "phone_a7cc55_confirmation",
          inquiryNextStepName: "success_397a55",
        },
        payload: {
          data: {
            type: "inquiry",
            id: "inq_xzMHQeuAt7KuxVMPNvowpYWJ6eee", // cspell:ignore inq_xzMHQeuAt7KuxVMPNvowpYWJ6eee
            attributes: {
              status: "approved",
              referenceId: "bob",
              note: null,
              behaviors: {
                requestSpoofAttempts: 0,
                userAgentSpoofAttempts: 0,
                distractionEvents: 0,
                hesitationBaseline: 0,
                hesitationCount: 0,
                hesitationTime: 0,
                shortcutCopies: 0,
                shortcutPastes: 0,
                autofillCancels: 0,
                autofillStarts: 0,
                devtoolsOpen: false,
                completionTime: 402.488_082_249,
                hesitationPercentage: null,
                behaviorThreatLevel: "low",
              },
              tags: [],
              creator: "API",
              reviewerComment: null,
              updatedAt: "2024-12-13T14:50:57.000Z",
              createdAt: "2024-12-13T14:44:11.000Z",
              startedAt: "2024-12-13T14:45:46.000Z",
              completedAt: "2024-12-13T14:50:53.000Z",
              failedAt: null,
              markedForReviewAt: null,
              decisionedAt: "2024-12-13T14:50:57.000Z",
              expiredAt: null,
              redactedAt: null,
              previousStepName: "phone_a7d81_confirmation",
              nextStepName: "success_397a93",
              nameFirst: "TTTT HHHHH",
              nameMiddle: null,
              nameLast: "LLLL",
              birthdate: "1990-11-20",
              addressStreet1: "3A., No. 7, Ayi. 5, Ln. 34, Danyrony St.", // cspell:ignore Danyrony
              addressStreet2: null,
              addressCity: "Shalon Dyst.", // cspell:ignore Shalon Dyst.
              addressSubdivision: "New Taipei City",
              addressSubdivisionAbbr: null,
              addressPostalCode: "238000",
              addressPostalCodeAbbr: "238000",
              socialSecurityNumber: null,
              identificationNumber: "333333333",
              emailAddress: "a444q444s007@gmail.com",
              phoneNumber: "+886 999 999 999",
              fields: {
                inputSelect: {
                  type: "choices",
                  value: "IT and computing",
                },
                annualSalary: {
                  type: "string",
                  value: null,
                },
                expectedMonthlyVolume: {
                  type: "string",
                  value: null,
                },
                annualSalaryRangesUs150000: {
                  type: "choices",
                  value: "US$ 30.000 - US$ 70.000",
                },
                monthlyPurchasesRange: {
                  type: "choices",
                  value: "US$ 7.000 - US$ 15.000",
                },
                accountPurpose: {
                  type: "choices",
                  value: "Everyday purchases",
                },
                cryptoWalletAddress: {
                  type: "string",
                  value: null,
                },
                currentGovernmentId: {
                  type: "government_id",
                  value: {
                    id: "doc_yc294YWhCZi7YKxPnoxCGMmCH111", // cspell:ignore doc_yc294YWhCZi7YKxPnoxCGMmCH111
                    type: "Document::GovernmentId",
                  },
                },
                selectedCountryCode: {
                  type: "string",
                  value: "TW",
                },
                selectedIdClass: {
                  type: "string",
                  value: "pp",
                },
                "addressStreet-1": {
                  type: "string",
                  value: "3A., No. 7, Ayi. 5, Ln. 34, Danyrony St.", // cspell:ignore Danyrony
                },
                "addressStreet-2": {
                  type: "string",
                  value: null,
                },
                addressCity: {
                  type: "string",
                  value: "Shalon Dyst.", // cspell:ignore Shalon Dyst.
                },
                addressSubdivision: {
                  type: "string",
                  value: "New Taipei City",
                },
                addressPostalCode: {
                  type: "string",
                  value: "238000",
                },
                addressCountryCode: {
                  type: "string",
                  value: "TW",
                },
                birthdate: {
                  type: "date",
                  value: "1990-11-20",
                },
                emailAddress: {
                  type: "string",
                  value: "a444q444s007@gmail.com",
                },
                identificationClass: {
                  type: "string",
                  value: "pp",
                },
                identificationNumber: {
                  type: "string",
                  value: "333333333",
                },
                nameFirst: {
                  type: "string",
                  value: "TTTT HHHHH",
                },
                nameMiddle: {
                  type: "string",
                  value: null,
                },
                nameLast: {
                  type: "string",
                  value: "LLLL",
                },
                phoneNumber: {
                  type: "string",
                  value: "+886 999 999 999",
                },
                currentSelfie: {
                  type: "selfie",
                  value: {
                    id: "self_3rX4tDMpauxT1KC7CjUXy42mCLss", // cspell:ignore self_3rX4tDMpauxT1KC7CjUXy42mCLss
                    type: "Selfie::ProfileAndCenter",
                  },
                },
                collectedEmailAddress: {
                  type: "string",
                  value: null,
                },
                "newStepInputAddress-2": {
                  type: "string",
                  value: null,
                },
                "newStepInputAddress-3": {
                  type: "string",
                  value: null,
                },
                "newStepInputAddress-4": {
                  type: "string",
                  value: null,
                },
                "newStepInputAddress-5": {
                  type: "string",
                  value: null,
                },
                "newStepInputAddress-6": {
                  type: "string",
                  value: null,
                },
                illegalActivities: {
                  type: "choices",
                  value: "No",
                },
              },
            },
            relationships: {
              account: {
                data: {
                  type: "account",
                  id: "act_VoqJEhDYvmdMcAfm7UK", // cspell:ignore act_VoqJEhDYvmdMcAfm7UK
                },
              },
              template: {
                data: null,
              },
              inquiryTemplate: {
                data: {
                  type: "inquiry-template",
                  id: "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2",
                },
              },
              inquiryTemplateVersion: {
                data: {
                  type: "inquiry-template-version",
                  id: "itmplv_Rxvwxwo298U4zcG", // cspell:ignore itmplv_Rxvwxwo298U4zcG
                },
              },
              transaction: {
                data: null,
              },
              reviewer: {
                data: {
                  type: "workflow-run",
                  id: "wfr_k899djEZgjcygkCqffQJ7", // cspell:ignore wfr_k899djEZgjcygkCqffQJ7
                },
              },
              reports: {
                data: [
                  {
                    type: "report/watchlist",
                    id: "rep_DWQh673i2WiJc4a4Aq",
                  },
                  {
                    type: "report/politically-exposed-person",
                    id: "rep_edsffzFnw498JihArd", // cspell:ignore rep_edsffzFnw498JihArd
                  },
                ],
              },
              verifications: {
                data: [
                  {
                    type: "verification/government-id",
                    id: "ver_jsgwoJcJUGiy3eY", // cspell:ignore ver_jsgwoJcJUGiy3eY
                  },
                  {
                    type: "verification/selfie",
                    id: "ver_VybpFAAKrswHSUv", // cspell:ignore ver_VybpFAAKrswHSUv
                  },
                  {
                    type: "verification/email-address",
                    id: "ver_3j81WVFuxNERxVK",
                  },
                  {
                    type: "verification/phone-number",
                    id: "ver_r5iA1aT1bP8sdCHpBwz",
                  },
                  {
                    type: "verification/phone-number",
                    id: "ver_TDkgxHbdX3ARYHdJb3F", // cspell:ignore ver_TDkgxHbdX3ARYHdJb3F
                  },
                ],
              },
              sessions: {
                data: [
                  {
                    type: "inquiry-session",
                    id: "iqse_ah5RCvCT2K6EixEEYKHKA84", // cspell:ignore iqse_ah5RCvCT2K6EixEEYKHKA84
                  },
                ],
              },
              documents: {
                data: [
                  {
                    type: "document/government-id",
                    id: "doc_yc294YWhCZi7YKxPnoxCGMmCHMh1", // cspell:ignore doc_yc294YWhCZi7YKxPnoxCGMmCHMh1
                  },
                ],
              },
              selfies: {
                data: [
                  {
                    type: "selfie/profile-and-center",
                    id: "self_3rX4tDMpauxT1KC7CjUXy42ms", // cspell:ignore self_3rX4tDMpauxT1KC7CjUXy42ms
                  },
                ],
              },
            },
          },
          included: [
            {
              type: "inquiry-session",
              id: "iqse_QhgDKp56BpiBPwVZJAqa62", // cspell:ignore iqse_QhgDKp56BpiBPwVZJAqa62
              attributes: {
                status: "new",
                createdAt: "2025-02-06T14:52:17.000Z",
                startedAt: null,
                expiredAt: null,
                ipAddress: null,
                userAgent: null,
                osName: null,
                osFullVersion: null,
                deviceType: null,
                deviceName: null,
                browserName: null,
                browserFullVersion: null,
                mobileSdkName: null,
                mobileSdkFullVersion: null,
                deviceHandoffMethod: null,
                isProxy: null,
                isTor: null,
                isDatacenter: null,
                isVpn: false,
                threatLevel: null,
                countryCode: null,
                countryName: null,
                regionCode: null,
                regionName: null,
                latitude: null,
                longitude: null,
                gpsLatitude: null,
                gpsLongitude: null,
                gpsPrecision: null,
              },
              relationships: {
                inquiry: { data: { type: "inquiry", id: "inq_tizN68DngDWiC7wUk2F" } },
                device: { data: null },
                network: { data: null },
              },
            },
            {
              type: "inquiry-session",
              id: "iqse_oXoKgiZbL8JVSQ6abzgBFGh8NL7a", // cspell:ignore iqse_oXoKgiZbL8JVSQ6abzgBFGh8NL7a
              attributes: {
                status: "active",
                createdAt: "2025-02-06T03:13:43.000Z",
                startedAt: "2025-02-06T14:52:17.000Z",
                expiredAt: null,
                ipAddress: "181.167.222.5",
                userAgent: "Persona/1.0 (Android) Inquiry/2.12.17",
                osName: "Android",
                osFullVersion: "14",
                deviceType: "smartphone",
                deviceName: "samsung ",
                browserName: "Android Browser",
                browserFullVersion: "",
                mobileSdkName: "Inquiry",
                mobileSdkFullVersion: "2.12.17",
                deviceHandoffMethod: null,
                isProxy: false,
                isTor: false,
                isDatacenter: false,
                isVpn: false,
                threatLevel: "low",
                countryCode: "AR",
                countryName: "Argentina",
                regionCode: "B",
                regionName: "Buenos Aires",
                latitude: -30.9309,
                longitude: -50.9417,
                gpsLatitude: null,
                gpsLongitude: null,
                gpsPrecision: null,
              },
              relationships: {
                inquiry: { data: { type: "inquiry", id: "inq_tizN68DiC7wUk2F" } },
                device: { data: { type: "device", id: "dev_Yt89AfwbYXKHR1nQJdVRap" } }, // cspell:ignore dev_Yt89AfwbYXKHR1nQJdVRap
                network: { data: { type: "network", id: "net_fmycssHco2CTpFLa" } }, // cspell:ignore net_fmycssHco2CTpFLa
              },
            },
            {
              type: "account",
              id: "act_dkWXaYgsZD3P5QEoMP5M7pWQYdtN",
              attributes: {
                referenceId: "OpidDnEeUt2tmSFHAJnNZ3QeGXE", // cspell:ignore OpidDnEeUt2tmSFHAJnNZ3QeGXE
                createdAt: "2024-12-18T17:19:08.000Z",
                updatedAt: "2024-12-18T17:27:19.000Z",
                redactedAt: null,
                accountTypeName: "User",
                fields: {
                  name: {
                    type: "hash",
                    value: {
                      first: {
                        type: "string",
                        value: null,
                      },
                      middle: {
                        type: "string",
                        value: null,
                      },
                      last: {
                        type: "string",
                        value: null,
                      },
                    },
                  },
                  address: {
                    type: "hash",
                    value: {
                      street_1: {
                        type: "string",
                        value: null,
                      },
                      street_2: {
                        type: "string",
                        value: null,
                      },
                      city: {
                        type: "string",
                        value: null,
                      },
                      subdivision: {
                        type: "string",
                        value: null,
                      },
                      postal_code: {
                        type: "string",
                        value: null,
                      },
                      country_code: {
                        type: "string",
                        value: null,
                      },
                    },
                  },
                  identification_numbers: {
                    type: "array",
                    value: [],
                  },
                  birthdate: {
                    type: "date",
                    value: null,
                  },
                  phone_number: {
                    type: "string",
                    value: null,
                  },
                  email_address: {
                    type: "string",
                    value: null,
                  },
                  selfie_photo: {
                    type: "file",
                    value: {
                      filename: "center_photo_processed.jpg",
                      byte_size: 102_850,
                      url: "https://files.w8m1Q",
                    },
                  },
                },
                nameFirst: null,
                nameMiddle: null,
                nameLast: null,
                socialSecurityNumber: null,
                addressStreet1: null,
                addressStreet2: null,
                addressCity: null,
                addressSubdivision: null,
                addressPostalCode: null,
                countryCode: null,
                birthdate: null,
                phoneNumber: null,
                emailAddress: null,
                tags: [],
                identificationNumbers: {},
              },
              relationships: {
                accountType: {
                  data: {
                    type: "account-type",
                    id: "acttp_4a4T1s2JdSXCodbkgpRMmY3i", // cspell:ignore acttp_4a4T1s2JdSXCodbkgpRMmY3i
                  },
                },
              },
            },
            {
              type: "inquiry-template",
              id: "itmpl_8uim4FvD5P3kFpKHX37CW817", // cspell:ignore itmpl_8uim4FvD5P3kFpKHX37CW817
              attributes: {
                status: "active",
                name: "KYC: Government ID + Selfie",
              },
              relationships: {
                latestPublishedVersion: {
                  data: {
                    type: "inquiry-template-version",
                    id: "itmplv_unUfccv8RvdmfXiJMLL3WaeKqkZw", // cspell:ignore itmplv_unUfccv8RvdmfXiJMLL3WaeKqkZw
                  },
                },
              },
            },
            {
              type: "inquiry-session",
              id: "",
              attributes: {
                status: "active",
                createdAt: "2024-12-16T16:02:29.000Z",
                startedAt: "2024-12-16T16:02:29.000Z",
                expiredAt: null,
                ipAddress: "181.94.178.50",
                userAgent: "Persona/1.0 (iOS) Inquiry/2.22.5",
                osName: "iOS",
                osFullVersion: "18.1.1",
                deviceType: "smartphone",
                deviceName: "Apple iPhone14,2",
                browserName: null,
                browserFullVersion: null,
                mobileSdkName: "Inquiry",
                mobileSdkFullVersion: "2.22.5",
                deviceHandoffMethod: null,
                isProxy: false,
                isTor: false,
                isDatacenter: false,
                isVpn: false,
                threatLevel: "low",
                countryCode: "AR",
                countryName: "Argentina",
                regionCode: "X",
                regionName: "Cxra", // cspell:ignore Cxra
                latitude: -21.429,
                longitude: -24.1756,
                gpsLatitude: null,
                gpsLongitude: null,
                gpsPrecision: null,
              },
              relationships: {
                inquiry: {
                  data: {
                    type: "inquiry",
                    id: "inq_sA4NcQqdhQ9jQPHC", // cspell:ignore inq_sA4NcQqdhQ9jQPHC
                  },
                },
                device: {
                  data: {
                    type: "device",
                    id: "dev_N8Dw7DRzTkLE7",
                  },
                },
                network: {
                  data: {
                    type: "network",
                    id: "net_oyWoM9cJAp7A",
                  },
                },
              },
            },
            {
              type: "verification/government-id",
              id: "",
              attributes: {
                status: "passed",
                createdAt: "2024-12-16T16:03:35.000Z",
                createdAtTs: 1_734_365_015,
                submittedAt: "2024-12-16T16:03:36.000Z",
                submittedAtTs: 1_734_365_016,
                completedAt: "2024-12-16T16:03:43.000Z",
                completedAtTs: 1_734_365_023,
                countryCode: "AR",
                entityConfidenceScore: 99,
                idClass: "dl",
                captureMethod: "auto",
                nameFirst: " ",
                nameMiddle: null,
                nameLast: "",
                nameSuffix: null,
                birthdate: "2004-01-29",
                addressStreet1: "VALPA247", // cspell:ignore VALPA247
                addressStreet2: null,
                addressCity: "",
                addressSubdivision: "",
                addressPostalCode: null,
                issuingAuthority: null,
                issuingSubdivision: null,
                nationality: null,
                documentNumber: null,
                visaStatus: null,
                issueDate: "",
                expirationDate: "",
                designations: [],
                birthplace: null,
                endorsements: null,
                height: null,
                sex: null,
                restrictions: null,
                vehicleClass: null,
                identificationNumber: "",
                checks: [
                  {
                    name: "id_aamva_database_lookup", // cspell:ignore aamva
                    status: "not_applicable",
                    reasons: ["disabled_by_check_config"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_account_comparison",
                    status: "not_applicable",
                    reasons: ["missing_properties"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_age_comparison",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_age_inconsistency_detection",
                    status: "not_applicable",
                    reasons: ["disabled_by_check_config"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_attribute_comparison",
                    status: "not_applicable",
                    reasons: ["missing_properties"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_barcode_detection",
                    status: "not_applicable",
                    reasons: ["unsupported_country"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_barcode_inconsistency_detection",
                    status: "not_applicable",
                    reasons: ["unsupported_country"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_blur_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_color_inconsistency_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_compromised_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_disallowed_country_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {
                      countryCode: "AR",
                      selectedCountryCode: "AR",
                    },
                  },
                  {
                    name: "id_disallowed_type_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {
                      countryCode: "AR",
                      detectedIdClass: "dl",
                      detectedIdDesignations: [],
                      disallowedIdDesignations: [],
                      selectedIdClasses: ["dl"],
                    },
                  },
                  {
                    name: "id_double_side_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_electronic_replica_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_entity_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_expired_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_extraction_inconsistency_detection",
                    status: "not_applicable",
                    reasons: ["unsupported_country"],
                    requirement: "not_required",
                    metadata: {
                      checkRequirements: [],
                    },
                  },
                  {
                    name: "id_extracted_properties_detection",
                    status: "not_applicable",
                    reasons: ["no_required_properties"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_fabrication_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_glare_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_handwriting_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_inconsistent_repeat_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_inquiry_comparison",
                    status: "not_applicable",
                    reasons: ["missing_properties"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_mrz_detection",
                    status: "not_applicable",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_mrz_inconsistency_detection",
                    status: "not_applicable",
                    reasons: ["mrz_not_found"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_number_format_inconsistency_detection",
                    status: "not_applicable",
                    reasons: ["unsupported_country"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_paper_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_po_box_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_portrait_clarity_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_portrait_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_public_figure_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_real_id_detection",
                    status: "not_applicable",
                    reasons: ["disabled_by_check_config"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_repeat_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_selfie_comparison",
                    status: "not_applicable",
                    reasons: ["no_selfie"],
                    requirement: "required",
                    metadata: {},
                  },
                  {
                    name: "id_tamper_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_unprocessable_submission_detection",
                    status: "passed",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_valid_dates_detection",
                    status: "not_applicable",
                    reasons: [],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_video_quality_detection",
                    status: "not_applicable",
                    reasons: ["disabled"],
                    requirement: "not_required",
                    metadata: {},
                  },
                  {
                    name: "id_experimental_model_detection",
                    status: "not_applicable",
                    reasons: ["not_enabled"],
                    requirement: "not_required",
                    metadata: {},
                  },
                ],
              },
            },
          ],
        },
      },
    },
  },
} as const;

const mantecaPayload = {
  data: {
    id: "evt_manteca_123",
    attributes: {
      payload: {
        data: {
          id: "inq_manteca_123",
          attributes: {
            status: "approved",
            referenceId: "manteca-ref",
            fields: {
              selectedCountryCode: { value: "AR" },
              currentGovernmentId1: { value: { id: "doc_gov_123" } },
              selectedIdClass1: { value: "dl" },
              identificationNumber: { value: "ID12345" },
            },
          },
          relationships: {
            inquiryTemplate: {
              data: {
                type: "inquiry-template",
                id: "itmpl_TjaqJdQYkht17v645zNFUfkaWNan",
              },
            },
          },
        },
      },
    },
  },
} as const;

const payPayload = {
  data: {
    ...mantecaPayload.data,
    attributes: {
      payload: {
        data: {
          ...mantecaPayload.data.attributes.payload.data,
          relationships: {
            inquiryTemplate: { data: { type: "inquiry-template", id: "itmpl_AWN3X1RgpHX9XdMybSZJcZuHopa9uh" } },
          },
        },
      },
    },
  },
} as const;

function postInquiry(client = appClient) {
  return client.index.$post({
    header: {
      "persona-signature": "t=1733865120,v1=debbacfe1b0c5f8797a1d68e8428fba435aa4ca3b5d9a328c3c96ee4d04d84df",
    },
    json: {
      ...validPayload,
      data: {
        ...validPayload.data,
        attributes: {
          ...validPayload.data.attributes,
          payload: {
            ...validPayload.data.attributes.payload,
            included: [...validPayload.data.attributes.payload.included],
          },
        },
      },
    },
  });
}

function withFields(fields: Record<string, unknown>) {
  const payload = personaPayload.json.data.attributes.payload;
  return {
    ...personaPayload.json,
    data: {
      ...personaPayload.json.data,
      attributes: {
        ...personaPayload.json.data.attributes,
        payload: {
          ...payload,
          data: {
            ...payload.data,
            attributes: { ...payload.data.attributes, fields: { ...payload.data.attributes.fields, ...fields } },
          },
          included: [...payload.included],
        },
      },
    },
  };
}
