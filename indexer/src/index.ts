import { and, eq } from "ponder";
import { ponder, type Context, type Event } from "ponder:registry";
import {
  accounts,
  borrows,
  bridgeCompletions,
  bridges,
  collectors,
  delays,
  deposits,
  exaPlugins,
  legacyProposals,
  liquidations,
  markets,
  owners,
  plugins,
  proposalManagers,
  proposals,
  repays,
  swaps,
  tokens,
  withdraws,
} from "ponder:schema";
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  decodeFunctionData,
  erc20Abi,
  erc20Abi_bytes32,
  ExecutionRevertedError,
  getAbiItem,
  hexToString,
  HttpRequestError,
  isAddressEqual,
  numberToHex,
  parseAbi,
  parseEventLogs,
  RpcError,
  RpcRequestError,
  TimeoutError,
  toEventSelector,
  toFunctionSelector,
  TransactionRejectedRpcError,
  WebSocketRequestError,
  zeroAddress,
  type Hex,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import deriveAddress from "@exactly/common/deriveAddress";
import {
  alchemyChains,
  auditorAbi,
  chains,
  exaPluginAbi,
  marketAbi,
  proposalManagerAbi,
} from "@exactly/common/generated/chain";

const executeProposalAbi = [getAbiItem({ abi: exaPluginAbi, name: "executeProposal" })] as const;
const executeProposal = toFunctionSelector(executeProposalAbi[0]);
const executeProposals = toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "executeProposals" }));
const proposalNonceSet = toEventSelector(getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }));
const collectCollateral = toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "collectCollateral" }));
const legacyWithdraw = toFunctionSelector("withdraw()");
const integrator = "exa_app";
const nonEVMAddress = "0x11f111f111f111F111f111F111F111f111f111F1";
const nonEVMAbi = parseAbi([
  "event BridgeToNonEVMChain(bytes32 indexed transactionId, uint256 indexed destinationChainId, bytes receiver)",
  "event BridgeToNonEVMChainBytes32(bytes32 indexed transactionId, uint256 indexed destinationChainId, bytes32 receiver)",
]);
const native = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

ponder.on("ExaAccountFactory:ExaAccountInitialized", async ({ event, context }) => {
  await context.db.insert(accounts).values({
    chainId: context.chain.id,
    address: event.args.account,
    factory: event.log.address,
    block: event.block.number,
    timestamp: event.block.timestamp,
  });
});

ponder.on(
  "WebauthnOwnerPlugin:OwnerUpdated(address indexed account, (uint256 x, uint256 y)[] addedOwners, (uint256 x, uint256 y)[] removedOwners)",
  async ({ event, context }) => {
    const { account, addedOwners, removedOwners } = event.args;
    const chainId = context.chain.id;
    for (const owner of removedOwners) await context.db.delete(owners, { chainId, account, ...publicKey(owner) });
    if (addedOwners.length > 0) {
      await context.db
        .insert(owners)
        .values(
          addedOwners.map((owner) => ({
            chainId,
            account,
            ...publicKey(owner),
            block: event.block.number,
            timestamp: event.block.timestamp,
          })),
        )
        .onConflictDoNothing();
    }
    const [owner] = addedOwners;
    const key = { chainId, address: account };
    if (!owner || (await context.db.find(accounts, key))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
    const { x, y } = publicKey(owner);
    const factory = chains
      .get(key.chainId)
      ?.factories.legacy.find((address) => isAddressEqual(deriveAddress(address, { x, y }), key.address));
    if (!factory) return;
    await context.db
      .insert(accounts)
      .values({ ...key, factory, block: event.block.number, timestamp: event.block.timestamp });
  },
);

ponder.on("ExaAccount:PluginInstalled", async ({ event, context }) => {
  const chainId = context.chain.id;
  const key = { chainId, address: event.log.address };
  const account = await context.db.find(accounts, key); // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  if (account?.block === event.block.number && !account.owner) {
    await context.db.update(accounts, key).set({ owner: event.args.plugin });
    return;
  }
  if (account?.block === event.block.number && !account.plugin) {
    await context.db.update(accounts, key).set({ plugin: event.args.plugin });
    await context.db.insert(exaPlugins).values({ chainId, address: event.args.plugin }).onConflictDoNothing();
  }
  const position = { block: event.block.number, timestamp: event.block.timestamp, logIndex: event.log.logIndex };
  await context.db
    .insert(plugins)
    .values({ chainId, account: event.log.address, address: event.args.plugin, ...position })
    .onConflictDoUpdate({ ...position, uninstalled: null });
});

