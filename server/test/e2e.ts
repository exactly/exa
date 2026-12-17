/// <reference types="vite/client" />
import "./mocks/alchemy";
import "./mocks/onesignal";
import "./mocks/pax";
import "./mocks/sardine";
import "./mocks/segment";
import "./mocks/sentry";
import "./mocks/wallet";

import { serve } from "@hono/node-server";
import {
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { captureException } from "@sentry/node";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { html } from "hono/html";
import { proxy } from "hono/proxy";
import { createCoverageMap } from "istanbul-lib-coverage";
import { createInstrumenter } from "istanbul-lib-instrument";
import { createContext } from "istanbul-lib-report";
import { create } from "istanbul-reports";
import crypto from "node:crypto";
import { glob, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import process, { env } from "node:process";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parse } from "valibot";
import {
  createTestClient,
  formatUnits,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  padHex,
  parseAbi,
  parseEventLogs,
  parseUnits,
  publicActions,
  slice,
  toBytes,
  walletActions,
  type Address,
  type Hash as TxHash,
} from "viem";
import { entryPoint06Abi } from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import domain from "@exactly/common/domain";
import chain, { marketAbi, marketUSDCAddress, usdcAddress } from "@exactly/common/generated/chain";
import { PLATINUM_PRODUCT_ID } from "@exactly/common/panda";
import { Address as AddressSchema, Hash } from "@exactly/common/validation";

import updates from "./updates";
import database, { cards as cardsTable, credentials, transactions } from "../database";
import mockfi from "../hooks/mockfi";
import auth from "../middleware/auth";
import createAlchemy from "../utils/alchemy";
import appOrigin, { origins, related } from "../utils/appOrigin";
import authSecret from "../utils/authSecret";
import createOnesignal from "../utils/onesignal";
import createPanda from "../utils/panda";
import {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
} from "../utils/persona";
import publicClient from "../utils/publicClient";
import { getCustomer } from "../utils/ramps/panda";
import createSardine from "../utils/sardine";
import createSegment from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import allowWorker from "../workers/allow/worker";
import creditWorker from "../workers/credit/worker";
import hookWorker from "../workers/hook/worker";
import mockfiWorker from "../workers/mockfi/worker";
import createPay from "../workers/pay/queue";
import pokeWorker from "../workers/poke/worker";
import refundWorker from "../workers/refund/worker";
import subscribeWorker from "../workers/subscribe/worker";
import { connect } from "../workers/worker";

import type * as panda from "../utils/panda";
import type * as persona from "../utils/persona";
import type * as bridge from "../utils/ramps/bridge";
import type * as manteca from "../utils/ramps/manteca";
import type { CoverageMapData } from "istanbul-lib-coverage";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { InferInput, InferOutput } from "valibot";

const links = vi.hoisted(() => new Map<string, { done: boolean; fixed: boolean; token: number }>());

describe("e2e", () => {
  it(
    "runs server",
    async () => {
      const tls = domain === "localhost" ? undefined : await certificate();
      await database.delete(credentials); // eslint-disable-line drizzle/enforce-delete-with-where -- e2e starts with no users
      const { default: app, close: stop } = await import("../index");
      if (!env.REDIS_URL) throw new Error("missing redis url");
      if (!env.POSTGRES_URL) throw new Error("missing postgres url");
      const bullmq = connect(env.REDIS_URL);
      const onesignal = createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}');
      const panda = createPanda({ key: "panda", url: "https://panda.test" });
      const sardine = createSardine("sardine", "https://sardine.test");
      const segment = createSegment("segment");
      const checks = createPay(bullmq);
      const workers = [
        allowWorker({ allower: privateKeyToAccount(padHex("0xa11")), bullmq, database }),
        creditWorker({ bullmq, database, onesignal }),
        pokeWorker({ bullmq, onesignal, poker: privateKeyToAccount(padHex("0xb0b")), segment }),
        refundWorker({
          bullmq,
          database,
          onesignal,
          panda,
          refunder: privateKeyToAccount(padHex("0x69")),
          sardine,
          segment,
        }),
        hookWorker({ bullmq, database, panda }),
        mockfiWorker({
          bridger: privateKeyToAccount(
            env.MOCKFI_PRIVATE_KEY ? parse(Hash, env.MOCKFI_PRIVATE_KEY) : keccak256(toBytes("e2e.ts")),
          ),
          bullmq,
          database,
          testnets: Boolean(env.MOCKFI_PRIVATE_KEY),
        }),
        subscribeWorker({ alchemy: createAlchemy("webhooks"), bullmq, database }),
      ];
      async function deliver(inquiry: Inquiry, status: Inquiry["status"]) {
        inquiry.status = status;
        const body = JSON.stringify({
          data: {
            type: "event",
            id: `evt_${crypto.randomUUID()}`,
            attributes: {
              name: `inquiry.${status}`,
              payload: {
                data: {
                  type: "inquiry",
                  id: inquiry.id,
                  attributes: {
                    status,
                    referenceId: inquiry.referenceId,
                    fields: Object.fromEntries(
                      Object.entries(inquiry.fields).map(([key, value]) => [
                        key,
                        { value: /^\d+$/.test(value) ? Number(value) : value },
                      ]),
                    ),
                  },
                  relationships: { inquiryTemplate: { data: { id: inquiry.templateId } } },
                },
              },
            },
          },
        });
        await hook(body);
      }
      async function hook(body: string) {
        const t = Date.now();
        const response = await app.request("/hooks/persona", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "persona-signature": `t=${t},v1=${crypto.createHmac("sha256", "persona").update(`${t}.${body}`).digest("hex")}`,
          },
          body,
        });
        const result = await response.text();
        if (!response.ok || ((JSON.parse(result) as { code?: string }).code ?? "ok") !== "ok") throw new Error(result);
      }
      let fast = false;
      let unwatch = watch();
      pays.watch = () => {
        if (fast) return;
        fast = true;
        unwatch();
        unwatch = watch(100);
      };
      function watch(pollingInterval?: number) {
        return publicClient.watchContractEvent({
          address: marketUSDCAddress,
          abi: marketAbi,
          eventName: "Withdraw",
          pollingInterval,
          strict: true,
          onError: console.error, // eslint-disable-line no-console -- e2e stack output
          onLogs: (logs) => {
            const paid = new Set<Hash>();
            for (const { args, transactionHash } of logs) {
              if (isAddressEqual(args.receiver, pays.settlement)) {
                paid.add(transactionHash);
                continue;
              }
              settle(args.receiver, args.assets, transactionHash).catch((error: unknown) => {
                console.error(error); // eslint-disable-line no-console -- e2e stack output
              });
            }
            for (const hash of paid) {
              collect(hash).catch((error: unknown) => {
                console.error(error); // eslint-disable-line no-console -- e2e stack output
              });
            }
          },
        });
      }
      async function settle(receiver: Address, assets: bigint, hash: string) {
        const amount = formatUnits(assets, 6);
        const synthetic = [...offramps.synthetics.values()].find(
          ({ details, stages, status }) =>
            status === "ACTIVE" &&
            details.depositAddress === getAddress(receiver) &&
            parseUnits(stages["2"].assetAmount, 6) === assets,
        );
        if (!synthetic) return;
        const deposit = { stageType: "DEPOSIT", legalEntity: "CRYPTO_ARG", asset: "USDC", detectedAmount: amount };
        if (synthetic.destination === offramps.rejected) {
          Object.assign(synthetic, {
            status: "CANCELLED",
            stages: {
              "1": { ...deposit, depositIds: [`deposit-${hash}`] },
              "2": synthetic.stages["2"],
              "4": {
                stageType: "REFUND",
                legalEntity: "CRYPTO_ARG",
                assetToRefund: "USDC",
                amountToRefund: amount,
                internalRefund: true,
              },
            },
          });
        } else {
          const orderId = `order-${hash}`;
          offramps.orders.set(orderId, {
            id: orderId,
            userNumberId: synthetic.userNumberId,
            legalEntity: "CRYPTO_ARG",
            status: "COMPLETED",
            side: "SELL",
            asset: "USDC",
            assetAmount: amount,
            filledAmount: amount,
          });
          Object.assign(synthetic, {
            status: "COMPLETED",
            stages: {
              "1": { ...deposit, depositIds: [`deposit-${hash}`] },
              "2": { ...synthetic.stages["2"], orderId },
              "3": {
                stageType: "WITHDRAW",
                legalEntity: "WALLET_ARG",
                asset: "ARS",
                amount: (Number(amount) * Number(synthetic.details.price)).toFixed(2),
                destination: { address: synthetic.destination, network: "BANK_TRANSFER" },
              },
            },
          });
        }
        const body = JSON.stringify({
          event: "SYNTHETIC_STATUS_UPDATE",
          data: {
            id: synthetic.id,
            externalId: synthetic.externalId,
            status: synthetic.status,
            type: "RAMP_OPERATION",
            userExternalId: synthetic.userExternalId,
            stages: synthetic.stages,
          },
        });
        const response = await app.request("/hooks/manteca", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "md-webhook-signature": crypto.createHmac("sha256", "manteca").update(body).digest("hex"),
          },
          body,
        });
        if (!response.ok) throw new Error(await response.text());
      }
      async function collect(hash: Hash) {
        const receipt = await publicClient.getTransactionReceipt({ hash });
        const { timestamp } = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
        const body = JSON.stringify({
          type: "GRAPHQL",
          event: {
            data: {
              block: {
                number: Number(receipt.blockNumber),
                timestamp: Number(timestamp),
                logs: parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs })
                  .filter(({ address }) => isAddressEqual(address, marketUSDCAddress))
                  .map(({ address, data, topics }) => ({
                    topics,
                    data,
                    account: { address },
                    transaction: { hash },
                  })),
              },
            },
          },
        });
        const response = await app.request("/hooks/block", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-alchemy-signature": crypto.createHmac("sha256", "block").update(body).digest("hex"),
          },
          body,
        });
        const result = await response.text();
        if (!response.ok || ((JSON.parse(result) as { code?: string }).code ?? "ok") !== "ok") throw new Error(result);
        for (const { args } of parseEventLogs({
          abi: entryPoint06Abi,
          eventName: "UserOperationEvent",
          logs: receipt.logs,
        })) {
          const synthetic = pays.synthetics.get(args.userOpHash);
          if (synthetic) {
            await pays.notify("SYNTHETIC_STATUS_UPDATE", { ...synthetic, status: "COMPLETED" });
            synthetic.status = "COMPLETED";
          }
          const job = await checks.getJob(args.userOpHash);
          if (!job || job.finishedOn) continue;
          await job.updateData({ ...job.data, expireAt: new Date(Date.now() - 5 * 60_000).toISOString() });
          if (await job.isDelayed()) await job.promote();
        }
      }
      async function sandboxRequest<T>(
        endpoint: `/${string}`,
        method: "GET" | "PATCH" | "POST" = "GET",
        body?: object,
      ) {
        const response = await fetch(`${env.PERSONA_URL}${endpoint}`, {
          method,
          headers: {
            authorization: `Bearer ${env.PERSONA_API_KEY}`,
            "content-type": "application/json",
            "key-inflection": "camel",
            "persona-version": "2023-01-05",
          },
          body: body && JSON.stringify(body),
        });
        if (!response.ok) throw new ServiceError("Persona", response.status, await response.text());
        return response.json() as Promise<T>;
      }
      const hostedFlow = new Hono()
        .get("/widget", (c) => {
          const inquiry = [...inquiries.values()].find(({ id }) => id === c.req.query("inquiry-id"));
          return inquiry ? c.html(widget(inquiry.templateId)) : c.text("no inquiry", 404);
        })
        .post("/widget", async (c) => {
          const inquiry = [...inquiries.values()].find(({ id }) => id === c.req.query("inquiry-id"));
          if (inquiry?.status !== "pending") return c.text("no pending inquiry", 404);
          inquiry.fields = await c.req.json<Record<string, string>>();
          await deliver(inquiry, "completed");
          return c.json({ status: inquiry.status });
        });
      const kyb = new Hono()
        .get("/verify", (c) =>
          customers.get(c.req.query("reference-id") ?? "")?.status === "not_started"
            ? c.html(widget(BRIDGE_KYB_TEMPLATE))
            : c.text("no customer to verify", 404),
        )
        .post("/verify", (c) => {
          const customer = customers.get(c.req.query("reference-id") ?? "");
          if (customer?.status !== "not_started") return c.text("no customer to verify", 404);
          customer.status = "under_review";
          return c.json({ status: "completed" });
        });
      const hosts: Record<string, Hono> = {
        "bridge.withpersona.com": kyb,
        "inquiry.withpersona.com": hostedFlow,
      };
      const metro = env.EXPO_PACKAGER_PROXY_URL ? 8081 : undefined;
      let generated = false;
      const https =
        tls &&
        serve({
          fetch: (request, bindings) => {
            const address = bindings.incoming.socket.remoteAddress;
            if (address) request.headers.set("do-connecting-ip", address);
            const { hostname, pathname, search } = new URL(request.url);
            const mock = hosts[hostname];
            if (mock) return mock.fetch(request, bindings);
            if (/^\/(?:api|e2e|hooks|\.well-known)(?:\/|$)/.test(pathname)) return app.fetch(request, bindings);
            if (!metro) return generated ? app.fetch(request, bindings) : new Response(null, { status: 503 });
            request.headers.delete("origin");
            return proxy(`http://localhost:${metro}${pathname}${search}`, { raw: request });
          },
          port: Number(env.HTTPS_PORT ?? 8443),
          createServer,
          serverOptions: tls,
        });
      if (metro) {
        https?.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
          const upstream = createConnection(metro, "localhost", () => {
            upstream.write(
              `${request.method} ${request.url} HTTP/${request.httpVersion}\r\n${request.rawHeaders
                .map((value, index) => (index % 2 ? `${value}\r\n` : `${value}: `))
                .join("")}\r\n`,
            );
            upstream.write(head);
            socket.pipe(upstream).pipe(socket);
          });
          upstream.once("error", () => socket.destroy());
          socket.once("error", () => upstream.destroy());
        });
      }

      await expect(
        new Promise((resolve, reject) => {
          let closing: Promise<unknown> | undefined;
          const teardown = () => {
            closing ??= Promise.allSettled([
              Promise.allSettled(workers.map((worker) => worker.close())).then(() => bullmq.quit()),
              segment.close(),
              checks.close(),
              stop(),
              Promise.resolve().then(unwatch),
              ...(https ? [new Promise((closed) => https.close(closed))] : []),
            ]).then(resolve, reject);
          };

          const root = fileURLToPath(new URL("../..", import.meta.url));
          const baseline = Array.fromAsync(
            glob("src/**/*.{ts,tsx}", { cwd: root, exclude: ["src/generated/**", "**/*.d.ts"] }),
            async (file) => {
              const source = path.join(root, file);
              const instrumenter = createInstrumenter({
                esModules: true,
                parserPlugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
              });
              instrumenter.instrumentSync(await readFile(source, "utf8"), source); // eslint-disable-line security/detect-non-literal-fs-filename -- app source from glob
              return [file, instrumenter.lastFileCoverage()] as const;
            },
          );
          baseline.catch(reject);

          const expiring = new Set<string>();
          const holds = new Map<string, { held: boolean; released: PromiseWithResolvers<void> }>();
          let outage = false;
          const { fetch } = app;
          app.fetch = async (request, ...rest) => {
            const { pathname } = new URL(request.url);
            if (request.method === "POST" && pathname === "/hooks/panda") {
              const payload: unknown = await request
                .clone()
                .json()
                .catch(() => undefined);
              if (payload && typeof payload === "object" && "id" in payload && typeof payload.id === "string") {
                webhooks.set(payload.id, payload);
              }
            }
            const response = await fetch(request, ...rest);
            if (request.method !== "POST" || pathname !== "/api/auth/authentication" || !response.ok) return response;
            const json = (await response.clone().json()) as { credentialId: string };
            const id = json.credentialId.toLowerCase();
            const hold = holds.get(id);
            if (hold) {
              hold.held = true;
              await hold.released.promise;
            }
            if (!expiring.delete(id)) return response;
            const expires = new Date(Date.now() + 5000);
            const headers = new Headers(response.headers);
            headers.delete("content-length");
            headers.delete("set-cookie");
            for (const cookie of response.headers.getSetCookie()) {
              headers.append("set-cookie", cookie.replace(/expires=[^;]+/i, `Expires=${expires.toUTCString()}`));
            }
            return Response.json(
              { ...json, auth: expires.getTime(), expires: expires.getTime() },
              { status: response.status, headers },
            );
          };
          app.use("/e2e/*", cors());
          app.post("/e2e/expiry", async (c) => {
            const id = await c.req.text();
            expiring.add(id.toLowerCase());
            return c.json({ code: "ok" });
          });
          app.post("/e2e/hold", async (c) => {
            const id = await c.req.text();
            holds.set(id.toLowerCase(), { held: false, released: Promise.withResolvers() });
            return c.json({ code: "ok" });
          });
          app.get("/e2e/hold", (c) =>
            holds.get(c.req.query("credential")?.toLowerCase() ?? "")?.held
              ? c.json({ code: "ok" })
              : c.json({ code: "not held" }, 404),
          );
          app.post("/e2e/release", async (c) => {
            const id = await c.req.text();
            holds.get(id.toLowerCase())?.released.resolve();
            holds.delete(id.toLowerCase());
            return c.json({ code: "ok" });
          });
          app.post("/e2e/offboard", async (c) => {
            const credential = await database.query.credentials.findFirst({
              columns: { bridgeId: true },
              where: eq(credentials.account, await c.req.text()),
            });
            if (!credential?.bridgeId) return c.json({ code: "no bridge customer" }, 404);
            customers.set(credential.bridgeId, { status: "offboarded" });
            return c.json({ code: "ok" });
          });
          app.post("/e2e/country", async (c) => {
            countries.set(await c.req.text(), c.req.query("country") ?? "AR");
            return c.json({ code: "ok" });
          });
          app.get("/e2e/manteca/wallet/v1/accounts/:id", (c) => {
            const id = c.req.param("id");
            const virtual =
              virtualAccounts.get(id) ?? [...virtualAccounts.values()].find(({ address }) => address === id);
            return virtual ? c.json(virtual) : c.json({ internalStatus: "ACCOUNT_NF" }, 404);
          });
          app.post("/e2e/manteca/wallet/v1/user-actions/assign-virtual-account", async (c) => {
            const { externalId } = await c.req.json<{ externalId: string }>();
            if (virtualAccounts.has(externalId)) return c.json({ internalStatus: "BANK_ACCOUNT_EXISTS" }, 409);
            const virtual = { externalId, status: "PENDING" } as const;
            virtualAccounts.set(externalId, virtual);
            return c.json(virtual);
          });
          app.post("/e2e/manteca/deposit", async (c) => {
            const body = await c.req.text();
            const currency = c.req.query("currency") ?? "BRL";
            const virtual =
              currency === "ARS"
                ? [...virtualAccounts.values()].find(({ address }) => address === body)
                : virtualAccounts.get(`${body.slice(2)}-${currency}`);
            if (virtual?.status !== "ACTIVE") return c.json({ code: "no account" }, 400);
            await mantecaHook({
              event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS",
              data: {
                id: crypto.randomUUID(),
                type: "DEPOSIT",
                to: virtual.address ?? virtual.externalId,
                toLegalId: "52998224725",
                currency,
                amount: c.req.query("amount") ?? "0",
                status: "COMPLETED",
              },
            });
            return c.json({ code: "ok" });
          });
          app.get("/e2e/session", auth(authSecret), (c) => c.json(c.req.valid("cookie")));
          app.post("/e2e/lifi/outage", async (c) => {
            outage = (await c.req.text()) === "on";
            return c.json({ code: "ok" });
          });
          app.use("/hooks/mockfi/v1/token", async (c, next) => {
            if (outage) return c.json({ code: 1000, message: "outage" }, 503);
            await next();
          });
          app.route("/hooks/mockfi", mockfi({ database, testnets: Boolean(env.MOCKFI_PRIVATE_KEY) }).app);
          app.route("/e2e/updates", updates(root));
          app.get("/e2e/credential", async (c) => {
            const credential = await database.query.credentials.findFirst({
              columns: { id: true },
              where: eq(credentials.account, c.req.query("account") ?? ""),
            });
            return credential ? c.json(credential) : c.json({ code: "no credential" }, 404);
          });
          app.get("/e2e/panda", async (c) => {
            const credential = await database.query.credentials.findFirst({
              columns: { id: true, pandaId: true, salt: true },
              where: eq(credentials.account, c.req.query("account") ?? ""),
            });
            const client = createPanda({
              key: env.PANDA_API_KEY ?? "panda",
              url: env.PANDA_API_URL ?? "https://panda.test",
            });
            const found = credential && (await getCustomer(client, credential));
            if (!found) return c.json({ code: "no panda customer" }, 404);
            return c.json(
              await client
                .getPaymentRoutes(found.customer)
                .then((routes) => routes.filter(({ status }) => status === "active")),
            );
          });
          app.get("/e2e/card", async (c) => {
            const [card, ...rest] = await database
              .select({ id: cardsTable.id, mode: cardsTable.mode, userId: credentials.pandaId })
              .from(cardsTable)
              .innerJoin(credentials, eq(credentials.id, cardsTable.credentialId))
              .where(
                and(eq(cardsTable.credentialId, c.req.query("credential") ?? ""), eq(cardsTable.status, "ACTIVE")),
              );
            return card && rest.length === 0 ? c.json(card) : c.json({ code: "no single card" }, 404);
          });
          app.get("/e2e/download", async (c) => {
            const since = Number(c.req.query("since"));
            const downloads = path.join(homedir(), "Downloads");
            for (let attempt = 0; attempt < 40; attempt++) {
              for await (const name of glob("account-statement-*.pdf", { cwd: downloads })) {
                const file = path.join(downloads, name);
                const { mtimeMs } = await stat(file); // eslint-disable-line security/detect-non-literal-fs-filename -- browser download
                if (mtimeMs < since) continue;
                const bytes = await readFile(file); // eslint-disable-line security/detect-non-literal-fs-filename -- browser download
                if (String(bytes.subarray(0, 5)) === "%PDF-") return c.json({ code: "ok" });
              }
              await setTimeout(200);
            }
            return c.json({ code: "no download" }, 404);
          });
          app.post("/e2e/platinum", async (c) => {
            const [card, ...rest] = await database
              .update(cardsTable)
              .set({ productId: PLATINUM_PRODUCT_ID })
              .where(and(eq(cardsTable.credentialId, await c.req.text()), eq(cardsTable.status, "ACTIVE")))
              .returning({ id: cardsTable.id });
            return card && rest.length === 0 ? c.json({ code: "ok" }) : c.json({ code: "no single card" }, 500);
          });
          app.post("/e2e/pay", async (c) => {
            const credential = await database.query.credentials.findFirst({
              columns: { id: true, account: true },
              where: eq(credentials.id, await c.req.text()),
            });
            if (!credential) return c.json({ code: "no credential" }, 404);
            const account = getAddress(credential.account);
            const withdraws = await publicClient.getContractEvents({
              abi: marketAbi,
              eventName: "Withdraw",
              address: marketUSDCAddress,
              args: { caller: account, owner: account },
              fromBlock: 0n,
              strict: true,
            });
            const withdraw = withdraws.at(-1);
            if (!withdraw) return c.json({ code: "no withdraw" }, 404);
            const { args, blockNumber, logIndex, transactionHash, transactionIndex } = withdraw;
            await database.insert(transactions).values({
              id: transactionHash,
              credentialId: credential.id,
              hashes: [transactionHash],
              payload: {
                type: "pay",
                bodies: [
                  {
                    withdraws: [
                      { id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`, assets: String(args.assets) },
                    ],
                    createdAt: new Date().toISOString(),
                  },
                  {
                    paymentRecipientName: "Exa Coffee",
                    paymentAssetAmount: "14000.00",
                    paymentAsset: "ARS",
                    paymentPrice: (14_000 / (Number(args.assets) / 1e6)).toFixed(2),
                  },
                  { status: "COMPLETED" },
                ],
              },
            });
            return c.json({ code: "ok" });
          });
          const submitted = createCoverageMap();
          app.post("/e2e/coverage", async (c) => {
            submitted.merge(await c.req.json<CoverageMapData>());
            const coverage = { ...submitted.toJSON() };
            for (const [file, empty] of await baseline) {
              if (Object.keys(coverage).some((key) => key.endsWith(`/${file}`))) continue;
              coverage[empty.path] = empty;
            }
            await mkdir("coverage", { recursive: true });
            await writeFile("coverage/app.json", JSON.stringify(coverage));
            create("lcovonly", { file: "app.lcov", projectRoot: root }).execute(
              createContext({ coverageMap: createCoverageMap(coverage) }),
            );
            return c.json({ code: "ok" });
          });
          app.post("/e2e/review", async (c) => {
            switch (await c.req.text()) {
              case "persona": {
                if (sandbox) {
                  const [latest] = await database.query.credentials
                    .findMany({ columns: { id: true, pandaId: true } })
                    .then((users) =>
                      Promise.all(
                        users.map(({ id, pandaId }) =>
                          sandboxRequest<{
                            data: {
                              attributes: { createdAt: string; status: string };
                              id: string;
                              relationships: { inquiryTemplate: { data: { id: string } } };
                            }[];
                          }>(`/inquiries?page[size]=1&filter[reference-id]=${id}`).then(
                            ({ data: [inquiry] }) => inquiry && { ...inquiry, pandaId },
                          ),
                        ),
                      ),
                    )
                    .then((latests) =>
                      latests
                        .filter((inquiry) => inquiry !== undefined)
                        .toSorted((a, b) => b.attributes.createdAt.localeCompare(a.attributes.createdAt)),
                    );
                  if (!latest) break;
                  if (latest.relationships.inquiryTemplate.data.id === PANDA_BUSINESS_CHECKBOX_TEMPLATE) {
                    if (latest.attributes.status === "completed") {
                      await sandboxRequest(`/inquiries/${latest.id}/approve`, "POST").catch((error: unknown) => {
                        if (!(error instanceof ServiceError && error.status === 409)) throw error; // approved by persona
                      });
                    } else if (latest.attributes.status !== "approved") break;
                    return c.json({ code: "ok" });
                  }
                  if (latest.relationships.inquiryTemplate.data.id === PANDA_TEMPLATE) {
                    if (latest.pandaId || !["completed", "approved"].includes(latest.attributes.status)) break;
                    await sandboxRequest(`/inquiries/${latest.id}`, "PATCH", {
                      data: { attributes: { fields: { nameFirst: "Test", nameLast: "Approved" } } },
                    });
                    await sandboxRequest(`/inquiries/${latest.id}/approve`, "POST").catch((error: unknown) => {
                      if (!(error instanceof ServiceError && error.status === 409)) throw error; // approved by persona
                    });
                  } else {
                    if (latest.attributes.status !== "completed") break;
                    await sandboxRequest(`/inquiries/${latest.id}/approve`, "POST");
                  }
                  const {
                    data: [approval],
                  } = await sandboxRequest<{ data: { attributes: { payload: object } }[] }>(
                    `/events?page[size]=1&filter[object-id]=${latest.id}&filter[name]=inquiry.approved`,
                  );
                  if (!approval) throw new Error("no approval event");
                  const { included } = await sandboxRequest<{ included: unknown[] }>(
                    `/inquiries/${latest.id}?include=sessions`,
                  );
                  await hook(
                    JSON.stringify({
                      data: {
                        ...approval,
                        attributes: { ...approval.attributes, payload: { ...approval.attributes.payload, included } },
                      },
                    }),
                  );
                  return c.json({ code: "ok" });
                }
                const inquiry = [...inquiries.values()].findLast(({ status }) => status === "completed");
                if (!inquiry) break;
                await deliver(inquiry, "approved");
                return c.json({ code: "ok" });
              }
              case "bridge": {
                const customer = [...customers.values()].findLast(({ status }) => status === "under_review");
                if (!customer) break;
                customer.status = "active";
                return c.json({ code: "ok" });
              }
            }
            return c.json({ code: "nothing to review" }, 404);
          });
          app.get("/e2e/redirect", (c) =>
            c.html(html`<meta http-equiv="refresh" content="0;url=${c.req.query("url")}" />`),
          );
          app.get("/e2e/kyc", (c) => {
            const { customer = "", token, redirect = "" } = c.req.query();
            const link = links.get(customer);
            if (!link || String(link.token) !== token) return c.html(html`<p>Link already used</p>`, 410);
            const query = new URLSearchParams({ customer, token, redirect });
            return c.html(
              html`<meta name="viewport" content="width=device-width" />
                <p>Bridge verification ${token}</p>
                <a href="/e2e/kyc/save?${query}">Save and exit</a>
                <a href="/e2e/kyc/submit?${query}">Submit</a>`,
            );
          });
          app.get("/e2e/kyc/:action{save|submit}", (c) => {
            const { customer = "", token, redirect = "" } = c.req.query();
            const link = links.get(customer);
            if (!link || String(link.token) !== token) return c.html(html`<p>Link already used</p>`, 410);
            const done = c.req.param("action") === "submit";
            links.set(customer, {
              done: link.done || done,
              fixed: link.fixed || (link.done && done),
              token: link.token + 1,
            });
            return done
              ? c.html(html`<meta http-equiv="refresh" content="0;url=${redirect}" />`)
              : c.html(
                  html`<meta name="viewport" content="width=device-width" />
                    <p>Progress saved</p>`,
                );
          });
          app.post("/e2e/app", (c) => {
            generated = true;
            return c.json({ code: "ok" });
          });
          app.post("/e2e/shutdown", (c) => {
            teardown();
            return c.json({ code: "ok" });
          });
          process.once("SIGTERM", teardown);

          https?.once("error", reject);
          Promise.all(workers.map((worker) => worker.ready)).catch(reject);
        }),
      ).resolves.toBeDefined();

      const webauthn = await app.request("/.well-known/webauthn");
      expect(webauthn.status).toBe(200);
      expect(webauthn.headers.get("content-type")).toBe("application/json");
      await expect(webauthn.json()).resolves.toStrictEqual({ origins: [...origins.slice(1), ...related, appOrigin] });
      const missing = await app.request("/missing");
      const page = await app.request("/+not-found.html");
      expect(missing.status).toBe(404);
      expect(missing.headers.get("content-type")).toBe(page.headers.get("content-type"));
      await expect(missing.text()).resolves.toBe(await page.text());
      for (const origin of origins) {
        const response = await app.request(`${origin}/api/auth/get-session`, { headers: { origin } });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toBeNull();
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      }
    },
    Infinity,
  );
});

async function certificate() {
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const leaf = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${domain}`,
    keys,
    signingAlgorithm: algorithm,
    extensions: [
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth]),
      new SubjectAlternativeNameExtension([{ type: "dns", value: domain }]),
    ],
  });
  return {
    cert: leaf.toString("pem"),
    key: crypto.KeyObject.from(keys.privateKey).export({ format: "pem", type: "pkcs8" }),
  };
}

type Inquiry = {
  decisionedAt?: string;
  fields: Record<string, string>;
  id: string;
  referenceId: string;
  status: InferOutput<typeof persona.Inquiry>["attributes"]["status"];
  templateId: string;
};

const inquiries = vi.hoisted(() => new Map<string, Inquiry>());

const countries = vi.hoisted(() => new Map<string, string>());

const virtualAccounts = vi.hoisted(
  () => new Map<string, { address?: string; externalId: string; qrCode?: string; status: "ACTIVE" | "PENDING" }>(),
);

type Company = Awaited<ReturnType<ReturnType<typeof panda.default>["createCompanyApplication"]>>;

const companies = vi.hoisted(() => new Map<string, Company>());

type Customer = { status: "active" | "not_started" | "offboarded" | "under_review" };

const customers = vi.hoisted(() => new Map<string, Customer>());

const BRIDGE_KYB_TEMPLATE = "itmpl_bridge_kyb";

const sandbox = env.PERSONA_API_KEY !== "persona";

const pandaSandbox = env.PANDA_API_KEY !== "panda";

const webhooks = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../utils/panda", async (importOriginal: () => Promise<typeof panda>) => {
  const original = await importOriginal();
  type Panda = ReturnType<typeof original.default>;
  type User = Awaited<ReturnType<Panda["getUser"]>>;
  type Card = Awaited<ReturnType<Panda["getCard"]>>;
  const users = new Map<string, User>();
  const cards = new Map<string, Card>();
  const members = new Map<string, Awaited<ReturnType<Panda["getCompanyUsers"]>>>();
  const paymentAccounts = new Map<string, Awaited<ReturnType<Panda["getPaymentAccounts"]>>>();
  const paymentRoutes = new Map<string, Awaited<ReturnType<Panda["getPaymentRoutes"]>>>();
  function owner(customer: Parameters<Panda["getPaymentRoutes"]>[0]) {
    return "userId" in customer ? customer.userId : customer.companyId;
  }
  return {
    ...original,
    default: (...parameters: Parameters<typeof original.default>) => {
      const mocked = {
        ...original.default(...parameters),
        createCard: vi.fn().mockImplementation((userId: string) => {
          const id = crypto.randomUUID();
          const card: Card = {
            expirationMonth: "12",
            expirationYear: "2030",
            id,
            last4: String(Math.floor(1000 + Math.random() * 9000)),
            limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
            status: "active",
            type: "virtual",
            userId,
          };
          cards.set(id, card);
          return Promise.resolve(card);
        }),
        createUser: vi.fn().mockImplementation((...args: Parameters<Panda["createUser"]>) => {
          if (pandaSandbox && sandbox && args[0].personaShareToken.startsWith("inq_")) {
            return original.default(...parameters).createUser(...args);
          }
          const id = `usr_${Math.random().toString(36).slice(2)}`;
          const user: User = {
            applicationReason: "",
            applicationStatus: "approved",
            email: "test@example.com",
            firstName: "Test",
            id,
            isActive: true,
            lastName: "User",
            phoneCountryCode: "+1",
            phoneNumber: "5551234567",
          };
          users.set(id, user);
          return Promise.resolve({ id });
        }),
        getCard: vi.fn().mockImplementation((cardId: string) => Promise.resolve(cards.get(cardId))),
        getCards: vi.fn().mockResolvedValue([]),
        getPIN: vi.fn().mockResolvedValue({ pin: null }),
        getProcessorDetails: vi
          .fn()
          .mockImplementation((cardId: string) =>
            Promise.resolve({ processorCardId: `proc_${cardId}`, timeBasedSecret: `secret_${cardId}` }),
          ),
        getSecrets: vi.fn().mockImplementation((_cardId: string, sessionId: string) => {
          const privateKey = env.PANDA_E2E_PRIVATE_KEY;
          if (!privateKey) throw new Error("PANDA_E2E_PRIVATE_KEY not set");
          const encryptedSecret = Buffer.from(sessionId, "base64");
          const secretKeyBase64 = crypto.privateDecrypt(
            { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
            encryptedSecret,
          );
          const secretKey = Buffer.from(secretKeyBase64.toString("utf8"), "base64");
          function encrypt(plaintext: string) {
            const iv = crypto.randomBytes(16);
            const cipher = crypto.createCipheriv("aes-128-gcm", secretKey, iv);
            const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
            const authTag = cipher.getAuthTag();
            return { data: Buffer.concat([encrypted, authTag]).toString("base64"), iv: iv.toString("base64") };
          }
          return Promise.resolve({
            encryptedCvc: encrypt("123"),
            encryptedPan: encrypt("4111111111111234"),
          });
        }),
        getUser: vi
          .fn()
          .mockImplementation((userId: string) =>
            pandaSandbox && !users.has(userId)
              ? original.default(...parameters).getUser(userId)
              : Promise.resolve(users.get(userId)),
          ),
        getWebhook: vi.fn().mockImplementation((id: string) =>
          Promise.resolve().then(() => ({
            id,
            requestBody: parse(original.Payload, webhooks.get(id)),
            requestSentAt: new Date().toISOString(),
          })),
        ),
        getApplicationStatus: vi.fn().mockResolvedValue({ id: "pandaId", applicationStatus: "approved" }),
        setPIN: vi.fn().mockResolvedValue({}),
        updateCard: vi.fn().mockImplementation((update: { id: string }) => {
          const card = cards.get(update.id);
          if (!card) return Promise.resolve();
          Object.assign(card, update);
          return Promise.resolve(card);
        }),
        updateUser: vi.fn().mockImplementation((update: { id: string }) => {
          const user = users.get(update.id);
          if (!user) return Promise.resolve();
          Object.assign(user, update);
          return Promise.resolve(user);
        }),
        ...(!pandaSandbox && {
          createCompanyApplication: vi
            .fn()
            .mockImplementation(
              (
                externalId: string,
                {
                  address,
                  initialUser,
                  name,
                  representatives,
                  ultimateBeneficialOwners,
                }: Parameters<Panda["createCompanyApplication"]>[1],
              ) => {
                if (
                  [initialUser, ...representatives, ...ultimateBeneficialOwners].some(
                    ({ countryOfIssue, nationalId }) => countryOfIssue === "US" && !/^\d{9}$/.test(nationalId),
                  )
                ) {
                  return Promise.reject(
                    new ServiceError(
                      "Panda",
                      400,
                      JSON.stringify({
                        statusCode: 400,
                        error: "Bad Request",
                        message: "National id should be 9-digit SSN if country of issue is US",
                      }),
                    ),
                  );
                }
                const id = crypto.randomUUID();
                const user: User = {
                  applicationReason: "",
                  applicationStatus: "approved",
                  email: initialUser.email,
                  firstName: initialUser.firstName,
                  id: crypto.randomUUID(),
                  isActive: true,
                  lastName: initialUser.lastName,
                  phoneCountryCode: "+1",
                  phoneNumber: "5551234567",
                };
                users.set(user.id, user);
                members.set(id, [
                  {
                    address: initialUser.address,
                    companyId: id,
                    email: initialUser.email,
                    id: user.id,
                    walletAddress: initialUser.walletAddress,
                  },
                ]);
                const company: Company = {
                  address,
                  applicationStatus:
                    original.kycStatus.find((status) =>
                      name.replaceAll(" ", "").toLowerCase().includes(status.toLowerCase()),
                    ) ?? "needsVerification",
                  externalId,
                  id,
                  name,
                };
                companies.set(externalId, company);
                return Promise.resolve(company);
              },
            ),
          createCompanyUser: vi
            .fn()
            .mockImplementation(
              (
                companyId: string,
                { address, email, firstName, lastName }: Parameters<Panda["createCompanyUser"]>[1],
              ) => {
                if (members.get(companyId)?.some((member) => member.email === email)) {
                  return Promise.reject(
                    new ServiceError(
                      "Panda",
                      409,
                      JSON.stringify({
                        statusCode: 409,
                        error: "Conflict",
                        message: "An account already exists for this email address",
                      }),
                    ),
                  );
                }
                const id = crypto.randomUUID();
                members.set(companyId, [...(members.get(companyId) ?? []), { address, companyId, email, id }]);
                return Promise.resolve({
                  address,
                  applicationStatus: "approved",
                  companyId,
                  email,
                  firstName,
                  id,
                  isActive: true,
                  lastName,
                });
              },
            ),
          getCompany: vi.fn().mockImplementation((companyId: string) => {
            const company = [...companies.values()].find(({ id }) => id === companyId);
            return company
              ? Promise.resolve(company)
              : Promise.reject(
                  new ServiceError(
                    "Panda",
                    404,
                    JSON.stringify({ statusCode: 404, error: "Not Found", message: "Company not found" }),
                  ),
                );
          }),
          getCompanyApplication: vi
            .fn()
            .mockImplementation((externalId: string) => Promise.resolve(companies.get(externalId))),
          getCompanyUsers: vi
            .fn()
            .mockImplementation((companyId: string, filter?: { email: string }) =>
              Promise.resolve((members.get(companyId) ?? []).filter(({ email }) => !filter || email === filter.email)),
            ),
          createPaymentAccount: vi
            .fn()
            .mockImplementation(
              (
                customer: Parameters<Panda["createPaymentAccount"]>[0],
                account: Parameters<Panda["createPaymentAccount"]>[1],
                nickname: string,
              ) => {
                const paymentAccount = { id: crypto.randomUUID(), nickname, externalFiatAccount: account };
                paymentAccounts.set(owner(customer), [...(paymentAccounts.get(owner(customer)) ?? []), paymentAccount]);
                return Promise.resolve(paymentAccount);
              },
            ),
          createPaymentRoute: vi
            .fn()
            .mockImplementation(
              (
                customer: Parameters<Panda["createPaymentRoute"]>[0],
                route: Parameters<Panda["createPaymentRoute"]>[1],
              ) => {
                const id = crypto.randomUUID();
                const created = {
                  ...route,
                  id,
                  status: "active" as const,
                  depositAddresses:
                    route.source.currency === "mxn"
                      ? [{ type: "fiat" as const, rail: "mx_spei", clabeNumber: "032180000118359719" }] // cspell:ignore clabe
                      : route.source.currency === "brl"
                        ? [{ type: "fiat" as const, rail: "br_pix", pixKey: "3fa85f64-5717-4562-b3fc-2c963f66afa6" }]
                        : route.source.currency === "usd"
                          ? (["ach", "wire"] as const).map((rail) => ({
                              type: "fiat" as const,
                              rail,
                              accountNumber: "900000000002",
                              routingNumber: "101019644",
                              beneficiaryName: "Test User",
                              beneficiaryAddress: "123 Test St, New York, NY 10001",
                              beneficiaryBankName: "Lead Bank",
                              beneficiaryBankAddress: "1801 Main St, Kansas City, MO 64108",
                            }))
                          : [
                              {
                                type: "onchain" as const,
                                rail: route.source.rail,
                                address: parse(AddressSchema, slice(keccak256(toBytes(id)), 12)),
                              },
                            ],
                };
                paymentRoutes.set(owner(customer), [...(paymentRoutes.get(owner(customer)) ?? []), created]);
                return Promise.resolve(created);
              },
            ),
          deletePaymentAccount: vi.fn().mockImplementation((id: string) => {
            for (const [userId, list] of paymentAccounts) {
              paymentAccounts.set(
                userId,
                list.filter((account) => account.id !== id),
              );
            }
            return Promise.resolve({});
          }),
          deletePaymentRoute: vi.fn().mockImplementation((id: string) => {
            for (const route of [...paymentRoutes.values()].flat()) if (route.id === id) route.status = "deleted";
            return Promise.resolve({});
          }),
          getExchangeRate: vi.fn().mockResolvedValue({ exchangeRate: "1" }),
          getPaymentAccounts: vi
            .fn()
            .mockImplementation((customer: Parameters<Panda["getPaymentAccounts"]>[0]) =>
              Promise.resolve(paymentAccounts.get(owner(customer)) ?? []),
            ),
          getPaymentRoutes: vi
            .fn()
            .mockImplementation((customer: Parameters<Panda["getPaymentRoutes"]>[0]) =>
              Promise.resolve(paymentRoutes.get(owner(customer)) ?? []),
            ),
          getTransfers: vi.fn().mockResolvedValue([]),
        }),
      };
      return Object.assign(mocked, { program: () => mocked, tenants: () => original.served() });
    },
  };
});

vi.mock("../utils/persona", async (importOriginal: () => Promise<typeof persona>) => {
  const original = await importOriginal();
  return {
    ...original,
    default: (...parameters: Parameters<typeof original.default>) => {
      const client = original.default(...parameters);
      return {
        ...client,
        getPendingInquiryTemplate: vi
          .fn()
          .mockImplementation(async (referenceId: string, scope: persona.AccountScope) => {
            if (scope !== "business") return (await approved(referenceId)) ? undefined : original.PANDA_TEMPLATE;
            if (sandbox) return client.getPendingInquiryTemplate(referenceId, scope);
            return inquiries.get(`${referenceId}:${original.BUSINESS_TEMPLATE}`)?.status === "approved"
              ? undefined
              : original.BUSINESS_TEMPLATE;
          }),
        evaluateAccount: vi
          .fn()
          .mockImplementation(({ data }: persona.UnknownAccountOutput) =>
            Promise.resolve(data[0] ? undefined : original.PANDA_TEMPLATE),
          ),
        ...(!sandbox && {
          getInquiry: vi.fn().mockImplementation((referenceId: string, templateId: string) => {
            const key = `${referenceId}:${templateId}`;
            const inquiry = inquiries.get(key);
            if (!inquiry) return Promise.resolve();
            return Promise.resolve({
              id: inquiry.id,
              type: "inquiry" as const,
              attributes: { status: inquiry.status, "reference-id": inquiry.referenceId },
            });
          }),
          createInquiry: vi.fn().mockImplementation((referenceId: string, templateId: string) => {
            const id = `inq_${Math.random().toString(36).slice(2)}`;
            inquiries.set(`${referenceId}:${templateId}`, {
              fields: {},
              id,
              status: "created",
              referenceId,
              templateId,
            });
            return Promise.resolve({
              data: {
                id,
                type: "inquiry" as const,
                attributes: { status: "created" as const, "reference-id": referenceId },
              },
            });
          }),
          getLatestInquiry: vi.fn().mockImplementation((referenceId: string, templateId: string) => {
            if (templateId !== original.MANTECA_TEMPLATE_WITH_ID_CLASS) {
              return client.getLatestInquiry(referenceId, templateId);
            }
            const inquiry = inquiries.get(`${referenceId}:${templateId}`);
            if (!inquiry) return Promise.resolve();
            return Promise.resolve({
              id: inquiry.id,
              type: "inquiry" as const,
              attributes: {
                status: inquiry.status,
                "reference-id": inquiry.referenceId,
                "decisioned-at": inquiry.decisionedAt,
                fields: inquiry.fields,
              },
            });
          }),
          resumeInquiry: vi.fn().mockImplementation((inquiryId: string) => {
            for (const inquiry of inquiries.values()) {
              if (inquiry.id === inquiryId && inquiry.status === "created") {
                inquiry.status = "pending";
              }
            }
            return Promise.resolve({
              data: { id: inquiryId, type: "inquiry" as const },
              meta: { "session-token": "mock-session-token" },
            });
          }),
        }),
        getDocument: vi.fn().mockResolvedValue({
          id: "doc_mock",
          attributes: { "back-photo": null, "front-photo": null, "selfie-photo": null, "id-class": "dl" },
        }),
        addDocument: vi.fn().mockResolvedValue({ data: { id: "acc_mock" } }),
        getCardLimitStatus: vi.fn().mockResolvedValue({ status: "noTemplate" as const }),
        getAccount: vi.fn().mockImplementation(async (referenceId: string, scope: persona.AccountScope) => {
          if (scope === "manteca") {
            return {
              id: `act_${referenceId}`,
              type: "account" as const,
              attributes: {
                "country-code": "AR",
                fields: {
                  name: { value: { first: { value: "Test" }, last: { value: "User" } } },
                  tin: { value: "20-12345678-9" },
                },
              },
            };
          }
          if (scope !== "business") return mockAccount(referenceId);
          if (sandbox) return client.getAccount(referenceId, scope);
          const inquiry = inquiries.get(`${referenceId}:${original.BUSINESS_TEMPLATE}`);
          if (inquiry?.status !== "approved") return;
          const { day, month, year, ...fields } = inquiry.fields;
          return {
            id: `act_${referenceId}`,
            type: "account" as const,
            attributes: {
              "reference-id": referenceId,
              fields: { ...fields, ubo_birth_date: `${year}-${month}-${day?.padStart(2, "0")}` },
            },
          };
        }),
        getUnknownAccount: vi.fn().mockImplementation(async (referenceId: string) => {
          const found = await mockAccount(referenceId);
          return { data: found ? [found] : [] };
        }),
      };
    },
  };
});

vi.mock("../utils/ramps/bridge", async (importOriginal: () => Promise<typeof bridge>) => {
  const original = await importOriginal();
  const accounts = new Map<string, InferOutput<typeof original.ExternalAccount>[]>();
  const beneficiaries = new Map<string, InferInput<typeof original.ExternalAccountInput>>();
  const transfers = new Map<string, { address: Address; rail?: "ach" | "wire"; reference?: string }>();
  return {
    ...original,
    default: (...parameters: Parameters<typeof original.default>) => ({
      ...original.default(...parameters),
      createExternalAccount: vi
        .fn()
        .mockImplementation(
          ({ id: customerId }: { id: string }, input: InferInput<typeof original.ExternalAccountInput>) => {
            const account = {
              addressValid: true,
              bankName: input.bankName,
              currency: input.currency,
              id: crypto.randomUUID(),
              ownerName: input.accountOwnerName,
            };
            accounts.set(customerId, [...(accounts.get(customerId) ?? []), account]);
            beneficiaries.set(account.id, input);
            return Promise.resolve(account);
          },
        ),
      createOfframpTransfer: vi
        .fn()
        .mockImplementation(
          (
            _customerId: string,
            _account: string,
            id: string,
            _currency: string,
            rail?: "ach" | "wire",
            reference?: string,
          ) => {
            transfers.set(id, {
              address: getAddress(slice(keccak256(toBytes(JSON.stringify(beneficiaries.get(id)))), 12)),
              rail,
              reference,
            });
            return Promise.resolve({ id: crypto.randomUUID() });
          },
        ),
      getCustomer: vi
        .fn()
        .mockImplementation((id: string) => Promise.resolve({ id, status: customers.get(id)?.status ?? "active" })),
      getDepositDetails: vi.fn().mockImplementation((currency: (typeof original.fiatCurrencies)[number]) => {
        const details = { beneficiaryName: "Test User", fee: "0.0", estimatedProcessingTime: "300" };
        switch (currency) {
          case "USD":
            return Promise.resolve(
              (["ACH", "WIRE"] as const).map((network) => ({
                ...details,
                network,
                displayName: network,
                routingNumber: "101019644",
                accountNumber: "900000000001",
                bankAddress: "1801 Main St, Kansas City, MO 64108",
                beneficiaryAddress: "123 Test St, New York, NY 10001",
                bankName: "Lead Bank",
                estimatedProcessingTime:
                  network === "ACH" ? "1-3 business days" : "Same or next business day (US banking days)",
              })),
            );
          case "EUR":
            return Promise.resolve([
              {
                ...details,
                network: "SEPA",
                displayName: "SEPA",
                iban: "DE89370400440532013000",
                estimatedProcessingTime: "1-2 business days",
              },
            ]);
          case "MXN":
            return Promise.resolve([{ ...details, network: "SPEI", displayName: "SPEI", clabe: "032180000118359719" }]);
          case "BRL":
            return Promise.resolve([
              {
                ...details,
                network: "PIX-BR",
                displayName: "PIX BR",
                brCode:
                  "00020126580014br.gov.bcb.pix01362c3b5f0e-6f7a-4d8b-9c1e-0a2b3c4d5e6f5204000053039865802BR5909Test User6009SAO PAULO61080131010062070503***6304B61A",
              },
            ]);
          case "GBP":
            return Promise.resolve([
              {
                ...details,
                network: "FASTER_PAYMENTS",
                displayName: "Faster Payments",
                accountHolderName: "Test User",
                accountNumber: "12345678",
                sortCode: "040004",
                bankName: "Test Bank",
                bankAddress: "1 Test St, London, EC1A 1BB",
              },
            ]);
        }
      }),
      getOfframpDepositDetails: vi.fn().mockImplementation((id: string) => {
        const transfer = transfers.get(id);
        if (!transfer) return Promise.reject(new Error("transfer not found"));
        return Promise.resolve([
          {
            network: "OPTIMISM",
            displayName: "Optimism",
            fee: "0.0",
            estimatedProcessingTime: "300",
            ...transfer,
          },
        ]);
      }),
      getProvider: vi
        .fn()
        .mockImplementation(
          ({
            accountType,
            customerId,
            redirectURL,
          }: Parameters<ReturnType<typeof original.default>["getProvider"]>[0]) => {
            const fiat = accountType === "business" ? ["USD", "EUR"] : ["USD", "EUR", "MXN", "BRL", "GBP"];
            const currencies = { onramp: { currencies: fiat }, offramp: { currencies: fiat } };
            switch (customerId && customers.get(customerId)?.status) {
              case "not_started": {
                const redirect = new URL(redirectURL ?? "");
                redirect.searchParams.set("provider", "bridge");
                return Promise.resolve({
                  ...currencies,
                  status: "ONBOARDING",
                  kycLink: `https://bridge.withpersona.com/verify?${String(
                    new URLSearchParams({
                      "inquiry-template-id": BRIDGE_KYB_TEMPLATE,
                      "environment-id": "env_bridge",
                      "reference-id": customerId ?? "",
                      "redirect-uri": redirect.href,
                    }),
                  )}`,
                });
              }
              case "under_review":
                return Promise.resolve({ ...currencies, status: "ONBOARDING" });
              case "offboarded":
                return Promise.resolve({
                  onramp: { currencies: [] },
                  offramp: { currencies: [] },
                  status: accountType === "business" ? "NOT_AVAILABLE" : "CONTACT_SUPPORT",
                });
            }
            if (customerId && customers.has(customerId)) return Promise.resolve({ ...currencies, status: "ACTIVE" });
            if (customerId) {
              const link = links.get(customerId) ?? { done: false, fixed: false, token: 1 };
              links.set(customerId, link);
              const kycLink = `http://localhost:3000/e2e/kyc?${String(
                new URLSearchParams({
                  customer: customerId,
                  token: String(link.token),
                  redirect: redirectURL ? `${redirectURL}?provider=bridge` : "",
                }),
              )}`;
              if (link.fixed) return Promise.resolve({ ...currencies, status: "ACTIVE" });
              if (link.done) {
                const active = fiat.filter((currency) => currency !== "BRL");
                return Promise.resolve({
                  onramp: { currencies: active },
                  offramp: { currencies: active },
                  status: "ACTIVE",
                  kycLink,
                  kycCurrencies: { onramp: ["BRL"], offramp: ["BRL"] },
                });
              }
              return Promise.resolve({ ...currencies, status: "ONBOARDING", kycLink });
            }
            const redirect = new URL(redirectURL ?? "");
            redirect.searchParams.set("provider", "bridge");
            redirect.searchParams.set("signed_agreement_id", crypto.randomUUID());
            return Promise.resolve({
              ...currencies,
              status: "NOT_STARTED",
              tosLink: `${accountType === "business" ? redirect.origin : "http://localhost:3000"}/e2e/redirect?url=${encodeURIComponent(redirect.href)}`,
            });
          },
        ),
      getQuote: vi.fn().mockImplementation((_: "USD", to: (typeof original.quoteCurrencies)[number]) => {
        const rate = { BRL: "5.4", EUR: "0.9", GBP: "0.8", MXN: "18", USD: "1.0", USDC: "1.0", USDT: "1.0" }[to];
        return Promise.resolve({ buyRate: rate, sellRate: rate });
      }),
      getVirtualAccounts: vi.fn().mockResolvedValue([]),
      listExternalAccounts: vi
        .fn()
        .mockImplementation((customerId: string) => Promise.resolve(accounts.get(customerId) ?? [])),
      onboarding: vi
        .fn()
        .mockImplementation(
          async ({ accountType, credentialId }: Parameters<ReturnType<typeof original.default>["onboarding"]>[0]) => {
            const id = crypto.randomUUID();
            if (accountType === "business") customers.set(id, { status: "not_started" });
            await database.update(credentials).set({ bridgeId: id }).where(eq(credentials.id, credentialId));
          },
        ),
      removeExternalAccount: vi.fn().mockImplementation(({ id: customerId }: { id: string }, id: string) => {
        accounts.set(customerId, accounts.get(customerId)?.filter((account) => account.id !== id) ?? []);
        return Promise.resolve();
      }),
      updateExternalAccount: vi.fn().mockImplementation(({ id: customerId }: { id: string }, id: string) => {
        const account = accounts.get(customerId)?.find((external) => external.id === id);
        if (!account) return Promise.reject(new Error("external account not found"));
        return Promise.resolve(account);
      }),
    }),
  };
});

const offramps = vi.hoisted(() => ({
  orders: new Map<string, unknown>(),
  rejected: "rechazo.exa", // cspell:ignore rechazo
  synthetics: new Map<
    string,
    {
      destination: string;
      details: { depositAddress: string; price: string };
      expireAt: string;
      externalId: string;
      id: string;
      stages: Record<string, unknown> & {
        "2": { against: "ARS"; asset: "USDC"; assetAmount: string; price: string; side: "SELL"; stageType: "ORDER" };
      };
      status: "ACTIVE" | "CANCELLED" | "COMPLETED";
      userExternalId: string;
      userNumberId: string;
    }
  >(),
}));

const pays = vi.hoisted(() => ({
  locks: new Map<string, InferOutput<typeof manteca.PaymentLockResponse>>(),
  rejected: "6660.00",
  refunds: new Map<string, InferOutput<typeof manteca.WithdrawResponse> & { networkId: string }>(),
  settlement: "0x00000000000000000000000000000000000005e7" as Address,
  synthetics: new Map<string, InferOutput<typeof manteca.SyntheticResponse>>(),
  delivered: new Set<string>(),
  watch: undefined as (() => void) | undefined,
  async notify(event: string, data: object) {
    const { createHmac } = await import("node:crypto");
    const body = JSON.stringify({ event, data });
    const response = await fetch("http://localhost:3000/hooks/manteca", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "md-webhook-signature": createHmac("sha256", "manteca").update(body).digest("hex"),
      },
      body,
    });
    const result = await response.text();
    if (!response.ok || ((JSON.parse(result) as { code?: string }).code ?? "ok") !== "ok") throw new Error(result);
  },
}));

vi.mock("../utils/ramps/manteca", async (importOriginal: () => Promise<typeof manteca>) => {
  const original = await importOriginal();
  type Account = Parameters<typeof original.virtualAccountId>[0];
  type Exchange = (typeof original.exchanges)[number];
  const users = new Map<string, Exchange>();
  const reads = new Map<string, number>();
  const withdraws = new Set<string>();
  const { synthetics, orders } = offramps;
  const { delivered, locks, refunds, settlement, synthetics: payments } = pays;
  const topUps = new Map<string, bigint>();
  const rate = "1450";
  const conversions = new Map<string, Promise<TxHash>>();
  const ramps = new Map<string, InferOutput<typeof original.RampSyntheticResponse>>();
  const completions = new Map<string, Promise<void>>();
  const rates: Record<string, { buyRate: string; sellRate: string }> = {
    BRL: { buyRate: "5.4", sellRate: "5.3" },
    USD: { buyRate: "1.08", sellRate: "1.0" },
  };
  const quote = (currency: string) => rates[currency] ?? { buyRate: "1450", sellRate: "1400" };
  const exchange = (countryCode?: string): Exchange => (countryCode === "BR" ? "BRAZIL" : "ARGENTINA");
  return {
    ...original,
    default: (...parameters: Parameters<typeof original.default>) => ({
      ...original.default(...parameters),
      assignVirtualAccount: vi
        .fn()
        .mockImplementation((...virtual: Parameters<ReturnType<typeof original.default>["assignVirtualAccount"]>) =>
          original.default(parameters[0], "http://localhost:3000/e2e/manteca").assignVirtualAccount(...virtual),
        ),
      getDepositDetails: vi
        .fn()
        .mockImplementation((...details: Parameters<ReturnType<typeof original.default>["getDepositDetails"]>) =>
          original.default(parameters[0], "http://localhost:3000/e2e/manteca").getDepositDetails(...details),
        ),
      balances: vi.fn().mockImplementation((numberId: string) =>
        Promise.resolve({
          userId: numberId,
          userNumberId: numberId,
          balance: {},
          balances: { CRYPTO_ARG: { USDC: "0" } },
          updatedAt: new Date().toISOString(),
        }),
      ),
      createOfframp: vi.fn().mockImplementation((offramp: InferInput<typeof original.Offramp>) => {
        const existing = synthetics.get(offramp.externalId);
        if (existing) return Promise.resolve(existing);
        const price = "1400";
        const synthetic = {
          id: `synthetic-${crypto.randomUUID()}`,
          externalId: offramp.externalId,
          userExternalId: offramp.userAnyId,
          userNumberId: offramp.userAnyId,
          status: "ACTIVE" as const,
          expireAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          destination: offramp.destination.address,
          details: { depositAddress: getAddress(slice(keccak256(toBytes(`manteca:${offramp.userAnyId}`)), 12)), price },
          stages: {
            "2": {
              stageType: "ORDER" as const,
              side: "SELL" as const,
              asset: "USDC" as const,
              against: "ARS" as const,
              assetAmount: offramp.assetAmount,
              price,
            },
          },
        };
        for (const previous of synthetics.values()) {
          if (previous.userNumberId === offramp.userAnyId && previous.status === "ACTIVE") {
            Object.assign(previous, { status: "CANCELLED" });
          }
        }
        synthetics.set(offramp.externalId, synthetic);
        return Promise.resolve(synthetic);
      }),
      getDeposit: vi.fn().mockResolvedValue({ network: "OPTIMISM" }),
      getDestination: vi.fn().mockImplementation((destination: string) =>
        Promise.resolve({
          exchange: "ARGENTINA",
          asset: "ARS",
          destination,
          recipientName: "USER TEST",
          recipientLegalId: "20*******89",
          accountType: destination.startsWith("000") ? "CVU" : "CBU",
        }),
      ),
      getMinimum: vi.fn().mockResolvedValue("0.1"),
      getOfframp: vi
        .fn()
        .mockImplementation((externalId: string) => Promise.resolve(synthetics.get(externalId) ?? null)),
      getOfframps: vi
        .fn()
        .mockImplementation((userAnyId: string) =>
          Promise.resolve(
            [...synthetics.values()].filter(
              ({ status, userExternalId }) => status === "ACTIVE" && userExternalId === userAnyId,
            ),
          ),
        ),
      getOrder: vi.fn().mockImplementation((id: string) => Promise.resolve(orders.get(id))),
      getRampSynthetic: vi
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve(ramps.get(id) ?? [...synthetics.values()].find((synthetic) => synthetic.id === id)),
        ),
      withdrawBalance: vi
        .fn()
        .mockImplementation(
          async (
            _numberId: string,
            _asset: string,
            account: Address,
            { amount, externalId }: { amount: string; externalId: string },
          ) => {
            if (withdraws.has(externalId)) return true;
            withdraws.add(externalId);
            const { default: anvilClient } = await import("./anvilClient");
            const minter = privateKeyToAccount(padHex("0xe2e"));
            await anvilClient.setBalance({ address: minter.address, value: 10n ** 18n });
            await anvilClient.waitForTransactionReceipt({
              hash: await anvilClient.writeContract({
                account: minter,
                address: usdcAddress,
                abi: [
                  {
                    type: "function",
                    name: "mint",
                    inputs: [{ type: "address" }, { type: "uint256" }],
                    outputs: [],
                    stateMutability: "nonpayable",
                  },
                ],
                functionName: "mint",
                args: [account, parseUnits(amount, 6)],
              }),
            });
            return true;
          },
        ),
      checkCredit: vi.fn(),
      executePayment: vi.fn().mockImplementation((code: string, externalId: string) => {
        const lock = locks.get(code);
        if (!lock) return Promise.reject(new ServiceError("Manteca", 404, '{"internalStatus":"LOCK_NF"}'));
        if (lock.paymentAssetAmount === pays.rejected) {
          return Promise.reject(new ServiceError("Manteca", 400, '{"internalStatus":"PAYMENT_REJECTED"}'));
        }
        const synthetic = {
          id: `synthetic-${crypto.randomUUID()}`,
          numberId: lock.userNumberId,
          externalId,
          status: "STARTING" as InferOutput<typeof original.SyntheticResponse>["status"],
          type: "QR_PAYMENT",
        };
        payments.set(externalId, synthetic);
        return Promise.resolve(synthetic);
      }),
      getAccountBalance: vi.fn().mockResolvedValue("0"),
      getOwner: vi
        .fn()
        .mockImplementation((address: string) =>
          original.default(parameters[0], "http://localhost:3000/e2e/manteca").getOwner(address),
        ),
      getPayCountries: vi.fn().mockResolvedValue(["AR"]),
      getPaymentLock: vi.fn().mockImplementation((code: string) => Promise.resolve(locks.get(code))),
      getRefund: vi.fn().mockImplementation((userOpHash: string) => {
        const refund = refunds.get(userOpHash);
        return Promise.resolve(
          refund
            ? { ...refund, status: delivered.has(userOpHash) ? ("EXECUTED" as const) : ("PENDING" as const) }
            : null,
        );
      }),
      getSettlement: vi.fn().mockResolvedValue(settlement),
      getSettlements: vi.fn().mockResolvedValue({ WALLET_ARG: [settlement] }),
      getSynthetic: vi
        .fn()
        .mockImplementation((externalId: string) => Promise.resolve(payments.get(externalId) ?? null)),
      getTopUp: vi.fn().mockImplementation((userOpHash: string) => {
        const amount = topUps.get(userOpHash);
        return Promise.resolve(
          amount === undefined
            ? null
            : { id: `topup-${userOpHash}`, numberId: "1", amount: formatUnits(amount, 6), status: "EXECUTED" as const },
        );
      }),
      lockPayment: vi
        .fn()
        .mockImplementation(async ({ amount, paymentDestination, sender }: InferInput<typeof original.PaymentLock>) => {
          const { default: parsePay } = await import("@exactly/common/pay");
          const scanned = parsePay(paymentDestination);
          if (!scanned?.merchant) throw new ServiceError("Manteca", 400, '{"internalStatus":"INVALID_QR"}');
          const lock = {
            type: "PAYMENT",
            companyId: "exa",
            userId: "exa-argentina",
            userNumberId: "1",
            paymentRecipientName: scanned.merchant,
            paymentRecipientLegalId: "30712345678",
            paymentPrice: rate,
            expireAt: new Date(Date.now() + 5 * 60_000).toISOString(),
            creationTime: new Date().toISOString(),
          };
          if (!amount) return { ...lock, paymentAsset: "ARS", paymentAssetAmount: "0", paymentAgainstAmount: "0" };
          pays.watch?.();
          const code = crypto.randomUUID();
          const locked = {
            ...lock,
            code,
            sender: { legalId: sender.legalId, exchange: original.countryExchange(sender.legalIdNationality) },
            paymentAsset: "ARS",
            paymentAssetAmount: Number(amount).toFixed(2),
            paymentAgainstAmount: (Number(amount) / Number(rate)).toFixed(2),
          };
          locks.set(code, locked);
          return locked;
        }),
      refundPayment: vi.fn().mockImplementation(async (userOpHash: string, address: Address, amount: bigint) => {
        const existing = refunds.get(userOpHash);
        const refund = existing ?? (await mint());
        if (!delivered.has(userOpHash)) {
          await pays.notify("WITHDRAW_STATUS_UPDATE", {
            ...refund,
            externalId: `refund-${userOpHash}`,
            asset: "USDC",
            userExternalId: "Exactly-argentina",
          });
          delivered.add(userOpHash);
        }
        return { ...refund, created: !existing };
        async function mint() {
          const { default: client } = await import("./anvilClient");
          const minter = privateKeyToAccount(padHex("0xe2e"));
          await client.setBalance({ address: minter.address, value: 10n ** 18n });
          const { transactionHash } = await client.waitForTransactionReceipt({
            hash: await client.writeContract({
              account: minter,
              address: usdcAddress,
              abi: [
                {
                  type: "function",
                  name: "mint",
                  inputs: [{ type: "address" }, { type: "uint256" }],
                  outputs: [],
                  stateMutability: "nonpayable",
                },
              ],
              functionName: "mint",
              args: [address, amount],
            }),
          });
          const minted = {
            id: `withdraw-${crypto.randomUUID()}`,
            numberId: "1",
            amount: formatUnits(amount, 6),
            status: "EXECUTED" as const,
            networkId: transactionHash,
          };
          refunds.set(userOpHash, minted);
          return minted;
        }
      }),
      topUp: vi.fn().mockImplementation((userOpHash: string, amount: bigint) => {
        topUps.set(userOpHash, amount);
        return Promise.resolve({});
      }),
      getProvider: vi.fn().mockImplementation((account: Account, countryCode?: string) => {
        const user = users.get(account);
        if (!user) {
          return Promise.resolve({
            onramp: { currencies: original.currenciesByExchange[exchange(countryCode)] },
            offramp: { currencies: original.offrampCurrencies(exchange(countryCode)) },
            status: "NOT_STARTED",
          });
        }
        const currencies = original.currenciesByExchange[user];
        const offramp = { currencies: original.offrampCurrencies(user) };
        for (const currency of currencies.filter((item) => original.isVirtual(item))) {
          const virtual = virtualAccounts.get(original.virtualAccountId(account, currency));
          if (!virtual) {
            return Promise.resolve(
              currency === "ARS"
                ? {
                    onramp: {
                      currencies: currencies.filter((item) => item !== "ARS"),
                      pending: [{ currency: "ARS", status: "NOT_STARTED" }],
                    },
                    offramp,
                    status: "ACTIVE",
                  }
                : { onramp: { currencies }, offramp, status: "NOT_STARTED" },
            );
          }
          if (virtual.status !== "ACTIVE" && currency === "ARS") {
            if (!reads.has(virtual.externalId)) {
              reads.set(virtual.externalId, 1);
              setTimeout(2000)
                .then(() => {
                  virtualAccounts.set(virtual.externalId, { ...virtual, address: cvu(account), status: "ACTIVE" });
                  return mantecaHook({
                    event: "VIRTUAL_ACCOUNT_STATUS_UPDATE",
                    data: { externalId: virtual.externalId, status: "ACTIVE" },
                  });
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));
            }
            return Promise.resolve({
              onramp: {
                currencies: currencies.filter((item) => item !== "ARS"),
                pending: [{ currency: "ARS", status: "ONBOARDING" }],
              },
              offramp,
              status: "ACTIVE",
            });
          }
          if (virtual.status !== "ACTIVE") {
            const count = (reads.get(virtual.externalId) ?? 0) + 1;
            reads.set(virtual.externalId, count);
            if (count < 3) {
              return Promise.resolve({
                onramp: { currencies },
                offramp,
                status: count === 1 ? "NOT_STARTED" : "ONBOARDING",
              });
            }
            virtualAccounts.set(virtual.externalId, {
              ...virtual,
              ...(currency === "BRL" ? { qrCode: BR_CODE } : { address: cvu(account) }),
              status: "ACTIVE",
            });
            mantecaHook({
              event: "VIRTUAL_ACCOUNT_STATUS_UPDATE",
              data: { externalId: virtual.externalId, status: "ACTIVE" },
            }).catch((error: unknown) => captureException(error, { level: "error" }));
          }
        }
        const symbol = user === "BRAZIL" ? "BRL" : "ARS";
        return Promise.resolve({
          onramp: {
            currencies,
            limits: {
              monthly: { available: "10000000", limit: "10000000", symbol },
              yearly: { available: "120000000", limit: "120000000", symbol },
            },
          },
          offramp,
          status: "ACTIVE",
        });
      }),
      getQuote: vi.fn().mockImplementation((coinPair: string) => Promise.resolve(quote(coinPair.replace("USDC_", "")))),
      getUser: vi.fn().mockImplementation((account: Account) => {
        const user = users.get(account);
        return Promise.resolve(user ? { exchange: user, numberId: account.slice(2), status: "ACTIVE" } : null);
      }),
      getVirtualAccount: vi
        .fn()
        .mockImplementation((...account: Parameters<ReturnType<typeof original.default>["getVirtualAccount"]>) =>
          original.default(parameters[0], "http://localhost:3000/e2e/manteca").getVirtualAccount(...account),
        ),
      rampOn: vi
        .fn()
        .mockImplementation(async (account: Account, _: string, id: string, currency: string, amount: string) => {
          const client = createTestClient({ chain, mode: "anvil", transport: http() })
            .extend(publicActions)
            .extend(walletActions);
          const usdc = (Number(amount) / Number(quote(currency).buyRate)).toFixed(6);
          const hash =
            conversions.get(id) ??
            client
              .getAddresses()
              .then(([minter]) => {
                if (!minter) throw new Error("no anvil account");
                return client.writeContract({
                  account: minter,
                  address: usdcAddress,
                  abi: parseAbi(["function mint(address to, uint256 value)"]),
                  functionName: "mint",
                  args: [account, parseUnits(usdc, 6)],
                });
              })
              .catch((error: unknown) => {
                conversions.delete(id);
                throw error;
              });
          conversions.set(id, hash);
          await client.waitForTransactionReceipt({ hash: await hash });
          const synthetic = {
            id: `synthetic-${id}`,
            numberId: "1",
            externalId: `${original.transfer}${id}`,
            status: "COMPLETED",
            type: "RAMP_OPERATION",
          } as const;
          const userExternalId = account.replace("0x", "");
          if (!ramps.has(synthetic.id)) {
            ramps.set(synthetic.id, {
              id: synthetic.id,
              userExternalId,
              userNumberId: "1",
              details: { assetAmountOperated: usdc, againstAmountOperated: amount },
              stages: { "1": { stageType: "ORDER", against: currency } },
            });
          }
          if (!completions.has(synthetic.id)) {
            const completion = mantecaHook({
              event: "SYNTHETIC_STATUS_UPDATE",
              data: { ...synthetic, userExternalId },
            }).catch((error: unknown) => {
              completions.delete(synthetic.id);
              captureException(error, { level: "error" });
            });
            completions.set(synthetic.id, completion);
          }
          return synthetic;
        }),
      onboarding: vi.fn().mockImplementation(async (account: Account, credentialId: string) => {
        const key = `${credentialId}:${MANTECA_TEMPLATE_WITH_ID_CLASS}`;
        const country = countries.get(credentialId) ?? "AR";
        if (!sandbox && !inquiries.has(key)) {
          inquiries.set(key, {
            decisionedAt: new Date().toISOString(),
            fields: { "selected-id-class-1": "id" },
            id: `inq_${Math.random().toString(36).slice(2)}`,
            referenceId: credentialId,
            status: "approved",
            templateId: MANTECA_TEMPLATE_WITH_ID_CLASS,
          });
          throw new Error("no document", { cause: { country, idClasses: [] } });
        }
        const user = exchange(country);
        users.set(account, user);
        const currencies = original.currenciesByExchange[user].filter((currency) => original.isVirtual(currency));
        if (currencies.length === 0) return;
        await mantecaHook({
          event: "USER_WALLET_STATUS_UPDATE",
          data: {
            id: crypto.randomUUID(),
            externalId: account.replace("0x", ""),
            exchange: user,
            status: "ACTIVE",
            platformStatus: { WALLET: "ACTIVE" },
          },
        });
        if (
          currencies.some(
            (currency) => virtualAccounts.get(original.virtualAccountId(account, currency))?.status !== "ACTIVE",
          )
        ) {
          return "pending";
        }
      }),
    }),
  };
});

const BR_CODE =
  "00020126580014br.gov.bcb.pix01362c3b5f0e-6f7a-4d8b-9c1e-0a2b3c4d5e6f5204000053039865802BR5909Test User6009SAO PAULO61080131010062070503***6304B61A"; // cspell:ignore bcb

function cvu(account: string) {
  return `0000003${String(BigInt(account) % 10n ** 15n).padStart(15, "0")}`;
}

async function mantecaHook(payload: object) {
  const body = JSON.stringify(payload);
  const { default: app } = await import("../index");
  const response = await app.request("/hooks/manteca", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "md-webhook-signature": crypto
        .createHmac("sha256", env.MANTECA_WEBHOOKS_KEY ?? "manteca")
        .update(body)
        .digest("hex"),
    },
    body,
  });
  const result = await response.text();
  if (!response.ok || ((JSON.parse(result) as { code?: string }).code ?? "ok") !== "ok") throw new Error(result);
}

async function mockAccount(referenceId: string) {
  return (await approved(referenceId))
    ? {
        id: `act_${referenceId}`,
        type: "account" as const,
        attributes: {
          "country-code": countries.get(referenceId) ?? "AR",
          fields: {
            name: { value: { first: { value: "Test" }, middle: { value: null }, last: { value: "User" } } },
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "id" },
                    id_number: { value: "12345678" },
                    id_issuing_country: { value: "AR" },
                    id_document_id: { value: "doc_e2e" },
                  },
                },
              ],
            },
          },
        },
      }
    : undefined;
}

