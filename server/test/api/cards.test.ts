import "../mocks/auth";
import "../mocks/panda";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import { captureException, setUser } from "@sentry/node";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { testClient } from "hono/testing";
import { env } from "node:process";
import { nonEmpty, parse, pipe, string } from "valibot";
import { getAddress, padHex } from "viem";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { PHYSICAL_SIGNATURE_PRODUCT_ID, PLATINUM_PRODUCT_ID, SIGNATURE_PRODUCT_ID } from "@exactly/common/panda";

import route from "../../api/cards";
import database, { cards, credentials } from "../../database";
import authenticate from "../../middleware/auth";
import createPanda from "../../utils/panda";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";

import type * as PandaModule from "../../utils/panda";
import type * as C from "@exactly/common/generated/chain";

const panda = createPanda({
  key: parse(pipe(string(), nonEmpty()), env.PANDA_API_KEY),
  url: parse(pipe(string(), nonEmpty()), env.PANDA_API_URL),
});
const analytics = createSegment(parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY));
const appClient = testClient(route({ auth: authenticate(undefined as never), database, panda, segment: analytics }));
const { default: createPrograms } = await vi.importActual<typeof PandaModule>("../../utils/panda");
const programs = createPrograms(
  { key: "panda", url: "https://panda.test" },
  { key: "base", url: "https://base.panda.test" },
);
const baseProgram = programs.program("BASE");
const programsClient = testClient(
  route({ auth: authenticate(undefined as never), database, panda: programs, segment: analytics }),
);