ponder.on("ExaAccount:PluginUninstalled", async ({ event, context }) => {
  const key = { chainId: context.chain.id, account: event.log.address, address: event.args.plugin };
  if (!(await context.db.find(plugins, key))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.update(plugins, key).set({ uninstalled: event.block.number });
});

ponder.on("ExaPlugin:PluginAllowed", async ({ event, context }) => {
  const chainId = context.chain.id;
  if (!event.args.allowed || !(await context.db.find(exaPlugins, { chainId, address: event.log.address }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(exaPlugins).values({ chainId, address: event.args.plugin }).onConflictDoNothing();
});

ponder.on("ExaPlugin:ProposalManagerSet", async ({ event, context }) => {
  await context.db
    .insert(proposalManagers)
    .values({ chainId: context.chain.id, plugin: event.log.address, address: event.args.proposalManager })
    .onConflictDoUpdate({ address: event.args.proposalManager });
});

ponder.on("ExaPlugin:CollectorSet", async ({ event, context }) => {
  await context.db.insert(collectors).values({
    chainId: context.chain.id,
    plugin: event.log.address,
    address: event.args.collector,
    block: event.block.number,
    logIndex: event.log.logIndex,
  });
});

ponder.on("ProposalManager:DelaySet", async ({ event, context }) => {
  await context.db
    .insert(delays)
    .values({ chainId: context.chain.id, proposalManager: event.log.address, delay: event.args.delay })
    .onConflictDoUpdate({ delay: event.args.delay });
});

ponder.on("Auditor:MarketListed", async ({ event, context }) => {
  const [asset, symbol] = await Promise.all([
    context.client.readContract({ address: event.args.market, abi: marketAbi, functionName: "asset" }),
    context.client.readContract({ address: event.args.market, abi: marketAbi, functionName: "symbol" }),
  ]);
  const metadata = { asset, symbol: symbol.slice(3), decimals: event.args.decimals };
  await context.db
    .insert(markets)
    .values({ chainId: context.chain.id, address: event.args.market, ...metadata })
    .onConflictDoUpdate(metadata);
});

ponder.on("Auditor:PriceFeedSet", async ({ event, context }) => {
  const key = { chainId: context.chain.id, address: event.args.market };
  if (!(await context.db.find(markets, key))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.update(markets, key).set({ priceFeed: event.args.priceFeed });
});

ponder.on("Market:Deposit", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.owner }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(deposits).values({
    ...log(event, context),
    account: event.args.owner,
    caller: event.args.caller,
    market: event.log.address,
    assets: event.args.assets,
    usdPrice: await usdPrice(context, event.log.address),
  });
});

ponder.on("Market:Withdraw", async ({ event, context }) => {
  const chainId = context.chain.id;
  if (!(await context.db.find(accounts, { chainId, address: event.args.owner }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  const manager = await context.db.find(proposalManagers, { chainId, plugin: event.args.receiver }); // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  const nonce =
    manager || (await context.db.find(plugins, { chainId, account: event.args.owner, address: event.args.receiver })) // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
      ? await scope(event, context, manager?.address)
      : frame(event.args.owner, event.transaction.to, event.transaction.input);
  await context.db.insert(withdraws).values({
    ...log(event, context),
    account: event.args.owner,
    caller: event.args.caller,
    receiver: event.args.receiver,
    market: event.log.address,
    assets: event.args.assets,
    usdPrice: await usdPrice(context, event.log.address),
    proposalManager: nonce === null ? event.args.receiver : manager && nonce !== undefined ? manager.address : null,
    nonce: manager ? (nonce ?? null) : null,
  });
});

ponder.on("Market:BorrowAtMaturity", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.borrower }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(borrows).values({
    ...log(event, context),
    account: event.args.borrower,
    caller: event.args.caller,
    receiver: event.args.receiver,
    market: event.log.address,
    maturity: event.args.maturity,
    assets: event.args.assets,
    usdPrice: await usdPrice(context, event.log.address),
    fee: event.args.fee,
  });
});

ponder.on("Market:RepayAtMaturity", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.borrower }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(repays).values({
    ...log(event, context),
    account: event.args.borrower,
    caller: event.args.caller,
    market: event.log.address,
    maturity: event.args.maturity,
    assets: event.args.assets,
    usdPrice: await usdPrice(context, event.log.address),
    positionAssets: event.args.positionAssets,
  });
});

ponder.on("ProposalManager:Proposed", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.account }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(proposals).values({
    ...log(event, context),
    account: event.args.account,
    proposalManager: event.log.address,
    nonce: event.args.nonce,
    market: event.args.market,
    proposalType: event.args.proposalType,
    amount: event.args.amount,
    data: event.args.data,
    unlock: event.args.unlock,
  });
});

