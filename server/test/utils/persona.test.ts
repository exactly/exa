import "../mocks/sentry";

import { captureEvent, setContext } from "@sentry/core";
import { captureException } from "@sentry/node";
import { Hono } from "hono";
import { createHmac } from "node:crypto";
import { array, minLength, number, object, optional, pipe, safeParse, string, union, ValiError } from "valibot";
import { baseSepolia, optimism, optimismSepolia } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import domain from "@exactly/common/domain";

import appOrigin from "../../utils/appOrigin";
import createPersona, {
  BridgeAccount,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_CASE_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  DECLARATION_TEMPLATE,
  getAllowedMantecaIds,
  headerValidator,
  isMissingOrNull,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  parseAccount,
  type AccountScope,
} from "../../utils/persona";

const chainMock = vi.hoisted(() => ({ id: 10 }));

vi.mock("@exactly/common/generated/chain", () => ({
  default: chainMock,
}));

vi.mock("../../utils/panda");
vi.mock("../../utils/pax");

vi.mock("@sentry/core", { spy: true });
vi.mock("@sentry/node", { spy: true });

const persona = createPersona("persona", "https://persona.test");

describe("is missing or null util", () => {
  const schema = object({
    field1: string(),
    field2: optional(string()),
    array: pipe(
      array(
        object({
          arrayField1: string(),
          arrayField2: optional(string()),
        }),
      ),
      minLength(1),
    ),
    union: union(
      [
        object({ field1: string(), field1optional: optional(string()) }),
        object({ field2: number(), field2optional: optional(number()) }),
      ],
      "error message",
    ),
    nested: object({
      nestedField1: string(),
      nestedField2: optional(string()),
      nestedArray: array(string()),
    }),
  });

  it("returns true if field is null or undefined", () => {
    const result = safeParse(schema, {
      field1: null,
      array: [{ arrayField1: "test" }],
      union: { field1: "test" },
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue && isMissingOrNull(issue)).toBe(true);
  });

  it("returns false if field is not valid", () => {
    const result = safeParse(schema, {
      field1: 123,
      array: [{ arrayField1: "test" }],
      union: { field1: "test" },
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue && isMissingOrNull(issue)).toBe(false);
  });

  it("returns true if nested field is null or undefined", () => {
    const result = safeParse(schema, {
      field1: "test",
      array: [{ arrayField1: "test" }],
      union: { field1: "test" },
      nested: {
        nestedField1: null,
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues?.length).toBe(1);
    expect(issue && isMissingOrNull(issue)).toBe(true);
  });

  it("returns true if union is null or undefined", () => {
    const result = safeParse(schema, {
      field1: "test",
      array: [{ arrayField1: "test" }],
      union: null,
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue?.issues).toHaveLength(2);
    expect(issue && isMissingOrNull(issue)).toBe(true);
  });

  it("returns true if union is defined but all sub issues are undefined or null", () => {
    const result = safeParse(schema, {
      field1: "test",
      array: [{ arrayField1: "test" }],
      union: { field2: null },
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue?.issues).toHaveLength(2);
    expect(issue && isMissingOrNull(issue)).toBe(true);
  });

  it("returns false if union is defined and at least one sub issue is not undefined or null", () => {
    const result = safeParse(schema, {
      field1: "test",
      array: [{ arrayField1: "test" }],
      union: { field2: "test", field2optional: 123 },
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue?.issues).toHaveLength(2);
    expect(issue && isMissingOrNull(issue)).toBe(false);
  });

  it("returns true if array is empty and min length is 1", () => {
    const result = safeParse(schema, {
      field1: "test",
      array: [],
      union: { field1: "test" },
      nested: {
        nestedField1: "test",
        nestedArray: [],
      },
    });
    const issue = result.issues?.[0];

    expect(result.success).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(issue && isMissingOrNull(issue)).toBe(true);
  });
});

describe("headerValidator", () => {
  const app = new Hono().post("/", headerValidator("secret"), (c) => c.text("ok"));
  const post = (signature: string) =>
    app.request("/", { method: "POST", headers: { "persona-signature": signature }, body: "{}" });

  it("accepts a valid signature", async () => {
    const response = await post(`t=1,v1=${createHmac("sha256", "secret").update("1.{}").digest("hex")}`);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("ok");
  });

  it("rejects a signature with another key", async () => {
    const response = await post(`t=1,v1=${createHmac("sha256", "other").update("1.{}").digest("hex")}`);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
  });

  it("rejects a signature with the wrong length", async () => {
    const response = await post("t=1,v1=bad");

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
  });
});

function identity(idClass: string, country: string, dni: string) {
  return {
    value: {
      id_class: { value: idClass },
      id_number: { value: dni },
      id_issuing_country: { value: country },
      id_document_id: { value: `doc-${dni}` },
    },
  };
}

function answer(documents: ReturnType<typeof identity>[], tin?: null | string) {
  return Response.json({
    data: [
      {
        id: "account-id",
        type: "account",
        attributes: {
          fields: {
            name: { value: { first: { value: "Ana" }, last: { value: "Prueba" } } }, // cspell:ignore Prueba
            documents: { value: documents },
            ...(tin !== undefined && { tin: { value: tin } }),
          },
        },
      },
    ],
  });
}

describe("createDeclaration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["the latest argentine id", [identity("id", "AR", "1"), identity("id", "AR", "2"), identity("id", "BR", "3")], "2"],
    ["the number in the tax id of a passport", [identity("pp", "AR", "4")], "12345678", "20-12345678-3"],
    ["the short number in the tax id of a passport", [identity("pp", "AR", "4")], "5123456", "20051234563"],
    ["no number with a passport and another tax id", [identity("pp", "AR", "4")], "", "12345678"],
    ["no number with a passport and an empty tax id", [identity("pp", "AR", "4")], "", null],
    ["no number with a passport and no tax id", [identity("pp", "AR", "4")], ""],
  ])("fills the form with %s", async (_, documents, dni, tin?: null | string) => {
    const inquiry = {
      id: "inquiry-id",
      type: "inquiry",
      attributes: { status: "created", "reference-id": "reference-id" },
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(answer(documents, tin))
      .mockResolvedValueOnce(Response.json({ data: inquiry }));

    await expect(persona.createDeclaration("reference-id", "reason", "key")).resolves.toStrictEqual({ data: inquiry });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toHaveProperty("Idempotency-Key", "key");
    expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
      data: {
        attributes: {
          "inquiry-template-id": DECLARATION_TEMPLATE,
          "redirect-uri": `${appOrigin}/card`,
          note: domain,
          fields: {
            "name-first": "Ana",
            "name-last": "Prueba",
            "identification-number": dni,
            "rejection-reason": "reason",
          },
        },
      },
      meta: { "auto-create-account": true, "auto-create-account-reference-id": "reference-id" },
    });
  });

  it("leaves the reason empty the first time", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(answer([]))
      .mockResolvedValueOnce(
        Response.json({
          data: { id: "id", type: "inquiry", attributes: { status: "created", "reference-id": "reference-id" } },
        }),
      );

    await persona.createDeclaration("reference-id");

    expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toHaveProperty(
      ["data", "attributes", "fields", "rejection-reason"],
      "",
    );
  });

  it("throws without an account", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [] }));

    await expect(persona.createDeclaration("reference-id")).rejects.toThrow("account not found");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});