function widget(templateId: string) {
  const link = (text: string, href: string) => html`<a href="${href}">${text}</a>`;
  const ubo = html`<h2>We need information about the company's UBOs (Ultimate beneficial owners)</h2>
    <p>UBOs are individuals that own 25% or more of the company</p>`;
  const country = [
    ["Select a country", ""],
    ["Brazil", "BR"],
    ["United States", "US"],
  ] satisfies [string, string][];
  const screens: Record<string, ReturnType<typeof html>[]> = {
    [BUSINESS_TEMPLATE]: [
      html`<h1>Getting started</h1>
        <p>We need some information to start the verification process.</p>
        ${field("Primary contact email", "primary_contact_email")} ${field("Company name", "business_name")}
        ${select("Industry", "company_industry_naics", [
          ["Select an industry...", ""],
          ["Software and IT services", "541511"],
        ])}
        ${select("Country of incorporation", "company_country", country)}
        ${field("Company Registration Number", "company_registration_number")}
        ${field("Company tax ID", "company_tax_id")}
        <button>Continue</button>`,
      html`${address("Company address", 2, "street_2")} ${field("Company description", "company_description")}
        ${field("URL", "company_website", "https://...")} <button>Continue</button>`,
      html`${ubo} ${field("UBO's name", "ubo_name_1")} ${field("UBO's last name", "ubo_last_name_1")}
        <p>Birth Date</p>
        ${select("Month", "month", [
          ["Month", ""],
          ...[
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
          ].map((month, index) => [month, String(index + 1).padStart(2, "0")] satisfies [string, string]),
        ])}
        ${field("Day", "day", "Day")} ${field("Year", "year", "Year")}
        ${select("Country that issued the UBO's ID", "ubo_country_id_1", country)} ${field("ID Number", "ubo_id_1")}
        ${select("Country of residence of the UBO", "ubo_country_residency_1", country)}
        <button>Continue</button>`,
      html`${ubo} ${address("UBO's address", 3, "street_2_2")} ${field("UBO's email", "ubo_email_1")}
        <label for="ubo_phone_1">UBO's phone number</label>
        <select aria-label="Phone number country">
          <option>International</option>
        </select>
        <input id="ubo_phone_1" name="ubo_phone_1" type="tel" />
        <button>Done</button>
        <button type="button">I need to add another UBO</button>`,
    ],
    [PANDA_BUSINESS_CHECKBOX_TEMPLATE]: [
      html`<h1>Terms and conditions</h1>
        ${check("consent", [
          "I accept the ",
          link(
            "E-Sign Consent",
            "https://help.exactly.app/en/articles/10430854-e-sign-electronic-communications-notice",
          ),
        ])}
        ${check("terms", [
          "I accept the",
          link(
            " Exa Card Terms",
            "https://help.exactly.app/en/articles/11840074-exa-business-card-terms-and-conditons",
          ),
          ", and the ",
          link("Issuer Privacy Policy", "https://example.com/privacy-policy"),
        ])}
        ${check(
          "accuracy",
          "I certify that the information I have provided is accurate and that I will abide by all the rules and requirements related to my Exa Spend Card.",
        )}
        ${check(
          "solicitation",
          "I acknowledge that applying for the Exa Spend Card does not constitute unauthorized solicitation.",
        )}
        <button>Done</button>`,
    ],
    [BRIDGE_KYB_TEMPLATE]: [
      html`<h1>Verify your business</h1>
        <p>We need some information about your business to enable USD and EUR accounts.</p>
        ${select("Business type", "business_type", [
          ["Select a business type...", ""],
          ["Cooperative", "cooperative"],
          ["Corporation", "corporation"],
          ["LLC", "llc"],
          ["Partnership", "partnership"],
          ["Sole proprietorship", "sole_prop"],
          ["Trust", "trust"],
        ])}
        ${field("Tax identification number", "tax_identification_number")}
        <button>Submit</button>`,
    ],
    [BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE]: [
      html`<h1>Just the basics</h1>
        <p>We just need some information about the card holder to issue the Card</p>
        <button>Complete the form</button>`,
      html`<h1>Just the basics</h1>
        <p>Nothing fancy, just some information about the cardholder</p>
        ${field("First name", "authUserName")} ${field("Last name", "authUserLastName")}
        ${field("Email address", "authUserEmail")} ${field("Weekly spending limit", "weeklyCardLimit")}
        ${check("agreement", [
          "I accept the ",
          link(
            "Authorized User Agreement",
            "https://help.exactly.app/en/articles/11840175-exa-business-card-authorized-user-terms",
          ),
        ])}
        <button>Continue</button>`,
    ],
  };
  return html`<!doctype html>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <style>
      body {
        font: 16px system-ui;
        margin: 0;
        padding: 24px;
      }
      input,
      select,
      button {
        display: block;
        box-sizing: border-box;
        width: 100%;
        height: 48px;
        margin: 8px 0 16px;
      }
      [hidden] {
        display: none;
      }
      .check {
        display: flex;
        gap: 8px;
        margin: 16px 0;
      }
      .check input {
        flex: none;
        width: 20px;
        height: 20px;
        margin: 0;
      }
      [role="alert"] {
        position: fixed;
        inset: 0 0 auto;
        padding: 16px 48px;
        background: #fee;
      }
      [role="alert"] button {
        position: absolute;
        top: 16px;
        right: 16px;
        width: 24px;
        height: 24px;
      }
    </style>
    <div role="alert">
      <p>You are in a Sandbox environment.</p>
      <button aria-label="Close" onclick="this.parentElement.remove()">×</button>
    </div>
    ${(screens[templateId] ?? []).map((screen, index) => html`<form ${index ? "hidden" : ""}>${screen}</form>`)}
    <section hidden>
      <h1>Congratulations, you’re done!</h1>
      <p>Thanks for verifying your identity.</p>
      <button>Done</button>
    </section>
    <script>
      function manual(button) {
        button.hidden = true;
        button.nextElementSibling.hidden = false;
      }
      const query = new URLSearchParams(location.search);
      const message = (name, metadata = {}) => {
        if (parent === window) return;
        parent.postMessage(
          { containerId: query.get("container-id"), templateId: query.get("inquiry-template-id"), name, metadata },
          query.get("iframe-origin"),
        );
      };
      const forms = [...document.forms];
      const fields = {};
      for (const [index, form] of forms.entries()) {
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          Object.assign(fields, Object.fromEntries(new FormData(form)));
          form.hidden = true;
          const next = forms[index + 1];
          if (next) {
            next.hidden = false;
            message("page-change", { name: "screen_" + (index + 1) });
            return;
          }
          const response = await fetch(location.href, { method: "POST", body: JSON.stringify(fields) });
          const { status } = await response.json();
          const success = document.querySelector("section");
          success.hidden = false;
          message("page-change", { name: "success" });
          success
            .querySelector("button")
            .addEventListener("click", () =>
              parent === window
                ? location.assign(query.get("redirect-uri"))
                : message("complete", { inquiryId: query.get("inquiry-id"), referenceId: null, status, fields: null }),
            );
        });
      }
      message("load");
      message("start", { inquiryId: query.get("inquiry-id") });
      message("ready", { preferredDimensions: {}, styles: {} });
    </script>`;

  function field(label: string, name: string, placeholder = "") {
    return html`<label for="${name}">${label}</label
      ><input id="${name}" name="${name}" placeholder="${placeholder}" />`;
  }

  function select(label: string, name: string, options: [string, string][]) {
    return html`<label for="${name}">${label}</label>
      <select id="${name}" name="${name}">
        ${options.map(([text, value]) => html`<option value="${value}">${text}</option>`)}
      </select>`;
  }

  function address(label: string, index: number, line2: string) {
    return html`<label for="street_1_${index}">${label}</label>
      <input id="street_1_${index}" name="street_1_${index}" placeholder="Street address" />
      <button type="button" onclick="manual(this)">+ or edit address manually</button>
      <div hidden>
        <input name="${line2}" placeholder="Apt / Suite" />
        <input name="neighborhood_${index}" placeholder="Neighborhood" />
        <input name="city_${index}" placeholder="City" />
        <input name="subdivision_${index}" placeholder="Province" />
        <input name="postal_code_${index}" placeholder="Postal code" />
        <input name="country_code_${index}" type="hidden" value="BR" />
      </div>`;
  }

  function check(id: string, label: (ReturnType<typeof html> | string)[] | string) {
    return html`<div class="check">
      <input type="checkbox" id="${id}" required /><label for="${id}">${label}</label>
    </div>`;
  }
}

async function approved(referenceId: string) {
  const credential = await database.query.credentials.findFirst({
    columns: { pandaId: true },
    where: eq(credentials.id, referenceId),
  });
  return !!credential?.pandaId;
}