ponder.on("Market:Liquidate", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.borrower }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(liquidations).values({
    ...log(event, context),
    account: event.args.borrower,
    liquidator: event.args.receiver,
    market: event.log.address,
    assets: event.args.assets,
    lendersAssets: event.args.lendersAssets,
    seizeMarket: event.args.seizeMarket,
    seizedAssets: event.args.seizedAssets,
    usdPrice: await usdPrice(context, event.log.address),
    seizeUsdPrice: await usdPrice(context, event.args.seizeMarket),
  });
});

ponder.on("Swapper:LiFiGenericSwapCompleted", async ({ event, context }) => {
  if (event.args.integrator !== integrator) return;
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.receiver }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  const initiator = await context.client
    .getTransactionReceipt({ hash: event.transaction.hash })
    .then(({ logs }) => operator(logs, event.log.logIndex)?.args.sender ?? event.transaction.to);
  if (!initiator || !isAddressEqual(initiator, event.args.receiver)) return;
  const [fromUsdPrice, toUsdPrice] = await Promise.all([
    assetPrice(context, event.args.fromAssetId),
    assetPrice(context, event.args.toAssetId),
    token(context, event.args.fromAssetId),
    token(context, event.args.toAssetId),
  ]);
  await context.db.insert(swaps).values({
    ...log(event, context),
    account: event.args.receiver,
    transactionId: event.args.transactionId,
    fromAsset: event.args.fromAssetId,
    toAsset: event.args.toAssetId,
    fromAmount: event.args.fromAmount,
    toAmount: event.args.toAmount,
    fromUsdPrice,
    toUsdPrice,
  });
});

ponder.on("Swapper:LiFiTransferCompleted", async ({ event, context }) => {
  const { transactionId, receivingAssetId, receiver, amount } = event.args;
  await context.db
    .insert(bridgeCompletions)
    .values({ ...log(event, context), transactionId, asset: receivingAssetId, receiver, amount });
});

ponder.on("Swapper:LiFiTransferRecovered", async ({ event, context }) => {
  const { transactionId, receivingAssetId, receiver, amount } = event.args;
  await context.db
    .insert(bridgeCompletions)
    .values({ ...log(event, context), transactionId, asset: receivingAssetId, receiver, amount });
});

ponder.on("Swapper:LiFiTransferStarted", async ({ event, context }) => {
  const { bridgeData } = event.args;
  if (bridgeData.integrator !== integrator) return;
  const [account, usd, , nonEVMReceiver] = await Promise.all([
    sender(context, event.transaction, event.log, bridgeData.sendingAssetId),
    assetPrice(context, bridgeData.sendingAssetId),
    token(context, bridgeData.sendingAssetId),
    isAddressEqual(bridgeData.receiver, nonEVMAddress)
      ? context.client.getTransactionReceipt({ hash: event.transaction.hash }).then(
          ({ logs }) =>
            parseEventLogs({
              abi: nonEVMAbi,
              logs: logs.filter(({ address }) => isAddressEqual(address, event.log.address)),
              args: { transactionId: bridgeData.transactionId },
            }).at(-1)?.args.receiver ?? null,
        )
      : null,
  ]);
  await context.db.insert(bridges).values({
    ...log(event, context),
    account,
    transactionId: bridgeData.transactionId,
    bridge: bridgeData.bridge,
    asset: bridgeData.sendingAssetId,
    amount: bridgeData.minAmount,
    receiver: bridgeData.receiver,
    nonEVMReceiver,
    destinationChainId: bridgeData.destinationChainId,
    usdPrice: usd,
  });
});

