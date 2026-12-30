import "../mocks/auth";
import "../mocks/panda";
import "../mocks/persona";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import { captureException, setContext, spanToJSON, startSpan } from "@sentry/node";
import canonicalize from "canonicalize";
import { eq } from "drizzle-orm";
import { testClient } from "hono/testing";
import crypto from "node:crypto";
import { env } from "node:process";
import { v5 } from "uuid";
import { nonEmpty, parse, pipe, string } from "valibot";
import { getAddress, padHex, sha256, zeroAddress } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { mainnet, moonbeamDev } from "viem/chains";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import domain from "@exactly/common/domain";
import chain, { exaAccountFactoryAddress, exaPluginAddress } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import route from "../../api/kyc";
import database, { credentials, organizations, sources } from "../../database";
import authenticate from "../../middleware/auth";
import createAuth from "../../utils/auth";
import authSecret from "../../utils/authSecret";
import createPanda, * as Panda from "../../utils/panda";
import createPersona, {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  CRYPTOMATE_TEMPLATE,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
  type Inquiry,
  type UnknownAccountOutput,
} from "../../utils/persona";
import publicClient from "../../utils/publicClient";
import createManteca from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";

import type * as v from "valibot";

const auth = createAuth(database, authSecret);
const panda = Object.assign(
  createPanda({
    key: parse(pipe(string(), nonEmpty()), env.PANDA_API_KEY),
    url: parse(pipe(string(), nonEmpty()), env.PANDA_API_URL),
  }),
  Panda,
);
const persona = createPersona(
  parse(pipe(string(), nonEmpty()), env.PERSONA_API_KEY),
  parse(pipe(string(), nonEmpty()), env.PERSONA_URL),
);
const manteca = createManteca(
  parse(pipe(string(), nonEmpty()), env.MANTECA_API_KEY),
  parse(pipe(string(), nonEmpty()), env.MANTECA_API_URL),
);
const app = route({
  auth: authenticate("", {} as never),
  business: true,
  database,
  manteca,
  panda,
  persona,
  redis,
  segment: createSegment("segment"),
});
const appClient = testClient(app);

vi.mock("@sentry/node", { spy: true });

