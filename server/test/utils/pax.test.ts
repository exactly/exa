import { parse } from "valibot";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import createPax from "../../utils/pax";
import ServiceError from "../../utils/ServiceError";

const pax = createPax({ associateKey: "pax", key: "pax", url: "https://pax.test" });

describe("pax integration", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      text: () => Promise.resolve(""),
    } as Response);
  });

  afterEach(() => vi.restoreAllMocks());

  describe("add capita", () => {
    it("should call the correct endpoint with correct headers and body", async () => {
      const capitaData = {
        firstName: "Juan",
        lastName: "Doe",
        document: "32323",
        birthdate: "1997-01-01",
        email: "test@test.com",
        phone: "+54111212112121",
        product: "PRODUCT_NAME",
        internalId: "test-id",
      };
      await pax.addCapita(capitaData);

      expect(fetch).toHaveBeenCalledWith("https://pax.test/api/capita", {
        method: "POST",
        headers: expect.objectContaining({ "x-api-key": "pax", "content-type": "application/json" }) as unknown,
        body: JSON.stringify(capitaData),
        signal: expect.any(AbortSignal) as unknown,
      });
    });

    it("should handle optional fields", async () => {
      const capitaData = {
        firstName: "Juan",
        lastName: "Doe",
        document: "32323",
        birthdate: "1997-01-01",
        email: "test@test.com",
        phone: "+54111212112121",
        product: "PRODUCT_NAME",
        internalId: "123",
        internalGroupId: "GROUP1",
      };
      await pax.addCapita(capitaData);

      expect(fetch).toHaveBeenCalledWith("https://pax.test/api/capita", {
        method: "POST",
        headers: expect.any(Object) as unknown,
        body: JSON.stringify(capitaData),
        signal: expect.any(AbortSignal) as unknown,
      });
    });

    it("should throw an error on API failure", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve("Bad Request"),
      } as Response);

      const rejection = pax.addCapita({
        firstName: "Juan",
        lastName: "Doe",
        document: "32323",
        birthdate: "1997-01-01",
        email: "test@test.com",
        phone: "+54111212112121",
        product: "PRODUCT_NAME",
        internalId: "test-id",
      });
      await expect(rejection).rejects.toBeInstanceOf(ServiceError);
      await expect(rejection).rejects.toMatchObject({
        name: "Pax400",
        status: 400,
        message: "Bad Request",
        cause: "Bad Request",
      });
    });
  });

  describe("removeCapita", () => {
    it("should call the DELETE endpoint correctly", async () => {
      const internalId = "test-id-123";
      await pax.removeCapita(internalId);

      expect(fetch).toHaveBeenCalledWith(`https://pax.test/api/capita/${internalId}`, {
        method: "DELETE",
        headers: expect.objectContaining({ "x-api-key": "pax" }) as unknown,
        body: undefined,
        signal: expect.any(AbortSignal) as unknown,
      });
    });

    it("chains the parse error of an invalid response", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode("<html>").buffer),
      } as Response);

      const rejection = pax.removeCapita("broken-id");

      await expect(rejection).rejects.toThrow("failed to parse pax response");
      await expect(rejection).rejects.toHaveProperty("cause", expect.any(SyntaxError));
    });

    it("should throw on error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: () => Promise.resolve("Not Found"),
      } as Response);

      const rejection = pax.removeCapita("missing-id");
      await expect(rejection).rejects.toBeInstanceOf(ServiceError);
      await expect(rejection).rejects.toMatchObject({
        name: "Pax404",
        status: 404,
        message: "Not Found",
        cause: "Not Found",
      });
    });
  });

  describe("deriveAssociateId", () => {
    it("should return a 10-character string", () => {
      const id = pax.deriveAssociateId(parse(Address, privateKeyToAddress(generatePrivateKey())));

      expect(id).toHaveLength(10);
    });

    it("should be deterministic", () => {
      const account = parse(Address, privateKeyToAddress(generatePrivateKey()));
      const id1 = pax.deriveAssociateId(account);
      const id2 = pax.deriveAssociateId(account);

      expect(id1).toBe(id2);
    });

    it("should return different IDs for different accounts", () => {
      const id1 = pax.deriveAssociateId(parse(Address, privateKeyToAddress(generatePrivateKey())));
      const id2 = pax.deriveAssociateId(parse(Address, privateKeyToAddress(generatePrivateKey())));

      expect(id1).not.toBe(id2);
    });

    it("should be alphanumeric (base36)", () => {
      const id = pax.deriveAssociateId(parse(Address, privateKeyToAddress(generatePrivateKey())));

      expect(id).toMatch(/^[0-9a-z]+$/);
    });
  });
});