async function sender(
  context: Context,
  { hash, to }: { hash: Hex; to: Hex | null },
  { address, logIndex }: { address: Hex; logIndex: number },
  asset: Hex,
) {
  if (!chains.has(context.chain.id)) return null;
  const { logs } = await context.client.getTransactionReceipt({ hash });
  const operations = parseEventLogs({
    abi: entryPoint06Abi,
    eventName: "UserOperationEvent",
    logs: logs.filter((entry) => isAddressEqual(entry.address, entryPoint06Address)),
  });
  const operation = operator(logs, logIndex);
  const floor = Math.max(
    -1,
    ...operations.map((userOperation) => userOperation.logIndex).filter((index) => index < logIndex),
  );
  const [listed] = await context.db.sql
    .select({ asset: markets.asset })
    .from(markets)
    .where(and(eq(markets.chainId, context.chain.id), eq(markets.asset, asset.toLowerCase() as Hex)))
    .limit(1);
  const candidates = [
    ...(operation ? [operation.args.sender] : []),
    ...(to ? [to] : []),
    ...(listed
      ? parseEventLogs({
          abi: erc20Abi,
          eventName: "Transfer",
          logs: logs.filter((entry) => isAddressEqual(entry.address, asset)),
          args: { to: address },
        })
          .filter((transfer) => transfer.logIndex > floor && transfer.logIndex < logIndex)
          .map(({ args }) => args.from)
      : []),
  ];
  for (const candidate of candidates) {
    if (await context.db.find(accounts, { chainId: context.chain.id, address: candidate })) return candidate; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  }
  return null;
}

function operator(logs: Parameters<typeof parseEventLogs>[0]["logs"], logIndex: number) {
  const entries = logs.filter((entry) => isAddressEqual(entry.address, entryPoint06Address));
  const operations = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: entries });
  const executions = parseEventLogs({ abi: entryPoint06Abi, eventName: "BeforeExecution", logs: entries });
  return operations.find(
    (userOperation) =>
      userOperation.logIndex > logIndex &&
      executions.some((execution) => execution.logIndex < logIndex) &&
      executions.every((execution) => execution.logIndex < logIndex || execution.logIndex > userOperation.logIndex),
  );
}

async function usdPrice(context: Context, market: Hex) {
  const found = await context.db.find(markets, { chainId: context.chain.id, address: market }); // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  const auditor = chains.get(context.chain.id)?.auditor;
  if (!found?.priceFeed || !auditor) return null;
  return context.client
    .readContract({ address: auditor, abi: auditorAbi, functionName: "assetPrice", args: [found.priceFeed] })
    .catch(fallback(() => null));
}

function fallback<T>(value: () => T) {
  return (error: unknown) => {
    if (
      error instanceof BaseError &&
      !error.walk(
        (cause) =>
          cause instanceof HttpRequestError ||
          cause instanceof TimeoutError ||
          cause instanceof WebSocketRequestError ||
          ((cause instanceof RpcRequestError || cause instanceof RpcError) &&
            [-1, 429, -32_603, -32_005, -32_007].includes(cause.code as number)),
      ) &&
      (error.walk(
        (cause) =>
          cause instanceof ContractFunctionRevertedError ||
          cause instanceof ContractFunctionZeroDataError ||
          cause instanceof ExecutionRevertedError ||
          cause instanceof TransactionRejectedRpcError,
      ) ??
        !error.walk((cause) => cause instanceof RpcRequestError || cause instanceof RpcError))
    ) {
      return value();
    }
    throw error;
  };
}

async function assetPrice(context: Context, asset: Hex) {
  const [market] = await context.db.sql
    .select({ address: markets.address })
    .from(markets)
    .where(
      and(
        eq(markets.chainId, context.chain.id),
        asset === zeroAddress || asset.toLowerCase() === native
          ? eq(markets.symbol, "WETH")
          : eq(markets.asset, asset.toLowerCase() as Hex),
      ),
    )
    .limit(1);
  return market ? usdPrice(context, market.address) : null;
}

async function token(context: Context, address: Hex) {
  const key = { chainId: context.chain.id, address };
  if (await context.db.find(tokens, key)) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  if (address === zeroAddress || address.toLowerCase() === native) {
    const network = chains.get(context.chain.id) ?? alchemyChains.get(context.chain.id);
    if (!network?.nativeCurrency) throw new Error(`unknown chain ${context.chain.id}`);
    const { symbol, decimals } = network.nativeCurrency;
    await context.db
      .insert(tokens)
      .values({ ...key, symbol, decimals })
      .onConflictDoNothing();
    return;
  }
  const [symbol, decimals] = await Promise.all([
    context.client
      .readContract({ address, abi: erc20Abi, functionName: "symbol" })
      .catch(
        fallback(() =>
          context.client
            .readContract({ address, abi: erc20Abi_bytes32, functionName: "symbol" })
            .then((value) => hexToString(value, { size: 32 })),
        ),
      )
      .catch(fallback(() => address))
      .then((value) => value.replaceAll("\0", "") || address),
    context.client
      .readContract({ address, abi: erc20Abi, functionName: "decimals" })
      .catch(fallback(() => 18))
      .then((value) => (value <= 255 ? value : 18)),
  ]);
  await context.db
    .insert(tokens)
    .values({ ...key, symbol, decimals })
    .onConflictDoNothing();
}

