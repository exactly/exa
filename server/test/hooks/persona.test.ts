import "../mocks/panda";
import * as pax from "../mocks/pax";
import "../mocks/persona";
import * as sardine from "../mocks/sardine";
import "../mocks/sentry";

import { captureException, setUser } from "@sentry/node";
import { eq, sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { parse } from "valibot";
import { hexToBytes, padHex, zeroAddress, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import { chains, exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { CLASSIC_PRODUCT_ID } from "@exactly/common/panda";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import database, { cards, credentials } from "../../database";
import createPersonaHook from "../../hooks/persona";
import createPanda, { BusinessApplicationError } from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona, {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_CASE_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
} from "../../utils/persona";
import createBridge from "../../utils/ramps/bridge";
import createManteca from "../../utils/ramps/manteca";
import { started } from "../../utils/ramps/onboarding";
import redis from "../../utils/redis";
import createSardine, { session as deviceSession } from "../../utils/sardine";
import ServiceError from "../../utils/ServiceError";
import createAllow from "../../workers/allow/queue";
import listen, { flush } from "../events";

import type * as C from "@exactly/common/generated/chain";

const queue = createAllow(redis);
const allow = { ...queue, enqueue: vi.fn(queue.enqueue.bind(queue)) };
const pandaConfig = { key: "panda", url: "https://panda.test" };
const paxConfig = { associateKey: "pax", key: "pax", url: "https://pax.test" };
const personaConfig = { key: "persona", url: "https://persona.test" };
const bridge = createBridge("bridge", "https://bridge.test");
const manteca = createManteca("manteca", "https://manteca.test");
const panda = createPanda(pandaConfig);
const persona = createPersona(personaConfig.key, personaConfig.url);
const sardineConfig = { key: "sardine", url: "https://api.sardine.ai" };
const personaHook = createPersonaHook({
  allow,
  bridge,
  database,
  manteca,
  panda,
  pax: createPax(paxConfig),
  persona,
  personaWebhookSecret: "persona",
  redis,
  sardine: createSardine(sardineConfig.key, sardineConfig.url),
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
});

afterAll(() => allow.close());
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
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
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
          publicKey: owner.toLowerCase(),
          salt: zeroAddress,
          source: null,
        },
      ]),
    );
    expect(panda.createUser).not.toHaveBeenCalled();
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
        "included Invalid length: Expected >=1 but received 0",
      ],
      [
        "no value for annual-salary or annual-salary-ranges-us-150000",
        () => withFields({ annualSalary: { value: null }, annualSalaryRangesUs150000: undefined }),
        "data/attributes/fields Either annualSalary or annualSalaryRangesUs150000 must have a value",
      ],
      [
        "no value for monthly-purchases-range or expected-monthly-volume",
        () => withFields({ monthlyPurchasesRange: undefined, expectedMonthlyVolume: { value: null } }),
        "data/attributes/fields Either monthlyPurchasesRange or expectedMonthlyVolume must have a value",
      ],
    ])("returns 200 if %s", async (_case, body, message) => {
      const response = await appClient.index.$post({ ...personaPayload, json: body() });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "bad persona" }),
        expect.anything(),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad persona",
        legacy: "bad persona",
        message: [
          "data/attributes/payload Invalid type: Expected Object but received Object",
          message,
          'data/attributes/fields/currentGovernmentId1 Invalid key: Expected "currentGovernmentId1" but received undefined',
          'data/attributes/fields/selectedIdClass1 Invalid key: Expected "selectedIdClass1" but received undefined',
          'data/relationships/inquiryTemplate/data/id Invalid type: Expected ("itmpl_TjaqJdQYkht17v645zNFUfkaWNan" | "itmpl_AWN3X1RgpHX9XdMybSZJcZuHopa9uh") but received "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2"',
          'data/type Invalid type: Expected "case" but received "inquiry"',
          'data/attributes/status Invalid type: Expected ("Approved" | "Declined" | "Open" | "Pending") but received "approved"',
          'data/relationships/caseTemplate Invalid key: Expected "caseTemplate" but received undefined',
          'data/relationships/inquiries Invalid key: Expected "inquiries" but received undefined',
          'data/attributes/fields/authUserEmail Invalid key: Expected "authUserEmail" but received undefined',
          'data/attributes/fields/authUserLastName Invalid key: Expected "authUserLastName" but received undefined',
          'data/attributes/fields/authUserName Invalid key: Expected "authUserName" but received undefined',
          'data/relationships/inquiryTemplate/data/id Invalid type: Expected "itmpl_AWN3X1Rf5Qg7tHSAsT6toxZbCGenVo" but received "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2"',
          'data/attributes/status Invalid type: Expected ("completed" | "declined" | "expired" | "failed" | "needs_review") but received "approved"',
          'data/relationships/inquiryTemplate/data/id Invalid type: Expected ("itmpl_AWN3X1RWCb3p8frTdiMmi8Y3mxRjNE" | "itmpl_gjYZshv7bc1DK8DNL8YYTQ1muejo" | "itmpl_AWN3X1RFC36VkwnvPJzMF26DUMwmjV") but received "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2"',
          'data/type Invalid type: Expected "account" but received "inquiry"',
          'data/relationships/inquiryTemplate/data/id Invalid type: Expected ("itmpl_FTHNSXqJjoMvUTBc85QECGHogrZx" | "itmpl_HSA4M3SwiH2wiWVpvFn4ny1kPws2" | "itmpl_8uim4FvD5P3kFpKHX37CW817") but received "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2"',
        ],
      });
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

  it("creates panda user without pax config", async () => {
    const response = await postInquiry(
      testClient(
        createPersonaHook({
          allow,
          bridge,
          database,
          manteca,
          panda,
          persona,
          personaWebhookSecret: "persona",
          redis,
          sardine: createSardine(sardineConfig.key, sardineConfig.url),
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
        bridge,
        database: tenantDatabase,
        manteca,
        panda,
        persona,
        personaWebhookSecret: "persona",
        redis,
        sardine: createSardine(sardineConfig.key, sardineConfig.url),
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
    },
  );

  it.each([BUSINESS_TEMPLATE, PANDA_BUSINESS_CHECKBOX_TEMPLATE] as const)(
    "publishes a kyc event for %s inquiries",
    async (template) => {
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
    },
  );
});

describe("ramp onboarding", () => {
  const referenceId = "persona-onboarding";
  const owner = privateKeyToAddress(padHex("0xb0a"));
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
  const mantecaKey = started(referenceId, "manteca");
  const bridgeKey = started(referenceId, "bridge");

  beforeAll(async () => {
    await database.insert(credentials).values({
      id: referenceId,
      publicKey: new Uint8Array(hexToBytes(owner)),
      account,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await redis.del(mantecaKey, bridgeKey);
  });

  it("ignores accounts without a pending onboarding", async () => {
    const start = vi.spyOn(manteca, "onboarding");

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(start).not.toHaveBeenCalled();
  });

  it("ignores accounts without a reference id", async () => {
    const mget = vi.spyOn(redis, "mget");

    const response = await postAccount(null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(mget).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("finishes manteca onboarding", async () => {
    const events = await listen(account);
    const start = vi.spyOn(manteca, "onboarding").mockResolvedValueOnce();
    await redis.set(mantecaKey, JSON.stringify({ provider: "manteca" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(start).toHaveBeenCalledExactlyOnceWith(account, referenceId, persona);
    await expect(redis.exists(mantecaKey)).resolves.toBe(0);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("finishes bridge onboarding", async () => {
    const events = await listen(account);
    sardine.customer.mockClear();
    const start = vi.spyOn(bridge, "onboarding").mockImplementationOnce(async (_, __, ___, screen) => {
      await screen();
    });
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(start).toHaveBeenCalledExactlyOnceWith(
      { accountType: "consumer", acceptedTermsId: "terms", credentialId: referenceId, customerId: null },
      database,
      persona,
      expect.any(Function),
    );
    expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "bridge onboarding", type: "onboarding" },
      checkpoints: ["onboarding"],
      customer: { id: referenceId, type: "customer" },
    });
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("finishes each pending provider on its own", async () => {
    const events = await listen(account);
    vi.spyOn(manteca, "onboarding").mockRejectedValueOnce(new Error("missing fields"));
    vi.spyOn(bridge, "onboarding").mockResolvedValueOnce();
    await redis.set(mantecaKey, JSON.stringify({ provider: "manteca" }));
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.get(mantecaKey)).resolves.toBe(JSON.stringify({ provider: "manteca" }));
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it.each([
    new Error("missing fields"),
    new Error("no document"),
    new Error("not enabled", { cause: "missing fields" }),
  ])("waits for the user on $message", async (error) => {
    const events = await listen(account);
    vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
    vi.spyOn(manteca, "onboarding").mockRejectedValueOnce(error);
    await redis.set(mantecaKey, JSON.stringify({ provider: "manteca" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(mantecaKey)).resolves.toBe(1);
    expect(captureException).not.toHaveBeenCalled();
    await flush();
    expect(events).not.toHaveBeenCalled();
  });

  it("reports a document that never reaches bridge", async () => {
    const events = await listen(account);
    vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(new Error("no document"));
    vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
      id: "inq_doc_approved",
      type: "inquiry" as const,
      attributes: {
        status: "approved" as const,
        "reference-id": referenceId,
        "decisioned-at": new Date(Date.now() - 600_000).toISOString(),
        fields: { "selected-id-class-1": "pp" },
      },
    });
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "document not added" }),
      { level: "error", contexts: { credential: { account, bridgeId: null, salt: zeroAddress } } },
    );
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("waits for a document persona is still syncing", async () => {
    const events = await listen(account);
    vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(new Error("no document"));
    vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
      id: "inq_doc_syncing",
      type: "inquiry" as const,
      attributes: {
        status: "approved" as const,
        "reference-id": referenceId,
        "decisioned-at": new Date(Date.now() - 10_000).toISOString(),
        fields: { "selected-id-class-1": "pp" },
      },
    });
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(bridgeKey)).resolves.toBe(1);
    expect(captureException).not.toHaveBeenCalled();
    await flush();
    expect(events).not.toHaveBeenCalled();
    await redis.del(bridgeKey);
  });

  it("screens the bridge onboarding with the device session", async () => {
    sardine.customer.mockClear();
    vi.spyOn(bridge, "onboarding").mockImplementationOnce(async (_, __, ___, screen) => {
      await screen();
    });
    await redis.set(deviceSession(referenceId), "device-session", "EX", 60);
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "bridge onboarding", type: "onboarding" },
      checkpoints: ["onboarding"],
      sessionKey: "device-session",
      customer: { id: referenceId, type: "customer" },
    });
    await redis.del(deviceSession(referenceId));
  });

  it("finishes a business onboarding once its verification is approved", async () => {
    const events = await listen(account);
    const start = vi
      .spyOn(bridge, "onboarding")
      .mockRejectedValueOnce(new BusinessApplicationError("business inquiry is not complete", "processing"))
      .mockResolvedValueOnce();
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const reviewing = await postAccount(referenceId);

    expect(reviewing.status).toBe(200);
    await expect(redis.exists(bridgeKey)).resolves.toBe(1);

    const approved = await postAccount(referenceId);

    expect(approved.status).toBe(200);
    expect(start).toHaveBeenCalledTimes(2);
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("drops a refused business application quietly", async () => {
    const events = await listen(account);
    vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(new BusinessApplicationError("bad kyb", "bad kyb"));
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("keeps the pending onboarding of an unknown credential", async () => {
    const unknownKey = started("persona-onboarding-unknown", "manteca");
    const start = vi.spyOn(manteca, "onboarding");
    await redis.set(unknownKey, JSON.stringify({ provider: "manteca" }));

    const response = await postAccount("persona-onboarding-unknown");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(start).not.toHaveBeenCalled();
    await expect(redis.exists(unknownKey)).resolves.toBe(1);
    await redis.del(unknownKey);
  });

  it("finishes a business bridge onboarding", async () => {
    const businessId = "persona-onboarding-business";
    const businessOwner = privateKeyToAddress(padHex("0xb0c"));
    const businessAccount = deriveAddress(exaAccountFactoryAddress, {
      salt: business,
      x: padHex(businessOwner),
      y: zeroHash,
    });
    const businessKey = started(businessId, "bridge");
    await database.insert(credentials).values({
      id: businessId,
      publicKey: new Uint8Array(hexToBytes(businessOwner)),
      account: businessAccount,
      factory: exaAccountFactoryAddress,
      salt: business,
    });
    const start = vi.spyOn(bridge, "onboarding").mockResolvedValueOnce();
    await redis.set(businessKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(businessId);

    expect(response.status).toBe(200);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      { accountType: "business", acceptedTermsId: "terms", credentialId: businessId, customerId: null },
      database,
      persona,
      expect.any(Function),
    );
    await expect(redis.exists(businessKey)).resolves.toBe(0);
  });

  it("drops a refused onboarding", async () => {
    const events = await listen(account);
    vi.spyOn(manteca, "onboarding").mockRejectedValueOnce(new Error("manteca user inactive"));
    await redis.set(mantecaKey, JSON.stringify({ provider: "manteca" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(mantecaKey)).resolves.toBe(0);
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("reports a refusal the api also reports", async () => {
    const error = new Error("denylisted country");
    vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(error);
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      contexts: { credential: { account, bridgeId: null, salt: zeroAddress } },
    });
  });

  it.each([
    new ServiceError("Bridge", 400, "bad request"),
    new AggregateError([new ServiceError("Manteca", 400, "bad request")], "manteca onboarding incomplete"),
  ])("drops a provider refusal: $message", async (error) => {
    vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(error);
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const response = await postAccount(referenceId);

    expect(response.status).toBe(200);
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      contexts: { credential: { account, bridgeId: null, salt: zeroAddress } },
    });
  });

  it.each([
    new Error("sardine timeout"),
    new ServiceError("Bridge", 429, "too many requests"),
    new ServiceError("Bridge", 403, "forbidden"),
    new Error("bridge customer lookup failed", { cause: new ServiceError("Bridge", 404, "page missing") }),
    new AggregateError(
      [new ServiceError("Manteca", 400, "bad request"), new ServiceError("Manteca", 500, "internal error")],
      "manteca onboarding incomplete",
    ),
  ])("finishes on a retry after $message", async (error) => {
    const events = await listen(account);
    const start = vi.spyOn(bridge, "onboarding").mockRejectedValueOnce(error).mockResolvedValueOnce();
    await redis.set(bridgeKey, JSON.stringify({ provider: "bridge", acceptedTermsId: "terms" }));

    const failed = await postAccount(referenceId);

    expect(failed.status).toBe(500);
    await expect(redis.exists(bridgeKey)).resolves.toBe(1);

    const retried = await postAccount(referenceId);

    expect(retried.status).toBe(200);
    expect(start).toHaveBeenCalledTimes(2);
    await expect(redis.exists(bridgeKey)).resolves.toBe(0);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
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

  afterEach(async () => {
    vi.resetAllMocks();
    await database.delete(cards).where(eq(cards.credentialId, referenceId));
    await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, referenceId));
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

  it("does not update the card limit of another tenant", async () => {
    await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, referenceId));
    await database
      .insert(cards)
      .values([{ id: "case-card-other", credentialId: referenceId, tenant: "BASE", lastFour: "4321" }]);
    vi.spyOn(persona, "getInquiryById").mockResolvedValueOnce({
      data: { attributes: { "reference-id": referenceId } },
    });
    vi.spyOn(persona, "updateCardLimit").mockResolvedValueOnce(cardLimitUpdateResponse);
    vi.spyOn(panda, "updateCard");
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: 20_000 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(persona.updateCardLimit).toHaveBeenCalledExactlyOnceWith(referenceId, 20_000);
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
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
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns no limit when card-limit-usd field is missing", async () => {
    const response = await postCase(casePayload({ status: "Approved" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no limit" });
    expect(panda.updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns no limit when card-limit-usd value is null", async () => {
    const response = await postCase(casePayload({ status: "Approved", cardLimitUsd: null }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no limit" });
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
});

describe("business representative", () => {
  const referenceId = "hook-representative";
  const owner = privateKeyToAddress(padHex("0x789"));
  const factory = exaAccountFactoryAddress;
  const salt = parse(Address, padHex("0x77", { size: 20 }));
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
      ["authorized-user", CLASSIC_PRODUCT_ID, 200_000, "evt_representative_123", undefined, undefined],
    ]);
    expect(allow.enqueue.mock.calls).toStrictEqual(
      [...chains.keys()].map((chainId) => [
        {
          account,
          chainId,
          factory,
          publicKey: owner.toLowerCase(),
          salt,
          source: null,
        },
      ]),
    );
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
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
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined],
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
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, "Mohamed El-Masry"],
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
      ["authorized-user", CLASSIC_PRODUCT_ID, 115, "evt_representative_123", undefined, undefined],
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
    await expect(response.json()).resolves.toStrictEqual({
      code: "bad persona",
      legacy: "bad persona",
      message: expect.arrayContaining([
        'data/attributes/fields/authUserEmail/value Invalid email: Received "not an email"',
      ]) as unknown,
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bad persona" }),
      expect.anything(),
    );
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
    await expect(response.json()).resolves.toStrictEqual({
      code: "bad persona",
      legacy: "bad persona",
      message: expect.arrayContaining([
        `data/attributes/fields/${field}/value Invalid length: Expected !0 but received 0`,
      ]) as unknown,
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bad persona" }),
      expect.anything(),
    );
    expect(panda.getCompanyApplication).not.toHaveBeenCalled();
    expect(panda.createCompanyUser).not.toHaveBeenCalled();
    expect(panda.createCard).not.toHaveBeenCalled();
    expect(panda.getCards).not.toHaveBeenCalled();
    expect(allow.enqueue).not.toHaveBeenCalled();
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
  });

  it("only publishes kyc for the representative inquiry outside base", async () => {
    mocks.isBase.mockReturnValue(false);
    const events = await listen(account);

    const response = await appClient.index.$post({
      header: { "persona-signature": "t=1,v1=sha256" },
      json: representativePayload({ referenceId, status: "approved", weeklyCardLimit: 2000 }),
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
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    await expect(
      database.query.credentials.findFirst({ columns: { pandaId: true }, where: eq(credentials.id, referenceId) }),
    ).resolves.toStrictEqual({ pandaId: null });
    await expect(database.query.cards.findMany({ where: eq(cards.credentialId, referenceId) })).resolves.toStrictEqual(
      [],
    );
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
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined],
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
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined],
    ]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["card-limit-reached"],
      extra: { referenceId, pandaId: "business-user" },
    });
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
      ["authorized-user", CLASSIC_PRODUCT_ID, undefined, "evt_representative_123", undefined, undefined],
    ]);
    expect(errorConsole).toHaveBeenCalledWith(expect.any(ServiceError));
    expect(captureException).not.toHaveBeenCalled();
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
      ["business-user", CLASSIC_PRODUCT_ID, 200_000, "evt_representative_123", undefined, undefined],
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
function postAccount(referenceId: null | string) {
  return appClient.index.$post({
    header: { "persona-signature": "t=1,v1=sha256" },
    json: {
      data: {
        id: "evt_account_fields",
        attributes: { payload: { data: { type: "account", id: "act_onboarding", attributes: { referenceId } } } },
      },
    },
  });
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