describe("createInquiry", () => {
  const inquiry = {
    id: "inquiry-id",
    type: "inquiry",
    attributes: { status: "created", "reference-id": "reference-id" },
  };
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: inquiry }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redirects to the app origin without prefilled fields", async () => {
    await expect(persona.createInquiry("reference-id", "template-id")).resolves.toStrictEqual({ data: inquiry });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://persona.test/inquiries");
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Idempotency-Key");
    const body = fetchSpy.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("missing request body");
    expect(JSON.parse(body)).toStrictEqual({
      data: {
        attributes: { "inquiry-template-id": "template-id", "redirect-uri": `${appOrigin}/card`, note: domain },
      },
      meta: { "auto-create-account": true, "auto-create-account-reference-id": "reference-id" },
    });
  });

  it("sends the idempotency key", async () => {
    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).resolves.toStrictEqual({ data: inquiry });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toStrictEqual({
      "Idempotency-Key": "attempt-key",
      authorization: "Bearer persona",
      accept: "application/json",
      "content-type": "application/json",
      "persona-version": "2023-01-05",
    });
  });

  it("retries a timeout once with the same idempotency key", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    fetchSpy
      .mockReset()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(Response.json({ data: inquiry }));

    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).resolves.toStrictEqual({ data: inquiry });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [first, second] = fetchSpy.mock.calls;
    expect(second?.[0]).toBe("https://persona.test/inquiries");
    expect(second?.[1]?.body).toBe(first?.[1]?.body);
    expect(second?.[1]?.headers).toStrictEqual(first?.[1]?.headers);
    expect(second?.[1]?.headers).toHaveProperty("Idempotency-Key", "attempt-key");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
      level: "warning",
      fingerprint: ["{{ default }}", "persona.retry"],
    });
  });

  it.each([400, 500])("throws the timeout when the retry gets %i", async (status) => {
    const timeout = new DOMException("timed out", "TimeoutError");
    fetchSpy.mockReset().mockRejectedValueOnce(timeout).mockResolvedValueOnce(new Response("unsettled", { status }));

    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).rejects.toBe(timeout);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws the rejection of the retry", async () => {
    fetchSpy
      .mockReset()
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      .mockResolvedValueOnce(new Response("unprocessable", { status: 422 }));

    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).rejects.toMatchObject({ name: "Persona422", status: 422 });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws the second timeout", async () => {
    const timeout = new DOMException("timed out again", "TimeoutError");
    fetchSpy
      .mockReset()
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      .mockRejectedValueOnce(timeout);

    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).rejects.toBe(timeout);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not retry other errors", async () => {
    fetchSpy.mockReset().mockResolvedValueOnce(new Response("bad request", { status: 400 }));

    await expect(
      persona.createInquiry("reference-id", "template-id", undefined, undefined, "attempt-key"),
    ).rejects.toMatchObject({ name: "Persona400", status: 400 });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not retry a timeout without an idempotency key", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    fetchSpy.mockReset().mockRejectedValueOnce(timeout);

    await expect(persona.createInquiry("reference-id", "template-id")).rejects.toBe(timeout);

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sends the redirect uri and prefilled fields", async () => {
    await expect(
      persona.createInquiry("reference-id", "template-id", "https://example.com", {
        "name-first": "ALEXANDER J",
        "name-last": "SAMPLE",
      }),
    ).resolves.toStrictEqual({ data: inquiry });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = fetchSpy.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("missing request body");
    expect(JSON.parse(body)).toStrictEqual({
      data: {
        attributes: {
          "inquiry-template-id": "template-id",
          "redirect-uri": "https://example.com/card",
          note: domain,
          fields: { "name-first": "ALEXANDER J", "name-last": "SAMPLE" },
        },
      },
      meta: { "auto-create-account": true, "auto-create-account-reference-id": "reference-id" },
    });
  });
});

describe("getInquiry", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prefers an approved business inquiry", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        data: [
          { id: "inquiry-1", type: "inquiry", attributes: { status: "approved", "reference-id": "reference-id" } },
        ],
      }),
    );
    fetchSpy.mockClear();

    await expect(persona.getInquiry("reference-id", BUSINESS_TEMPLATE)).resolves.toMatchObject({
      id: "inquiry-1",
    });
    expect(fetchSpy.mock.calls[0]?.[0]).toContain("filter[status]=approved");
  });

  it("falls back to the latest inquiry when none is approved", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { id: "inquiry-2", type: "inquiry", attributes: { status: "pending", "reference-id": "reference-id" } },
          ],
        }),
      );

    await expect(persona.getInquiry("reference-id", PANDA_TEMPLATE)).resolves.toStrictEqual({
      id: "inquiry-2",
      type: "inquiry",
      attributes: { status: "pending", "reference-id": "reference-id" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      `https://persona.test/inquiries?page[size]=1&filter[reference-id]=reference-id&filter[inquiry-template-id]=${PANDA_TEMPLATE}`,
    );
  });
});

describe("getCardLimitCases", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists the card limit cases of the reference id", async () => {
    const cases = [
      cardLimitCase({ fields: { "card-limit-usd": { value: 1000 } } }),
      cardLimitCase({ fields: { "card-limit-usd": { value: null } }, status: "Open", "resolved-at": null }),
      cardLimitCase({ fields: {}, status: "Declined" }),
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: cases }));

    await expect(persona.getCardLimitCases("reference-id")).resolves.toStrictEqual([
      ...cases.slice(0, 2),
      cardLimitCase({ fields: { "card-limit-usd": null }, status: "Declined" }),
    ]);
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      `https://persona.test/cases?page[size]=100&filter[reference-id]=reference-id&filter[case-template-id]=${CARD_LIMIT_CASE_TEMPLATE}`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(setContext).not.toHaveBeenCalled();
  });

  it.each([
    ["a fractional", 1000.5],
    ["a zero", 0],
    ["a text", "1000"],
  ])("lists a case with %s limit without the limit", async (_, value) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ data: [cardLimitCase({ fields: { "card-limit-usd": { value } }, status: "Closed" })] }),
    );

    await expect(persona.getCardLimitCases("reference-id")).resolves.toStrictEqual([
      cardLimitCase({ fields: { "card-limit-usd": null }, status: "Closed" }),
    ]);
    expect(setContext).not.toHaveBeenCalled();
  });

  it("rejects a case with a bad decision time", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ data: [cardLimitCase({ "resolved-at": "yesterday" })] }),
    );

    await expect(persona.getCardLimitCases("reference-id")).rejects.toBeInstanceOf(ValiError);
    expect(setContext).toHaveBeenCalledExactlyOnceWith("validation", {
      flatten: { nested: { "data.0.attributes.resolved-at": ['Invalid timestamp: Received "yesterday"'] } },
    });
  });
});

describe("getLatestInquiry", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns the latest inquiry for the template", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        data: [{ id: "inquiry-1", type: "inquiry", attributes: { status: "created", "reference-id": "reference-id" } }],
      }),
    );

    await expect(persona.getLatestInquiry("reference-id", PANDA_TEMPLATE)).resolves.toStrictEqual({
      id: "inquiry-1",
      type: "inquiry",
      attributes: { status: "created", "reference-id": "reference-id" },
    });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      `https://persona.test/inquiries?page[size]=1&filter[reference-id]=reference-id&filter[inquiry-template-id]=${PANDA_TEMPLATE}`,
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("returns undefined without inquiries", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [] }));

    await expect(persona.getLatestInquiry("reference-id", PANDA_TEMPLATE)).resolves.toBeUndefined();
  });
});