ponder.on("LegacyPlugin:Proposed", async ({ event, context }) => {
  if (!(await context.db.find(accounts, { chainId: context.chain.id, address: event.args.account }))) return; // eslint-disable-line unicorn/no-array-method-this-argument -- ponder store
  await context.db.insert(legacyProposals).values({
    ...log(event, context),
    account: event.args.account,
    plugin: event.log.address,
    market: event.args.market,
    receiver: event.args.receiver,
    amount: event.args.amount,
    unlock: event.args.unlock,
  });
});

function log(
  {
    id,
    block,
    transaction,
    log: { logIndex },
  }: {
    block: { number: bigint; timestamp: bigint };
    id: string;
    log: { logIndex: number };
    transaction: { hash: Hex; transactionIndex: number };
  },
  { chain }: { chain: { id: number } },
) {
  return {
    id,
    chainId: chain.id,
    hash: transaction.hash,
    block: block.number,
    timestamp: block.timestamp,
    transactionIndex: transaction.transactionIndex,
    logIndex,
  };
}

async function scope(
  {
    args: { owner },
    log: { address, data, logIndex, topics },
    transaction: { hash, input, to },
  }: Event<"Market:Withdraw">,
  { client }: Context<"Market:Withdraw">,
  manager?: Hex,
) {
  const direct = frame(owner, to, input);
  if (direct !== undefined || (to && isAddressEqual(to, owner) && input.startsWith(collectCollateral))) return direct;
  const target = fingerprint({ address, data, topics });
  const [{ logs }, trace] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.request<{ Parameters: [Hex, object]; ReturnType: CallFrame }>({
      method: "debug_traceTransaction",
      params: [hash, { tracer: "callTracer", tracerConfig: { withLog: true } }],
    }),
  ]);
  const scopes = walk(owner, manager, target, trace);
  const index = logs.filter((current) => current.logIndex < logIndex && fingerprint(current) === target).length;
  if (index >= scopes.length) report("withdraw trace mismatch", { hash, logIndex, calls: scopes.length });
  return scopes[index];
}

function walk(account: Hex, manager: Hex | undefined, target: string, trace: CallFrame) {
  const scopes: (bigint | null | undefined)[] = [];
  let executed: bigint | undefined;
  visit(trace);
  return scopes;

  function visit({ to, input, error, logs = [], calls = [] }: CallFrame, context?: bigint | null, batched = false) {
    if (error) return;
    const current = frame(account, to, input, context);
    const batch = batched || (!!to && isAddressEqual(to, account) && input.startsWith(executeProposals));
    for (const event of logs) {
      if (batch && manager && isAddressEqual(event.address, manager) && event.topics[0] === proposalNonceSet) {
        const { args } = decodeEventLog({
          abi: proposalManagerAbi,
          eventName: "ProposalNonceSet",
          data: event.data,
          topics: event.topics as [Hex, ...Hex[]],
        });
        if (args.executed && isAddressEqual(args.account, account)) executed = args.nonce - 1n;
      }
      if (fingerprint(event) === target) scopes.push(batch && current === undefined ? executed : current);
    }
    for (const call of calls) visit(call, current, batch);
  }
}

function frame(account: Hex, to: Hex | null | undefined, input: Hex, context?: bigint | null) {
  if (!to || !isAddressEqual(to, account)) return context;
  if (input.startsWith(legacyWithdraw)) return null;
  if (!input.startsWith(executeProposal)) return context;
  try {
    return decodeFunctionData({ abi: executeProposalAbi, data: input }).args[0];
  } catch {
    return context;
  }
}

function report(message: string, fields: Record<string, number | string>) {
  console.error(JSON.stringify({ level: 50, time: Date.now(), msg: message, ...fields })); // eslint-disable-line no-console
}

function fingerprint({ address, data, topics }: { address: Hex; data: Hex; topics: readonly (Hex | null)[] }) {
  return `${address}:${topics.join(",")}:${data}`.toLowerCase();
}

type CallFrame = {
  calls?: CallFrame[];
  error?: string;
  input: Hex;
  logs?: { address: Hex; data: Hex; topics: Hex[] }[];
  to?: Hex;
};

function publicKey({ x, y }: { x: bigint; y: bigint }) {
  return { x: numberToHex(x, { size: 32 }), y: numberToHex(y, { size: 32 }) };
}
