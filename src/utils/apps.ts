import { BackHandler, Linking, Platform } from "react-native";

import { onlineManager, skipToken } from "@tanstack/react-query";
import { deepEqual, getConnection, getConnectorClient } from "@wagmi/core";
import i18n from "i18next";
import {
  array,
  boolean,
  fallback,
  looseObject,
  maxLength,
  minLength,
  notValue,
  object,
  optional,
  parse,
  pipe,
  record,
  safeParse,
  string,
  transform,
  tuple,
  union,
  unknown,
  type GenericSchema,
  type InferOutput,
} from "valibot";
import {
  BaseError,
  BundleTooLargeError,
  DuplicateIdError,
  getTypesForEIP712Domain,
  hashTypedData,
  hexToNumber,
  InternalRpcError,
  InvalidParamsRpcError,
  isAddress,
  isAddressEqual,
  isHex,
  LimitExceededRpcError,
  numberToHex,
  ProviderRpcError,
  RpcError,
  stringToHex,
  SwitchChainError,
  UnauthorizedProviderError,
  UnknownBundleIdError,
  UnsupportedChainIdError,
  UnsupportedNonOptionalCapabilityError,
  UnsupportedProviderMethodError,
  UserRejectedRequestError,
  withTimeout,
  type Call,
  type Hex,
  type TypedDataDefinition,
} from "viem";
import { sendCalls } from "wagmi/actions";

import domain from "@exactly/common/domain";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import { Address, Hex as HexSchema } from "@exactly/common/validation";

import { callsResult, sign as signRequest, unconfirmed } from "./accountClient";
import { ping } from "./connectivity";
import queryClient, { persist } from "./queryClient";
import { leave, metadata, projectId, resume } from "./relay";
import reportError from "./reportError";
import exaConfig from "./wagmi/exa";
import { scheme } from "./wallet";

import type { Spend } from "./lifi";
import type { SignClient } from "@walletconnect/sign-client";

export const chains = [
  chain,
  ...[...alchemyChains.values()].filter(
    ({ id, smartAccount, testnet }) => id !== chain.id && smartAccount && (!testnet || chain.testnet),
  ),
];

export function follow(link: string, source?: "cold" | "link") {
  if (link.length > 4096) return false;
  const uri = pairingOf(link);
  if (uri) update({ link: { cold: source === "cold", uri } });
  const request = /\/wc\?(?:.*&)?requestId=(\d+)/i.exec(link)?.[1];
  if (!uri && !request) return false;
  linked =
    source &&
    (uri
      ? { topic: topicOf(uri) }
      : { id: Number(request), topic: /[?&]sessionTopic=([\da-f]+)/i.exec(link)?.[1] ?? "" });
  return true;
}

export function visit(link: string) {
  if (!follow(link)) update({ pairing: { topic: "", uri: link, failed: "invalid" } });
}

function topicOf(uri: string) {
  return /^wc:(?:\/\/)?([^@?]+)/i.exec(uri)?.[1] ?? "";
}