describe("getFailedInquiries", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists failed inquiries for the template", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        data: [{ id: "inquiry-1", type: "inquiry", attributes: { status: "failed", "reference-id": "reference-id" } }],
      }),
    );

    await expect(persona.getFailedInquiries("reference-id", PANDA_TEMPLATE, 3)).resolves.toStrictEqual([
      { id: "inquiry-1", type: "inquiry", attributes: { status: "failed", "reference-id": "reference-id" } },
    ]);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `https://persona.test/inquiries?page[size]=3&filter[reference-id]=reference-id&filter[inquiry-template-id]=${PANDA_TEMPLATE}&filter[status]=failed`,
    );
  });
});

describe("evaluateAccount", () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => {
    chainMock.id = optimism.id;
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws when scope is not supported", async () => {
    await expect(persona.evaluateAccount({ data: [] }, "invalid" as AccountScope)).rejects.toThrow(
      "unhandled account scope: invalid",
    );
  });

  it.each(["document", "pay"] as const)("throws for the %s scope", async (scope) => {
    await expect(persona.evaluateAccount({ data: [] }, scope)).rejects.toThrow(`${scope} account scope not supported`);
  });

  describe("basic", () => {
    it("returns panda template when account not found", async () => {
      const result = await persona.evaluateAccount({ data: [] }, "basic");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns panda template when all fields are missing", async () => {
      const result = await persona.evaluateAccount(emptyAccount, "basic");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns undefined when account exists and is valid", async () => {
      const result = await persona.evaluateAccount(basicAccount, "basic");

      expect(result).toBeUndefined();
    });

    it("throws when account exists but is invalid", async () => {
      await expect(
        persona.evaluateAccount(
          { data: [{ id: "acc-123", type: "account", attributes: { "name-first": 3 } }] },
          "basic",
        ),
      ).rejects.toThrow("invalid scope validation");
      expect(
        vi.mocked(setContext).mock.calls.map(([name, context]) => [name, Object.keys(context ?? {})]),
      ).toStrictEqual([["validation", ["flatten"]]]);
    });
  });

  describe("manteca", () => {
    it("returns panda template when account not found", async () => {
      const result = await persona.evaluateAccount({ data: [] }, "manteca");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns manteca template when account exists and id class is allowed", async () => {
      const result = await persona.evaluateAccount(basicAccount, "manteca");

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
    });

    it("throws when account exists but country is not allowed", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...mantecaAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...mantecaAccount.data[0]?.attributes,
                  "country-code": "XX",
                },
              },
            ],
          },
          "manteca",
        ),
      ).rejects.toThrow("not supported");
    });

    it("throws invalid account when country code is empty string", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...basicAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...basicAccount.data[0]?.attributes,
                  "country-code": "",
                },
              },
            ],
          },
          "manteca",
        ),
      ).rejects.toThrow("invalid account");
    });

    it("returns panda template when account exists but basic scope is not valid", async () => {
      const result = await persona.evaluateAccount(emptyAccount, "manteca");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns manteca template when new account has a id class that is not allowed", async () => {
      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...basicAccount.data[0],
              type: "account" as const,
              id: "test-account-id",
              attributes: {
                ...basicAccount.data[0]?.attributes,
                fields: {
                  ...basicAccount.data[0]?.attributes.fields,
                  documents: {
                    value: [
                      {
                        value: {
                          ...basicAccount.data[0]?.attributes.fields.documents.value[0]?.value,
                          id_class: { value: "invalid" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        "manteca",
      );

      expect(result).toBe(MANTECA_TEMPLATE_WITH_ID_CLASS);
    });

    it("returns manteca template when id document is missing photos", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_123",
              attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(accountWithIdDocument, "manteca");

      expect(result).toBe(MANTECA_TEMPLATE_WITH_ID_CLASS);
    });

    it("returns manteca template extra fields when id document has both photos", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_123",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                "selfie-photo": null,
                "id-class": "id",
              },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(accountWithIdDocument, "manteca");

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
    });

    it("returns manteca template extra fields when user has only pp document (no getDocument call)", async () => {
      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...basicAccount.data[0],
              type: "account" as const,
              id: "test-account-id",
              attributes: {
                ...basicAccount.data[0]?.attributes,
                "country-code": "AR",
                fields: {
                  ...basicAccount.data[0]?.attributes.fields,
                  documents: {
                    type: "array",
                    value: [
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "pp" },
                          id_number: { type: "string", value: "AB123456" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_pp_123" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        "manteca",
      );

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
    });

    it("returns manteca template extra fields when user has id and pp, id has both photos", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_123",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                "selfie-photo": null,
                "id-class": "id",
              },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(accountWithIdAndPpDocuments, "manteca");

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
    });

    it("returns manteca template extra fields when user has id and pp, id missing photos (fallback to pp)", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_123",
              attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(accountWithIdAndPpDocuments, "manteca");

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
    });

    it("returns manteca template extra fields when multiple same-class documents exist and latest is valid", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_id_complete",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                "selfie-photo": null,
                "id-class": "id",
              },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...basicAccount.data[0],
              type: "account" as const,
              id: "test-account-id",
              attributes: {
                ...basicAccount.data[0]?.attributes,
                "country-code": "AR",
                fields: {
                  ...basicAccount.data[0]?.attributes.fields,
                  documents: {
                    type: "array",
                    value: [
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "id" },
                          id_number: { type: "string", value: "11111111" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_id_incomplete" },
                        },
                      },
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "id" },
                          id_number: { type: "string", value: "22222222" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_id_complete" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        "manteca",
      );

      expect(result).toBe(MANTECA_TEMPLATE_EXTRA_FIELDS);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("returns undefined when account exists and id class is allowed", async () => {
      const result = await persona.evaluateAccount(mantecaAccount, "manteca");

      expect(result).toBeUndefined();
    });

    it.each(["Prefer not to say", "Rather not say"])("returns undefined when sex is %s", async (sex) => {
      const account = mantecaAccount.data[0];
      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...account,
              type: "account" as const,
              id: "test-account-id",
              attributes: { ...account?.attributes, fields: { ...account?.attributes.fields, sex_1: { value: sex } } },
            },
          ],
        },
        "manteca",
      );

      expect(result).toBeUndefined();
    });

    it("throws when schema validation fails", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...mantecaAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...mantecaAccount.data[0]?.attributes,
                  fields: {
                    ...mantecaAccount.data[0]?.attributes.fields,
                    tin: { type: "string", value: 123 },
                  },
                },
              },
            ],
          },
          "manteca",
        ),
      ).rejects.toThrow("invalid scope validation");
      expect(
        vi.mocked(setContext).mock.calls.map(([name, context]) => [name, Object.keys(context ?? {})]),
      ).toStrictEqual([["validation", ["flatten"]]]);
    });

    it("returns manteca template with id class when user has manteca fields but invalid id document", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_123",
              attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
            },
          },
          { status: 200 },
        ),
      );

      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...mantecaAccount.data[0],
              type: "account" as const,
              id: "test-account-id",
              attributes: {
                ...mantecaAccount.data[0]?.attributes,
                "country-code": "AR",
                fields: {
                  ...mantecaAccount.data[0]?.attributes.fields,
                  documents: {
                    type: "array",
                    value: [
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "id" },
                          id_number: { type: "string", value: "12345678" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_id_123" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        "manteca",
      );

      expect(result).toBe(MANTECA_TEMPLATE_WITH_ID_CLASS);
    });
  });

  describe("business", () => {
    it("returns business template when account not found", async () => {
      await expect(persona.evaluateAccount({ data: [] }, "business")).resolves.toBe(BUSINESS_TEMPLATE);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns no template when the account has an approved business inquiry", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          data: [
            { id: "inquiry-1", type: "inquiry", attributes: { status: "approved", "reference-id": "reference-id" } },
          ],
        }),
      );

      await expect(
        persona.evaluateAccount({ data: [{ id: "act_1", type: "account", attributes: {} }] }, "business"),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toContain(
        `filter[account-id]=act_1&filter[inquiry-template-id]=${BUSINESS_TEMPLATE}&filter[status]=approved`,
      );
    });

    it("returns business template when the account has no approved business inquiry", async () => {
      fetchSpy.mockResolvedValueOnce(Response.json({ data: [] }));

      await expect(
        persona.evaluateAccount({ data: [{ id: "act_1", type: "account", attributes: {} }] }, "business"),
      ).resolves.toBe(BUSINESS_TEMPLATE);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
  });

  describe("bridge", () => {
    it("returns panda template when account not found", async () => {
      const result = await persona.evaluateAccount({ data: [] }, "bridge");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns panda template when all fields are missing", async () => {
      const result = await persona.evaluateAccount(emptyAccount, "bridge");

      expect(result).toBe(PANDA_TEMPLATE);
    });

    it("returns undefined when account has a supported document", async () => {
      const result = await persona.evaluateAccount(basicAccount, "bridge");

      expect(result).toBeUndefined();
    });

    it("throws not supported when all documents have unsupported id classes", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...basicAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...basicAccount.data[0]?.attributes,
                  fields: {
                    ...basicAccount.data[0]?.attributes.fields,
                    documents: {
                      type: "array",
                      value: [
                        {
                          type: "hash",
                          value: {
                            id_class: { type: "string", value: "wp" },
                            id_number: { type: "string", value: "WP123456" },
                            id_issuing_country: { type: "string", value: "AR" },
                            id_document_id: { type: "string", value: "doc_wp_123" },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          "bridge",
        ),
      ).rejects.toThrow("not supported");
    });

    it("throws not supported when newest document is unsupported and no supported documents exist", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...basicAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...basicAccount.data[0]?.attributes,
                  fields: {
                    ...basicAccount.data[0]?.attributes.fields,
                    documents: {
                      type: "array",
                      value: [
                        {
                          type: "hash",
                          value: {
                            id_class: { type: "string", value: "rp" },
                            id_number: { type: "string", value: "RP123456" },
                            id_issuing_country: { type: "string", value: "AR" },
                            id_document_id: { type: "string", value: "doc_rp_123" },
                          },
                        },
                        {
                          type: "hash",
                          value: {
                            id_class: { type: "string", value: "wp" },
                            id_number: { type: "string", value: "WP789012" },
                            id_issuing_country: { type: "string", value: "AR" },
                            id_document_id: { type: "string", value: "doc_wp_456" },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          "bridge",
        ),
      ).rejects.toThrow("not supported");
    });

    it("returns undefined when supported document exists among unsupported ones", async () => {
      const result = await persona.evaluateAccount(
        {
          data: [
            {
              ...basicAccount.data[0],
              type: "account" as const,
              id: "test-account-id",
              attributes: {
                ...basicAccount.data[0]?.attributes,
                fields: {
                  ...basicAccount.data[0]?.attributes.fields,
                  documents: {
                    type: "array",
                    value: [
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "pp" },
                          id_number: { type: "string", value: "PP123456" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_pp_123" },
                        },
                      },
                      {
                        type: "hash",
                        value: {
                          id_class: { type: "string", value: "wp" },
                          id_number: { type: "string", value: "WP789012" },
                          id_issuing_country: { type: "string", value: "AR" },
                          id_document_id: { type: "string", value: "doc_wp_456" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        "bridge",
      );

      expect(result).toBeUndefined();
    });

    it("throws not supported when documents list is empty", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...basicAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...basicAccount.data[0]?.attributes,
                  fields: {
                    ...basicAccount.data[0]?.attributes.fields,
                    documents: { type: "array", value: [] },
                  },
                },
              },
            ],
          },
          "bridge",
        ),
      ).rejects.toThrow("not supported");
    });

    it("throws when account exists but is invalid", async () => {
      await expect(
        persona.evaluateAccount(
          { data: [{ id: "acc-123", type: "account", attributes: { "name-first": 3 } }] },
          "bridge",
        ),
      ).rejects.toThrow("invalid scope validation");
    });

    it("throws when bridge fields are invalid", async () => {
      await expect(
        persona.evaluateAccount(
          {
            data: [
              {
                ...basicAccount.data[0],
                type: "account" as const,
                id: "test-account-id",
                attributes: {
                  ...basicAccount.data[0]?.attributes,
                  fields: { ...basicAccount.data[0]?.attributes.fields, bridge_enable: { value: "true" } },
                },
              },
            ],
          },
          "bridge",
        ),
      ).rejects.toThrow("invalid scope validation");
      expect(
        vi.mocked(setContext).mock.calls.map(([name, context]) => [name, Object.keys(context ?? {})]),
      ).toStrictEqual([["validation", ["flatten"]]]);
    });
  });
});

describe("updateCardLimit", () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("patches persona account with card_limit_usd", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        Response.json({
          data: [{ id: "acct_123", type: "account", attributes: { fields: { card_limit_usd: { value: null } } } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: { id: "acct_123" } }));

    await persona.updateCardLimit("ref_123", 20_000);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const patchCall = fetchSpy.mock.calls[1];
    expect(patchCall?.[0]).toContain("/accounts/acct_123");
    expect(patchCall?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({ data: { attributes: { fields: { card_limit_usd: 20_000 } } } }),
    });
  });

  it("throws when account not found", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [] }));

    await expect(persona.updateCardLimit("ref_123", 20_000)).rejects.toThrow("account not found");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends only card_limit_usd in patch body", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        Response.json({
          data: [{ id: "acct_456", type: "account", attributes: { fields: { card_limit_usd: { value: 10_000 } } } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: { id: "acct_456" } }));

    await persona.updateCardLimit("ref_456", 30_000);

    expect(fetchSpy.mock.calls[1]?.[1]).toMatchObject({
      body: JSON.stringify({ data: { attributes: { fields: { card_limit_usd: 30_000 } } } }),
    });
  });
});

