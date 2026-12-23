import { SignClient } from "@walletconnect/sign-client";
import { Hono } from "hono";
import { html } from "hono/html";
import { glob, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import {
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  hexToBigInt,
  http,
  numberToHex,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader"; // cspell:ignore barcodes

import domain from "@exactly/common/domain";
import chain, { usdcAddress } from "@exactly/common/generated/chain";

export default function walletConnect() {
  const wallet = lazy(async () => {
    const [client, wasmBinary] = await Promise.all([
      connect("wallet"),
      readFile(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm")), // eslint-disable-line security/detect-non-literal-fs-filename -- installed module
    ]);
    await prepareZXingModule({
      overrides: { wasmBinary: new Uint8Array(wasmBinary).buffer },
      fireImmediately: true,
    });
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = createWalletClient({ account, chain, transport: http() });
    client.on("session_proposal", ({ id, params: { optionalNamespaces } }) => {
      const { chains = [], events = [] } = optionalNamespaces.eip155 ?? {};
      client
        .approve({
          id,
          namespaces: {
            eip155: {
              accounts: chains.map((name) => `${name}:${account.address}`),
              chains,
              events,
              methods: ["eth_sendTransaction"],
            },
          },
        })
        .catch(() => null);
    });
    client.on("session_request", ({ id, topic, params: { request } }) => {
      const [{ data, to, value }] = request.params as [{ data?: Hex; to: Address; value?: Hex }];
      signer
        .sendTransaction({ data, to, value: value && hexToBigInt(value) })
        .then((result) => client.respond({ topic, response: { id, jsonrpc: "2.0", result } }))
        .catch((error: unknown) =>
          client.respond({ topic, response: { id, jsonrpc: "2.0", error: { code: -32_603, message: String(error) } } }),
        );
    });
    return { address: account.address, client };
  });
  const dapp = lazy(() => connect("app"));
  let session: Promise<{ topic: string }> | undefined;
  let sent: Promise<{ id: string }> | undefined;
  return new Hono()
    .get("/wallet", async (c) => {
      const { address } = await wallet();
      return c.json({ address });
    })
    .post("/wallet", async (c) => {
      const { client } = await wallet();
      const tests = path.join(homedir(), ".maestro/tests");
      const screens = await Array.fromAsync(glob("**/takeScreenshot/wallet.png", { cwd: tests }));
      const screen = screens.toSorted().at(-1);
      if (!screen) return c.json({ code: "no screen" }, 404);
      const image = await readFile(path.join(tests, screen)); // eslint-disable-line security/detect-non-literal-fs-filename -- maestro screenshot
      const [code] = await readBarcodes(image, { formats: ["QRCode"] });
      if (!code) return c.json({ code: "no code" }, 400);
      await client.pair({ uri: code.text });
      return c.json({ code: "ok" });
    })
    .get("/app", async (c) => {
      const client = await dapp();
      const { approval, uri } = await client.connect({
        optionalNamespaces: {
          eip155: {
            chains: [`eip155:${chain.id}`],
            events: [],
            methods: ["wallet_sendCalls", "wallet_getCallsStatus"],
          },
        },
      });
      session = approval();
      session.catch(() => null);
      return c.html(html`<a href="https://${domain}/wc?uri=${encodeURIComponent(uri ?? "")}">Open in Exa</a>`);
    })
    .post("/app", async (c) => {
      if (!session) return c.json({ code: "no session" }, 409);
      const [client, { topic }] = await Promise.all([dapp(), session]);
      const { amount, receiver } = await c.req.json<{ amount: string; receiver: Address }>();
      sent = client.request<{ id: string }>({
        topic,
        chainId: `eip155:${chain.id}`,
        request: {
          method: "wallet_sendCalls",
          params: [
            {
              version: "2.0.0",
              chainId: numberToHex(chain.id),
              atomicRequired: true,
              calls: [
                {
                  to: usdcAddress,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: "transfer",
                    args: [receiver, parseUnits(amount, 6)],
                  }),
                },
              ],
            },
          ],
        },
      });
      sent.catch(() => null);
      return c.json({ code: "ok" });
    })
    .get("/app/status", async (c) => {
      if (!session || !sent) return c.json({ code: "nothing sent" }, 409);
      const [client, { topic }, { id }] = await Promise.all([dapp(), session, sent]);
      return c.json(
        await client.request<{ status: number }>({
          topic,
          chainId: `eip155:${chain.id}`,
          request: { method: "wallet_getCallsStatus", params: [id] },
        }),
      );
    });
}

function connect(name: string) {
  return SignClient.init({
    projectId: "d94854d116f9c1da5f21baf7421b7732",
    customStoragePrefix: name,
    logger: "silent",
    metadata: { name: `Test ${name}`, description: name, url: `https://${name}.localhost`, icons: [] },
  });
}

function lazy<T>(start: () => Promise<T>) {
  let started: Promise<T> | undefined;
  return () => (started ??= start());
}