export function pairingOf(text: string) {
  const link = text.trim();
  if (/^wc:.*[?&]symKey=/i.test(link)) return link;
  const nested = /[?&]uri=(wc(?::|%3a)[^#]+)/i.exec(link)?.[1];
  if (!nested) return;
  try {
    return decodeURIComponent(nested);
  } catch {} // eslint-disable-line no-empty -- untrusted link
}

export function pair({ cold, uri }: NonNullable<State["link"]>) {
  const topic = topicOf(uri);
  const proposal = queryClient.getQueryData<Proposal>(["apps", "proposal"]);
  if (cold && proposal?.topic !== topic && queryClient.getQueryData<string>(["apps", "paired"]) === topic) {
    linked = undefined;
    update({ link: undefined });
    return;
  }
  update({ link: undefined, pairing: { topic, uri } });
  const turn = ++turns;
  start()
    .then((client) => {
      if (turn !== turns || read().pairing?.topic !== topic) return;
      if (proposal?.topic !== topic) return client.pair({ uri });
      if (!client.proposal.keys.includes(proposal.id)) {
        drop(proposal.id);
        if (!cold) return client.pair({ uri });
        linked = undefined;
        update({ pairing: undefined });
        return;
      }
      enqueue(proposal);
      update({ pairing: undefined });
    })
    .catch((error: unknown) => {
      const { pairing } = read();
      if (turn !== turns || pairing?.topic !== topic || pairing.failed) return;
      const message = error instanceof Error ? error.message : "";
      const reason = /expired/i.test(message)
        ? "expired"
        : /already exists/i.test(message)
          ? "used"
          : /missing or invalid/i.test(message)
            ? "invalid"
            : undefined;
      update({ pairing: { topic, uri, failed: reason ?? "unreachable" } });
      if (reason) {
        queryClient.setQueryData<string>(["apps", "paired"], topic);
        return;
      }
      reportError(error, { level: "warning" });
      return ping();
    });
}

export function abandon() {
  const { failed, topic } = read().pairing ?? {};
  linked = undefined;
  update({ pairing: undefined });
  if (!topic || failed === "unreachable") return;
  const proposal = queryClient.getQueryData<Proposal>(["apps", "proposal"]);
  if (proposal?.topic === topic) drop(proposal.id);
  queryClient.setQueryData<string>(["apps", "paired"], topic);
  client
    ?.then(({ core }) => (core.pairing.pairings.keys.includes(topic) ? core.pairing.disconnect({ topic }) : undefined))
    .catch(reportError);
}

export async function connect(ask: Proposal) {
  const signer = await start();
  const {
    id,
    chains: ids,
    params: { required, optional: extra },
  } = ask;
  if (!signer.proposal.keys.includes(id) || signer.proposal.get(id).expiryTimestamp * 1000 <= Date.now()) {
    release(ask);
    return false;
  }
  const account = connected();
  const { acknowledged, topic } = await signer.approve({
    id,
    namespaces: {
      eip155: {
        chains: ids.map((chainId) => `eip155:${chainId}`),
        accounts: ids.map((chainId) => `eip155:${chainId}:${account}`),
        methods: [
          ...new Set([
            ...required.flatMap(({ methods }) => methods),
            ...extra.flatMap(({ methods }) => methods).filter((method) => supported.has(method)),
          ]),
        ],
        events: [
          ...new Set([
            ...required.flatMap(({ events }) => events),
            ...extra.flatMap(({ events }) => events).filter((event) => event.endsWith("Changed")),
          ]),
        ],
      },
    },
    sessionProperties: { atomic: JSON.stringify({ status: "supported" }) },
  });
  acknowledged().catch(reportError);
  if (!read().asks?.some((item) => item.id === id)) {
    await end(topic);
    return false;
  }
  queryClient.setQueryData<Session[]>(["apps", "sessions"], (all = []) => [
    ...all,
    { topic, app: { ...ask.app, host: ask.check.host || ask.app.host }, chains: ids },
  ]);
  sync(signer);
  drop(id);
  back(ask);
  return true;
}

export async function sign(ask: MessageRequest | TypedRequest) {
  const signer = await start();
  if (!answerable(signer, ask)) {
    expire(signer, ask);
    return false;
  }
  const key = ["apps", "signature", ask.id, ask];
  const signature =
    queryClient.getQueryData<Hex>(key) ??
    (await signRequest(
      exaConfig,
      ask.chainId,
      ask.type === "message"
        ? { type: "0x45", data: { message: ask.message } }
        : { type: "0x01", data: ask.data as unknown as TypedDataDefinition },
    ));
  if (!read().asks?.some((item) => deepEqual(item, ask))) return false;
  if (!answerable(signer, ask)) {
    expire(signer, ask);
    return false;
  }
  queryClient.setQueryData<Hex>(key, signature);
  update({ declined: undefined });
  await respond(ask, { result: signature });
  drop(ask.id);
  back(ask);
  return true;
}

export async function send({ calls, chainId, id, reference, topic, version }: CallsRequest, spend?: Spend) {
  const live = () => read().asks?.some((ask) => ask.id === id);
  if (!live()) return { gone: true };
  if (calls.some(({ to }) => isAddressEqual(to, connected()))) throw new Error("call to the account");
  const sending = { chainId, id: reference, request: id, topic, version };
  function log(sent?: Sent) {
    queryClient.setQueryData<Sent[]>(["apps", "sent"], (all = []) => [
      ...all.filter((item) => item.request !== id || item.topic !== topic),
      ...(sent ? [sent] : []),
    ]);
    return persist();
  }
  try {
    await log(sending);
    const signer = await start();
    if (!live() || !answerable(signer, { id, topic })) {
      await log();
      expire(signer, { id, topic });
      return { gone: true };
    }
    const { id: bundle } = await sendCalls(exaConfig, {
      calls,
      chainId,
      ...(spend && { capabilities: { spend } }),
    });
    const sent = { ...sending, bundle, id: reference ?? bundle };
    await log(sent).catch(reportError);
    update({ declined: undefined });
    return { outcome: settle(sent) };
  } catch (error) {
    if (unconfirmed(error)) {
      reportError(error, { level: "warning" });
      update({ asks: read().asks?.map((ask) => (ask.id === id ? { ...ask, interrupted: true } : ask)) });
      return {};
    }
    await log().catch(reportError);
    const { session } = await start();
    if (!session.keys.includes(topic)) drop(id);
    throw error;
  }
}

export async function reject(ask: Ask) {
  drop(ask.id);
  const leaving = claim(ask) && ask.check.level !== "mismatch" && ask.check.level !== "scam";
  await decline(ask);
  const { asks, link, pairing } = read();
  if (leaving && !linked && !asks?.length && !link && !pairing) open(ask);
}

async function decline(ask: Ask) {
  if (ask.type === "proposal") {
    const signer = await start();
    await signer.reject({ id: ask.id, reason: { code: 5000, message: "User rejected." } });
    return;
  }
  const { count = 0, topic } = read().declined ?? {};
  update({ declined: { count: topic === ask.topic ? count + 1 : 1, topic: ask.topic } });
  await deliver(ask, {
    error:
      ask.type === "calls" && ask.interrupted
        ? new InternalRpcError(new Error("unconfirmed"))
        : new UserRejectedRequestError(new Error("rejected")),
  });
}

export function drop(id: number) {
  queryClient.removeQueries({ queryKey: ["apps", "signature", id] });
  if (queryClient.getQueryData<Proposal>(["apps", "proposal"])?.id === id) {
    queryClient.removeQueries({ queryKey: ["apps", "proposal"] });
  }
  update({ asks: read().asks?.filter((ask) => ask.id !== id) });
}

function release({ id, topic }: Pick<Ask, "id" | "topic">) {
  drop(id);
  if (linked?.topic !== topic || (linked.id ?? id) !== id) return;
  if (linked.id === id || !read().asks?.some((ask) => ask.topic === topic)) linked = undefined;
}

function expire(signer: Signer, { id, topic }: Pick<Ask, "id" | "topic">) {
  release({ id, topic });
  if (!signer.getPendingSessionRequests().some((item) => item.id === id && item.topic === topic)) return;
  deliver({ id, topic }, { error: new InternalRpcError(new Error("expired")) }).catch(reportError);
}

export function finish(id: number) {
  linked = undefined;
  drop(id);
}

export function back(ask: Pick<Ask, "app" | "id" | "topic">) {
  if (claim(ask)) open(ask);
}

function claim({ id, topic }: Pick<Ask, "id" | "topic">) {
  if (Platform.OS === "web" || linked?.topic !== topic || (linked.id ?? id) !== id) return false;
  drop(id);
  linked = read().asks?.some((ask) => ask.topic === topic) ? { topic } : undefined;
  return !linked;
}

function open({ app: { redirect } }: Pick<Ask, "app">) {
  (redirect ? Linking.openURL(redirect) : Promise.reject(new Error("no redirect"))).catch(() => {
    if (Platform.OS === "android") BackHandler.exitApp();
  });
}

export async function end(topic: string) {
  const signer = await start();
  if (signer.session.keys.includes(topic)) await leave(signer, topic);
  forget(topic);
  sync(signer);
}

export async function endAll() {
  queryClient.removeQueries({ queryKey: ["apps", "proposal"] });
  update({ asks: undefined, declined: undefined, link: undefined, pairing: undefined });
  if (!queryClient.getQueryData<Session[]>(["apps", "sessions"])?.length && !client) return;
  const signer = await start();
  await Promise.all(signer.session.keys.map((topic) => leave(signer, topic)));
  sync(signer);
}

export async function restore() {
  const signer = await start();
  const account = connected();
  await Promise.all(
    signer.session
      .getAll()
      .filter(({ namespaces }) => !namespaces.eip155?.accounts.some((item) => item.endsWith(`:${account}`)))
      .map(({ topic }) => leave(signer, topic)),
  );
  sync(signer);
}

function start() {
  return (client ??= (async () => {
    const { SignClient } = await import("@walletconnect/sign-client");
    const signer = await SignClient.init({
      projectId,
      metadata,
      logger: "silent",
      telemetryEnabled: false,
      customStoragePrefix: "apps",
      signConfig: { disableRequestQueue: true },
    });
    resume(signer);
    signer.on("session_proposal", ({ id, params, verifyContext }) => {
      if (read().pairing?.topic !== params.pairingTopic) {
        signer.reject({ id, reason: { code: 5000, message: "User rejected." } }).catch(reportError);
        return;
      }
      queryClient.setQueryData<string>(["apps", "paired"], params.pairingTopic);
      const required = scopes(params.requiredNamespaces);
      const extra = scopes(params.optionalNamespaces);
      const verification = verify(verifyContext);
      const wanted = new Set([...required, ...extra].flatMap(({ chains: ids }) => ids));
      const proposal: Proposal = {
        type: "proposal",
        id,
        topic: params.pairingTopic,
        app: appOf(params.proposer.metadata, verification),
        check: verification,
        chains: chains.flatMap(({ id: chainId }) => (wanted.has(`eip155:${chainId}`) ? [chainId] : [])),
        missing: [...new Set(required.flatMap(({ chains: ids }) => ids))].filter(
          (chainId) => !chains.some((item) => `eip155:${item.id}` === chainId),
        ),
        params: { required, optional: extra },
      };
      queryClient.setQueryData<Proposal>(["apps", "proposal"], proposal);
      enqueue(proposal);
      update({ pairing: undefined });
    });
    async function receive({
      id,
      topic,
      params: {
        chainId: network,
        request: { method, params = [] },
      },
      verifyContext,
    }: Pick<ReturnType<typeof signer.getPendingSessionRequests>[number], "id" | "params" | "topic" | "verifyContext">) {
      const sent = queryClient.getQueryData<Sent[]>(["apps", "sent"]);
      const known = sent?.find((item) => item.request === id && item.topic === topic);
      if (known?.bundle) {
        await settle({ ...known, bundle: known.bundle });
        return;
      }
      const outcome = await (async (): Promise<Outcome | undefined> => {
        const session = signer.session.get(topic);
        const chainId = Number(network.split(":")[1]);
        const account = connected();
        const accounts = session.namespaces.eip155?.accounts;
        if (!accounts?.includes(`eip155:${chainId}:${account}`))
          throw new UnauthorizedProviderError(new Error("account"));
        const networks = accounts.map((item) => Number(item.split(":")[1]));
        if (JSON.stringify(params).length > 100_000) throw new InvalidParamsRpcError(new Error("too large"));
        const verification = verify(verifyContext);
        const ask = { id, topic, app: appOf(session.peer.metadata, verification), chainId, check: verification };
        function own(address?: string) {
          if (!address || !isAddress(address, { strict: false }) || !isAddressEqual(address, account)) {
            throw new UnauthorizedProviderError(new Error("account"));
          }
        }
        switch (method) {
          case "eth_accounts":
          case "eth_requestAccounts":
            return { result: [account] };
          case "eth_chainId":
            return { result: numberToHex(chainId) };
          case "eth_sendTransaction": {
            const [{ data, from, input, to, value }] = check(tuple([Transaction]), params);
            own(from);
            enqueue({ ...ask, type: "calls", calls: [{ to, data: data ?? input, value }], interrupted: !!known });
            return;
          }
          case "eth_signTypedData":
          case "eth_signTypedData_v4": {
            const [first, second] = check(tuple([unknown(), unknown()]), params);
            const [address, raw] =
              typeof first === "string" && isAddress(first, { strict: false }) ? [first, second] : [second, first];
            own(typeof address === "string" ? address : undefined);
            try {
              const data = check(TypedData, typeof raw === "string" ? JSON.parse(raw) : raw);
              hashTypedData(data);
              if (data.domain.chainId !== undefined && Number(data.domain.chainId) !== chainId) {
                throw new Error("domain chain mismatch");
              }
              enqueue({ ...ask, type: "typed", data });
            } catch (error) {
              if (error instanceof RpcError) throw error;
              throw new InvalidParamsRpcError(error instanceof Error ? error : new Error("bad typed data"));
            }
            return;
          }
          case "personal_sign": {
            const [first, second] = check(tuple([string(), string()]), params);
            const [address, text] = isAddress(second, { strict: false }) ? [second, first] : [first, second];
            own(address);
            enqueue({ ...ask, type: "message", message: isHex(text) ? text : stringToHex(text) });
            return;
          }
          case "wallet_getCallsStatus": {
            const [reference] = check(tuple([string()]), params);
            const bundle = sent?.find((item) => item.topic === topic && item.id === reference);
            if (!bundle?.bundle) throw new UnknownBundleIdError(new Error("unknown bundle"));
            const client = await getConnectorClient(exaConfig);
            const { receipts, status } = await client.request<{
              ReturnType: { receipts?: Receipt[]; status: number };
            }>({ method: "wallet_getCallsStatus", params: [bundle.bundle] });
            const logs = receipts?.map((receipt) => ({
              logs: receipt.logs.map(({ address, data, topics }) => ({ address, data, topics })),
              status: status === 500 || receipt.status === "reverted" || receipt.status === "0x0" ? "0x0" : "0x1",
              blockHash: receipt.blockHash,
              blockNumber: numberToHex(BigInt(receipt.blockNumber)),
              gasUsed: numberToHex(BigInt(receipt.gasUsed)),
              transactionHash: receipt.transactionHash,
            }));
            return {
              result:
                bundle.version === "1.0"
                  ? { status: status === 100 ? "PENDING" : "CONFIRMED", receipts: logs }
                  : {
                      version: "2.0.0",
                      id: reference,
                      chainId: numberToHex(bundle.chainId),
                      status,
                      atomic: true,
                      receipts: logs,
                    },
            };
          }
          case "wallet_getCapabilities": {
            const [address, ids] = check(union([tuple([Address, array(HexSchema)]), tuple([Address])]), params);
            own(address);
            return {
              result: Object.fromEntries(
                networks
                  .map((item) => numberToHex(item))
                  .filter((item) => !ids || ids.some((wanted) => hexToNumber(wanted) === hexToNumber(item)))
                  .map((item) => [item, { atomic: { status: "supported" } }]),
              ),
            };
          }
          case "wallet_sendCalls": {
            const [bundle] = check(tuple([Bundle]), params);
            const { calls, capabilities, id: reference, version } = bundle;
            if (calls.length > 50) throw new BundleTooLargeError(new Error("too many calls"));
            const target = hexToNumber(bundle.chainId);
            if (bundle.from) own(bundle.from);
            if (!networks.includes(target)) throw new UnsupportedChainIdError(new Error("unsupported chain"));
            if (
              version !== "1.0" &&
              [capabilities, ...calls.map((call) => call.capabilities)].some((all) =>
                Object.values(all ?? {}).some((capability) => !capability.optional),
              )
            ) {
              throw new UnsupportedNonOptionalCapabilityError(new Error("unsupported capability"));
            }
            if (
              reference !== undefined &&
              (sent?.some((item) => item.topic === topic && item.id === reference && item.request !== id) ||
                read().asks?.some(
                  (item) =>
                    item.type === "calls" && item.topic === topic && item.reference === reference && item.id !== id,
                ))
            ) {
              throw new DuplicateIdError(new Error("duplicate id"));
            }
            enqueue({
              ...ask,
              type: "calls",
              calls: calls.map(({ to, data, value }) => ({ to, data, value })),
              chainId: target,
              interrupted: !!known,
              reference,
              version,
            });
            return;
          }
          case "wallet_switchEthereumChain": {
            const [{ chainId: target }] = check(tuple([object({ chainId: HexSchema })]), params);
            if (!networks.includes(hexToNumber(target))) throw new SwitchChainError(new Error("unsupported chain"));
            return { result: null };
          }
          default:
            throw new UnsupportedProviderMethodError(new Error(method));
        }
      })().catch((error: unknown) => ({ error }));
      if (!outcome) return;
      await respond({ id, topic }, outcome);
      if (linked?.id === id && linked.topic === topic) {
        back({ id, topic, app: appOf(signer.session.get(topic).peer.metadata) });
      }
    }
    signer.on("session_request", (event) => {
      receive(event).catch(reportError);
    });
    for (const event of ["session_delete", "session_expire"] as const) {
      signer.on(event, ({ topic }: { topic: string }) => {
        forget(topic);
        sync(signer);
      });
    }
    for (const event of ["proposal_expire", "session_request_expire"] as const) {
      signer.on(event, ({ id }: { id: number }) => {
        if (queryClient.getQueryData<Sent[]>(["apps", "sent"])?.some(({ request }) => request === id)) return;
        const ask = read().asks?.find((item) => item.id === id);
        if (ask) release(ask);
        else drop(id);
      });
    }
    signer.core.pairing.events.on("pairing_expire", ({ topic }: { topic: string }) => {
      const { pairing } = read();
      if (pairing?.topic === topic) update({ pairing: { ...pairing, failed: "expired" } });
    });
    for (const request of signer.getPendingSessionRequests()) receive(request).catch(reportError);
    return signer;
  })().catch((error: unknown) => {
    client = undefined;
    throw error;
  }));
}

async function settle({ bundle, id, request, topic, version }: Sent & { bundle: string }) {
  const signer = await start();
  let late = !answerable(signer, { id: request, topic });
  if (version) {
    await deliver({ id: request, topic }, { result: version === "1.0" ? id : { id } });
  }
  const outcome = await queryClient.fetchQuery({
    queryKey: ["apps", "outcome", bundle],
    queryFn: async () => {
      const result = await callsResult(exaConfig, bundle);
      if (result.status === "unknown") throw new Error("unknown outcome");
      return result;
    },
    retry: true,
  });
  const lost = !version && outcome.status === "success" && !outcome.hash;
  if (!version) {
    late = !answerable(signer, { id: request, topic });
    await deliver(
      { id: request, topic },
      outcome.hash && outcome.status === "success"
        ? { result: outcome.hash }
        : {
            error: lost
              ? new RpcError(new Error("confirmed without hash"), {
                  code: InternalRpcError.code,
                  shortMessage: "The transaction was confirmed, but its hash is unavailable. Do not send it again.",
                })
              : new InternalRpcError(new Error("transaction reverted")),
          },
    );
  }
  return {
    ...outcome,
    unheard:
      late ||
      lost ||
      !signer.session.keys.includes(topic) ||
      signer.getPendingSessionRequests().some((item) => item.id === request),
  };
}

function answerable({ core, getPendingSessionRequests, session }: Signer, { id, topic }: Pick<Ask, "id" | "topic">) {
  return (
    session.keys.includes(topic) &&
    getPendingSessionRequests().some((item) => item.id === id && item.topic === topic) &&
    core.expirer.has(id) &&
    core.expirer.get(id).expiry * 1000 > Date.now()
  );
}

async function deliver(request: { id: number; topic: string }, outcome: Outcome) {
  try {
    const { core } = await start();
    if (!core.relayer.connected) {
      await withTimeout(() => core.relayer.transportOpen(), { timeout: 2000 }).catch((error: unknown) => {
        if (!core.relayer.connected) throw error;
      });
    }
    await respond(request, outcome);
  } catch (error) {
    reportError(error, { level: "warning" });
    const signer = await start();
    signer.core.relayer.once("relayer_connect", () => {
      if (signer.getPendingSessionRequests().some(({ id }) => id === request.id)) {
        deliver(request, outcome).catch(reportError);
      }
    });
  }
}

async function respond({ id, topic }: { id: number; topic: string }, outcome: Outcome) {
  const signer = await start();
  if (!signer.session.keys.includes(topic)) return;
  await signer.respond({
    topic,
    response: {
      id,
      jsonrpc: "2.0",
      ...("error" in outcome
        ? {
            error:
              outcome.error instanceof RpcError || outcome.error instanceof ProviderRpcError
                ? { code: Number(outcome.error.code), message: outcome.error.shortMessage }
                : { code: InternalRpcError.code, message: "Internal error." },
          }
        : { result: outcome.result }),
    },
  });
  if ("error" in outcome && !(outcome.error instanceof BaseError)) reportError(outcome.error);
}

function enqueue(ask: Ask) {
  const asks = read().asks ?? [];
  const twin = asks.find(({ id }) => id === ask.id);
  if (twin) {
    if (ask.type === "proposal" || (twin.type !== "proposal" && twin.topic === ask.topic)) return;
    throw new DuplicateIdError(new Error("duplicate id"));
  }
  if (
    ask.type !== "proposal" &&
    asks.filter((item) => item.type !== "proposal" && item.topic === ask.topic).length >= 10
  ) {
    throw new LimitExceededRpcError(new Error("too many requests"));
  }
  update({ asks: [...asks, ask] });
}

function forget(topic: string) {
  const sent = queryClient.getQueryData<Sent[]>(["apps", "sent"]);
  const asks = read().asks ?? [];
  const kept = asks.filter(
    ({ id, topic: own, type }) =>
      type === "proposal" || own !== topic || sent?.some(({ request, topic: at }) => request === id && at === topic),
  );
  if (linked?.topic === topic && !kept.some((ask) => ask.topic === topic)) linked = undefined;
  if (kept.length < asks.length) update({ asks: kept });
}

function sync({ session }: Signer) {
  queryClient.setQueryData<Session[]>(["apps", "sessions"], (known) =>
    session.getAll().map(({ namespaces, peer, topic }) => ({
      topic,
      app: known?.find((item) => item.topic === topic)?.app ?? appOf(peer.metadata),
      chains: [...new Set(namespaces.eip155?.accounts.map((account) => Number(account.split(":")[1])))],
    })),
  );
  queryClient.setQueryData<Sent[]>(["apps", "sent"], (sent) =>
    sent?.filter(({ topic }) => session.keys.includes(topic)),
  );
}

function read() {
  return queryClient.getQueryData<State>(["apps", "state"]) ?? {};
}

function update(changes: State) {
  queryClient.setQueryData<State>(["apps", "state"], { ...read(), ...changes });
}

function connected() {
  const { address } = getConnection(exaConfig);
  if (!address) throw new UnauthorizedProviderError(new Error("account"));
  return address as Address;
}

function scopes(namespaces: Record<string, { chains?: string[]; events: string[]; methods: string[] }>) {
  return Object.entries(namespaces).map(([key, { chains: ids = [key], events, methods }]) => ({
    chains: ids,
    events,
    methods,
  }));
}

function appOf(peer: unknown, verification?: Verification): App {
  const { icons, name, redirect, url } = parse(Metadata, peer);
  const native = scheme(redirect.native)?.split("://")[0];
  const title = clean(name.normalize("NFKC").split(/\s[|·–—-]\s/)[0] ?? "");
  const folded = title
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .replaceAll(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replaceAll(/[ЕеЄєΕεƎǝƐɛ]/gu, "e")
    .replaceAll(/[Х\u04B2\u04FC\u04FEΧ]/giu, "x")
    .replaceAll(/[АΑ]/giu, "a");
  const host = hostOf(url);
  const lookalike =
    /[\p{L}\p{N}]\.\p{L}{2}/u.test(title) ||
    /[!,.:]\s/.test(title) ||
    (/(?<!\p{L})e[^\p{L}\p{N}]*x[^\p{L}\p{N}]*a(?!mp)/iu.test(folded) &&
      !(verification?.level === "verified" && /(?:^|\.)exact\.ly$/.test(verification.host))) ||
    /(?![\u0020-\u024F\u1E00-\u1EFF\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{scx=Katakana}])\p{L}/u.test(
      title,
    ) ||
    (/[a-z]/i.test(title) && /[^\u0020-\u024F\u1E00-\u1EFF’]/u.test(title));
  return {
    name: (lookalike ? "" : title) || host || i18n.t("Unknown app"),
    host,
    icon: icons.find((icon) => icon.startsWith("https://")),
    redirect: native && !/^(?:exactly|https?|mailto|sms|tel)$/i.test(native) ? `${native}://` : undefined,
  };
}

function verify({ verified }: { verified: { isScam?: boolean; origin: string; validation: string } }): Verification {
  const host = hostOf(verified.origin);
  if (verified.isScam) return { level: "scam", host };
  if (verified.validation === "INVALID") return { level: "mismatch", host };
  if (verified.validation === "VALID") return { level: host ? "verified" : "mismatch", host };
  return internal(host) ? { level: "mismatch", host: "" } : { level: "unknown", host };
}

export function internal(host: string) {
  return host === domain || /(?:^|\.)exactly\.app(?::\d+)?$/i.test(host);
}

export function clean(text: string) {
  return text
    .replaceAll(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replaceAll(/[^\p{L}\p{M}\p{N}.,'’&+:_/!-]+/gu, " ")
    .trim()
    .slice(0, 60);
}

function hostOf(url: string) {
  try {
    const { host, protocol } = new URL(url);
    if (protocol === "https:" && /^(?:[a-z\d-]+\.)+[a-z][a-z\d-]*(?::\d+)?$/.test(host)) return host;
    if (/^localhost(?::\d+)?$/.test(host)) return host;
  } catch {} // eslint-disable-line no-empty -- untrusted url
  return "";
}

function check<const TSchema extends GenericSchema>(schema: TSchema, input: unknown) {
  const result = safeParse(schema, input);
  if (result.success) return result.output;
  throw new InvalidParamsRpcError(new Error(result.issues[0].message));
}

const Metadata = fallback(
  object({
    icons: fallback(array(string()), []),
    name: fallback(string(), ""),
    redirect: fallback(object({ native: optional(string()) }), {}),
    url: fallback(string(), ""),
  }),
  { icons: [], name: "", redirect: {}, url: "" },
);
const Quantity = pipe(
  HexSchema,
  transform((value) => (value === "0x" ? 0n : BigInt(value))),
);
const Transaction = object({
  data: optional(HexSchema),
  from: Address,
  input: optional(HexSchema),
  to: Address,
  value: optional(Quantity),
});
const Capabilities = optional(record(string(), looseObject({ optional: optional(boolean()) })));
const Bundle = object({
  calls: pipe(
    array(
      object({
        capabilities: Capabilities,
        data: optional(HexSchema),
        to: Address,
        value: optional(Quantity),
      }),
    ),
    minLength(1),
  ),
  capabilities: Capabilities,
  chainId: HexSchema,
  from: optional(Address),
  id: optional(pipe(string(), maxLength(8194))),
  version: string(),
});
const TypedData = pipe(
  object({
    domain: optional(record(string(), unknown()), {}),
    message: record(string(), unknown()),
    primaryType: pipe(string(), notValue("EIP712Domain")),
    types: record(string(), array(object({ name: string(), type: string() }))),
  }),
  transform((data) => {
    const types = new Map(Object.entries({ EIP712Domain: getTypesForEIP712Domain(data), ...data.types }));
    let size = 0;
    function covered(type: string, value: unknown, depth = 0): unknown {
      size += 1;
      if (size > 1000 || depth > 32) throw new Error("typed data too large");
      const item = /^(.*)\[\d*\]$/.exec(type)?.[1];
      if (item !== undefined && Array.isArray(value)) return value.map((entry) => covered(item, entry, depth + 1));
      const members = types.get(type);
      if (members && typeof value === "object" && value !== null) {
        const entries = new Map(Object.entries(value));
        return Object.fromEntries(
          members.map(({ name, type: inner }) => [name, covered(inner, entries.get(name), depth + 1)]),
        );
      }
      if (
        members ??
        item ??
        (type.startsWith("bytes")
          ? !isHex(value)
          : typeof value === "object" || (type === "string" && typeof value !== "string"))
      ) {
        throw new Error("bad typed data");
      }
      return value;
    }
    return {
      domain: covered("EIP712Domain", data.domain) as typeof data.domain,
      message: covered(data.primaryType, data.message) as typeof data.message,
      primaryType: data.primaryType,
      types: Object.fromEntries(types),
    };
  }),
);

const supported = new Set([
  "eth_accounts",
  "eth_chainId",
  "eth_requestAccounts",
  "eth_sendTransaction",
  "eth_signTypedData",
  "eth_signTypedData_v4",
  "personal_sign",
  "wallet_getCallsStatus",
  "wallet_getCapabilities",
  "wallet_sendCalls",
  "wallet_switchEthereumChain",
]);

export type App = { host: string; icon?: string; name: string; redirect?: string };
export type Verification = { host: string; level: "mismatch" | "scam" | "unknown" | "verified" };
export type Session = { app: App; chains: number[]; topic: string };
export type State = {
  asks?: Ask[];
  declined?: { count: number; topic: string };
  link?: { cold: boolean; uri: string };
  pairing?: { failed?: "expired" | "invalid" | "unreachable" | "used"; topic: string; uri: string };
};
type Scope = ReturnType<typeof scopes>;
type Common = { app: App; check: Verification; id: number; topic: string };
export type Proposal = Common & {
  chains: number[];
  missing: string[];
  params: { optional: Scope; required: Scope };
  type: "proposal";
};
type Request = Common & { chainId: number };
export type MessageRequest = Request & { message: Hex; type: "message" };
export type TypedRequest = Request & { data: InferOutput<typeof TypedData>; type: "typed" };
export type CallsRequest = Request & {
  calls: Call[];
  interrupted: boolean;
  reference?: string;
  type: "calls";
  version?: string;
};
export type Ask = CallsRequest | MessageRequest | Proposal | TypedRequest;
type Signer = Awaited<ReturnType<typeof SignClient.init>>;
type Outcome = { error: unknown } | { result: unknown };
type Sent = { bundle?: string; chainId: number; id?: string; request: number; topic: string; version?: string };
type Receipt = {
  blockHash: Hex;
  blockNumber: bigint | Hex;
  gasUsed: bigint | Hex;
  logs: { address: Hex; data: Hex; topics: Hex[] }[];
  status: string;
  transactionHash: Hex;
};

let client: Promise<Signer> | undefined;
let linked: undefined | { id?: number; topic: string };
let turns = 0;

queryClient.setQueryDefaults(["apps"], { gcTime: Infinity, staleTime: Infinity, queryFn: skipToken });

onlineManager.subscribe((online) => {
  const { pairing } = read();
  if (online && pairing?.failed === "unreachable") pair({ cold: false, uri: pairing.uri });
});