describe("authenticated", () => {
  beforeEach(async () => {
    await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const keys = await Promise.all(
      ["bob", "bob-business", "bob-panda-business"].map((id) => redis.keys(`kyc:inquiry:${id}:*`)),
    );
    await Promise.all(keys.flat().map((key) => redis.del(key)));
  });

  describe("basic scope", () => {
    describe("getting kyc", () => {
      it("is the default scope", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "bob" } });

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      });

      it("returns ok kyc approved with country code when panda id is present", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        const getInquiry = vi.spyOn(persona, "getInquiry");
        const getUnknownAccount = vi
          .spyOn(persona, "getUnknownAccount")
          .mockResolvedValueOnce({ data: [basicAccount] });

        const response = await appClient.index.$get(
          { query: { countryCode: "true", scope: "basic" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(getUnknownAccount).toHaveBeenCalledExactlyOnceWith("bob");
        expect(getInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe("AR");
        expect(response.status).toBe(200);
      });

      it("returns country code when legacy account lacks basic fields", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({
            data: [
              {
                id: "acc-legacy",
                type: "account",
                attributes: {
                  "country-code": "AR",
                  "email-address": null,
                  "name-first": null,
                  fields: { name: { value: { first: { value: null }, last: { value: null } } }, bridge_enable: null },
                },
              },
            ],
          }),
        );

        const response = await appClient.index.$get(
          { query: { countryCode: "true", scope: "basic" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(fetchSpy).toHaveBeenCalledOnce();
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe("AR");
        expect(captureException).not.toHaveBeenCalled();
        expect(response.status).toBe(200);
      });

      it("returns ok without country code when account is missing", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [] });

        const response = await appClient.index.$get(
          { query: { countryCode: "true", scope: "basic" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBeNull();
        expect(captureException).not.toHaveBeenCalled();
        expect(response.status).toBe(200);
      });

      it("returns ok without country code when account fetch fails", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        const error = new Error("network error");
        vi.spyOn(persona, "getUnknownAccount").mockRejectedValueOnce(error);

        const response = await appClient.index.$get(
          { query: { countryCode: "true", scope: "basic" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBeNull();
        expect(captureException).toHaveBeenCalledWith(error, {
          level: "error",
          contexts: { details: { credentialId: "bob", scope: "basic" } },
        });
        expect(response.status).toBe(200);
      });

      it("returns ok code when account has all fields", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
      });

      it("returns not started when inquiry is not found", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns ok and sends sentry error if template is required but inquiry is approved", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: PANDA_TEMPLATE, referenceId: "bob" } },
        });
      });

      it.each([
        { name: "skips sentry error while persona updates the account", age: 1000, reported: false },
        { name: "sends sentry error when the account is still not updated", age: 600_000, reported: true },
      ])("$name", async ({ age, reported }) => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: {
            ...personaTemplate.attributes,
            status: "approved",
            "decisioned-at": new Date(Date.now() - age).toISOString(),
          },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          reported
            ? [
                [
                  new Error("inquiry approved but account not updated"),
                  { level: "error", contexts: { inquiry: { templateId: PANDA_TEMPLATE, referenceId: "bob" } } },
                ],
              ]
            : [],
        );
      });

      it("returns not started when inquiry is created", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "created" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns not started when inquiry is pending", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns not started when inquiry is expired", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "expired" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns processing when inquiry is completed", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "completed" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it("returns processing when inquiry needs review", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "needs_review" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it("returns not started when inquiry failed", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "failed" },
        });
        const getFailedInquiries = vi
          .spyOn(persona, "getFailedInquiries")
          .mockResolvedValueOnce([failedInquiry, failedInquiry]);

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        expect(getFailedInquiries).toHaveBeenCalledWith("bob", PANDA_TEMPLATE, 3);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns bad kyc when inquiry failed three times", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "failed" },
        });
        const getFailedInquiries = vi
          .spyOn(persona, "getFailedInquiries")
          .mockResolvedValueOnce([failedInquiry, failedInquiry, failedInquiry]);

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        expect(getFailedInquiries).toHaveBeenCalledWith("bob", PANDA_TEMPLATE, 3);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(response.status).toBe(400);
      });

      it("returns bad kyc when inquiry is declined", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(response.status).toBe(400);
      });
    });

    describe("posting kyc", () => {
      it("is the default scope", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        await appClient.index.$post(
          { json: {} },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      });

      it("returns already approved when account has all fields", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
      });

      it("returns already approved and sends sentry error when template is required but inquiry is approved", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: PANDA_TEMPLATE, referenceId: "bob" } },
        });
      });

      it("skips sentry error while persona updates the account", async () => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved", "decisioned-at": new Date().toISOString() },
        });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns session token when creating inquiry", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));

        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);

        const { data, response } = await startSpan({ name: "kyc" }, async (span) => ({
          response: await appClient.index.$post(
            { json: { scope: "basic" } },
            { headers: { "test-credential-id": "bob" } },
          ),
          data: spanToJSON(span).attributes,
        }));

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(createInquiry).toHaveBeenCalledWith(
          "bob",
          PANDA_TEMPLATE,
          undefined,
          undefined,
          `bob:${PANDA_TEMPLATE}:initial:0`,
        );
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
        expect(data["exa.inquiryId"]).toBe(resumeTemplate.data.id);
      });

      it("returns session token when resuming created inquiry", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "created" },
        });
        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when resuming pending inquiry", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });
        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when resuming expired inquiry", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "expired" },
        });
        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when creating inquiry after failed inquiry", async () => {
        const sessionToken = "persona-session-token";
        const failedId = `failed-${crypto.randomUUID()}`;
        const retryId = `retry-${crypto.randomUUID()}`;

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          data: { ...resumeTemplate.data, id: retryId },
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({ ...failedInquiry, id: failedId });
        const getFailedInquiries = vi.spyOn(persona, "getFailedInquiries").mockResolvedValueOnce([failedInquiry]);
        const createInquiry = vi
          .spyOn(persona, "createInquiry")
          .mockResolvedValueOnce({ data: { ...inquiry.data, id: retryId } });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        expect(getFailedInquiries).toHaveBeenCalledWith("bob", PANDA_TEMPLATE, 3);
        expect(createInquiry.mock.calls).toStrictEqual([
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:0`],
        ]);
        await expect(response.json()).resolves.toStrictEqual({ type: "persona", sessionToken, inquiryId: retryId });
        expect(response.status).toBe(200);
        await expect(redis.get(`kyc:inquiry:bob:${PANDA_TEMPLATE}:${failedId}`)).resolves.toBe(retryId);
        await expect(redis.ttl(`kyc:inquiry:bob:${PANDA_TEMPLATE}:${failedId}`)).resolves.toBeGreaterThan(60);
      });

      it("creates one inquiry when retrying a failed inquiry concurrently", async () => {
        const failedId = `failed-${crypto.randomUUID()}`;
        const retryId = `retry-${crypto.randomUUID()}`;
        const attempts = 10;
        let settled = 0;
        let created!: () => void;
        const losers = new Promise<void>((resolve) => {
          created = resolve;
        });

        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({ ...failedInquiry, id: failedId });
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failedInquiry, failedInquiry]);
        const resumeInquiry = vi
          .spyOn(persona, "resumeInquiry")
          .mockResolvedValue({ ...resumeTemplate, data: { ...resumeTemplate.data, id: retryId } });
        const createInquiry = vi.spyOn(persona, "createInquiry").mockImplementation(async () => {
          await losers;
          return { data: { ...inquiry.data, id: retryId } };
        });

        const responses = await Promise.all(
          Array.from({ length: attempts }, () =>
            appClient.index
              .$post({ json: { scope: "basic" } }, { headers: { "test-credential-id": "bob" } })
              .then(async (response) => ({ status: response.status, body: (await response.json()) as unknown }))
              .finally(() => {
                if (++settled === attempts - 1) created();
              }),
          ),
        );
        const later = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(createInquiry.mock.calls).toStrictEqual([
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:0`],
        ]);
        expect(responses.filter(({ status }) => status === 409)).toStrictEqual(
          Array.from({ length: attempts - 1 }, () => ({ status: 409, body: { code: "processing" } })),
        );
        expect(responses.filter(({ status }) => status === 200)).toStrictEqual([
          {
            status: 200,
            body: { type: "persona", sessionToken: resumeTemplate.meta["session-token"], inquiryId: retryId },
          },
        ]);
        await expect(later.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken: resumeTemplate.meta["session-token"],
          inquiryId: retryId,
        });
        expect(later.status).toBe(200);
        expect(resumeInquiry).toHaveBeenCalledTimes(2);
        expect(resumeInquiry).toHaveBeenNthCalledWith(2, retryId);
      });

      it.each([
        ["a timeout", new Error("persona timeout")],
        ["a rate limit", new ServiceError("Persona", 429, "too many requests")],
        ["a gateway error", new ServiceError("Persona", 503, "service unavailable")],
      ])("retries with the same attempt after %s", async (_, error) => {
        const failedId = `failed-${crypto.randomUUID()}`;
        const retryId = `retry-${crypto.randomUUID()}`;
        const key = `kyc:inquiry:bob:${PANDA_TEMPLATE}:${failedId}`;
        const attempt = ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:0`];
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({ ...failedInquiry, id: failedId });
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failedInquiry]);
        const createInquiry = vi
          .spyOn(persona, "createInquiry")
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce({ data: { ...inquiry.data, id: retryId } });
        const resumeInquiry = vi
          .spyOn(persona, "resumeInquiry")
          .mockResolvedValueOnce({ ...resumeTemplate, data: { ...resumeTemplate.data, id: retryId } });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );
        const pending = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );
        await expect(redis.get(key)).resolves.toBe("");
        await expect(redis.ttl(key)).resolves.toBeLessThanOrEqual(60);
        await expect(redis.exists(`${key}:generation`)).resolves.toBe(0);
        await redis.expire(key, 0);
        const retry = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(pending.status).toBe(409);
        await expect(pending.json()).resolves.toStrictEqual({ code: "processing" });
        expect(retry.status).toBe(200);
        await expect(retry.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken: resumeTemplate.meta["session-token"],
          inquiryId: retryId,
        });
        expect(createInquiry.mock.calls).toStrictEqual([attempt, attempt]);
        expect(resumeInquiry).toHaveBeenCalledExactlyOnceWith(retryId);
        expect(captureException).not.toHaveBeenCalled();
        await expect(redis.get(key)).resolves.toBe(retryId);
      });

      it("retries with a new attempt after persona rejects the inquiry creation", async () => {
        const failedId = `failed-${crypto.randomUUID()}`;
        const retryId = `retry-${crypto.randomUUID()}`;
        const key = `kyc:inquiry:bob:${PANDA_TEMPLATE}:${failedId}`;
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({ ...failedInquiry, id: failedId });
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failedInquiry]);
        const createInquiry = vi
          .spyOn(persona, "createInquiry")
          .mockRejectedValueOnce(new ServiceError("Persona", 500, "internal error"))
          .mockResolvedValueOnce({ data: { ...inquiry.data, id: retryId } });
        const resumeInquiry = vi
          .spyOn(persona, "resumeInquiry")
          .mockResolvedValueOnce({ ...resumeTemplate, data: { ...resumeTemplate.data, id: retryId } });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );
        await expect(redis.exists(key)).resolves.toBe(0);
        await expect(redis.get(`${key}:generation`)).resolves.toBe("1");
        await expect(redis.ttl(`${key}:generation`)).resolves.toBeGreaterThan(60);
        const retry = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(retry.status).toBe(200);
        await expect(retry.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken: resumeTemplate.meta["session-token"],
          inquiryId: retryId,
        });
        expect(createInquiry.mock.calls).toStrictEqual([
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:0`],
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:1`],
        ]);
        expect(resumeInquiry).toHaveBeenCalledExactlyOnceWith(retryId);
        expect(captureException).not.toHaveBeenCalled();
        await expect(redis.get(key)).resolves.toBe(retryId);
      });

      it("renews the attempt generation when reusing it", async () => {
        const failedId = `failed-${crypto.randomUUID()}`;
        const retryId = `retry-${crypto.randomUUID()}`;
        const key = `kyc:inquiry:bob:${PANDA_TEMPLATE}:${failedId}`;
        await redis.set(`${key}:generation`, "1", "EX", 1);
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({ ...failedInquiry, id: failedId });
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failedInquiry]);
        const createInquiry = vi
          .spyOn(persona, "createInquiry")
          .mockResolvedValueOnce({ data: { ...inquiry.data, id: retryId } });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          data: { ...resumeTemplate.data, id: retryId },
        });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(createInquiry.mock.calls).toStrictEqual([
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:${failedId}:1`],
        ]);
        await expect(redis.get(`${key}:generation`)).resolves.toBe("1");
        await expect(redis.ttl(`${key}:generation`)).resolves.toBeGreaterThan(60);
      });

      it("creates one first inquiry when posting concurrently", async () => {
        const createdId = `created-${crypto.randomUUID()}`;
        const attempts = 10;
        let settled = 0;
        let created!: () => void;
        const losers = new Promise<void>((resolve) => {
          created = resolve;
        });

        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getFailedInquiries = vi.spyOn(persona, "getFailedInquiries");
        const resumeInquiry = vi
          .spyOn(persona, "resumeInquiry")
          .mockResolvedValue({ ...resumeTemplate, data: { ...resumeTemplate.data, id: createdId } });
        const createInquiry = vi.spyOn(persona, "createInquiry").mockImplementation(async () => {
          await losers;
          return { data: { ...inquiry.data, id: createdId } };
        });

        const responses = await Promise.all(
          Array.from({ length: attempts }, () =>
            appClient.index
              .$post({ json: { scope: "basic" } }, { headers: { "test-credential-id": "bob" } })
              .then(async (response) => ({ status: response.status, body: (await response.json()) as unknown }))
              .finally(() => {
                if (++settled === attempts - 1) created();
              }),
          ),
        );

        expect(createInquiry.mock.calls).toStrictEqual([
          ["bob", PANDA_TEMPLATE, undefined, undefined, `bob:${PANDA_TEMPLATE}:initial:0`],
        ]);
        expect(responses.filter(({ status }) => status === 409)).toStrictEqual(
          Array.from({ length: attempts - 1 }, () => ({ status: 409, body: { code: "processing" } })),
        );
        expect(responses.filter(({ status }) => status === 200)).toStrictEqual([
          {
            status: 200,
            body: { type: "persona", sessionToken: resumeTemplate.meta["session-token"], inquiryId: createdId },
          },
        ]);
        expect(resumeInquiry).toHaveBeenCalledExactlyOnceWith(createdId);
        expect(getFailedInquiries).not.toHaveBeenCalled();
        await expect(redis.get(`kyc:inquiry:bob:${PANDA_TEMPLATE}:initial`)).resolves.toBe(createdId);
      });

      it("returns failed kyc when inquiry failed three times", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "failed" },
        });
        const getFailedInquiries = vi
          .spyOn(persona, "getFailedInquiries")
          .mockResolvedValueOnce([failedInquiry, failedInquiry, failedInquiry]);
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        expect(getFailedInquiries).toHaveBeenCalledWith("bob", PANDA_TEMPLATE, 3);
        expect(createInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(response.status).toBe(400);
      });

      it("returns failed kyc when inquiry is declined", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(response.status).toBe(400);
      });

      it("returns processing when inquiry is completed", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "completed" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it("returns processing when inquiry needs review", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "needs_review" },
        });
        const response = await appClient.index.$post(
          { json: { scope: "basic" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });
    });
  });

  describe("isLegacy flow", () => {
    const legacyFactory = "0x0000000000000000000000000000000000001234";
    const legacyPlugin = "0x0000000000000000000000000000000000005678";

    beforeEach(async () => {
      await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
    });

    afterEach(() => vi.restoreAllMocks());

    it("skips legacy check when factory is current exaAccountFactory", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: exaAccountFactoryAddress })
        .where(eq(credentials.id, "bob"));
      const readContract = vi.spyOn(publicClient, "readContract");
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(readContract).not.toHaveBeenCalled();
      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(response.status).toBe(200);
    });

    it("returns not legacy when no plugins installed", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      const readContract = vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([]);
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(readContract).toHaveBeenCalledOnce();
      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(response.status).toBe(200);
    });

    it("returns not legacy when latest plugin is installed", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      const readContract = vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([exaPluginAddress]);
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(readContract).toHaveBeenCalledOnce();
      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(response.status).toBe(200);
    });

    it("returns legacy kyc when old plugin with approved cryptomate and no panda inquiry", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([legacyPlugin]);
      const getInquiry = vi.spyOn(persona, "getInquiry");
      getInquiry.mockImplementation((_credentialId, templateId) => {
        if (templateId === CRYPTOMATE_TEMPLATE) {
          return Promise.resolve({
            ...personaTemplate,
            attributes: { ...personaTemplate.attributes, status: "approved" },
          });
        }
        return Promise.resolve(undefined); // eslint-disable-line unicorn/no-useless-undefined
      });

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(getInquiry).toHaveBeenCalledWith("bob", CRYPTOMATE_TEMPLATE);
      expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
      await expect(response.json()).resolves.toStrictEqual({ code: "legacy kyc" });
      expect(response.status).toBe(200);
    });

    it("returns not legacy when old plugin with approved cryptomate but panda inquiry exists", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([legacyPlugin]);
      const getInquiry = vi.spyOn(persona, "getInquiry");
      getInquiry.mockImplementation((_credentialId, templateId) => {
        if (templateId === CRYPTOMATE_TEMPLATE) {
          return Promise.resolve({
            ...personaTemplate,
            attributes: { ...personaTemplate.attributes, status: "approved" },
          });
        }
        return Promise.resolve({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });
      });
      const getPendingInquiryTemplate = vi
        .spyOn(persona, "getPendingInquiryTemplate")
        .mockResolvedValueOnce(PANDA_TEMPLATE);

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(getInquiry).toHaveBeenCalledWith("bob", CRYPTOMATE_TEMPLATE);
      expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(response.status).toBe(400);
    });

    it("returns not legacy when old plugin with non-approved cryptomate inquiry", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([legacyPlugin]);
      const getInquiry = vi.spyOn(persona, "getInquiry");
      getInquiry.mockImplementation((_credentialId, templateId) => {
        if (templateId === CRYPTOMATE_TEMPLATE) {
          return Promise.resolve({
            ...personaTemplate,
            attributes: { ...personaTemplate.attributes, status: "pending" },
          });
        }
        return Promise.resolve(undefined); // eslint-disable-line unicorn/no-useless-undefined
      });
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(response.status).toBe(200);
    });

    it("returns not legacy when old plugin with no cryptomate inquiry", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, factory: legacyFactory })
        .where(eq(credentials.id, "bob"));
      vi.spyOn(publicClient, "readContract").mockResolvedValueOnce([legacyPlugin]);
      const getInquiry = vi.spyOn(persona, "getInquiry");
      getInquiry.mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      const response = await appClient.index.$get(
        { query: { scope: "basic" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "basic");
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(response.status).toBe(200);
    });
  });

  describe("manteca scope", () => {
    describe("getting kyc", () => {
      it("returns ok when account has all manteca fields", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
      });

      it("returns ok when account has all manteca fields and country code", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const unknownAccount = { data: [mantecaAccount] };
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce(unknownAccount);
        const evaluateAccount = vi.spyOn(persona, "evaluateAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getAccount = vi.spyOn(persona, "getAccount");

        const response = await appClient.index.$get(
          { query: { scope: "manteca", countryCode: "true" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("bob");
        expect(evaluateAccount).toHaveBeenCalledExactlyOnceWith(unknownAccount, "manteca");
        expect(getAccount).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe("AR");
        expect(response.status).toBe(200);
      });

      it("returns not supported when country is not allowed for manteca", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockRejectedValueOnce(new Error("not supported"));

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(response.status).toBe(400);
      });

      it("returns not started when manteca extra fields inquiry is not found", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(getInquiry).toHaveBeenCalledWith("bob", MANTECA_TEMPLATE_EXTRA_FIELDS);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns not started when manteca with id class inquiry is not found", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_WITH_ID_CLASS);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(getInquiry).toHaveBeenCalledWith("bob", MANTECA_TEMPLATE_WITH_ID_CLASS);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns ok and sends sentry error when manteca inquiry is approved but account not updated", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: MANTECA_TEMPLATE_EXTRA_FIELDS, referenceId: "bob" } },
        });
      });

      it("returns not started when manteca inquiry is pending", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns bad kyc when manteca inquiry is declined", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(response.status).toBe(400);
      });
    });

    describe("posting kyc", () => {
      it("returns already approved when account has all manteca fields", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
      });

      it("returns session token when creating manteca extra fields inquiry", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));

        const sessionToken = "manteca-session-token";

        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(createInquiry).toHaveBeenCalledWith(
          "bob",
          MANTECA_TEMPLATE_EXTRA_FIELDS,
          undefined,
          undefined,
          `bob:${MANTECA_TEMPLATE_EXTRA_FIELDS}:initial:0`,
        );
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when creating manteca with id class inquiry", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));

        const sessionToken = "manteca-id-session-token";

        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_WITH_ID_CLASS);
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(createInquiry).toHaveBeenCalledWith(
          "bob",
          MANTECA_TEMPLATE_WITH_ID_CLASS,
          undefined,
          undefined,
          `bob:${MANTECA_TEMPLATE_WITH_ID_CLASS}:initial:0`,
        );
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when resuming pending manteca inquiry", async () => {
        const sessionToken = "resume-manteca-session-token";

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(getInquiry).toHaveBeenCalledWith("bob", MANTECA_TEMPLATE_EXTRA_FIELDS);
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns failed when manteca inquiry is declined", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        expect(getInquiry).toHaveBeenCalledWith("bob", MANTECA_TEMPLATE_EXTRA_FIELDS);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(response.status).toBe(400);
      });

      it("returns already approved and sends sentry error when manteca inquiry is approved but account not updated", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "manteca" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "manteca");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: MANTECA_TEMPLATE_EXTRA_FIELDS, referenceId: "bob" } },
        });
      });
    });
  });

  describe("bridge scope", () => {
    describe("getting kyc", () => {
      it("returns ok when account has a supported document", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
      });

      it("returns ok with country code header when account has a supported document", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [basicAccount] });
        const getAccount = vi.spyOn(persona, "getAccount");

        const response = await appClient.index.$get(
          { query: { scope: "bridge", countryCode: "true" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("bob");
        expect(getAccount).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe("AR");
        expect(response.status).toBe(200);
      });

      it("returns not supported when documents only have unsupported id classes", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockRejectedValueOnce(new Error("not supported"));

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(response.status).toBe(400);
      });

      it("returns not started when panda inquiry is not required", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns ok and sends sentry error when inquiry is approved but account not updated", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: PANDA_TEMPLATE, referenceId: "bob" } },
        });
      });

      it("returns not started when inquiry is pending", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns bad kyc when bridge inquiry is declined", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$get(
          { query: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(response.status).toBe(400);
      });
    });

    describe("posting kyc", () => {
      it("returns already approved when account has a supported document", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
      });

      it("returns not supported when documents only have unsupported id classes", async () => {
        vi.spyOn(persona, "getPendingInquiryTemplate").mockRejectedValueOnce(new Error("not supported"));

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(response.status).toBe(400);
      });

      it("returns session token when creating panda inquiry for bridge", async () => {
        await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));

        const sessionToken = "bridge-session-token";

        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        expect(createInquiry).toHaveBeenCalledWith(
          "bob",
          PANDA_TEMPLATE,
          undefined,
          undefined,
          `bob:${PANDA_TEMPLATE}:initial:0`,
        );
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns session token when resuming pending bridge inquiry", async () => {
        const sessionToken = "resume-bridge-session-token";

        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "pending" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({
          type: "persona",
          sessionToken,
          inquiryId: resumeTemplate.data.id,
        });
        expect(response.status).toBe(200);
      });

      it("returns failed when bridge inquiry is declined", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "declined" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        expect(getInquiry).toHaveBeenCalledWith("bob", PANDA_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(response.status).toBe(400);
      });

      it("returns already approved and sends sentry error when bridge inquiry is approved but account not updated", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValueOnce(PANDA_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });

        const response = await appClient.index.$post(
          { json: { scope: "bridge" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(getPendingInquiryTemplate).toHaveBeenCalledWith("bob", "bridge");
        await expect(response.json()).resolves.toStrictEqual({
          code: "already approved",
        });
        expect(response.status).toBe(400);
        expect(captureException).toHaveBeenCalledWith(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: PANDA_TEMPLATE, referenceId: "bob" } },
        });
      });
    });
  });

  describe("cardLimit scope", () => {
    beforeEach(async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
    });

    describe("getting kyc", () => {
      it("returns ok when persona account has card_limit_usd set", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "resolved" });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.status).toBe(200);
      });

      it("returns ok with country code header when persona account has card_limit_usd set", async () => {
        const unknownAccount = { data: [basicAccount] } satisfies UnknownAccountOutput;
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce(unknownAccount);
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "resolved" });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit", countryCode: "true" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(persona.getUnknownAccount).toHaveBeenCalledWith("bob");
        expect(persona.getCardLimitStatus).toHaveBeenCalledWith("bob", unknownAccount);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe("AR");
        expect(response.status).toBe(200);
      });

      it("omits country code header when basic account lookup fails", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockRejectedValueOnce(new Error("network error"));
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "resolved" });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit", countryCode: "true" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        expect(persona.getUnknownAccount).toHaveBeenCalledWith("bob");
        expect(persona.getCardLimitStatus).toHaveBeenCalledWith("bob", undefined);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBeNull();
        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "network error" }), {
          level: "error",
          contexts: { details: { credentialId: "bob", scope: "cardLimit" } },
        });
      });

      it("returns basic kyc required when basic kyc is not approved", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noTemplate" });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "no kyc" });
        expect(response.status).toBe(400);
      });

      it("returns not started when no inquiry exists", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noInquiry" });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("returns processing while the approved limit is not on the account yet", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({
          status: "approved",
          id: personaTemplate.id,
        });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["created", "expired", "pending"] as const)("returns not started when inquiry is %s", async (status) => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status, id: personaTemplate.id });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it.each(["completed", "needs_review"] as const)("returns processing when inquiry is %s", async (status) => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status, id: personaTemplate.id });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it.each(["declined", "failed"] as const)("returns bad kyc when inquiry is %s", async (status) => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status, id: personaTemplate.id });

        const response = await appClient.index.$get(
          { query: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob", SessionID: "fakeSession" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(response.status).toBe(400);
      });
    });

    describe("posting kyc", () => {
      const unknownAccount = { data: [basicAccount] } satisfies UnknownAccountOutput;

      beforeEach(() => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValue(unknownAccount);
      });

      it("returns already approved when persona account has card_limit_usd set", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "resolved" });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "already approved" });
        expect(response.status).toBe(400);
      });

      it("returns not started when basic kyc is not approved", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noTemplate" });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(response.status).toBe(400);
      });

      it("creates a new inquiry when none exists", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noInquiry" });
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("bob");
        expect(persona.getCardLimitStatus).toHaveBeenCalledExactlyOnceWith("bob", unknownAccount);
        expect(persona.createInquiry).toHaveBeenCalledWith("bob", CARD_LIMIT_TEMPLATE, undefined, {
          "name-first": "ALEXANDER J",
          "name-last": "SAMPLE",
        });
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: resumeTemplate.data.id,
          sessionToken,
          type: "persona",
        });
        expect(response.status).toBe(200);
      });

      it("creates inquiry without name when account is not found", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [] });
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noInquiry" });
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(persona.createInquiry).toHaveBeenCalledWith("bob", CARD_LIMIT_TEMPLATE, undefined, undefined);
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: resumeTemplate.data.id,
          sessionToken,
          type: "persona",
        });
        expect(response.status).toBe(200);
      });

      it.each(["created", "expired", "pending"] as const)("resumes a %s inquiry", async (status) => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status, id: personaTemplate.id });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: personaTemplate.id,
          sessionToken,
          type: "persona",
        });
        expect(response.status).toBe(200);
      });

      it.each(["declined", "failed"] as const)("returns failed for %s inquiry", async (status) => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status, id: personaTemplate.id });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(response.status).toBe(400);
      });

      it("returns processing while the approved limit is not on the account yet", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({
          status: "approved",
          id: personaTemplate.id,
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns processing for completed inquiry", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({
          status: "completed",
          id: personaTemplate.id,
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it("returns processing for needs_review inquiry", async () => {
        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({
          status: "needs_review",
          id: personaTemplate.id,
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "bob" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(response.status).toBe(400);
      });

      it("returns no credential for missing credential", async () => {
        const response = await appClient.index.$post(
          { json: { scope: "cardLimit" } },
          { headers: { "test-credential-id": "unknown" } },
        );

        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(response.status).toBe(500);
      });

      it("passes redirect uri to create inquiry", async () => {
        const sessionToken = "persona-session-token";

        vi.spyOn(persona, "getCardLimitStatus").mockResolvedValueOnce({ status: "noInquiry" });
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          ...resumeTemplate,
          meta: { ...resumeTemplate.meta, "session-token": sessionToken },
        });

        const response = await appClient.index.$post(
          { json: { scope: "cardLimit", redirectURI: "https://example.com" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(persona.createInquiry).toHaveBeenCalledWith("bob", CARD_LIMIT_TEMPLATE, "https://example.com", {
          "name-first": "ALEXANDER J",
          "name-last": "SAMPLE",
        });
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: resumeTemplate.data.id,
          sessionToken,
          type: "persona",
        });
        expect(response.status).toBe(200);
      });
    });
  });

  describe("pay scope", () => {
    const headers = { "test-credential-id": "bob", "time-zone": "America/Argentina/Buenos_Aires" };

    beforeEach(async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
      vi.spyOn(persona, "getAccount").mockResolvedValue(payAccount("pp", "AR"));
      vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
    });

    afterEach(async () => {
      await database
        .update(credentials)
        .set({ otherPandaId: null, salt: zeroAddress })
        .where(eq(credentials.id, "bob"));
    });

    it("starts the inquiry of a user without a document that pays there", async () => {
      vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
      vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

      const status = await appClient.index.$get({ query: { scope: "pay" } }, { headers });
      const response = await appClient.index.$post(
        { json: { scope: "pay", redirectURI: "https://exa.app" } },
        { headers },
      );

      expect(status.status).toBe(400);
      await expect(status.json()).resolves.toStrictEqual({ code: "not started" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        inquiryId: "test-id",
        sessionToken: "fakeSession",
        type: "persona",
      });
      expect(persona.getAccount).toHaveBeenCalledWith("bob", "pay");
      expect(persona.getLatestInquiry).toHaveBeenCalledWith("bob", PAY_TEMPLATE);
      expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith(
        "bob",
        PAY_TEMPLATE,
        "https://exa.app",
        undefined,
        `bob:${PAY_TEMPLATE}:initial:0`,
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["created", "pending", "expired"] as const)("resumes a %s inquiry", async (status) => {
      vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(payInquiry(status));
      const createInquiry = vi.spyOn(persona, "createInquiry");
      const resumeInquiry = vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

      expect(await payAnswers(headers)).toStrictEqual([
        [400, { code: "not started" }],
        [200, { inquiryId: "inq_pay", sessionToken: "fakeSession", type: "persona" }],
      ]);
      expect(resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_pay");
      expect(createInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a failed one can be retried", payInquiry("failed")],
      ["the document of an approved one doesn't pay there", payInquiry("approved")],
    ])("starts another inquiry when %s", async (_, latest) => {
      vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(latest);
      vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([payInquiry("failed")]);
      vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
      vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

      expect(await payAnswers(headers)).toStrictEqual([
        [400, { code: "not started" }],
        [200, { inquiryId: "test-id", sessionToken: "fakeSession", type: "persona" }],
      ]);
      expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith(
        "bob",
        PAY_TEMPLATE,
        undefined,
        undefined,
        `bob:${PAY_TEMPLATE}:inq_pay:0`,
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a document already pays there", payAccount("id", "AR"), undefined, "ok", "already approved"],
      ["an argentine license already pays there", payAccount("dl", "AR"), undefined, "ok", "already approved"],
      ["there is no persona account", undefined, undefined, "not supported", "not supported"],
      ["the inquiry is completed", undefined, payInquiry("completed"), "processing", "processing"],
      ["the inquiry is in review", undefined, payInquiry("needs_review"), "processing", "processing"],
      [
        "the approved document is still being added",
        undefined,
        payInquiry("approved", new Date().toISOString()),
        "processing",
        "processing",
      ],
      ["the inquiry is declined", undefined, payInquiry("declined"), "bad kyc", "failed"],
      ["too many inquiries failed", undefined, payInquiry("failed"), "bad kyc", "failed"],
    ] as const)("starts nothing when %s", async (reason, account, latest, status, code) => {
      if (account) vi.spyOn(persona, "getAccount").mockResolvedValue(account);
      if (reason === "there is no persona account") vi.spyOn(persona, "getAccount").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(latest);
      vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([
        payInquiry("failed"),
        payInquiry("failed"),
        payInquiry("failed"),
      ]);

      const createInquiry = vi.spyOn(persona, "createInquiry");
      const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

      expect(await payAnswers(headers)).toStrictEqual([
        [status === "ok" ? 200 : 400, { code: status }],
        [400, { code }],
      ]);
      expect(createInquiry).not.toHaveBeenCalled();
      expect(resumeInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["only brazilian documents in brazil", "America/Sao_Paulo"],
      ["pay isn't live there", "America/Montevideo"],
      ["no time zone", undefined],
      ["an unknown time zone", "Mars/Olympus"],
    ])("doesn't support %s", async (_, zone) => {
      vi.spyOn(persona, "getAccount").mockResolvedValue(payAccount("id", "BR"));

      expect(await payAnswers({ "test-credential-id": "bob", ...(zone && { "time-zone": zone }) })).toStrictEqual([
        [400, { code: "not supported" }],
        [400, { code: "not supported" }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("needs kyc and calls no provider", async () => {
      await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "bob"));

      expect(await payAnswers(headers)).toStrictEqual([
        [400, { code: "no kyc" }],
        [400, { code: "not started" }],
      ]);

      expect(manteca.getPayCountries).not.toHaveBeenCalled();
      expect(persona.getAccount).not.toHaveBeenCalled();
      expect(persona.getLatestInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("counts kyc on the other tenant", async () => {
      await database
        .update(credentials)
        .set({ pandaId: null, otherPandaId: "otherPandaId" })
        .where(eq(credentials.id, "bob"));

      const response = await appClient.index.$get({ query: { scope: "pay" } }, { headers });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("doesn't support a business account", async () => {
      await database.update(credentials).set({ salt: business }).where(eq(credentials.id, "bob"));

      expect(await payAnswers(headers)).toStrictEqual([
        [400, { code: "not supported" }],
        [400, { code: "not supported" }],
      ]);
      expect(persona.getAccount).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["countries", () => vi.spyOn(manteca, "getPayCountries").mockRejectedValue(new Error("down"))],
      ["account", () => vi.spyOn(persona, "getAccount").mockRejectedValue(new Error("down"))],
      ["inquiry", () => vi.spyOn(persona, "getLatestInquiry").mockRejectedValue(new Error("down"))],
    ])("fails when the %s read fails", async (_, fail) => {
      fail();
      const createInquiry = vi.spyOn(persona, "createInquiry");

      const responses = await Promise.all([
        appClient.index.$get({ query: { scope: "pay" } }, { headers }),
        appClient.index.$post({ json: { scope: "pay" } }, { headers }),
      ]);

      expect(responses.map(({ status }) => status)).toStrictEqual([500, 500]);
      expect(createInquiry).not.toHaveBeenCalled();
    });
  });

  describe("panda scope", () => {
    it("returns not started without a panda user", async () => {
      const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");

      const response = await getPersonal();

      expect(getApplicationStatus).not.toHaveBeenCalled();
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns not started when the issuer does not know the user", async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(panda, "getApplicationStatus").mockRejectedValue(
        new ServiceError("Panda", 404, '{"message":"application","error":"NotFoundError","statusCode":404}'),
      );

      const response = await getPersonal();

      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it.each([
      { name: "service error", error: new ServiceError("Panda", 503, "unavailable") },
      { name: "network error", error: new TypeError("fetch failed") },
    ])("throws when the issuer status read fails with a $name", async ({ error }) => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(panda, "getApplicationStatus").mockRejectedValue(error);

      const response = await getPersonal();

      expect(response.status).toBe(500);
    });

    it("returns ok when the issuer approves", async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      const getApplicationStatus = vi
        .spyOn(panda, "getApplicationStatus")
        .mockResolvedValue({ id: "pandaId", applicationStatus: "approved" });

      const response = await getPersonal();

      expect(getApplicationStatus).toHaveBeenCalledExactlyOnceWith("pandaId");
      expect(setContext).toHaveBeenLastCalledWith("panda", { reason: undefined, status: "approved" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });

    it.each(["denied", "locked", "canceled"] as const)(
      "returns denied when the issuer status is %s",
      async (status) => {
        await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
        vi.spyOn(panda, "getApplicationStatus").mockResolvedValue({
          id: "pandaId",
          applicationStatus: status,
          applicationReason: "WRONG_USER_REGION",
        });

        const response = await getPersonal();

        expect(setContext).toHaveBeenLastCalledWith("panda", { reason: "WRONG_USER_REGION", status });
        expect(captureException).not.toHaveBeenCalled();
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "denied", reason: "region" });
      },
    );

    it.each(["OTHER_REASON", undefined])("hides the issuer reason %s", async (applicationReason) => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValue({
        id: "pandaId",
        applicationStatus: "denied",
        applicationReason,
      });

      const response = await getPersonal();

      expect(setContext).toHaveBeenLastCalledWith("panda", { reason: applicationReason, status: "denied" });
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "denied", reason: "account" });
    });

    it("returns processing while the issuer decides", async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValue({ id: "pandaId", applicationStatus: "pending" });

      const response = await getPersonal();

      expect(setContext).toHaveBeenLastCalledWith("panda", { reason: undefined, status: "pending" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
    });

    it("answers when business is disabled", async () => {
      await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, "bob"));
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValue({ id: "pandaId", applicationStatus: "approved" });

      const response = await getPersonal(
        testClient(
          route({
            auth: authenticate("", {} as never),
            business: false,
            database,
            manteca,
            panda,
            persona,
            redis,
            segment: createSegment("segment"),
          }),
        ),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });

    it.each([
      { name: "home", pandaId: "homePandaId", otherPandaId: null, expected: "homePandaId" },
      { name: "base", pandaId: null, otherPandaId: "basePandaId", expected: "basePandaId" },
    ] as const)("reads partner applications on the $name program", async ({ pandaId, otherPandaId, expected }) => {
      const { default: createPrograms } = await vi.importActual<typeof Panda>("../../utils/panda");
      const programs = createPrograms(
        { key: "panda", url: "https://panda.test" },
        { key: "base", url: "https://base.panda.test" },
      );
      const baseProgram = programs.program("BASE");
      vi.spyOn(programs, "issuing").mockReturnValue("BASE");
      const [target, other] = otherPandaId ? [baseProgram, programs] : [programs, baseProgram];
      const getApplicationStatus = vi
        .spyOn(target, "getApplicationStatus")
        .mockResolvedValueOnce({ id: expected, applicationStatus: "approved" });
      const otherStatus = vi.spyOn(other, "getApplicationStatus");
      await database
        .update(credentials)
        .set({ pandaId, otherPandaId, source: "partner" })
        .where(eq(credentials.id, "bob"));

      const response = await getPersonal(
        testClient(
          route({
            auth: authenticate("", {} as never),
            business: true,
            database,
            manteca,
            panda: programs,
            persona,
            redis,
            segment: createSegment("segment"),
          }),
        ),
      );
      await database
        .update(credentials)
        .set({ pandaId: null, otherPandaId: null, source: null })
        .where(eq(credentials.id, "bob"));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getApplicationStatus).toHaveBeenCalledExactlyOnceWith(expected);
      expect(otherStatus).not.toHaveBeenCalled();
    });

    it("is not a scope to post", async () => {
      const response = await appClient.index.$post(
        // @ts-expect-error the post route has no panda scope
        { json: { scope: "panda" } },
        { headers: { "test-credential-id": "bob", SessionID: "fakeSession", "client-ip": "127.0.0.1" } },
      );

      expect(response.status).toBe(400);
    });
  });

  describe("panda-business scope", () => {
    const businessId = "bob-panda-business";
    const businessAccount = parse(Address, padHex("0xb0e", { size: 20 }));
    const legacyFactory = "0x0000000000000000000000000000000000001234";
    const businessFields = {
      business_name: "Account Acme",
      company_description: "Account software",
      company_industry_naics: "541511",
      company_registration_number: "123",
      company_tax_id: "456",
      company_website: "https://example.com",
      company_type: "corporation",
      company_expected_spend: 1000,
      ubo_name_1: "Jane",
      ubo_last_name_1: "Doe",
      ubo_birth_date: "1990-01-01",
      ubo_id_1: "123456789",
      ubo_country_id_1: "US",
      ubo_email_1: "jane@example.com",
      authorized_user_phone_country_code: "1",
      authorized_user_phone_number: "5555555555",
      terms_and_conditions: true,
      street_1_2: "1 Main St",
      city_2: "New York",
      subdivision_2: "NY",
      postal_code_2: "10001",
      country_code_2: "US",
      street_1_3: "1 Main St",
      city_3: "New York",
      subdivision_3: "NY",
      postal_code_3: "10001",
      country_code_3: "US",
    };
    const owner = {
      address: {
        line1: "1 Main St",
        line2: undefined,
        city: "New York",
        region: "NY",
        postalCode: "10001",
        countryCode: "US",
      },
      birthDate: "1990-01-01",
      countryOfIssue: "US",
      email: "jane@example.com",
      firstName: "Jane",
      lastName: "Doe",
      nationalId: "123456789",
    };
    const company = {
      name: "Account Acme",
      address: owner.address,
      entity: {
        name: "Account Acme",
        description: "Account software",
        industry: "541511",
        registrationNumber: "123",
        taxId: "456",
        website: "https://example.com",
      },
      initialUser: { ...owner, ipAddress: "127.0.0.1", walletAddress: businessAccount },
      representatives: [owner],
      ultimateBeneficialOwners: [owner],
    };
    const pendingApplication = {
      id: "company-1",
      name: "Account Acme",
      address: {
        line1: "1 Main St",
        city: "New York",
        region: "NY",
        postalCode: "10001",
        countryCode: "US",
      },
      applicationStatus: "pending" as const,
    };
    const completionLink = {
      url: "https://cardmemberportal.com/completion",
      params: { signature: "y".repeat(156), userId: "0e3c467c-01e3-4fe8-8778-1c88e02fd000" },
    };
    const verificationLink = {
      url: "https://cardmemberportal.com/kyc",
      params: { signature: "x".repeat(156), userId: "0e3c467c-01e3-4fe8-8778-1c88e02fd000" },
    };

    function getStatus(scope: "business" | "panda-business", language?: string) {
      return appClient.index.$get(
        { query: { scope } },
        {
          headers: {
            "test-credential-id": businessId,
            SessionID: "fakeSession",
            ...(language && { "accept-language": language }),
          },
        },
      );
    }

    function submit(scope: "business" | "panda-business", header: Record<string, string> = {}) {
      return appClient.index.$post(
        { json: { scope } },
        { headers: { "test-credential-id": businessId, SessionID: "fakeSession", ...header } },
      );
    }

    function mockProfile() {
      mockInquiry();
      mockAccount();
    }

    function mockInquiry({
      fields = {},
      referenceId = businessId,
      status = "approved",
    }: {
      fields?: Record<string, unknown>;
      referenceId?: string;
      status?: v.InferOutput<typeof Inquiry>["attributes"]["status"];
    } = {}) {
      vi.spyOn(persona, "getInquiry").mockResolvedValue({
        id: "inquiry-id",
        type: "inquiry",
        attributes: { fields, status, "reference-id": referenceId },
      });
    }

    function mockAccount({
      fields = businessFields,
      referenceId = businessId,
    }: { fields?: Record<string, unknown>; referenceId?: string } = {}) {
      vi.spyOn(persona, "getAccount").mockResolvedValue({
        id: "account-id",
        type: "account",
        attributes: { fields, "reference-id": referenceId },
      });
    }

    beforeAll(async () => {
      await database.insert(credentials).values([
        {
          id: businessId,
          publicKey: new Uint8Array(),
          account: businessAccount,
          factory: exaAccountFactoryAddress,
          salt: business,
        },
      ]);
    });

    beforeEach(() => {
      vi.spyOn(panda, "program").mockReturnValue(panda);
    });

    afterEach(async () => {
      await database
        .update(credentials)
        .set({ factory: exaAccountFactoryAddress })
        .where(eq(credentials.id, businessId));
    });

    afterAll(async () => {
      await database.delete(credentials).where(eq(credentials.id, businessId));
    });

    it("rejects the basic scope for a business credential", async () => {
      const headers = { "test-credential-id": businessId, SessionID: "fakeSession" };
      const getUnknownAccount = vi.spyOn(persona, "getUnknownAccount");
      const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate");
      const getInquiry = vi.spyOn(persona, "getInquiry");
      const createInquiry = vi.spyOn(persona, "createInquiry");

      const responses = await Promise.all([
        appClient.index.$get({ query: {} }, { headers }),
        appClient.index.$get({ query: { scope: "basic", countryCode: "true" } }, { headers }),
        appClient.index.$post({ json: {} }, { headers }),
        appClient.index.$post({ json: { scope: "basic" } }, { headers }),
      ]);

      expect(getUnknownAccount).not.toHaveBeenCalled();
      expect(getPendingInquiryTemplate).not.toHaveBeenCalled();
      expect(getInquiry).not.toHaveBeenCalled();
      expect(createInquiry).not.toHaveBeenCalled();
      await expect(
        Promise.all(responses.map(async (response) => [response.status, await response.json()])),
      ).resolves.toStrictEqual(Array.from({ length: 4 }, () => [400, { code: "not supported" }]));
    });

    it.each(["bridge", "manteca"] as const)(
      "rejects the personal inquiry of the %s scope for a business credential",
      async (scope) => {
        const headers = { "test-credential-id": businessId, SessionID: "fakeSession" };
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(PANDA_TEMPLATE);
        const getInquiry = vi.spyOn(persona, "getInquiry");
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const responses = await Promise.all([
          appClient.index.$get({ query: { scope } }, { headers }),
          appClient.index.$post({ json: { scope } }, { headers }),
        ]);

        expect(getInquiry).not.toHaveBeenCalled();
        expect(createInquiry).not.toHaveBeenCalled();
        await expect(
          Promise.all(responses.map(async (response) => [response.status, await response.json()])),
        ).resolves.toStrictEqual(Array.from({ length: 2 }, () => [400, { code: "not supported" }]));
      },
    );

    it.each(["business", "panda-business"] as const)(
      "rejects the %s scope when business is disabled",
      async (scope) => {
        const client = testClient(
          route({
            auth: authenticate("", {} as never),
            business: false,
            database,
            manteca,
            panda,
            persona,
            redis,
            segment: createSegment("segment"),
          }),
        );
        const headers = { "test-credential-id": businessId, SessionID: "fakeSession", "client-ip": "127.0.0.1" };
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication");
        const getInquiry = vi.spyOn(persona, "getInquiry");

        const responses = await Promise.all([
          client.index.$get({ query: { scope } }, { headers }),
          client.index.$post({ json: { scope } }, { headers }),
        ]);

        expect(getCompanyApplication).not.toHaveBeenCalled();
        expect(getInquiry).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenCalledWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: {
            validation: expect.objectContaining({
              success: false,
              flatten: { nested: { scope: ["business disabled"] } },
            }) as unknown,
          },
        });
        await expect(
          Promise.all(responses.map(async (response) => [response.status, await response.json()])),
        ).resolves.toStrictEqual(Array.from({ length: 2 }, () => [400, { code: "bad request" }]));
      },
    );

    it.each(["business", "panda-business"] as const)(
      "rejects the %s scope for a personal credential",
      async (scope) => {
        const headers = { "test-credential-id": "bob", SessionID: "fakeSession", "client-ip": "127.0.0.1" };
        const spies = [
          vi.spyOn(panda, "getCompanyApplication"),
          vi.spyOn(persona, "createInquiry"),
          vi.spyOn(persona, "getInquiry"),
          vi.spyOn(persona, "getPendingInquiryTemplate"),
          vi.spyOn(persona, "getUnknownAccount"),
        ];
        vi.mocked(captureException).mockClear();

        const responses = await Promise.all([
          appClient.index.$get({ query: { scope, countryCode: "true" } }, { headers }),
          appClient.index.$post({ json: { scope } }, { headers }),
        ]);

        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        await expect(
          Promise.all(responses.map(async (response) => [response.status, await response.json()])),
        ).resolves.toStrictEqual(Array.from({ length: 2 }, () => [400, { code: "not supported" }]));
      },
    );

    describe("getting kyc", () => {
      it("returns not started when the company application is missing", async () => {
        const program = vi.spyOn(panda, "program").mockReturnValue(panda);
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await getStatus("panda-business");

        expect(response.status).toBe(400);
        expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
        expect(getCompanyApplication).toHaveBeenCalledWith(businessId);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns processing with the external verification link", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "needsVerification",
          applicationReason: "needs verification",
          applicationExternalVerificationLink: verificationLink,
        });
        const getInquiry = vi.spyOn(persona, "getInquiry");

        const response = await getStatus("panda-business");

        expect(response.status).toBe(200);
        expect(getInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "processing",
          reason: "needs verification",
          status: "needsVerification",
          verificationLink,
        });
      });

      it("returns processing with the completion link", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "needsInformation",
          applicationReason: "needs information",
          applicationCompletionLink: completionLink,
        });
        const getInquiry = vi.spyOn(persona, "getInquiry");

        const response = await getStatus("panda-business");

        expect(response.status).toBe(200);
        expect(getInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          completionLink,
          code: "processing",
          reason: "needs information",
          status: "needsInformation",
        });
      });

      it.each(["es", "es-AR", "es-419,es;q=0.9"])("adds spanish to the panda links for %s", async (language) => {
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "needsVerification",
          applicationReason: "needs verification",
          applicationCompletionLink: completionLink,
          applicationExternalVerificationLink: verificationLink,
        });

        const getInquiry = vi.spyOn(persona, "getInquiry");
        vi.mocked(captureException).mockClear();

        const response = await getStatus("panda-business", language);

        expect(response.status).toBe(200);
        expect(getCompanyApplication).toHaveBeenCalledExactlyOnceWith(businessId);
        expect(getInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "processing",
          completionLink: { ...completionLink, params: { ...completionLink.params, lang: "es" } },
          reason: "needs verification",
          status: "needsVerification",
          verificationLink: { ...verificationLink, params: { ...verificationLink.params, lang: "es" } },
        });
      });

      it.each(["en-US", "pt-BR", "estonian"])("keeps the panda links unchanged for %s", async (language) => {
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "needsVerification",
          applicationReason: "needs verification",
          applicationCompletionLink: completionLink,
          applicationExternalVerificationLink: verificationLink,
        });

        const getInquiry = vi.spyOn(persona, "getInquiry");
        vi.mocked(captureException).mockClear();

        const response = await getStatus("panda-business", language);

        expect(response.status).toBe(200);
        expect(getCompanyApplication).toHaveBeenCalledExactlyOnceWith(businessId);
        expect(getInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "processing",
          completionLink,
          reason: "needs verification",
          status: "needsVerification",
          verificationLink,
        });
      });

      it.each(["manualReview", "notStarted", "pending"] as const)(
        "returns processing when the status is %s",
        async (status) => {
          vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
            id: businessId,
            applicationStatus: status,
            applicationReason: `${status} reason`,
          });
          const getInquiry = vi.spyOn(persona, "getInquiry");

          const response = await getStatus("panda-business");

          expect(response.status).toBe(200);
          expect(getInquiry).not.toHaveBeenCalled();
          await expect(response.json()).resolves.toStrictEqual({
            code: "processing",
            reason: `${status} reason`,
            status,
          });
        },
      );

      it("returns processing with unknown status and reason when the company application has neither", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({ id: businessId });
        const getInquiry = vi.spyOn(persona, "getInquiry");

        const response = await getStatus("panda-business");

        expect(response.status).toBe(200);
        expect(getInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "processing",
          reason: "unknown",
          status: "unknown",
        });
      });

      it("returns ok when the company application, checkbox and representative inquiries are approved", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(personaTemplate);
        vi.mocked(captureException).mockClear();

        const response = await getStatus("panda-business");

        expect(response.status).toBe(200);
        expect(getInquiry).toHaveBeenCalledTimes(2);
        expect(getInquiry).toHaveBeenNthCalledWith(1, businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        expect(getInquiry).toHaveBeenNthCalledWith(2, businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "ok",
          reason: "",
          status: "approved",
        });
      });

      it("returns terms when the checkbox inquiry is missing", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await getStatus("panda-business");

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenCalledExactlyOnceWith(businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "terms" });
      });

      it.each([
        ["created", "terms"],
        ["pending", "terms"],
        ["expired", "terms"],
        ["completed", "processing"],
        ["needs_review", "processing"],
        ["failed", "bad kyc"],
        ["declined", "bad kyc"],
      ] as const)("returns %s checkbox inquiry as %s", async (status, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi
          .spyOn(persona, "getInquiry")
          .mockResolvedValue({ ...personaTemplate, attributes: { ...personaTemplate.attributes, status } });
        vi.mocked(captureException).mockClear();

        const response = await getStatus("panda-business");

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenCalledExactlyOnceWith(businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("fails when the checkbox inquiry status is unknown", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "unknown" as never },
        });

        const response = await getStatus("panda-business");

        expect(response.status).toBe(500);
      });

      it("returns representative when the representative inquiry is missing", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi
          .spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await getStatus("panda-business");

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenCalledTimes(2);
        expect(getInquiry).toHaveBeenLastCalledWith(businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        await expect(response.json()).resolves.toStrictEqual({ code: "representative" });
      });

      it.each([
        ["created", "representative"],
        ["pending", "representative"],
        ["expired", "representative"],
        ["completed", "processing"],
        ["needs_review", "processing"],
        ["failed", "bad kyc"],
        ["declined", "bad kyc"],
      ] as const)("returns %s representative inquiry as %s", async (status, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi
          .spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce({ ...personaTemplate, attributes: { ...personaTemplate.attributes, status } });
        vi.mocked(captureException).mockClear();

        const response = await getStatus("panda-business");

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenCalledTimes(2);
        expect(getInquiry).toHaveBeenLastCalledWith(businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("fails when the representative inquiry status is unknown", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce({
            ...personaTemplate,
            attributes: { ...personaTemplate.attributes, status: "unknown" as never },
          });

        const response = await getStatus("panda-business");

        expect(response.status).toBe(500);
      });

      it.each(["denied", "locked", "canceled"] as const)(
        "returns bad kyb when the company application is %s",
        async (status) => {
          vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
            id: businessId,
            applicationStatus: status,
            applicationReason: "not approved",
          });
          const getInquiry = vi.spyOn(persona, "getInquiry");

          const response = await getStatus("panda-business");

          expect(response.status).toBe(400);
          expect(getInquiry).not.toHaveBeenCalled();
          await expect(response.json()).resolves.toStrictEqual({
            code: "bad kyb",
            reason: "not approved",
            status,
          });
        },
      );

      it("skips the legacy check", async () => {
        await database.update(credentials).set({ factory: legacyFactory }).where(eq(credentials.id, businessId));
        const readContract = vi.spyOn(publicClient, "readContract");
        const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate");
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry").mockResolvedValue(personaTemplate);

        const response = await getStatus("panda-business");

        expect(response.status).toBe(200);
        expect(readContract).not.toHaveBeenCalled();
        expect(getPendingInquiryTemplate).not.toHaveBeenCalled();
      });
    });

    describe("posting kyc", () => {
      it("creates the company application for a business credential", async () => {
        mockProfile();
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi
          .spyOn(panda, "createCompanyApplication")
          .mockResolvedValue(pendingApplication);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(getCompanyApplication).toHaveBeenCalledWith(businessId);
        expect(createCompanyApplication).toHaveBeenCalledWith(businessId, company);
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: businessAccount,
          event: "CompanyApplicationSubmitted",
          messageId: v5("https://exact.ly/panda-application/company-1/submitted", v5.URL),
          properties: { country: "US", industry: "541511", source: null, tenant: "business" },
        });
        await expect(response.json()).resolves.toStrictEqual({
          code: "processing",
          type: "panda",
        });
      });

      it.each([[{ "client-ip": "127.0.0.1" }], [{ "client-ip": "127.0.0.1", "x-forwarded-for": "203.0.113.7" }]])(
        "reads the client ip from %j",
        async (header) => {
          mockProfile();
          vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
          const createCompanyApplication = vi
            .spyOn(panda, "createCompanyApplication")
            .mockResolvedValue(pendingApplication);

          const response = await submit("panda-business", header);

          expect(response.status).toBe(200);
          expect(createCompanyApplication).toHaveBeenCalledWith(businessId, {
            ...company,
            initialUser: { ...owner, ipAddress: "127.0.0.1", walletAddress: businessAccount },
          });
          await expect(response.json()).resolves.toStrictEqual({ code: "processing", type: "panda" });
        },
      );

      it.each<[Record<string, string>]>([[{}], [{ "client-ip": "not-an-ip" }], [{ "x-forwarded-for": "203.0.113.7" }]])(
        "returns bad request without a valid client ip from %j",
        async (header) => {
          mockProfile();
          const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
          const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

          const response = await submit("panda-business", header);

          expect(response.status).toBe(400);
          expect(getCompanyApplication).not.toHaveBeenCalled();
          expect(createCompanyApplication).not.toHaveBeenCalled();
          expect(persona.getInquiry).not.toHaveBeenCalled();
          await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        },
      );

      it("returns ok when the company application, checkbox and representative inquiries are approved", async () => {
        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(personaTemplate);
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(getCompanyApplication).toHaveBeenCalledWith(businessId);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        expect(segment.track).not.toHaveBeenCalled();
        expect(getInquiry).toHaveBeenCalledTimes(2);
        expect(getInquiry).toHaveBeenNthCalledWith(1, businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        expect(getInquiry).toHaveBeenNthCalledWith(2, businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        expect(createInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({
          code: "ok",
          type: "panda",
        });
      });

      it("creates the checkbox inquiry once the company application is approved", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(getInquiry).toHaveBeenCalledExactlyOnceWith(businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        expect(createInquiry).toHaveBeenCalledExactlyOnceWith(
          businessId,
          PANDA_BUSINESS_CHECKBOX_TEMPLATE,
          undefined, // eslint-disable-line unicorn/no-useless-undefined
        );
        expect(resumeInquiry).toHaveBeenCalledWith(inquiry.data.id);
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: inquiry.data.id,
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });
      });

      it.each(["created", "pending", "expired"] as const)("resumes a %s checkbox inquiry", async (status) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).toHaveBeenCalledWith(personaTemplate.id);
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: personaTemplate.id,
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });
      });

      it.each([
        ["completed", "processing"],
        ["needs_review", "processing"],
        ["failed", "bad kyc"],
        ["declined", "bad kyc"],
      ] as const)("returns a %s checkbox inquiry as %s", async (status, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("fails when the checkbox inquiry status is unknown", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "unknown" as never },
        });

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(500);
      });

      it("creates the representative inquiry once the checkbox inquiry is approved", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi
          .spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValueOnce(inquiry);
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(getInquiry).toHaveBeenCalledTimes(2);
        expect(getInquiry).toHaveBeenNthCalledWith(1, businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        expect(getInquiry).toHaveBeenNthCalledWith(2, businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        expect(createInquiry).toHaveBeenCalledExactlyOnceWith(
          businessId,
          BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
          undefined, // eslint-disable-line unicorn/no-useless-undefined
        );
        expect(resumeInquiry).toHaveBeenCalledWith(inquiry.data.id);
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: inquiry.data.id,
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });
      });

      it.each(["created", "pending", "expired"] as const)("resumes a %s representative inquiry", async (status) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce({
            ...personaTemplate,
            id: "representative-id",
            attributes: { ...personaTemplate.attributes, status },
          });
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce(resumeTemplate);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).toHaveBeenCalledExactlyOnceWith("representative-id");
        await expect(response.json()).resolves.toStrictEqual({
          inquiryId: "representative-id",
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });
      });

      it.each([
        ["completed", "processing"],
        ["needs_review", "processing"],
        ["failed", "bad kyc"],
        ["declined", "bad kyc"],
      ] as const)("returns a %s representative inquiry as %s", async (status, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        const getInquiry = vi
          .spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce({ ...personaTemplate, attributes: { ...personaTemplate.attributes, status } });
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenLastCalledWith(businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("fails when the representative inquiry status is unknown", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        vi.spyOn(persona, "getInquiry")
          .mockResolvedValueOnce(personaTemplate)
          .mockResolvedValueOnce({
            ...personaTemplate,
            attributes: { ...personaTemplate.attributes, status: "unknown" as never },
          });

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(500);
      });

      it.each(["denied", "locked", "canceled"] as const)(
        "returns bad kyb when the existing company application is %s",
        async (applicationStatus) => {
          vi.spyOn(panda, "getCompanyApplication").mockResolvedValue({
            id: businessId,
            applicationStatus,
            applicationReason: "sanctions",
          });
          const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");
          const getInquiry = vi.spyOn(persona, "getInquiry");

          const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

          expect(response.status).toBe(400);
          expect(createCompanyApplication).not.toHaveBeenCalled();
          expect(getInquiry).not.toHaveBeenCalled();
          await expect(response.json()).resolves.toStrictEqual({
            code: "bad kyb",
            type: "panda",
          });
        },
      );

      it("prefers an account field over an inquiry field", async () => {
        mockInquiry({ fields: { "company-description": "Inquiry software" } });
        mockAccount();
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi
          .spyOn(panda, "createCompanyApplication")
          .mockResolvedValue(pendingApplication);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(createCompanyApplication).toHaveBeenCalledWith(businessId, company);
      });

      it.each([undefined, null, "", "  "])(
        "falls back to the inquiry field when the account field is %j",
        async (value) => {
          mockInquiry({ fields: { "company-description": "Inquiry software" } });
          mockAccount({ fields: { ...businessFields, company_description: value } });
          vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
          const createCompanyApplication = vi
            .spyOn(panda, "createCompanyApplication")
            .mockResolvedValue(pendingApplication);

          const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

          expect(response.status).toBe(200);
          expect(createCompanyApplication).toHaveBeenCalledWith(businessId, {
            ...company,
            entity: { ...company.entity, description: "Inquiry software" },
          });
        },
      );

      it("returns processing when the account and inquiry fields are blank", async () => {
        mockInquiry({ fields: { "company-description": " " } });
        mockAccount({ fields: { ...businessFields, company_description: "" } });
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it("returns processing without ultimate beneficial owners", async () => {
        mockInquiry();
        mockAccount({
          fields: Object.fromEntries(Object.entries(businessFields).filter(([field]) => !field.startsWith("ubo_"))),
        });
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it("returns not started without a business inquiry", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(getInquiry).toHaveBeenCalledWith(businessId, BUSINESS_TEMPLATE);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns bad request when the business inquiry does not match the credential", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry({ referenceId: "other-reference-id" });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      });

      it.each([
        ["created", "not started"],
        ["expired", "not started"],
        ["pending", "not started"],
        ["failed", "bad kyb"],
        ["declined", "bad kyb"],
        ["completed", "processing"],
        ["needs_review", "processing"],
      ] as const)("returns a %s business inquiry as %s", async (status, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry({ status });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("returns not started without a business account", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(getAccount).toHaveBeenCalledWith(businessId, "business");
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns processing for a business account without fields", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        vi.spyOn(persona, "getAccount").mockResolvedValue({
          id: "account-id",
          type: "account",
          attributes: { "reference-id": businessId },
        });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it("returns processing when the business account does not match the credential", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        mockAccount({ referenceId: "other-reference-id" });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it.each([["business_name"], ["ubo_email_1"]] as const)("returns processing without %s", async (name) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        mockAccount({ fields: { ...businessFields, [name]: "" } });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it("returns bad request for a business field with the wrong type", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        mockAccount({ fields: { ...businessFields, business_name: 123 } });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      });

      it.each([
        ["a padded business name", { ...businessFields, business_name: " Account Acme " }, company],
        ["a null line2", { ...businessFields, street_2: null }, company],
        ["an empty line2", { ...businessFields, street_2: "" }, company],
        ["a blank line2", { ...businessFields, street_2: "   " }, company],
        [
          "a line2",
          { ...businessFields, street_2: "Suite 2" },
          { ...company, address: { ...company.address, line2: "Suite 2" } },
        ],
        ["blank ultimate beneficial owners", { ...businessFields, ubo_birth_date_2: "", ubo_name_2: "  " }, company],
      ])("creates the company application from %s", async (_, fields, expected) => {
        mockInquiry();
        mockAccount({ fields });
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi
          .spyOn(panda, "createCompanyApplication")
          .mockResolvedValue(pendingApplication);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(createCompanyApplication).toHaveBeenCalledWith(businessId, expected);
      });

      it("maps the ultimate beneficial owners", async () => {
        const owners = [
          {
            address: {
              line1: "2 Second St",
              line2: "Suite 3",
              city: "Boston",
              region: "MA",
              postalCode: "02108",
              countryCode: "US",
            },
            birthDate: "1980-02-02",
            countryOfIssue: "US",
            email: "john@example.com",
            firstName: "John",
            lastName: "Roe",
            nationalId: "987654321",
          },
          {
            address: {
              line1: "3 Third St",
              line2: "Suite 4",
              city: "Toronto",
              region: "ON",
              postalCode: "M5H 2N2",
              countryCode: "CA",
            },
            birthDate: "1985-03-03",
            countryOfIssue: "CA",
            email: "jill@example.com",
            firstName: "Jill",
            lastName: "Poe",
            nationalId: "111222333",
          },
          {
            address: {
              line1: "4 Fourth St",
              line2: "Suite 5",
              city: "Chicago",
              region: "IL",
              postalCode: "60601",
              countryCode: "US",
            },
            birthDate: "1990-04-04",
            countryOfIssue: "US",
            email: "june@example.com",
            firstName: "June",
            lastName: "Doe",
            nationalId: "222333444",
          },
        ];
        mockInquiry();
        mockAccount({
          fields: {
            ...businessFields,
            ubo_name_1: "John",
            ubo_last_name_1: "Roe",
            ubo_birth_date: "1980-02-02",
            ubo_country_id_1: "US",
            ubo_email_1: "john@example.com",
            ubo_id_1: "987654321",
            street_1_3: "2 Second St",
            street_2_2: "Suite 3",
            city_3: "Boston",
            subdivision_3: "MA",
            postal_code_3: "02108",
            country_code_3: "US",
            ubo_name_3: "Jill",
            ubo_last_name_3: "Poe",
            ubo_birth_date_3: "1985-03-03",
            ubo_country_id_3: "CA",
            ubo_email_3: "jill@example.com",
            ubo_id_3: "111222333",
            street_1_5: "3 Third St",
            street_2_4: "Suite 4",
            city_5: "Toronto",
            subdivision_5: "ON",
            postal_code_5: "M5H 2N2",
            country_code_5: "CA",
            ubo_name_4: "June",
            ubo_last_name_4: "Doe",
            ubo_birth_date_4: "1990-04-04",
            ubo_country_id_4: "US",
            ubo_email_4: "june@example.com",
            ubo_id_4: "222333444",
            street_1_6: "4 Fourth St",
            street_2_5: "Suite 5",
            city_6: "Chicago",
            subdivision_6: "IL",
            postal_code_6: "60601",
            country_code_6: "US",
          },
        });
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createCompanyApplication = vi
          .spyOn(panda, "createCompanyApplication")
          .mockResolvedValue(pendingApplication);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(200);
        expect(createCompanyApplication).toHaveBeenCalledWith(businessId, {
          ...company,
          initialUser: { ...owners[0], ipAddress: "127.0.0.1", walletAddress: businessAccount },
          representatives: [owners[0]],
          ultimateBeneficialOwners: owners,
        });
      });

      it.each([
        ["a malformed line2", { ...businessFields, street_2: 123 }, "bad request"],
        [
          "a missing business name",
          Object.fromEntries(Object.entries(businessFields).filter(([field]) => field !== "business_name")),
          "processing",
        ],
        [
          "a missing company description",
          Object.fromEntries(Object.entries(businessFields).filter(([field]) => field !== "company_description")),
          "processing",
        ],
        ["a partially filled ultimate beneficial owner", { ...businessFields, ubo_name_2: "John" }, "processing"],
        ["an ultimate beneficial owner with the wrong type", { ...businessFields, ubo_name_1: 123 }, "bad request"],
      ])("rejects %s", async (_, fields, code) => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        mockAccount({ fields });
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        expect(createCompanyApplication).not.toHaveBeenCalled();
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("returns bad request for an owner email panda doesn't accept", async () => {
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        mockInquiry();
        mockAccount({ fields: { ...businessFields, ubo_email_1: "1 Main St, New York" } });
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(fetchSpy).not.toHaveBeenCalled();
        const email = ['Invalid email: Received "1 Main St, New York"'];
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          level: "error",
          contexts: {
            validation: {
              flatten: {
                nested: {
                  "initialUser.email": email,
                  "representatives.0.email": email,
                  "ultimateBeneficialOwners.0.email": email,
                },
              },
            },
          },
          fingerprint: ["{{ default }}", "email"],
        });
        expect(segment.track).not.toHaveBeenCalled();
      });

      it("returns bad request when panda rejects the company application", async () => {
        mockProfile();
        vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const error = new ServiceError("Panda", 400, '{"message":"invalid company"}', undefined, "invalid company");
        vi.spyOn(panda, "createCompanyApplication").mockRejectedValueOnce(error);

        const response = await submit("panda-business", { "client-ip": "127.0.0.1" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
        expect(segment.track).not.toHaveBeenCalled();
      });
    });

    describe("state walk", () => {
      it("walks from the business inquiry to the approved company application", async () => {
        const getPendingInquiryTemplate = vi
          .spyOn(persona, "getPendingInquiryTemplate")
          .mockResolvedValue(BUSINESS_TEMPLATE);
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue(resumeTemplate);
        const createInquiry = vi.spyOn(persona, "createInquiry").mockResolvedValue(inquiry);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const businessNotStarted = await getStatus("business");
        expect(businessNotStarted.status).toBe(400);
        await expect(businessNotStarted.json()).resolves.toStrictEqual({
          code: "not started",
        });

        const tokens = await submit("business");
        expect(tokens.status).toBe(200);
        expect(createInquiry).toHaveBeenCalledWith(
          businessId,
          BUSINESS_TEMPLATE,
          undefined,
          undefined,
          `${businessId}:${BUSINESS_TEMPLATE}:initial:0`,
        );
        await expect(tokens.json()).resolves.toStrictEqual({
          inquiryId: resumeTemplate.data.id,
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });

        getInquiry.mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "completed" },
        });
        const businessCompleted = await getStatus("business");
        expect(businessCompleted.status).toBe(400);
        await expect(businessCompleted.json()).resolves.toStrictEqual({
          code: "processing",
        });

        getPendingInquiryTemplate.mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        getInquiry.mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });
        const businessApproved = await getStatus("business");
        expect(businessApproved.status).toBe(200);
        await expect(businessApproved.json()).resolves.toStrictEqual({ code: "ok" });

        const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const pandaNotStarted = await getStatus("panda-business");
        expect(pandaNotStarted.status).toBe(400);
        await expect(pandaNotStarted.json()).resolves.toStrictEqual({ code: "not started" });

        mockProfile();
        const createCompanyApplication = vi.spyOn(panda, "createCompanyApplication").mockResolvedValue({
          ...pendingApplication,
          applicationStatus: "needsVerification",
          applicationReason: "needs verification",
          applicationExternalVerificationLink: verificationLink,
        });
        const pandaSubmitted = await submit("panda-business", {
          "accept-language": "es-AR",
          "client-ip": "127.0.0.1",
        });
        expect(pandaSubmitted.status).toBe(200);
        expect(createCompanyApplication).toHaveBeenCalledWith(businessId, company);
        await expect(pandaSubmitted.json()).resolves.toStrictEqual({
          code: "processing",
          verificationLink: { ...verificationLink, params: { ...verificationLink.params, lang: "es" } },
          type: "panda",
        });

        getCompanyApplication.mockResolvedValue({
          id: businessId,
          applicationStatus: "needsVerification",
          applicationReason: "needs verification",
          applicationExternalVerificationLink: verificationLink,
        });
        const pandaProcessing = await getStatus("panda-business");
        expect(pandaProcessing.status).toBe(200);
        await expect(pandaProcessing.json()).resolves.toStrictEqual({
          code: "processing",
          reason: "needs verification",
          status: "needsVerification",
          verificationLink,
        });

        getCompanyApplication.mockResolvedValue({
          id: businessId,
          applicationStatus: "approved",
          applicationReason: "",
        });
        getInquiry.mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const checkboxNotStarted = await getStatus("panda-business");
        expect(checkboxNotStarted.status).toBe(400);
        expect(getInquiry).toHaveBeenLastCalledWith(businessId, PANDA_BUSINESS_CHECKBOX_TEMPLATE);
        await expect(checkboxNotStarted.json()).resolves.toStrictEqual({ code: "terms" });

        getInquiry.mockResolvedValueOnce(personaTemplate).mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const representativeNotStarted = await getStatus("panda-business");
        expect(representativeNotStarted.status).toBe(400);
        expect(getInquiry).toHaveBeenLastCalledWith(businessId, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE);
        await expect(representativeNotStarted.json()).resolves.toStrictEqual({ code: "representative" });

        getInquiry.mockResolvedValueOnce(personaTemplate).mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const representativeTokens = await submit("panda-business", { "client-ip": "127.0.0.1" });
        expect(representativeTokens.status).toBe(200);
        expect(createInquiry).toHaveBeenLastCalledWith(
          businessId,
          BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
          undefined, // eslint-disable-line unicorn/no-useless-undefined
        );
        await expect(representativeTokens.json()).resolves.toStrictEqual({
          inquiryId: resumeTemplate.data.id,
          sessionToken: resumeTemplate.meta["session-token"],
          type: "persona",
        });

        getInquiry.mockResolvedValue({
          ...personaTemplate,
          attributes: { ...personaTemplate.attributes, status: "approved" },
        });
        const pandaApproved = await getStatus("panda-business");
        expect(pandaApproved.status).toBe(200);
        await expect(pandaApproved.json()).resolves.toStrictEqual({
          code: "ok",
          reason: "",
          status: "approved",
        });
      });
    });
  });

  describe("application", () => {
    describe("with organization", () => {
      const owner = mnemonicToAccount("test test test test test test test test test test test kyc");
      const ownerHeaders: Headers = new Headers();
      const outsider = mnemonicToAccount("test test test test test test test test test test test bob");
      const outsiderHeaders: Headers = new Headers();
      const account = "bob";

      const applicationPayload = {
        email: "test@example.com",
        lastName: "Doe",
        firstName: "John",
        nationalId: "12345678",
        birthDate: "1990-01-01",
        countryOfIssue: "US",
        phoneCountryCode: "1",
        phoneNumber: "5551234567",
        address: {
          line1: "123 Main St",
          city: "New York",
          region: "NY",
          country: "US",
          postalCode: "10001",
          countryCode: "US",
        },
        ipAddress: "127.0.0.1",
        occupation: "Engineer",
        annualSalary: "100000",
        accountPurpose: "Personal",
        expectedMonthlyVolume: "5000",
        isTermsOfServiceAccepted: true as const,
      };

      let organizationId: string;

      beforeAll(async () => {
        const adminNonceResult = await auth.api.getSiweNonce({
          body: { walletAddress: owner.address, chainId: chain.id },
        });

        const statement = "I accept Exa terms and conditions";
        const ownerMessage = createSiweMessage({
          statement,
          resources: ["https://exactly.github.io/exa"],
          nonce: adminNonceResult.nonce,
          uri: `https://${domain}`,
          address: owner.address,
          chainId: chain.id,
          scheme: "https",
          version: "1",
          domain,
        });

        const ownerLogin = await auth.api.verifySiweMessage({
          body: {
            message: ownerMessage,
            signature: await owner.signMessage({ message: ownerMessage }),
            walletAddress: owner.address,
            chainId: chain.id,
          },
          request: new Request(`https://${domain}`),
          asResponse: true,
        });
        ownerHeaders.set("cookie", ownerLogin.headers.get("set-cookie") ?? "");

        const externalOrganization = await auth.api.createOrganization({
          headers: ownerHeaders,
          body: {
            name: "Organization",
            slug: "organization",
            keepCurrentActiveOrganization: false,
          },
        });
        organizationId = externalOrganization.id;
        await database.update(organizations).set({ role: "kyc" }).where(eq(organizations.id, organizationId));

        const outsiderNonceResult = await auth.api.getSiweNonce({
          body: { walletAddress: outsider.address, chainId: chain.id },
        });
        const message = createSiweMessage({
          statement,
          resources: ["https://exactly.github.io/exa"],
          nonce: outsiderNonceResult.nonce,
          uri: `https://${domain}`,
          address: outsider.address,
          chainId: chain.id,
          scheme: "https",
          version: "1",
          domain,
        });
        const signature = await outsider.signMessage({ message });
        const response = await auth.api.verifySiweMessage({
          body: { message, signature, walletAddress: outsider.address, chainId: chain.id },
          request: new Request(`https://${domain}`),
          asResponse: true,
        });
        outsiderHeaders.set("cookie", response.headers.get("set-cookie") ?? "");
      });

      it("rejects a business credential", async () => {
        const credential = await database.query.credentials.findFirst({
          columns: { account: true, salt: true },
          where: eq(credentials.id, account),
        });
        await database
          .update(credentials)
          .set({ salt: business, pandaId: "pandaId" })
          .where(eq(credentials.id, account));
        try {
          const message = createSiweMessage({
            statement: `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const verify = {
            message,
            signature: await owner.signMessage({ message }),
            walletAddress: owner.address,
            chainId: chain.id,
          };
          const headers = { "test-credential-id": account, SessionID: "fakeSession" };
          const mockFetch = vi.spyOn(globalThis, "fetch");

          const responses = await Promise.all([
            appClient.application.$post({ json: { ...applicationPayload, verify } }, { headers }),
            appClient.application.$patch({ json: { firstName: "john-updated" } }, { headers }),
            appClient.application.$get({ query: {} }, { headers }),
          ]);

          expect(mockFetch).not.toHaveBeenCalled();
          await expect(
            Promise.all(responses.map(async (response) => [response.status, await response.json()])),
          ).resolves.toStrictEqual(Array.from({ length: 3 }, () => [400, { code: "not supported" }]));
        } finally {
          await database
            .update(credentials)
            .set({ salt: credential?.salt, pandaId: null })
            .where(eq(credentials.id, account));
        }
      });

      describe("status", () => {
        it("returns status", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
            id: "pandaId",
            applicationStatus: "approved",
            applicationReason: "",
          });
          const response = await appClient.application.$get(
            { query: {} },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          await expect(response.json()).resolves.toStrictEqual({
            code: "ok",
            status: "approved",
            reason: "",
          });
          expect(getApplicationStatus).toHaveBeenCalledWith("pandaId");
          expect(response.status).toBe(200);
        });

        it("returns not started when no panda id", async () => {
          await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));
          const response = await appClient.application.$get(
            { query: {} },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "not started",
          });
        });
      });

      describe("submit", () => {
        beforeAll(async () => {
          await database.insert(sources).values([
            {
              id: organizationId,
              config: {
                type: "uphold",
                secrets: { test: { key: "secret", type: "HMAC-SHA256" } },
                webhooks: { sandbox: { url: "https://exa.test", secretId: "test" } },
              },
            },
          ]);
        });

        it("returns ok when payload is valid and kyc is not started", async () => {
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const signature = await owner.signMessage({ message });

          const verify = {
            message,
            signature,
            walletAddress: owner.address,
            chainId: chain.id,
          };

          await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));
          const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
            ok: true,
            status: 200,
            arrayBuffer: () =>
              Promise.resolve(
                new TextEncoder().encode(
                  JSON.stringify({
                    id: "pandaId",
                    applicationStatus: "approved",
                  }),
                ).buffer,
              ),
          } as Response);

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          const updatedCredential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const calls = mockFetch.mock.calls;
          const body = calls[0]?.[1]?.body;

          expect(response.status).toBe(200);
          expect(updatedCredential?.pandaId).toBe("pandaId");
          expect(mockFetch).toHaveBeenCalledWith(
            expect.stringContaining(`/issuing/applications/user`),
            expect.objectContaining({
              method: "POST",
            }),
          );
          expect(JSON.parse(body as string)).toStrictEqual(applicationPayload);
          await expect(response.json()).resolves.toStrictEqual({ status: "approved" });
        });

        it("accepts postal codes with hyphens and spaces", async () => {
          const payload = {
            ...applicationPayload,
            address: { ...applicationPayload.address, postalCode: "09751-000", countryCode: "BR" },
          };
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(payload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const signature = await owner.signMessage({ message });
          const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };

          await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));
          const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
            ok: true,
            status: 200,
            arrayBuffer: () =>
              Promise.resolve(
                new TextEncoder().encode(JSON.stringify({ id: "pandaId", applicationStatus: "approved" })).buffer,
              ),
          } as Response);

          const response = await appClient.application.$post(
            { json: { ...payload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          const body = mockFetch.mock.calls[0]?.[1]?.body;
          expect(response.status).toBe(200);
          expect(JSON.parse(body as string)).toStrictEqual(payload);
          await expect(response.json()).resolves.toStrictEqual({ status: "approved" });
        });

        it.each([
          {
            name: "another served network",
            chainId: moonbeamDev.id,
            edit: (message: string) => message,
            status: 200,
            body: { status: "approved" },
          },
          {
            name: "an unserved chain",
            chainId: mainnet.id,
            edit: (message: string) => message,
            status: 400,
            body: { code: "bad chain" },
          },
          {
            name: "no chain",
            chainId: chain.id,
            edit: (message: string) => message.replace(/^Chain ID: \d+\n/m, ""),
            status: 400,
            body: { code: "bad chain" },
          },
        ])("answers $status to signatures for $name", async ({ chainId, edit, status, body }) => {
          await database.update(credentials).set({ source: null }).where(eq(credentials.id, account));
          const credential = await database.query.credentials.findFirst({ where: eq(credentials.id, account) });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = edit(
            createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId,
              scheme: "https",
              version: "1",
              domain,
            }),
          );
          const verify = {
            message,
            signature: await owner.signMessage({ message }),
            walletAddress: owner.address,
            chainId,
          };
          const submitApplication = vi
            .spyOn(panda, "submitApplication")
            .mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(status);
          await expect(response.json()).resolves.toStrictEqual(body);
          expect(submitApplication).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
          expect(captureException).not.toHaveBeenCalled();
          await expect(
            database.query.credentials.findFirst({
              columns: { pandaId: true, source: true },
              where: eq(credentials.id, account),
            }),
          ).resolves.toStrictEqual(
            status === 200 ? { pandaId: "pandaId", source: organizationId } : { pandaId: null, source: null },
          );
        });

        it("submits partner applications to the base program", async () => {
          const { default: createPrograms } = await vi.importActual<typeof Panda>("../../utils/panda");
          const programs = createPrograms(
            { key: "panda", url: "https://panda.test" },
            { key: "base", url: "https://base.panda.test" },
          );
          const baseProgram = programs.program("BASE");
          const issuing = vi.spyOn(programs, "issuing").mockReturnValue("BASE");
          const submitApplication = vi
            .spyOn(baseProgram, "submitApplication")
            .mockResolvedValueOnce({ id: "basePandaId", applicationStatus: "approved" });
          const homeSubmit = vi.spyOn(programs, "submitApplication");
          await database
            .update(credentials)
            .set({ pandaId: null, otherPandaId: null })
            .where(eq(credentials.id, account));
          const credential = await database.query.credentials.findFirst({ where: eq(credentials.id, account) });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const verify = {
            message,
            signature: await owner.signMessage({ message }),
            walletAddress: owner.address,
            chainId: chain.id,
          };

          const response = await testClient(
            route({
              auth: authenticate("", {} as never),
              business: true,
              database,
              manteca,
              panda: programs,
              persona,
              redis,
              segment: createSegment("segment"),
            }),
          ).application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ status: "approved" });
          expect(issuing.mock.calls).toStrictEqual([[organizationId], [organizationId]]);
          expect(submitApplication).toHaveBeenCalledExactlyOnceWith(applicationPayload);
          expect(homeSubmit).not.toHaveBeenCalled();
          await expect(
            database.query.credentials.findFirst({
              columns: { pandaId: true, otherPandaId: true, source: true },
              where: eq(credentials.id, account),
            }),
          ).resolves.toStrictEqual({ pandaId: null, otherPandaId: "basePandaId", source: organizationId });
          await database.update(credentials).set({ otherPandaId: null }).where(eq(credentials.id, account));
        });

        it.each([
          { name: "home", otherPandaId: null, expected: "homePandaId" },
          { name: "base", otherPandaId: "basePandaId", expected: "basePandaId" },
        ] as const)(
          "reads and updates partner applications on the $name program",
          async ({ otherPandaId, expected }) => {
            const { default: createPrograms } = await vi.importActual<typeof Panda>("../../utils/panda");
            const programs = createPrograms(
              { key: "panda", url: "https://panda.test" },
              { key: "base", url: "https://base.panda.test" },
            );
            const baseProgram = programs.program("BASE");
            const issuing = vi.spyOn(programs, "issuing").mockReturnValue("BASE");
            const [target, other] = otherPandaId ? [baseProgram, programs] : [programs, baseProgram];
            const getApplicationStatus = vi
              .spyOn(target, "getApplicationStatus")
              .mockResolvedValueOnce({ id: expected, applicationStatus: "approved", applicationReason: "" });
            const updateApplication = vi.spyOn(target, "updateApplication").mockResolvedValueOnce({});
            const otherStatus = vi.spyOn(other, "getApplicationStatus");
            const otherUpdate = vi.spyOn(other, "updateApplication");
            await database
              .update(credentials)
              .set({ pandaId: "homePandaId", otherPandaId, source: organizationId })
              .where(eq(credentials.id, account));
            const client = testClient(
              route({
                auth: authenticate("", {} as never),
                business: true,
                database,
                manteca,
                panda: programs,
                persona,
                redis,
                segment: createSegment("segment"),
              }),
            );
            const headers = { headers: { "test-credential-id": account, SessionID: "fakeSession" } };

            const status = await client.application.$get({ query: {} }, headers);
            const update = await client.application.$patch({ json: { firstName: "john-updated" } }, headers);

            expect(status.status).toBe(200);
            await expect(status.json()).resolves.toStrictEqual({
              code: "ok",
              status: "approved",
              reason: "",
            });
            expect(update.status).toBe(200);
            await expect(update.json()).resolves.toStrictEqual({ code: "ok" });
            expect(issuing.mock.calls).toStrictEqual([[organizationId], [organizationId]]);
            expect(getApplicationStatus).toHaveBeenCalledExactlyOnceWith(expected);
            expect(updateApplication).toHaveBeenCalledExactlyOnceWith(expected, { firstName: "john-updated" });
            expect(otherStatus).not.toHaveBeenCalled();
            expect(otherUpdate).not.toHaveBeenCalled();
            expect(captureException).not.toHaveBeenCalled();
            await database
              .update(credentials)
              .set({ pandaId: null, otherPandaId: null })
              .where(eq(credentials.id, account));
          },
        );

        it("returns 409 when kyc is already started", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const signature = await owner.signMessage({ message });

          const verify = {
            message,
            signature,
            walletAddress: owner.address,
            chainId: chain.id,
          };

          const submitApplication = vi.spyOn(panda, "submitApplication");

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({
            code: "already started",
          });
          expect(submitApplication).not.toHaveBeenCalled();
        });

        it("returns 400 when payload is invalid", async () => {
          const response = await app.request("/application", {
            method: "POST",
            headers: { "content-type": "application/json", "test-credential-id": account, SessionID: "fakeSession" },
            body: "{}",
          });

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toMatchObject({
            code: "bad request",
          });
        });

        it("returns 400 if terms of service are not accepted", async () => {
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const signature = await owner.signMessage({ message });

          const verify = {
            message,
            signature,
            walletAddress: owner.address,
            chainId: chain.id,
          };
          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify, isTermsOfServiceAccepted: false } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(400);
        });

        it("returns 403 when the signature belongs to another wallet", async () => {
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const verify = {
            message,
            signature: await outsider.signMessage({ message }),
            walletAddress: owner.address,
            chainId: chain.id,
          };
          const submitApplication = vi.spyOn(panda, "submitApplication");

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toStrictEqual({ code: "no permission" });
          expect(captureException).not.toHaveBeenCalled();
          expect(submitApplication).not.toHaveBeenCalled();
        });

        it.each([
          ["zero", `0x${"00".repeat(65)}`, /^expected valid r/],
          ["short", "0x1234", /^invalid signature length$/],
          ["malformed", `0x${"11".repeat(64)}02`, /^Invalid yParityOrV value$/],
        ] as const)("returns 403 when the signature is %s", async (_, signature, reason) => {
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
          const submitApplication = vi.spyOn(panda, "submitApplication");

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toStrictEqual({ code: "no permission" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringMatching(reason) }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            { level: "warning", fingerprint: ["bad-kyc-signature"] },
          );
          expect(submitApplication).not.toHaveBeenCalled();
        });

        it("returns 403 when siwe domain does not match expected domain", async () => {
          const credential = await database.query.credentials.findFirst({
            where: eq(credentials.id, account),
          });
          const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://phishing.example`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain: "phishing.example",
          });
          const signature = await owner.signMessage({ message });
          const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
          const submitApplication = vi.spyOn(panda, "submitApplication");

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toStrictEqual({ code: "no permission" });
          expect(submitApplication).not.toHaveBeenCalled();
        });

        it("returns 403 when siwe statement does not match expected statement", async () => {
          const statement = "I apply for KYC approval with a tampered payload";
          const message = createSiweMessage({
            statement,
            resources: ["https://exactly.github.io/exa"],
            nonce: generateSiweNonce(),
            uri: `https://${domain}`,
            address: owner.address,
            chainId: chain.id,
            scheme: "https",
            version: "1",
            domain,
          });
          const signature = await owner.signMessage({ message });
          const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
          const submitApplication = vi.spyOn(panda, "submitApplication");

          const response = await appClient.application.$post(
            { json: { ...applicationPayload, verify } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toStrictEqual({ code: "no permission" });
          expect(submitApplication).not.toHaveBeenCalled();
        });

        describe("with encrypted payload", () => {
          const publicKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyZixoAuo015iMt+JND0y
usAvU2iJhtKRM+7uAxd8iXq7Z/3kXlGmoOJAiSNfpLnBAG0SCWslNCBzxf9+2p5t
HGbQUkZGkfrYvpAzmXKsoCrhWkk1HKk9f7hMHsyRlOmXbFmIgQHggEzEArjhkoXD
pl2iMP1ykCY0YAS+ni747DqcDOuFqLrNA138AxLNZdFsySHbxn8fzcfd3X0J/m/T
2dZuy6ChfDZhGZxSJMjJcintFyXKv7RkwrYdtXuqD3IQYakY3u6R1vfcKVZl0yGY
S2kN/NOykbyVL4lgtUzf0IfkwpCHWOrrpQA4yKk3kQRAenP7rOZThdiNNzz4U2BE
2wIDAQAB
-----END PUBLIC KEY-----`;

          function encrypt(payload: string) {
            const aesKey = crypto.randomBytes(32);
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
            const ciphertext = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
            const tag = cipher.getAuthTag();
            const key = crypto.publicEncrypt(
              {
                key: publicKey,
                padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: "sha256",
              },
              aesKey,
            );

            return { key, iv, ciphertext, tag };
          }

          it("returns ok when payload is valid", async () => {
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const encryptedPayload = encrypt(JSON.stringify(applicationPayload));
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(encryptedPayload.ciphertext)}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });
            const signature = await owner.signMessage({ message });

            const verify = {
              message,
              signature,
              walletAddress: owner.address,
              chainId: chain.id,
            };

            await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));
            const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
              ok: true,
              status: 200,
              arrayBuffer: () =>
                Promise.resolve(
                  new TextEncoder().encode(
                    JSON.stringify({
                      id: "pandaId",
                      applicationStatus: "approved",
                    }),
                  ).buffer,
                ),
            } as Response);

            const response = await appClient.application.$post(
              {
                json: {
                  key: encryptedPayload.key.toString("base64"),
                  iv: encryptedPayload.iv.toString("base64"),
                  ciphertext: encryptedPayload.ciphertext.toString("base64"),
                  tag: encryptedPayload.tag.toString("base64"),
                  verify,
                },
              },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            const updatedCredential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const calls = mockFetch.mock.calls;
            const body = calls[0]?.[1]?.body;

            expect(response.status).toBe(200);
            expect(updatedCredential?.pandaId).toBe("pandaId");
            expect(mockFetch).toHaveBeenCalledWith(
              expect.stringContaining("/issuing/applications/user"),
              expect.objectContaining({
                method: "POST",
                headers: expect.objectContaining({ encrypted: "true" }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
              }),
            );
            expect(JSON.parse(body as string)).toStrictEqual({
              key: encryptedPayload.key.toString("base64"),
              iv: encryptedPayload.iv.toString("base64"),
              ciphertext: encryptedPayload.ciphertext.toString("base64"),
              tag: encryptedPayload.tag.toString("base64"),
            });
            await expect(response.json()).resolves.toStrictEqual({ status: "approved" });
          });

          it("returns 403 no organization", async () => {
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const encryptedPayload = encrypt(JSON.stringify(applicationPayload));
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(encryptedPayload.ciphertext)}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: outsider.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });

            const response = await appClient.application.$post(
              {
                json: {
                  key: encryptedPayload.key.toString("base64"),
                  iv: encryptedPayload.iv.toString("base64"),
                  ciphertext: encryptedPayload.ciphertext.toString("base64"),
                  tag: encryptedPayload.tag.toString("base64"),
                  verify: {
                    message,
                    signature: await outsider.signMessage({ message }),
                    walletAddress: outsider.address,
                    chainId: chain.id,
                  },
                },
              },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            expect(response.status).toBe(403);
          });

          it("returns 403 no permission when organization role is not kyc", async () => {
            await database.update(organizations).set({ role: null }).where(eq(organizations.id, organizationId));
            try {
              const credential = await database.query.credentials.findFirst({ where: eq(credentials.id, account) });
              const encryptedPayload = encrypt(JSON.stringify(applicationPayload));
              const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(encryptedPayload.ciphertext)}`;
              const message = createSiweMessage({
                statement,
                resources: ["https://exactly.github.io/exa"],
                nonce: generateSiweNonce(),
                uri: `https://${domain}`,
                address: owner.address,
                chainId: chain.id,
                scheme: "https",
                version: "1",
                domain,
              });

              const response = await appClient.application.$post(
                {
                  json: {
                    key: encryptedPayload.key.toString("base64"),
                    iv: encryptedPayload.iv.toString("base64"),
                    ciphertext: encryptedPayload.ciphertext.toString("base64"),
                    tag: encryptedPayload.tag.toString("base64"),
                    verify: {
                      message,
                      signature: await owner.signMessage({ message }),
                      walletAddress: owner.address,
                      chainId: chain.id,
                    },
                  },
                },
                { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
              );

              expect(response.status).toBe(403);
              await expect(response.json()).resolves.toStrictEqual({ code: "no permission" });
            } finally {
              await database.update(organizations).set({ role: "kyc" }).where(eq(organizations.id, organizationId));
            }
          });
        });

        describe("panda errors", () => {
          it("returns invalid encryption on bad request", async () => {
            const error = new ServiceError("Panda", 400, '{"message":"bad encryption"}', undefined, "bad encryption");
            vi.spyOn(panda, "submitApplication").mockRejectedValueOnce(error);
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });
            const signature = await owner.signMessage({ message });
            const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
            await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));

            const response = await appClient.application.$post(
              { json: { ...applicationPayload, verify } },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toStrictEqual({ code: "invalid encryption" });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
          });

          it("returns invalid payload on unauthorized", async () => {
            const error = new ServiceError("Panda", 401, '{"message":"invalid data"}', undefined, "invalid data");
            vi.spyOn(panda, "submitApplication").mockRejectedValueOnce(error);
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });
            const signature = await owner.signMessage({ message });
            const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
            await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));

            const response = await appClient.application.$post(
              { json: { ...applicationPayload, verify } },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            expect(response.status).toBe(401);
            await expect(response.json()).resolves.toStrictEqual({ code: "invalid payload" });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
          });

          it("propagates panda errors with unexpected status to global handler", async () => {
            vi.spyOn(panda, "submitApplication").mockRejectedValueOnce(
              new ServiceError("Panda", 500, '{"message":"server error"}', undefined, "server error"),
            );
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });
            const signature = await owner.signMessage({ message });
            const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
            await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));

            const response = await appClient.application.$post(
              { json: { ...applicationPayload, verify } },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            expect(response.status).toBe(500);
          });

          it("propagates non-panda errors to global handler", async () => {
            vi.spyOn(panda, "submitApplication").mockRejectedValueOnce(new Error("network failure"));
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, account),
            });
            const statement = `I apply for KYC approval on behalf of address ${getAddress(credential?.account ?? "")} with payload hash ${sha256(Buffer.from(canonicalize(applicationPayload) ?? "", "utf8"))}`;
            const message = createSiweMessage({
              statement,
              resources: ["https://exactly.github.io/exa"],
              nonce: generateSiweNonce(),
              uri: `https://${domain}`,
              address: owner.address,
              chainId: chain.id,
              scheme: "https",
              version: "1",
              domain,
            });
            const signature = await owner.signMessage({ message });
            const verify = { message, signature, walletAddress: owner.address, chainId: chain.id };
            await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));

            const response = await appClient.application.$post(
              { json: { ...applicationPayload, verify } },
              { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
            );

            expect(response.status).toBe(500);
          });
        });
      });

      describe("update", () => {
        it("returns ok when kyc is started", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
            ok: true,
            status: 200,
            arrayBuffer: () => Promise.resolve(new TextEncoder().encode("{}").buffer),
          } as Response);

          const response = await appClient.application.$patch(
            { json: { firstName: "john-updated" } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          const calls = mockFetch.mock.calls;
          const body = calls[0]?.[1]?.body;

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
          expect(mockFetch).toHaveBeenCalledWith(
            expect.stringContaining(`/issuing/applications/user/pandaId`),
            expect.objectContaining({
              method: "PATCH",
            }),
          );
          expect(JSON.parse(body as string)).toStrictEqual({ firstName: "john-updated" });
        });

        it("accepts postal code updates with hyphens and spaces", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
            ok: true,
            status: 200,
            arrayBuffer: () => Promise.resolve(new TextEncoder().encode("{}").buffer),
          } as Response);

          const json = {
            address: {
              line1: "123 Main St",
              city: "São Paulo",
              region: "SP",
              country: "BR",
              postalCode: "09751-000",
              countryCode: "BR",
            },
          };
          const response = await appClient.application.$patch(
            { json },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          const body = mockFetch.mock.calls[0]?.[1]?.body;
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
          expect(JSON.parse(body as string)).toStrictEqual(json);
        });

        it("returns 400 when kyc is not started", async () => {
          await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, account));
          const response = await appClient.application.$patch(
            { json: { firstName: "john-updated" } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "not started",
          });
        });

        it("returns 400 when payload is invalid", async () => {
          const response = await appClient.application.$patch(
            {
              json: {
                address: {
                  line1: "123 main street",
                },
              } as unknown as v.InferOutput<typeof Panda.UpdateApplicationRequest>,
            },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
            fingerprint: ["{{ default }}", "bad request"],
            contexts: {
              validation: expect.objectContaining({
                success: false,
                flatten: {
                  nested: {
                    "address.city": ['Invalid key: Expected "city" but received undefined'],
                    "address.countryCode": ['Invalid key: Expected "countryCode" but received undefined'],
                    "address.postalCode": ['Invalid key: Expected "postalCode" but received undefined'],
                    "address.region": ['Invalid key: Expected "region" but received undefined'],
                  },
                },
              }) as unknown,
            },
          });
        });

        it("returns 400 when panda rejects the update", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          const error = new ServiceError("Panda", 400, '{"message":"application is no longer editable"}');
          vi.spyOn(panda, "updateApplication").mockRejectedValueOnce(error);

          const response = await appClient.application.$patch(
            { json: { firstName: "john-updated" } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
        });

        it("propagates panda errors with unexpected status to global handler", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          vi.spyOn(panda, "updateApplication").mockRejectedValueOnce(
            new ServiceError("Panda", 500, '{"message":"server error"}'),
          );

          const response = await appClient.application.$patch(
            { json: { firstName: "john-updated" } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(500);
        });

        it("propagates non-panda errors to global handler", async () => {
          await database.update(credentials).set({ pandaId: "pandaId" }).where(eq(credentials.id, account));
          vi.spyOn(panda, "updateApplication").mockRejectedValueOnce(new Error("network failure"));

          const response = await appClient.application.$patch(
            { json: { firstName: "john-updated" } },
            { headers: { "test-credential-id": account, SessionID: "fakeSession" } },
          );

          expect(response.status).toBe(500);
        });
      });
    });

    describe("business application", () => {
      const businessId = "bob-business";
      const businessAccount = parse(Address, padHex("0xb0d", { size: 20 }));

      beforeAll(async () => {
        await database.insert(credentials).values([
          {
            id: businessId,
            publicKey: new Uint8Array(),
            account: businessAccount,
            factory: exaAccountFactoryAddress,
            salt: business,
          },
        ]);
      });

      afterAll(async () => {
        await database.delete(credentials).where(eq(credentials.id, businessId));
      });

      it("returns not started while the business inquiry is pending", async () => {
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(BUSINESS_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inquiry-id",
          type: "inquiry",
          attributes: { status: "pending", "reference-id": businessId, fields: {} },
        });

        const response = await appClient.index.$get(
          { query: { scope: "business" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "not started",
        });
      });

      it("returns processing while the business inquiry is completed", async () => {
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(BUSINESS_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inquiry-id",
          type: "inquiry",
          attributes: { status: "completed", "reference-id": businessId, fields: {} },
        });

        const response = await appClient.index.$get(
          { query: { scope: "business" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
      });

      it("keeps a failed business inquiry final", async () => {
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(BUSINESS_TEMPLATE);
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inquiry-id",
          type: "inquiry",
          attributes: { status: "failed", "reference-id": businessId, fields: {} },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const status = await appClient.index.$get(
          { query: { scope: "business" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );
        const submit = await appClient.index.$post(
          { json: { scope: "business" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(status.status).toBe(400);
        await expect(status.json()).resolves.toStrictEqual({ code: "bad kyc" });
        expect(submit.status).toBe(400);
        await expect(submit.json()).resolves.toStrictEqual({ code: "failed" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("returns ok once the business inquiry is approved", async () => {
        const getPendingInquiryTemplate = vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getInquiry = vi.spyOn(persona, "getInquiry");

        const response = await appClient.index.$get(
          { query: { scope: "business" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getPendingInquiryTemplate).toHaveBeenCalledWith(businessId, "business");
        expect(getInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [
          "returns the company country from the inquiry",
          personaAccount({ country_code: null, physical_country_code: null }),
          businessInquiry({ "company-country": "BR", "country-code-2": "BR" }),
          "BR",
        ],
        [
          "prefers the account company country over the inquiry",
          personaAccount({ country_code_2: "US" }),
          businessInquiry({ "country-code-2": "BR" }),
          "US",
        ],
        ["normalizes the company country", personaAccount(), businessInquiry({ "country-code-2": " br " }), "BR"],
        [
          "returns the inquiry company country without business account",
          undefined,
          businessInquiry({ "country-code-2": "BR" }),
          "BR",
        ],
        [
          "returns the account company country without business inquiry",
          personaAccount({ country_code_2: "US" }),
          undefined,
          "US",
        ],
        [
          "omits the user country when the company country is invalid",
          personaAccount(),
          businessInquiry({ "country-code-2": "Brazil" }),
          null,
        ],
        ["omits the user country without company country", personaAccount(), businessInquiry(), null],
      ])("%s", async (_, account, inquiry, country) => {
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValue(account);
        const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValue(inquiry);

        const response = await appClient.index.$get(
          { query: { scope: "business", countryCode: "true" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBe(country);
        expect(getAccount).toHaveBeenCalledWith(businessId, "business");
        expect(getInquiry).toHaveBeenCalledWith(businessId, BUSINESS_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("omits the user country when the business profile lookup fails", async () => {
        const error = new Error("network error");
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "getAccount").mockResolvedValue(personaAccount({ country_code_2: "US" }));
        vi.spyOn(persona, "getInquiry").mockRejectedValue(error);

        const response = await appClient.index.$get(
          { query: { scope: "business", countryCode: "true" } },
          { headers: { "test-credential-id": businessId, SessionID: "fakeSession" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(response.headers.get("User-Country")).toBeNull();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          contexts: { details: { credentialId: businessId, scope: "business" } },
        });
      });

      function personaAccount(fields?: Record<string, unknown>) {
        return { id: "account-id", type: "account" as const, attributes: { fields, "reference-id": businessId } };
      }

      function businessInquiry(fields?: Record<string, unknown>) {
        return {
          id: "inquiry-id",
          type: "inquiry" as const,
          attributes: { fields, status: "approved" as const, "reference-id": businessId },
        };
      }
    });
  });
});

const basicAccount = {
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
            value: "US",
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
                value: "dl",
              },
              identification_number: {
                type: "string",
                value: "I1234562",
              },
              issuing_country: {
                type: "string",
                value: "US",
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
                value: "dl",
              },
              id_number: {
                type: "string",
                value: "1234567890",
              },
              id_issuing_country: {
                type: "string",
                value: "US",
              },
              id_document_id: {
                type: "string",
                value: "doc_1234567890",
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
      dl: [
        {
          "issuing-country": "US",
          "identification-class": "dl",
          "identification-number": "I1234562",
          "created-at": "2025-12-11T00:00:00.000Z",
          "updated-at": "2025-12-11T00:00:00.000Z",
        },
      ],
    },
  },
};

const mantecaAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: {
      ...basicAccount.attributes.fields,
      tin: { type: "string", value: "12345678" },
      manteca_t_c: { type: "boolean", value: true },
      sex_1: { type: "string", value: "Male" },
      isnotfacta: { type: "boolean", value: true },
    },
  },
};

const personaTemplate = {
  id: "test-id",
  type: "inquiry" as const,
  attributes: {
    status: "approved" as const,
    "reference-id": "ref-123",
    "name-first": "John",
    "name-middle": null,
    "name-last": "Doe",
    "email-address": "john@example.com",
    "phone-number": "+1234567890",
    birthdate: "1990-01-01",
    fields: { "input-select": { type: "choices", value: "John" } },
  } as const,
  relationships: {
    documents: { data: [{ type: "document", id: "1234567890" }] },
    account: { data: { id: "1234567890", type: "account" } } as const,
  },
};

const resumeTemplate = {
  data: {
    id: "test-id",
    type: "inquiry" as const,
    attributes: {
      status: "approved" as const,
      fields: {
        "name-first": { type: "string", value: "John" },
        "name-middle": { type: "string", value: null },
        "name-last": { type: "string", value: "Doe" },
        "email-address": { type: "string", value: "john@example.com" },
        "phone-number": { type: "string", value: "+1234567890" },
        birthdate: { type: "string", value: "1990-01-01" },
      },
      "reference-id": "ref-123",
    },
  },
  meta: {
    "session-token": "fakeSession",
  },
} as const;

const failedInquiry = {
  ...personaTemplate,
  attributes: { ...personaTemplate.attributes, status: "failed" as const },
};
const inquiry = {
  data: {
    id: "test-id",
    type: "inquiry",
    attributes: {
      status: "created",
      "reference-id": "ref-123",
    },
  },
} as const;

function payAccount(idClass: string, issuer: string) {
  return {
    id: "act_pay",
    type: "account" as const,
    attributes: {
      "country-code": issuer,
      "email-address": "jane@example.com",
      "name-first": "Jane",
      "name-middle": null,
      "name-last": "Doe",
      "address-street-1": "123 Main St",
      "address-street-2": null,
      "address-city": "Buenos Aires",
      "address-subdivision": "CABA", // cspell:ignore CABA
      "address-postal-code": "1000",
      "social-security-number": null,
      "phone-number": "+5491123456789",
      birthdate: "1990-01-01",
      fields: {
        name: { value: { first: { value: "Jane" }, middle: { value: null }, last: { value: "Doe" } } },
        address: {
          value: {
            street_1: { value: "123 Main St" },
            street_2: { value: null },
            city: { value: "Buenos Aires" },
            subdivision: { value: "CABA" },
            postal_code: { value: "1000" },
            country_code: { value: issuer },
          },
        },
        birthdate: { value: "1990-01-01" },
        phone_number: { value: "+5491123456789" },
        email_address: { value: "jane@example.com" },
        selfie_photo: { value: { filename: "selfie.jpg", url: "https://example.com/selfie.jpg" } },
        rain_e_sign_consent: { value: true },
        exa_card_tc: { value: true },
        privacy__policy: { value: true },
        account_opening_disclosure: { value: null },
        economic_activity: { value: "Developer" },
        annual_salary: { value: "50000" },
        expected_monthly_volume: { value: "1000" },
        accurate_info_confirmation: { value: true },
        non_unauthorized_solicitation: { value: true },
        non_illegal_activities_2: { value: "No" as const },
        documents: {
          value: [
            {
              value: {
                id_class: { value: idClass },
                id_number: { value: "12345678" },
                id_issuing_country: { value: issuer },
                id_document_id: { value: "doc_pay" },
              },
            },
          ],
        },
      },
    },
  };
}

function payInquiry(status: v.InferOutput<typeof Inquiry>["attributes"]["status"], decisionedAt?: string) {
  return {
    id: "inq_pay",
    type: "inquiry" as const,
    attributes: { "reference-id": "bob", status, "decisioned-at": decisionedAt },
  };
}

function payAnswers(headers: { "test-credential-id": string; "time-zone"?: string }) {
  return Promise.all(
    [
      appClient.index.$get({ query: { scope: "pay" } }, { headers }),
      appClient.index.$post({ json: { scope: "pay" } }, { headers }),
    ].map(async (request) => {
      const response = await request;
      return [response.status, await response.json()];
    }),
  );
}

function getPersonal(client = appClient) {
  return client.index.$get({ query: { scope: "panda" } }, { headers: { "test-credential-id": "bob" } });
}