describe("addDocument", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["without the field", {}],
    ["with the field unset", { documents: { type: "array", value: null } }],
  ])("adds the first document to an account %s", async (_, fields) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ data: [{ id: "acct_123", type: "account", attributes: { fields } }] }))
      .mockResolvedValueOnce(Response.json({ data: { id: "acct_123" } }));

    await expect(
      persona.addDocument("ref_123", {
        id_class: { value: "id" },
        id_number: { value: "30123456" },
        id_issuing_country: { value: "AR" },
        id_document_id: { value: "doc_id" },
      }),
    ).resolves.toStrictEqual({ data: { id: "acct_123" } });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toContain("/accounts/acct_123");
    expect(fetchSpy.mock.calls[1]?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({
        data: {
          attributes: {
            fields: {
              documents: [
                { id_class: "id", id_number: "30123456", id_issuing_country: "AR", id_document_id: "doc_id" },
              ],
            },
          },
        },
      }),
    });
    expect(captureEvent).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("getUnknownAccount", () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches accounts filtered by reference id and returns parsed result", async () => {
    const account = { id: "acct_123", type: "account" as const, attributes: {} };
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [account] }));

    const result = await persona.getUnknownAccount("ref_123");

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toContain("/accounts?page[size]=1&filter[reference-id]=ref_123");
    expect(result).toStrictEqual({ data: [account] });
  });

  it("sets the validation issues as context without the account", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [{ id: 1, type: "account", attributes: {} }] }));

    await expect(persona.getUnknownAccount("ref_123")).rejects.toThrow(ValiError);

    expect(setContext).toHaveBeenCalledExactlyOnceWith("validation", {
      flatten: { nested: { "data.0.id": ["Invalid type: Expected string but received 1"] } },
    });
  });

  it("throws validation issues without the account", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [{ id: 20_123_456_789, type: "account", attributes: {} }] }));

    const error = await persona.getUnknownAccount("ref_123").catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(ValiError);
    expect(error).toHaveProperty("issues", [
      {
        kind: "schema",
        type: "string",
        input: undefined,
        expected: "string",
        received: "20123456789",
        message: "Invalid type: Expected string but received 20123456789",
        path: [
          { type: "object", origin: "value", key: "data" },
          { type: "array", origin: "value", key: 0 },
          { type: "object", origin: "value", key: "id" },
        ],
      },
    ]);
  });

  it("throws root validation issues without the response", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json("20123456789"));

    const error = await persona.getUnknownAccount("ref_123").catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(ValiError);
    expect(error).toHaveProperty("issues", [
      {
        kind: "schema",
        type: "object",
        input: undefined,
        expected: "Object",
        received: '"20123456789"',
        message: 'Invalid type: Expected Object but received "20123456789"',
        path: undefined,
      },
    ]);
  });

  it("parses accounts with null fields", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json(emptyAccount));

    const {
      data: [account],
    } = await persona.getUnknownAccount("ref_123");

    expect(account?.attributes).toStrictEqual(emptyAccount.data[0]?.attributes);
  });

  it("parses null country and bridge flag", async () => {
    const account = {
      id: "acct_123",
      type: "account" as const,
      attributes: { "country-code": null, fields: { bridge_enable: { value: null } } },
    };
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [account] }));

    await expect(persona.getUnknownAccount("ref_123")).resolves.toStrictEqual({ data: [account] });
  });

  it.each([{ type: "boolean" }, { type: "string", value: "true" }])("parses malformed bridge flag %o", async (flag) => {
    const account = { id: "acct_123", type: "account" as const, attributes: { fields: { bridge_enable: flag } } };
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [account] }));

    await expect(persona.getUnknownAccount("ref_123")).resolves.toStrictEqual({ data: [account] });
  });

  it("keeps fields needed by strict bridge parsing", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json(basicAccount));

    const {
      data: [account],
    } = await persona.getUnknownAccount("ref_123");

    expect(safeParse(BridgeAccount, account).success).toBe(true);
  });
});