describe("authenticated", () => {
  beforeAll(async () => {
    const publicKey = new Uint8Array();
    const factory = exaAccountFactoryAddress;
    await database.insert(credentials).values([
      { id: "cards", publicKey, factory, account: padHex("0xca7d1", { size: 20 }), pandaId: "cards" },
      { id: "cards-empty", publicKey, factory, account: padHex("0xca7d2", { size: 20 }), pandaId: "cards-empty" },
      { id: "cards-no-panda", publicKey, factory, account: padHex("0xca7d3", { size: 20 }) },
      { id: "cards-frozen", publicKey, factory, account: padHex("0xca7d4", { size: 20 }), pandaId: "cards-frozen" },
      { id: "cards-retired", publicKey, factory, account: padHex("0xca7de", { size: 20 }), pandaId: "cards-retired" },
      { id: "cards-canceled", publicKey, factory, account: padHex("0xca7da", { size: 20 }), pandaId: "cards-canceled" },
      { id: "cards-tenants", publicKey, factory, account: padHex("0xca7db", { size: 20 }), pandaId: "cards-tenants" },
      { id: "cards-legacy", publicKey, factory, account: padHex("0xca7dc", { size: 20 }), pandaId: "cards-legacy" },
      { id: "cards-raced", publicKey, factory, account: padHex("0xca7dd", { size: 20 }), pandaId: "cards-raced" },
      { id: "cards-physical", publicKey, factory, account: padHex("0xca7d5", { size: 20 }), pandaId: "cards-physical" },
    ]);
    await database.insert(cards).values([
      { id: second, credentialId: "cards", tenant: "OP", lastFour: "2222", status: "FROZEN", mode: 3 },
      { id: first, credentialId: "cards", tenant: "OP", lastFour: "1111", productId: SIGNATURE_PRODUCT_ID },
      { id: third, credentialId: "cards", tenant: "OP", lastFour: "3333", status: "DELETED" },
      { id: "ca7d0000-0000-4000-8000-000000000005", credentialId: "cards-no-panda", tenant: "OP", lastFour: "5555" },
      {
        id: "ca7d0000-0000-4000-8000-000000000006",
        credentialId: "cards-frozen",
        tenant: "OP",
        lastFour: "6666",
        status: "FROZEN",
      },
      {
        id: "ca7d0000-0000-4000-8000-000000000009",
        credentialId: "cards-retired",
        tenant: "OP",
        lastFour: "9999",
        status: "DELETED",
      },
      { id: canceled, credentialId: "cards-canceled", tenant: "OP", lastFour: "1212" },
      { id: retired, credentialId: "cards-canceled", tenant: "OP", lastFour: "1515", status: "DELETED" },
      { id: tenants[0].card, credentialId: "cards-tenants", tenant: "OP", lastFour: "1313" },
      { id: tenants[1].card, credentialId: "cards-tenants", tenant: "BASE", lastFour: "1414" },
      { id: "legacy", credentialId: "cards-legacy", tenant: "OP", lastFour: "1616" },
      { id: current, credentialId: "cards-legacy", tenant: "OP", lastFour: "1717" },
      { id: raced, credentialId: "cards-raced", tenant: "OP", lastFour: "1818" },
      {
        id: "ca7d0000-0000-4000-8000-000000000007",
        credentialId: "cards-physical",
        tenant: "OP",
        lastFour: "7777",
        productId: SIGNATURE_PRODUCT_ID,
      },
      {
        id: "ca7d0000-0000-4000-8000-000000000008",
        credentialId: "cards-physical",
        tenant: "OP",
        lastFour: "8888",
        status: "FROZEN",
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      },
    ]);
  });

  beforeEach(() => {
    vi.spyOn(panda, "getCard").mockImplementation((id) => Promise.resolve({ ...cardTemplate, id }));
    vi.spyOn(panda, "getUser").mockResolvedValue(userTemplate);
  });

  afterEach(() => vi.resetAllMocks());

  it("returns card profiles of active, frozen, and deleted cards sorted by id", async () => {
    const getSecrets = vi.spyOn(panda, "getSecrets");
    const getPIN = vi.spyOn(panda, "getPIN");
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const getNonce = vi.spyOn(panda, "getNonce");

    const response = await appClient.index.$get(
      {},
      { headers: { "test-credential-id": "cards", sessionid: "session" } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: first, lastFour: "1111", mode: 0, status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID },
      { ...profile, cardId: second, lastFour: "2222", mode: 3, status: "FROZEN", productId: PLATINUM_PRODUCT_ID },
      { ...profile, cardId: third, lastFour: "3333", mode: 0, status: "DELETED", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(panda.getUser).toHaveBeenCalledExactlyOnceWith("cards");
    expect(getSecrets).not.toHaveBeenCalled();
    expect(getPIN).not.toHaveBeenCalled();
    expect(getProcessorDetails).not.toHaveBeenCalled();
    expect(getNonce).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns physical cards next to virtual ones", async () => {
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({
        ...cardTemplate,
        id,
        type: id.endsWith("8") ? "physical" : "virtual",
        userId: "cards-physical",
      }),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-physical" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: "ca7d0000-0000-4000-8000-000000000007",
        lastFour: "7777",
        mode: 0,
        status: "ACTIVE",
        productId: SIGNATURE_PRODUCT_ID,
      },
      {
        ...profile,
        cardId: "ca7d0000-0000-4000-8000-000000000008",
        lastFour: "8888",
        mode: 0,
        status: "FROZEN",
        type: "physical",
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      },
    ]);
    expect(panda.getUser).toHaveBeenCalledExactlyOnceWith("cards-physical");
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: getAddress(padHex("0xca7d5", { size: 20 })) });
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("omits deleted cards that fail to load", async () => {
    const error = new ServiceError("Panda", 500, "internal error");
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      id === third ? Promise.reject(error) : Promise.resolve({ ...cardTemplate, id }),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: first, lastFour: "1111", mode: 0, status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID },
      { ...profile, cardId: second, lastFour: "2222", mode: 3, status: "FROZEN", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(panda.getCard).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      extra: { cardId: third, credentialId: "cards" },
    });
  });

  it.each([
    ["active", first],
    ["frozen", second],
  ])("fails when the %s card fails to load", async (_, cardId) => {
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      id === cardId
        ? Promise.reject(new ServiceError("Panda", 500, "internal error"))
        : Promise.resolve({ ...cardTemplate, id }),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(500);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns each card with its holder name", async () => {
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: id === first ? "holder" : "cards" }),
    );
    vi.spyOn(panda, "getUser").mockImplementation((id) =>
      Promise.resolve(id === "holder" ? { ...userTemplate, id, firstName: "Card", lastName: "Holder" } : userTemplate),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: first,
        displayName: "Card Holder",
        lastFour: "1111",
        mode: 0,
        status: "ACTIVE",
        productId: SIGNATURE_PRODUCT_ID,
      },
      { ...profile, cardId: second, lastFour: "2222", mode: 3, status: "FROZEN", productId: PLATINUM_PRODUCT_ID },
      { ...profile, cardId: third, lastFour: "3333", mode: 0, status: "DELETED", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(panda.getUser).toHaveBeenCalledTimes(2);
    expect(panda.getUser).toHaveBeenCalledWith("cards");
    expect(panda.getUser).toHaveBeenCalledWith("holder");
  });
  it.each([
    ["offboarded", new ServiceError("Panda", 404, "", "NotFoundError"), "PandaNotFound"],
    ["no panda", notApproved, "PandaForbidden"],
  ])("returns 403 %s and captures when the holder of a live card is unavailable", async (code, error, userIssue) => {
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: id === first ? "holder" : "cards" }),
    );
    vi.spyOn(panda, "getUser").mockImplementation((id) =>
      id === "holder" ? Promise.reject(error) : Promise.resolve(userTemplate),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({
        level: "warning",
        fingerprint: ["{{ default }}", userIssue],
        extra: {
          cardIds: [first, second, third],
          credentialId: "cards",
          pandaId: "holder",
          statuses: ["ACTIVE", "FROZEN", "DELETED"],
          userIssue,
        },
      }),
    );
  });

  it("omits deleted cards whose holder is not found", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: id === third ? "holder" : "cards" }),
    );
    vi.spyOn(panda, "getUser").mockImplementation((id) =>
      id === "holder" ? Promise.reject(error) : Promise.resolve(userTemplate),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: first, lastFour: "1111", mode: 0, status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID },
      { ...profile, cardId: second, lastFour: "2222", mode: 3, status: "FROZEN", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({
        level: "warning",
        fingerprint: ["{{ default }}", "PandaNotFound"],
        extra: {
          cardIds: [first, second, third],
          credentialId: "cards",
          pandaId: "holder",
          statuses: ["ACTIVE", "FROZEN", "DELETED"],
          userIssue: "PandaNotFound",
        },
      }),
    );
  });

  it("retires cards that the provider canceled", async () => {
    vi.spyOn(panda, "getCard").mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, status: "canceled" }));
    const update = vi.spyOn(database, "update");

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-canceled" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: canceled, lastFour: "1212", mode: 0, status: "DELETED", productId: PLATINUM_PRODUCT_ID },
      { ...profile, cardId: retired, lastFour: "1515", mode: 0, status: "DELETED", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(update).toHaveBeenCalledOnce();
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: getAddress(padHex("0xca7da", { size: 20 })),
      event: "CardDeleted",
      properties: { cardId: canceled, source: null },
    });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, canceled) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
  });

  it("tracks no deletion when the canceled card is deleted while listing", async () => {
    vi.spyOn(panda, "getCard").mockImplementation(async (id) => {
      await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, id));
      return { ...cardTemplate, id, status: "canceled" };
    });

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-raced" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: raced, lastFour: "1818", mode: 0, status: "DELETED", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(segment.track).not.toHaveBeenCalled();
  });

  it.each(tenants)("returns only $own cards", async ({ isBase, card, lastFour }) => {
    mocks.isBase.mockReturnValue(isBase);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-tenants" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: card, lastFour, mode: 0, status: "ACTIVE", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith(card);
  });

  it("skips legacy cards", async () => {
    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-legacy" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...profile, cardId: current, lastFour: "1717", mode: 0, status: "ACTIVE", productId: PLATINUM_PRODUCT_ID },
    ]);
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith(current);
  });

  it("returns empty list when user has no cards", async () => {
    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-empty" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([]);
    expect(panda.getUser).not.toHaveBeenCalled();
  });

  it("returns 500 no credential when credential does not exist", async () => {
    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-missing" } });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    expect(panda.getUser).not.toHaveBeenCalled();
    expect(panda.getCard).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 403 no panda when credential has no panda id", async () => {
    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-no-panda" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
  });

  it("returns 403 offboarded and captures when panda user of a live card is not found", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-frozen" }),
    );
    vi.spyOn(panda, "getUser").mockRejectedValue(error);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-frozen" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("ca7d0000-0000-4000-8000-000000000006");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({
        level: "warning",
        fingerprint: ["{{ default }}", "PandaNotFound"],
        extra: {
          cardIds: ["ca7d0000-0000-4000-8000-000000000006"],
          credentialId: "cards-frozen",
          pandaId: "cards-frozen",
          statuses: ["FROZEN"],
          userIssue: "PandaNotFound",
        },
      }),
    );
  });

  it("returns no cards when the holder of every deleted card is not found", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(panda, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-retired" }),
    );
    vi.spyOn(panda, "getUser").mockRejectedValue(error);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-retired" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([]);
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("ca7d0000-0000-4000-8000-000000000009");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardIds: ["ca7d0000-0000-4000-8000-000000000009"],
        credentialId: "cards-retired",
        pandaId: "cards-retired",
        statuses: ["DELETED"],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 no panda and captures when user with active card is not approved", async () => {
    vi.spyOn(panda, "getUser").mockRejectedValue(notApproved);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(panda.getCard).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      notApproved,
      expect.objectContaining({
        level: "warning",
        fingerprint: ["{{ default }}", "PandaForbidden"],
        extra: {
          cardIds: [first, second, third],
          credentialId: "cards",
          pandaId: "cards",
          statuses: ["ACTIVE", "FROZEN", "DELETED"],
          userIssue: "PandaForbidden",
        },
      }),
    );
  });

  it("returns 403 no panda without capture when user with frozen cards is not approved", async () => {
    vi.spyOn(panda, "getUser").mockRejectedValue(notApproved);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards-frozen" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("ca7d0000-0000-4000-8000-000000000006");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("lists cards of another holder without looking up the credential panda user", async () => {
    vi.spyOn(panda, "getCard").mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "holder" }));
    vi.spyOn(panda, "getUser").mockImplementation((id) =>
      id === "holder"
        ? Promise.resolve({ ...userTemplate, id, firstName: "Card", lastName: "Holder" })
        : Promise.reject(notApproved),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: first,
        displayName: "Card Holder",
        lastFour: "1111",
        mode: 0,
        status: "ACTIVE",
        productId: SIGNATURE_PRODUCT_ID,
      },
      {
        ...profile,
        cardId: second,
        displayName: "Card Holder",
        lastFour: "2222",
        mode: 3,
        status: "FROZEN",
        productId: PLATINUM_PRODUCT_ID,
      },
      {
        ...profile,
        cardId: third,
        displayName: "Card Holder",
        lastFour: "3333",
        mode: 0,
        status: "DELETED",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(panda.getUser).toHaveBeenCalledExactlyOnceWith("holder");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when getUser fails with an unexpected error", async () => {
    vi.spyOn(panda, "getUser").mockRejectedValue(new HTTPException(500, { message: "unexpected panda failure" }));

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(500);
  });

  it("throws when getUser fails with a provider error", async () => {
    vi.spyOn(panda, "getUser").mockRejectedValue(new ServiceError("Panda", 500, "internal error"));

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(500);
    expect(panda.getCard).toHaveBeenCalledTimes(3);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", new ServiceError("Panda", 404, "", "GoneError")],
    ["unapproved", new ServiceError("Panda", 403, "", "DeniedError", "user not approved")],
  ])("throws when the %s panda user has an unknown error name", async (_, error) => {
    vi.spyOn(panda, "getUser").mockRejectedValue(error);

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(500);
    expect(panda.getCard).toHaveBeenCalledTimes(3);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when panda user is forbidden for another reason", async () => {
    vi.spyOn(panda, "getUser").mockRejectedValue(
      new ServiceError("Panda", 403, '{"message":"Forbidden","error":"ForbiddenError"}', "ForbiddenError", "Forbidden"),
    );

    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "cards" } });

    expect(response.status).toBe(500);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("base program", () => {
  beforeAll(async () => {
    const publicKey = new Uint8Array();
    const factory = exaAccountFactoryAddress;
    await database.insert(credentials).values([
      {
        id: "cards-both",
        publicKey,
        factory,
        account: padHex("0xca7db1", { size: 20 }),
        pandaId: "cards-both-home",
        otherPandaId: "cards-both-base",
      },
      { id: "cards-base", publicKey, factory, account: padHex("0xca7db2", { size: 20 }), otherPandaId: "cards-base" },
      {
        id: "cards-base-retired",
        publicKey,
        factory,
        account: padHex("0xca7db4", { size: 20 }),
        otherPandaId: "cards-base-retired",
      },
      {
        id: "cards-order",
        publicKey,
        factory,
        account: padHex("0xca7db3", { size: 20 }),
        pandaId: "cards-order-home",
        otherPandaId: "cards-order-base",
      },
      {
        id: "cards-mixed",
        publicKey,
        factory,
        account: padHex("0xca7db5", { size: 20 }),
        pandaId: "cards-mixed-home",
        otherPandaId: "cards-mixed-base",
      },
    ]);
    await database.insert(cards).values([
      { id: "ca7db000-0000-4000-8000-000000000001", credentialId: "cards-both", tenant: "OP", lastFour: "1001" },
      { id: "ca7db000-0000-4000-8000-000000000002", credentialId: "cards-both", tenant: "BASE", lastFour: "1002" },
      { id: "ca7db000-0000-4000-8000-000000000003", credentialId: "cards-base", tenant: "BASE", lastFour: "1003" },
      { id: "ca7db000-0000-4000-8000-000000000004", credentialId: "cards-base", tenant: "OP", lastFour: "1004" },
      { id: "ca7db000-0000-4000-8000-000000000005", credentialId: "cards-order", tenant: "BASE", lastFour: "1005" },
      { id: "ca7db000-0000-4000-8000-000000000006", credentialId: "cards-order", tenant: "OP", lastFour: "1006" },
      {
        id: "ca7db000-0000-4000-8000-000000000007",
        credentialId: "cards-base-retired",
        tenant: "BASE",
        lastFour: "1007",
        status: "DELETED",
      },
      { id: "ca7db000-0000-4000-8000-000000000008", credentialId: "cards-mixed", tenant: "OP", lastFour: "1008" },
      {
        id: "ca7db000-0000-4000-8000-000000000009",
        credentialId: "cards-mixed",
        tenant: "BASE",
        lastFour: "1009",
        status: "DELETED",
      },
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it("lists cards of both programs with each program's user", async () => {
    const homeCard = vi
      .spyOn(programs, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-both-home" }));
    const homeUser = vi.spyOn(programs, "getUser").mockResolvedValueOnce(userTemplate);
    const baseCard = vi
      .spyOn(baseProgram, "getCard")
      .mockImplementation((id) =>
        Promise.resolve({ ...cardTemplate, id, type: "physical", userId: "cards-both-base" }),
      );
    const baseUser = vi.spyOn(baseProgram, "getUser").mockResolvedValueOnce({ ...userTemplate, firstName: "Base" });

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-both" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: "ca7db000-0000-4000-8000-000000000001",
        lastFour: "1001",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
      {
        ...profile,
        displayName: "Base Last",
        type: "physical",
        cardId: "ca7db000-0000-4000-8000-000000000002",
        lastFour: "1002",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(homeUser).toHaveBeenCalledExactlyOnceWith("cards-both-home");
    expect(baseUser).toHaveBeenCalledExactlyOnceWith("cards-both-base");
    expect(homeCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000001");
    expect(baseCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000002");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("lists home program cards first", async () => {
    vi.spyOn(programs, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-order-home" }),
    );
    vi.spyOn(programs, "getUser").mockResolvedValueOnce(userTemplate);
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-order-base" }),
    );
    vi.spyOn(baseProgram, "getUser").mockResolvedValueOnce(userTemplate);

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-order" } });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { lastFour: string }[]).map(({ lastFour }) => lastFour)).toStrictEqual([
      "1006",
      "1005",
    ]);
  });

  it("skips cards of a program the user is not on", async () => {
    const homeCard = vi.spyOn(programs, "getCard");
    const homeUser = vi.spyOn(programs, "getUser");
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-base" }),
    );
    vi.spyOn(baseProgram, "getUser").mockResolvedValueOnce(userTemplate);

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-base" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: "ca7db000-0000-4000-8000-000000000003",
        lastFour: "1003",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(homeUser).not.toHaveBeenCalled();
    expect(homeCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("lists cards of other holders in each program without looking up the user", async () => {
    vi.spyOn(programs, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "home-holder" }),
    );
    const homeUser = vi
      .spyOn(programs, "getUser")
      .mockImplementation((id) =>
        id === "home-holder" ? Promise.resolve({ ...userTemplate, id }) : Promise.reject(notApproved),
      );
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "base-holder" }),
    );
    const baseUser = vi
      .spyOn(baseProgram, "getUser")
      .mockImplementation((id) =>
        id === "base-holder"
          ? Promise.resolve({ ...userTemplate, id, firstName: "Base" })
          : Promise.reject(notApproved),
      );

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-both" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: "ca7db000-0000-4000-8000-000000000001",
        lastFour: "1001",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
      {
        ...profile,
        displayName: "Base Last",
        cardId: "ca7db000-0000-4000-8000-000000000002",
        lastFour: "1002",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(homeUser).toHaveBeenCalledExactlyOnceWith("home-holder");
    expect(baseUser).toHaveBeenCalledExactlyOnceWith("base-holder");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 403 offboarded when no program knows the holder of a live card", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(baseProgram, "getUser").mockRejectedValueOnce(error);
    const getCard = vi
      .spyOn(baseProgram, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-base" }));

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-base" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(getCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000003");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardIds: ["ca7db000-0000-4000-8000-000000000003"],
        credentialId: "cards-base",
        pandaId: "cards-base",
        statuses: ["ACTIVE"],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 offboarded when one program loses the holder of a live card", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(programs, "getUser").mockRejectedValueOnce(error);
    const homeCard = vi
      .spyOn(programs, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-both-home" }));
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-both-base" }),
    );
    vi.spyOn(baseProgram, "getUser").mockResolvedValue(userTemplate);

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-both" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(homeCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000001");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardIds: ["ca7db000-0000-4000-8000-000000000001"],
        credentialId: "cards-both",
        pandaId: "cards-both-home",
        statuses: ["ACTIVE"],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("skips cards of a program that no longer approves the holder of a live card", async () => {
    vi.spyOn(programs, "getUser").mockRejectedValueOnce(notApproved);
    const homeCard = vi
      .spyOn(programs, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-both-home" }));
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-both-base" }),
    );
    vi.spyOn(baseProgram, "getUser").mockResolvedValue({ ...userTemplate, firstName: "Base" });

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-both" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        displayName: "Base Last",
        cardId: "ca7db000-0000-4000-8000-000000000002",
        lastFour: "1002",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(homeCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000001");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      notApproved,
      expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "PandaForbidden"] }),
    );
  });

  it("returns 403 no panda when no program approves the holder of a live card", async () => {
    vi.spyOn(programs, "getUser").mockRejectedValueOnce(notApproved);
    vi.spyOn(programs, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-both-home" }),
    );
    vi.spyOn(baseProgram, "getUser").mockRejectedValueOnce(notApproved);
    vi.spyOn(baseProgram, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-both-base" }),
    );

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-both" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
  });

  it("skips deleted cards of a program whose holder is not found", async () => {
    const error = new ServiceError("Panda", 404, "", "NotFoundError");
    vi.spyOn(programs, "getCard").mockImplementation((id) =>
      Promise.resolve({ ...cardTemplate, id, userId: "cards-mixed-home" }),
    );
    vi.spyOn(programs, "getUser").mockResolvedValue(userTemplate);
    vi.spyOn(baseProgram, "getUser").mockRejectedValueOnce(error);
    const baseCard = vi
      .spyOn(baseProgram, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-mixed-base" }));

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-mixed" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        ...profile,
        cardId: "ca7db000-0000-4000-8000-000000000008",
        lastFour: "1008",
        mode: 0,
        status: "ACTIVE",
        productId: PLATINUM_PRODUCT_ID,
      },
    ]);
    expect(baseCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000009");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardIds: ["ca7db000-0000-4000-8000-000000000009"],
        credentialId: "cards-mixed",
        pandaId: "cards-mixed-base",
        statuses: ["DELETED"],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns no cards when no program knows the holder of deleted cards", async () => {
    vi.spyOn(baseProgram, "getUser").mockRejectedValueOnce(new ServiceError("Panda", 404, "", "NotFoundError"));
    const getCard = vi
      .spyOn(baseProgram, "getCard")
      .mockImplementation((id) => Promise.resolve({ ...cardTemplate, id, userId: "cards-base-retired" }));

    const response = await programsClient.index.$get({}, { headers: { "test-credential-id": "cards-base-retired" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([]);
    expect(getCard).toHaveBeenCalledExactlyOnceWith("ca7db000-0000-4000-8000-000000000007");
  });
});

const first = "ca7d0000-0000-4000-8000-000000000001";
const second = "ca7d0000-0000-4000-8000-000000000002";
const third = "ca7d0000-0000-4000-8000-000000000003";
const canceled = "ca7d0000-0000-4000-8000-000000000011";
const retired = "ca7d0000-0000-4000-8000-000000000014";
const current = "ca7d0000-0000-4000-8000-000000000015";
const raced = "ca7d0000-0000-4000-8000-000000000016";
const tenants = [
  { isBase: false, own: "OP", card: "ca7d0000-0000-4000-8000-000000000012", lastFour: "1313" },
  { isBase: true, own: "BASE", card: "ca7d0000-0000-4000-8000-000000000013", lastFour: "1414" },
] as const;

const cardTemplate = {
  expirationMonth: "9",
  expirationYear: "2029",
  last4: "7394",
  limit: { amount: 5000, frequency: "per24HourPeriod" },
  status: "active",
  type: "virtual",
  userId: "cards",
} as const;

const userTemplate = {
  applicationReason: "test",
  applicationStatus: "approved",
  email: "email@example.com",
  firstName: "First",
  id: "cards",
  isActive: true,
  lastName: "Last",
  phoneCountryCode: "AR",
  phoneNumber: "1234567890",
} as const;

const profile = {
  displayName: "First Last",
  expirationMonth: "9",
  expirationYear: "2029",
  type: "virtual",
  limit: { amount: 5000, frequency: "per24HourPeriod" },
};

const notApproved = new ServiceError(
  "Panda",
  403,
  '{"message":"User exists but is not approved yet","error":"ForbiddenError","statusCode":403}',
  "ForbiddenError",
  "User exists but is not approved yet",
);

const mocks = vi.hoisted(() => ({ isBase: vi.fn<(base: boolean) => boolean>() }));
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
  mocks.isBase.mockReset().mockImplementation((value) => value);
});