describe("getCardLimitStatus", () => {
  let fetchSpy: MockInstance<typeof fetch>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns resolved when card_limit_usd value is set", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        data: [{ id: "acct_123", type: "account", attributes: { fields: { card_limit_usd: { value: 20_000 } } } }],
      }),
    );

    const status = await persona.getCardLimitStatus("ref_123");

    expect(status).toStrictEqual({ status: "resolved" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("reuses preloaded account when card_limit_usd value is set", async () => {
    const status = await persona.getCardLimitStatus("ref_123", {
      data: [{ id: "acct_123", type: "account", attributes: { fields: { card_limit_usd: { value: 20_000 } } } }],
    });

    expect(status).toStrictEqual({ status: "resolved" });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("returns noTemplate when basic kyc is not approved", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [] }));

    const status = await persona.getCardLimitStatus("ref_123");

    expect(status).toStrictEqual({ status: "noTemplate" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("returns noInquiry when template matches but inquiry is missing", async () => {
    fetchSpy
      .mockResolvedValueOnce(Response.json(basicAccount))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [] }));

    const status = await persona.getCardLimitStatus("ref_123");

    expect(status).toStrictEqual({ status: "noInquiry" });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("reuses preloaded account and only fetches inquiries when card limit is pending", async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ data: [] })).mockResolvedValueOnce(Response.json({ data: [] }));

    const status = await persona.getCardLimitStatus("ref_123", basicAccount);

    expect(status).toStrictEqual({ status: "noInquiry" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("returns inquiry with status when inquiry exists", async () => {
    const inquiry = {
      id: "inq_1",
      type: "inquiry",
      attributes: { status: "pending", "reference-id": "ref_123" },
    };
    fetchSpy
      .mockResolvedValueOnce(Response.json(basicAccount))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [inquiry] }));

    const status = await persona.getCardLimitStatus("ref_123");

    expect(status).toStrictEqual({ status: "pending", id: inquiry.id });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("captures and rethrows exception when fetch rejects", async () => {
    const error = new Error("network error");
    fetchSpy.mockRejectedValueOnce(error);

    await expect(persona.getCardLimitStatus("ref_123")).rejects.toThrow("network error");
    expect(captureException).toHaveBeenCalledWith(error, {
      level: "error",
      contexts: { details: { referenceId: "ref_123", scope: "cardLimit" } },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("evaluateAccount cardLimit", () => {
  it("returns panda template when basic is not done", async () => {
    const result = await persona.evaluateAccount(emptyAccount, "cardLimit");

    expect(result).toBe(PANDA_TEMPLATE);
  });

  it("returns card limit template when basic is done", async () => {
    const result = await persona.evaluateAccount(basicAccount, "cardLimit");

    expect(result).toBe(CARD_LIMIT_TEMPLATE);
  });
});

describe("getDocumentForBridge", () => {
  it("returns undefined for empty documents", () => {
    expect(persona.getDocumentForBridge([])).toBeUndefined();
  });

  it("returns supported document value", () => {
    const document = {
      id_class: { value: "pp" },
      id_number: { value: "PP123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_123" },
    };
    expect(persona.getDocumentForBridge([{ value: document }])).toBe(document);
  });

  it("returns undefined when all documents have unsupported id classes", () => {
    const wpDocument = {
      id_class: { value: "wp" },
      id_number: { value: "WP123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_wp_123" },
    };
    const rpDocument = {
      id_class: { value: "rp" },
      id_number: { value: "RP123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_rp_123" },
    };
    expect(persona.getDocumentForBridge([{ value: wpDocument }, { value: rpDocument }])).toBeUndefined();
  });

  it("returns the last supported document, ignoring unsupported ones", () => {
    const ppDocument = {
      id_class: { value: "pp" },
      id_number: { value: "PP123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_123" },
    };
    const wpDocument = {
      id_class: { value: "wp" },
      id_number: { value: "WP789012" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_wp_456" },
    };
    expect(persona.getDocumentForBridge([{ value: ppDocument }, { value: wpDocument }])).toBe(ppDocument);
  });

  it("returns the last supported document when multiple supported documents exist", () => {
    const dlDocument = {
      id_class: { value: "dl" },
      id_number: { value: "DL123456" },
      id_issuing_country: { value: "US" },
      id_document_id: { value: "doc_dl_123" },
    };
    const ppDocument = {
      id_class: { value: "pp" },
      id_number: { value: "PP123456" },
      id_issuing_country: { value: "US" },
      id_document_id: { value: "doc_pp_123" },
    };
    expect(persona.getDocumentForBridge([{ value: dlDocument }, { value: ppDocument }])).toBe(ppDocument);
  });
});

describe("getAllowedMantecaIds", () => {
  describe("development mode", () => {
    beforeEach(() => {
      chainMock.id = baseSepolia.id;
    });

    it("returns allowed ids for supported countries (AR)", () => {
      const result = getAllowedMantecaIds("AR");

      expect(result).toBeDefined();
      expect(result).toHaveLength(2);
      expect(result?.[0]).toEqual({ id: "id", side: "both" });
      expect(result?.[1]).toEqual({ id: "pp", side: "front" });
    });

    it("returns allowed ids for supported countries (BR)", () => {
      const result = getAllowedMantecaIds("BR");

      expect(result).toBeDefined();
      expect(result).toHaveLength(3);
      expect(result?.[0]).toEqual({ id: "dl", side: "both" });
      expect(result?.[1]).toEqual({ id: "pp", side: "front" });
      expect(result?.[2]).toEqual({ id: "id", side: "both" });
    });

    it("returns dl fallback for US in development mode", () => {
      const result = getAllowedMantecaIds("US");

      expect(result).toBeDefined();
      expect(result).toHaveLength(1);
      expect(result?.[0]).toEqual({ id: "dl", side: "front" });
    });

    it("returns dl fallback for US on optimism sepolia", () => {
      chainMock.id = optimismSepolia.id;

      expect(getAllowedMantecaIds("US")).toStrictEqual([{ id: "dl", side: "front" }]);
    });

    it("returns undefined for unsupported countries", () => {
      const result = getAllowedMantecaIds("XX");

      expect(result).toBeUndefined();
    });
  });

  describe("retrieving allowed ids", () => {
    beforeEach(() => {
      chainMock.id = optimism.id;
    });

    it("returns allowed ids for supported countries (AR)", () => {
      const result = getAllowedMantecaIds("AR");

      expect(result).toBeDefined();
      expect(result).toHaveLength(2);
      expect(result?.[0]).toEqual({ id: "id", side: "both" });
      expect(result?.[1]).toEqual({ id: "pp", side: "front" });
    });

    it("returns allowed ids for supported countries (BR)", () => {
      const result = getAllowedMantecaIds("BR");

      expect(result).toBeDefined();
      expect(result).toHaveLength(3);
      expect(result?.[0]).toEqual({ id: "dl", side: "both" });
    });

    it("returns undefined for US in production mode (no fallback)", () => {
      const result = getAllowedMantecaIds("US");

      expect(result).toBeUndefined();
    });

    it("returns undefined for invalid country code", () => {
      const result = getAllowedMantecaIds("XX");

      expect(result).toBeUndefined();
    });

    it("returns undefined for country not listed", () => {
      const result = getAllowedMantecaIds("INVALID");

      expect(result).toBeUndefined();
    });
  });
});

describe("get document for manteca", () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    chainMock.id = optimism.id;
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns undefined when no document is found", async () => {
    const result = await persona.getDocumentForManteca([], "US");

    expect(result).toBeUndefined();
  });

  it("returns undefined when id class is not allowed", async () => {
    const document = {
      id_class: { value: "dl" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "1234567890" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "AR");

    expect(result).toBeUndefined();
  });

  it("returns undefined when country is not supported (allowedIds is undefined)", async () => {
    const document = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "XX" },
      id_document_id: { value: "doc_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "XX");

    expect(result).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns pp document without fetching (no photo check required)", async () => {
    const document = {
      id_class: { value: "pp" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "AR");

    expect(result).toBe(document);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns id document when it has both photos", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_123",
            attributes: {
              "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
              "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
              "selfie-photo": null,
              "id-class": "id",
            },
          },
        },
        { status: 200 },
      ),
    );

    const document = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "AR");

    expect(result).toBe(document);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("returns undefined when id document is missing photos and no fallback", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_123",
            attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
          },
        },
        { status: 200 },
      ),
    );

    const document = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "AR");

    expect(result).toBeUndefined();
  });

  it.each([
    { front: "", back: "https://example.com/back.jpg" },
    { front: "https://example.com/front.jpg", back: "" },
  ])("returns undefined when id document has photo urls %o", async ({ front, back }) => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_123",
            attributes: {
              "front-photo": { filename: "front.jpg", url: front },
              "back-photo": { filename: "back.jpg", url: back },
              "selfie-photo": null,
              "id-class": "id",
            },
          },
        },
        { status: 200 },
      ),
    );

    const document = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: document }], "AR");

    expect(result).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("returns latest document when multiple documents of same class exist and latest has both photos", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_id_latest",
            attributes: {
              "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
              "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
              "selfie-photo": null,
              "id-class": "id",
            },
          },
        },
        { status: 200 },
      ),
    );

    const earlierDocument = {
      id_class: { value: "id" },
      id_number: { value: "11111111" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_earlier" },
    };
    const latestDocument = {
      id_class: { value: "id" },
      id_number: { value: "22222222" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_latest" },
    };
    const result = await persona.getDocumentForManteca([{ value: earlierDocument }, { value: latestDocument }], "AR");

    expect(result).toBe(latestDocument);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to earlier document when latest same-class document is missing photos", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_id_latest",
              attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
            },
          },
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_id_earlier",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                "selfie-photo": null,
                "id-class": "id",
              },
            },
          },
          { status: 200 },
        ),
      );

    const earlierDocument = {
      id_class: { value: "id" },
      id_number: { value: "11111111" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_earlier" },
    };
    const latestDocument = {
      id_class: { value: "id" },
      id_number: { value: "22222222" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_latest" },
    };
    const result = await persona.getDocumentForManteca([{ value: earlierDocument }, { value: latestDocument }], "AR");

    expect(result).toBe(earlierDocument);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("returns latest pp document when multiple pp documents exist (front-only, no fetch)", async () => {
    const olderPp = {
      id_class: { value: "pp" },
      id_number: { value: "OLD111" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_old" },
    };
    const newerPp = {
      id_class: { value: "pp" },
      id_number: { value: "NEW222" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_new" },
    };
    const result = await persona.getDocumentForManteca([{ value: olderPp }, { value: newerPp }], "AR");

    expect(result).toBe(newerPp);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns id document when it has both photos (priority over pp)", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_123",
            attributes: {
              "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
              "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
              "selfie-photo": null,
              "id-class": "id",
            },
          },
        },
        { status: 200 },
      ),
    );

    const idDocument = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_123" },
    };
    const ppDocument = {
      id_class: { value: "pp" },
      id_number: { value: "AB123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: ppDocument }, { value: idDocument }], "AR");

    expect(result).toBe(idDocument);
  });

  it("falls back to pp when id document is missing photos", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          data: {
            id: "doc_123",
            attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
          },
        },
        { status: 200 },
      ),
    );

    const idDocument = {
      id_class: { value: "id" },
      id_number: { value: "1234567890" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_id_123" },
    };
    const ppDocument = {
      id_class: { value: "pp" },
      id_number: { value: "AB123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc_pp_123" },
    };
    const result = await persona.getDocumentForManteca([{ value: ppDocument }, { value: idDocument }], "AR");

    expect(result).toBe(ppDocument);
  });

  describe("brazil priority order: dl > pp > id", () => {
    it("prioritizes dl over pp and id when dl has both photos", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_dl_123",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                "selfie-photo": null,
                "id-class": "dl",
              },
            },
          },
          { status: 200 },
        ),
      );

      const dlDocument = {
        id_class: { value: "dl" },
        id_number: { value: "DL123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_dl_123" },
      };
      const ppDocument = {
        id_class: { value: "pp" },
        id_number: { value: "PP123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_pp_123" },
      };
      const idDocument = {
        id_class: { value: "id" },
        id_number: { value: "ID123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_id_123" },
      };

      const result = await persona.getDocumentForManteca(
        [{ value: idDocument }, { value: ppDocument }, { value: dlDocument }],
        "BR",
      );

      expect(result).toBe(dlDocument);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("falls back to pp when dl is missing back photo", async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          {
            data: {
              id: "doc_dl_123",
              attributes: {
                "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                "back-photo": null,
                "selfie-photo": null,
                "id-class": "dl",
              },
            },
          },
          { status: 200 },
        ),
      );

      const dlDocument = {
        id_class: { value: "dl" },
        id_number: { value: "DL123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_dl_123" },
      };
      const ppDocument = {
        id_class: { value: "pp" },
        id_number: { value: "PP123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_pp_123" },
      };

      const result = await persona.getDocumentForManteca([{ value: dlDocument }, { value: ppDocument }], "BR");

      expect(result).toBe(ppDocument);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("falls back to id when dl missing photos and no pp present", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          Response.json(
            {
              data: {
                id: "doc_dl_123",
                attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "dl" },
              },
            },
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json(
            {
              data: {
                id: "doc_id_123",
                attributes: {
                  "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
                  "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
                  "selfie-photo": null,
                  "id-class": "id",
                },
              },
            },
            { status: 200 },
          ),
        );

      const dlDocument = {
        id_class: { value: "dl" },
        id_number: { value: "DL123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_dl_123" },
      };
      const idDocument = {
        id_class: { value: "id" },
        id_number: { value: "ID123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_id_123" },
      };

      const result = await persona.getDocumentForManteca([{ value: dlDocument }, { value: idDocument }], "BR");

      expect(result).toBe(idDocument);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("returns undefined when dl and id both missing photos and no pp", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          Response.json(
            {
              data: {
                id: "doc_dl_123",
                attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "dl" },
              },
            },
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json(
            {
              data: {
                id: "doc_id_123",
                attributes: { "front-photo": null, "back-photo": null, "selfie-photo": null, "id-class": "id" },
              },
            },
            { status: 200 },
          ),
        );

      const dlDocument = {
        id_class: { value: "dl" },
        id_number: { value: "DL123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_dl_123" },
      };
      const idDocument = {
        id_class: { value: "id" },
        id_number: { value: "ID123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_id_123" },
      };

      const result = await persona.getDocumentForManteca([{ value: dlDocument }, { value: idDocument }], "BR");

      expect(result).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("returns pp without photo check (side: front)", async () => {
      const ppDocument = {
        id_class: { value: "pp" },
        id_number: { value: "PP123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_pp_123" },
      };

      const result = await persona.getDocumentForManteca([{ value: ppDocument }], "BR");

      expect(result).toBe(ppDocument);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("skips dl check and returns pp when only pp is present", async () => {
      const ppDocument = {
        id_class: { value: "pp" },
        id_number: { value: "PP123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_pp_123" },
      };
      const idDocument = {
        id_class: { value: "id" },
        id_number: { value: "ID123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_id_123" },
      };

      const result = await persona.getDocumentForManteca([{ value: ppDocument }, { value: idDocument }], "BR");

      expect(result).toBe(ppDocument);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns pp even when actual document has null back photo (side: front)", async () => {
      const ppDocument = {
        id_class: { value: "pp" },
        id_number: { value: "PP123456" },
        id_issuing_country: { value: "BR" },
        id_document_id: { value: "doc_pp_123" },
      };
      const result = await persona.getDocumentForManteca([{ value: ppDocument }], "BR");

      expect(result).toBe(ppDocument);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

const emptyAccount = {
  data: [
    {
      type: "account" as const,
      id: "test-account-id",
      attributes: {
        "reference-id": "test-reference-id",
        "created-at": "2025-12-01T00:00:00.000Z",
        "updated-at": "2025-12-01T00:00:00.000Z",
        "redacted-at": null,
        "account-type-name": "User",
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
            value: null,
          },
          tin: {
            type: "string",
            value: null,
          },
          isnotfacta: {
            // cspell:ignore isnotfacta
            type: "boolean",
            value: null,
          },
          sex: {
            type: "choices",
            value: null,
          },
          manteca_t_c: {
            type: "boolean",
            value: null,
          },
          rain_e_sign_consent: {
            type: "boolean",
            value: null,
          },
          exa_card_tc: {
            type: "boolean",
            value: null,
          },
          privacy__policy: {
            type: "boolean",
            value: null,
          },
          sex_1: {
            type: "string",
            value: null,
          },
          account_opening_disclosure: {
            type: "boolean",
            value: null,
          },
          documents: {
            type: "array",
            value: [],
          },
        },
        "name-first": null,
        "name-middle": null,
        "name-last": null,
        "social-security-number": null,
        "address-street-1": null,
        "address-street-2": null,
        "address-city": null,
        "address-subdivision": null,
        "address-postal-code": null,
        "country-code": null,
        birthdate: null,
        "phone-number": null,
        "email-address": null,
        tags: [],
        "account-status": "Default",
        "identification-numbers": {},
      },
      relationships: {
        "account-type": {
          data: {
            type: "account-type",
            id: "account-type-id",
          },
        },
      },
    },
  ],
};

const basicAccount = {
  data: [
    {
      type: "account" as const,
      id: "test-account-id",
      attributes: {
        "reference-id": "test-reference-id",
        "created-at": "2025-12-01T00:00:00.000Z",
        "updated-at": "2025-12-01T00:00:00.000Z",
        "redacted-at": null,
        "account-type-name": "User",
        fields: {
          name: {
            type: "hash",
            value: {
              first: {
                type: "string",
                value: "ALEXANDER J",
              },
              middle: {
                type: "string",
                value: null,
              },
              last: {
                type: "string",
                value: "SAMPLE",
              },
            },
          },
          address: {
            type: "hash",
            value: {
              street_1: {
                type: "string",
                value: "600 CALIFORNIA STREET",
              },
              street_2: {
                type: "string",
                value: null,
              },
              city: {
                type: "string",
                value: "SAN FRANCISCO",
              },
              subdivision: {
                type: "string",
                value: "CA",
              },
              postal_code: {
                type: "string",
                value: "94109",
              },
              country_code: {
                type: "string",
                value: "AR",
              },
            },
          },
          identification_numbers: {
            type: "array",
            value: [
              {
                type: "hash",
                value: {
                  identification_class: {
                    type: "string",
                    value: "pp",
                  },
                  identification_number: {
                    type: "string",
                    value: "AB123456",
                  },
                  issuing_country: {
                    type: "string",
                    value: "AR",
                  },
                },
              },
            ],
          },
          birthdate: {
            type: "date",
            value: "1977-07-17",
          },
          phone_number: {
            type: "string",
            value: "+1234567890",
          },
          email_address: {
            type: "string",
            value: "example@example.com",
          },
          selfie_photo: {
            type: "file",
            value: {
              filename: "selfie.jpg",
              byte_size: 20_723,
              url: "https://url.to.selfie.photo",
            },
          },
          tin: {
            type: "string",
            value: null,
          },
          isnotfacta: {
            // cspell:ignore isnotfacta
            type: "boolean",
            value: null,
          },
          manteca_t_c: {
            type: "boolean",
            value: null,
          },
          rain_e_sign_consent: {
            type: "boolean",
            value: true,
          },
          exa_card_tc: {
            type: "boolean",
            value: true,
          },
          privacy__policy: {
            type: "boolean",
            value: true,
          },
          sex_1: {
            type: "string",
            value: null,
          },
          account_opening_disclosure: {
            type: "boolean",
            value: true,
          },
          economic_activity: {
            type: "string",
            value: "Engineer",
          },
          annual_salary: {
            type: "string",
            value: "100000",
          },
          expected_monthly_volume: {
            type: "string",
            value: "1000",
          },
          accurate_info_confirmation: {
            type: "boolean",
            value: true,
          },
          non_unauthorized_solicitation: {
            type: "boolean",
            value: true,
          },
          non_illegal_activities_2: {
            type: "string",
            value: "No",
          },
          documents: {
            type: "array",
            value: [
              {
                type: "hash",
                value: {
                  id_class: {
                    type: "string",
                    value: "pp",
                  },
                  id_number: {
                    type: "string",
                    value: "AB123456",
                  },
                  id_issuing_country: {
                    type: "string",
                    value: "AR",
                  },
                  id_document_id: {
                    type: "string",
                    value: "doc_pp_123",
                  },
                },
              },
            ],
          },
        },
        "name-first": "ALEXANDER J",
        "name-middle": null,
        "name-last": "SAMPLE",
        "social-security-number": null,
        "address-street-1": "600 CALIFORNIA STREET",
        "address-street-2": null,
        "address-city": "SAN FRANCISCO",
        "address-subdivision": "CA",
        "address-postal-code": "94109",
        "country-code": "AR",
        birthdate: "1977-07-17",
        "phone-number": "+1234567890",
        "email-address": "example@example.com",
        tags: [],
        "account-status": "Default",
        "identification-numbers": {
          pp: [
            {
              "issuing-country": "AR",
              "identification-class": "pp",
              "identification-number": "AB123456",
              "created-at": "2025-12-11T00:00:00.000Z",
              "updated-at": "2025-12-11T00:00:00.000Z",
            },
          ],
        },
      },
    },
  ],
};

const mantecaAccount = {
  data: [
    {
      ...basicAccount.data[0],
      type: "account" as const,
      id: "test-account-id",
      attributes: {
        ...basicAccount.data[0]?.attributes,
        fields: {
          ...basicAccount.data[0]?.attributes.fields,
          tin: {
            type: "string",
            value: "12345678",
          },
          manteca_t_c: {
            type: "boolean",
            value: true,
          },
          sex_1: {
            type: "string",
            value: "Male",
          },
          isnotfacta: {
            type: "boolean",
            value: true,
          },
        },
      },
    },
  ],
};

const accountWithIdDocument = {
  data: [
    {
      ...basicAccount.data[0],
      type: "account" as const,
      id: "test-account-id",
      attributes: {
        ...basicAccount.data[0]?.attributes,
        "country-code": "AR",
        fields: {
          ...basicAccount.data[0]?.attributes.fields,
          documents: {
            type: "array",
            value: [
              {
                type: "hash",
                value: {
                  id_class: { type: "string", value: "id" },
                  id_number: { type: "string", value: "12345678" },
                  id_issuing_country: { type: "string", value: "AR" },
                  id_document_id: { type: "string", value: "doc_id_123" },
                },
              },
            ],
          },
        },
      },
    },
  ],
};

describe("parseAccount", () => {
  it("returns undefined when data array is empty", () => {
    expect(parseAccount({ data: [] })).toBeUndefined();
  });

  it("returns the first account when cardLimit scope matches", () => {
    const account = {
      data: [{ id: "cl-id", type: "account" as const, attributes: { fields: { card_limit_usd: { value: 5000 } } } }],
    };
    const result = parseAccount(account);
    expect(result?.id).toBe("cl-id");
    expect(result?.attributes.fields.card_limit_usd?.value).toBe(5000);
  });

  it.each([
    { name: "null", documents: { value: null } },
    { name: "a null document id", documents: { value: [{ value: { id_document_id: { value: null } } }] } },
  ])("keeps the card limit when documents are $name", ({ documents }) => {
    const result = parseAccount({
      data: [{ id: "cl-id", type: "account", attributes: { fields: { card_limit_usd: { value: 5000 }, documents } } }],
    });
    expect(result?.attributes.fields).toStrictEqual({ card_limit_usd: { value: 5000 }, documents: undefined });
  });

  it("keeps valid documents with the card limit", () => {
    const documents = {
      value: [
        { value: { id_class: { value: "pp" }, id_document_id: { value: "doc" }, id_issuing_country: { value: "EG" } } },
      ],
    };
    const result = parseAccount({
      data: [{ id: "cl-id", type: "account", attributes: { fields: { card_limit_usd: { value: 5000 }, documents } } }],
    });
    expect(result?.attributes.fields.documents).toStrictEqual(documents);
  });

  it("returns undefined when cardLimit scope value is not positive", () => {
    expect(
      parseAccount({
        data: [{ id: "cl-id", type: "account" as const, attributes: { fields: { card_limit_usd: { value: 0 } } } }],
      }),
    ).toBeUndefined();
  });

  it("returns undefined when cardLimit scope does not match", () => {
    expect(parseAccount({ data: [{ id: "x", type: "account", attributes: {} }] })).toBeUndefined();
  });
});

const accountWithIdAndPpDocuments = {
  data: [
    {
      ...basicAccount.data[0],
      type: "account" as const,
      id: "test-account-id",
      attributes: {
        ...basicAccount.data[0]?.attributes,
        "country-code": "AR",
        fields: {
          ...basicAccount.data[0]?.attributes.fields,
          documents: {
            type: "array",
            value: [
              {
                type: "hash",
                value: {
                  id_class: { type: "string", value: "id" },
                  id_number: { type: "string", value: "12345678" },
                  id_issuing_country: { type: "string", value: "AR" },
                  id_document_id: { type: "string", value: "doc_id_123" },
                },
              },
              {
                type: "hash",
                value: {
                  id_class: { type: "string", value: "pp" },
                  id_number: { type: "string", value: "AB123456" },
                  id_issuing_country: { type: "string", value: "AR" },
                  id_document_id: { type: "string", value: "doc_pp_123" },
                },
              },
            ],
          },
        },
      },
    },
  ],
};

function cardLimitCase(attributes: Record<string, unknown>) {
  return {
    id: "case-1",
    attributes: {
      status: "Approved",
      "created-at": "2026-12-01T00:00:00.000Z",
      "resolved-at": "2026-12-02T00:00:00.000Z",
      fields: { "card-limit-usd": { value: 1000 } },
      ...attributes,
    },
  };
}
