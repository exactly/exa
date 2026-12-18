import { Hono } from "hono";
import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Chain,
  type Hash,
  type Hex,
} from "viem";

import {
  allowlists,
  chains as chainContracts,
  exaPreviewerAbi,
  marketUSDCAddress,
  marketWETHAddress,
  mockSwapperAbi,
  swapperAddress,
} from "@exactly/common/generated/chain";

const logoURI = `data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'/>")}`;
const tool = { key: "mock", name: "Mock", logoURI };
const gas = 300_000n;
const nonEVMAddress = "0x11f111f111f111F111f111f111F111f111f111F1";
const solana = {
  key: "sol",
  chainType: "SVM",
  name: "Solana",
  coin: "SOL",
  id: 1_151_111_081_099_710,
  mainnet: true,
  logoURI,
  nativeToken: {
    address: "11111111111111111111111111111111",
    chainId: 1_151_111_081_099_710,
    symbol: "SOL",
    decimals: 9,
    name: "SOL",
    coinKey: "SOL",
    priceUSD: "0",
    logoURI,
  },
};
const velodromeAbi = parseAbi([
  "function getPool(address tokenA, address tokenB, bool stable) view returns (address)",
  "function getReserves() view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast)",
]);

export default function lifi(chains: readonly Chain[]) {
  const clients = new Map(chains.map((chain) => [chain.id, createPublicClient({ chain, transport: http() })]));
  function client(id: number | string | undefined) {
    const found = clients.get(Number(id));
    if (!found) throw new Error(`unknown chain ${id}`);
    return found;
  }
  function preview(id: number) {
    const exaPreviewer = chainContracts.get(id)?.exaPreviewer;
    if (!exaPreviewer) throw new Error(`unknown network ${id}`);
    return client(id).readContract({ address: exaPreviewer, abi: exaPreviewerAbi, functionName: "markets" });
  }
  const receivers = new Map<Hash, { fromAddress: string; toAddress: string }>();
  let outage = false;
  async function tokens(id: number) {
    const source = client(id);
    const markets = await preview(id);
    const listed = markets.flatMap(({ asset, decimals, market, symbol, usdPrice }) => {
      const token = {
        address: asset,
        chainId: id,
        decimals,
        name: symbol,
        symbol,
        priceUSD: formatUnits(usdPrice, 18),
        logoURI,
      };
      return market === marketWETHAddress
        ? [token, { ...token, address: zeroAddress, name: "ETH", symbol: "ETH", coinKey: "ETH" }]
        : [token];
    });
    const usdc = markets.find(({ market }) => market === marketUSDCAddress);
    const others = (allowlists[String(id)] ?? [])
      .map((address) => getAddress(address))
      .filter((address) => markets.every(({ asset }) => asset !== address));
    if (!usdc || others.length === 0) return listed;
    const factory = await source.readContract({
      address: swapperAddress,
      abi: mockSwapperAbi,
      functionName: "VELODROME_FACTORY",
    });
    return [
      ...listed,
      ...(await Promise.all(
        others.map(async (address) => {
          const [symbol, decimals, pool] = await Promise.all([
            source.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
            source.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
            source.readContract({
              address: factory,
              abi: velodromeAbi,
              functionName: "getPool",
              args: [address, usdc.asset, false],
            }),
          ]);
          const [reserve0, reserve1] = await source.readContract({
            address: pool,
            abi: velodromeAbi,
            functionName: "getReserves",
          });
          const [reserve, usdcReserve] =
            BigInt(address) < BigInt(usdc.asset) ? [reserve0, reserve1] : [reserve1, reserve0];
          return {
            address,
            chainId: id,
            decimals,
            name: symbol,
            symbol,
            priceUSD: formatUnits(
              (usdcReserve * usdc.usdPrice * 10n ** BigInt(decimals)) / (reserve * 10n ** BigInt(usdc.decimals)),
              18,
            ),
            logoURI,
          };
        }),
      )),
    ];
  }
  function solanaTokens(home: Awaited<ReturnType<typeof tokens>>) {
    const usdc = home.find(({ symbol }) => symbol === "USDC");
    return usdc ? [{ ...usdc, address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", chainId: solana.id }] : []; // cspell:ignore EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  }
  async function listTokens(id: number) {
    if (id !== solana.id) return tokens(id);
    const [home] = chains;
    return home ? solanaTokens(await tokens(home.id)) : [];
  }
  return new Hono()
    .get("/v1/chains", async (c) =>
      c.json({
        chains: [
          ...(await Promise.all(
            chains.map(async ({ id, name, rpcUrls }) => ({
              key: `local${id}`,
              chainType: "EVM",
              name,
              coin: "ETH",
              id,
              mainnet: true,
              logoURI,
              multicallAddress: "0xcA11bde05977b3631167028862bE2a173976CA11",
              diamondAddress: swapperAddress,
              nativeToken: {
                address: zeroAddress,
                chainId: id,
                symbol: "ETH",
                decimals: 18,
                name: "ETH",
                coinKey: "ETH",
                priceUSD: formatUnits(
                  await preview(id).then((markets) => {
                    const weth = markets.find(({ market }) => market === marketWETHAddress);
                    if (!weth) throw new Error(`missing weth on ${id}`);
                    return weth.usdPrice;
                  }),
                  18,
                ),
                logoURI,
              },
              metamask: {
                chainId: toHex(id),
                blockExplorerUrls: [],
                chainName: name,
                nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
                rpcUrls: rpcUrls.default.http,
              },
            })),
          )),
          solana,
        ],
      }),
    )
    .get("/v1/tokens", async (c) => {
      const lists = await Promise.all(chains.map(async ({ id }) => [id, await tokens(id)] as const));
      const home = lists[0]?.[1] ?? [];
      return c.json({ tokens: Object.fromEntries([...lists, [solana.id, solanaTokens(home)]]) });
    })
    .post("/outage", async (c) => {
      outage = (await c.req.text()) === "on";
      return c.json({ code: "ok" });
    })
    .get("/v1/token", async (c) => {
      if (outage) return c.json({ code: 1000, message: "outage" }, 503);
      const token = await listTokens(Number(c.req.query("chain"))).then((list) =>
        list.find(({ address }) => address.toLowerCase() === c.req.query("token")?.toLowerCase()),
      );
      return token ? c.json(token) : c.json({ code: 1003, message: "token not found" }, 404);
    })
    .get("/v1/tools", (c) =>
      c.json({
        bridges: [
          {
            ...tool,
            supportedChains: chains.flatMap(({ id: fromChainId }) =>
              [...chains.filter(({ id }) => id !== fromChainId), solana].map(({ id: toChainId }) => ({
                fromChainId,
                toChainId,
              })),
            ),
          },
        ],
        exchanges: [{ ...tool, supportedChains: chains.map(({ id }) => id) }],
      }),
    )
    .get("/v1/quote/:direction?", async (c) => {
      const query = c.req.query();
      const fromChain = Number(query.fromChain);
      const toChain = Number(query.toChain);
      const fromToken = getAddress(query.fromToken ?? "");
      const toToken = toChain === solana.id ? (query.toToken ?? "") : getAddress(query.toToken ?? "");
      const fromAddress = getAddress(query.fromAddress ?? "");
      const receiver = query.toAddress ?? fromAddress;
      const toAddress = toChain === solana.id ? nonEVMAddress : getAddress(receiver);
      const exact = c.req.param("direction") === "toAmount" ? "out" : "in";
      const source = client(fromChain);
      const [fromTokens, toTokens, price] = await Promise.all([
        tokens(fromChain),
        listTokens(toChain),
        source.getGasPrice(),
      ]);
      const from = fromTokens.find(({ address }) => address === fromToken);
      const to = toTokens.find(({ address }) => address === toToken);
      const eth = fromTokens.find(({ address }) => address === zeroAddress);
      let fromAmount: bigint;
      let toAmount: bigint;
      let data: Hex;
      if (fromChain === toChain && isAddress(toToken)) {
        if (exact === "in") {
          fromAmount = BigInt(query.fromAmount ?? "0");
          toAmount = await source.readContract({
            address: swapperAddress,
            abi: mockSwapperAbi,
            functionName: "getAmountOut",
            args: [fromToken, fromAmount, toToken],
          });
          data = encodeFunctionData({
            abi: mockSwapperAbi,
            functionName: "swapExactAmountIn",
            args: [fromToken, fromAmount, toToken, toAmount, toAddress],
          });
        } else {
          toAmount = BigInt(query.toAmount ?? "0");
          fromAmount = await source.readContract({
            address: swapperAddress,
            abi: mockSwapperAbi,
            functionName: "getAmountIn",
            args: [fromToken, toAmount, toToken],
          });
          data = encodeFunctionData({
            abi: mockSwapperAbi,
            functionName: "swapExactAmountOut",
            args: [fromToken, fromAmount, toToken, toAmount, toAddress],
          });
        }
      } else {
        const bridged =
          from && from.address !== zeroAddress && from.symbol === to?.symbol
            ? from
            : fromTokens.find(({ symbol }) =>
                toChain === solana.id
                  ? symbol === to?.symbol
                  : (to?.symbol === "USDC" && symbol === "USDC.e") || (to?.symbol === "USDC.e" && symbol === "USDC"),
              );
        if (!from || !bridged) {
          return c.json({ code: 1002, message: "No available quotes for the requested transfer", errors: {} }, 404);
        }
        if (bridged.address === fromToken) {
          fromAmount = BigInt((exact === "in" ? query.fromAmount : query.toAmount) ?? "0");
          toAmount = fromAmount;
        } else if (exact === "in") {
          fromAmount = BigInt(query.fromAmount ?? "0");
          toAmount = await source.readContract({
            address: swapperAddress,
            abi: mockSwapperAbi,
            functionName: "getAmountOut",
            args: [fromToken, fromAmount, bridged.address],
          });
        } else {
          toAmount = BigInt(query.toAmount ?? "0");
          fromAmount = await source.readContract({
            address: swapperAddress,
            abi: mockSwapperAbi,
            functionName: "getAmountIn",
            args: [fromToken, toAmount, bridged.address],
          });
        }
        const bridgeData = {
          transactionId: keccak256(toHex(`${fromChain}:${fromAddress}:${Date.now()}:${Math.random()}`)),
          bridge: "mock",
          integrator: query.integrator ?? "",
          referrer: isAddress(toToken) ? toToken : zeroAddress,
          sendingAssetId: bridged.address,
          receiver: toAddress,
          minAmount: toAmount,
          destinationChainId: BigInt(toChain),
          hasSourceSwaps: bridged.address !== fromToken,
          hasDestinationCall: false,
        };
        if (toChain === solana.id) receivers.set(bridgeData.transactionId, { fromAddress, toAddress: receiver });
        data =
          bridged.address === fromToken
            ? encodeFunctionData({ abi: mockSwapperAbi, functionName: "startBridgeTokensViaMock", args: [bridgeData] })
            : encodeFunctionData({
                abi: mockSwapperAbi,
                functionName: "swapAndStartBridgeTokensViaMock",
                args: [bridgeData, fromToken, fromAmount],
              });
      }
      const action = {
        fromChainId: fromChain,
        toChainId: toChain,
        fromToken: from,
        toToken: to,
        fromAmount: String(fromAmount),
        fromAddress,
        toAddress,
        slippage: Number(query.slippage ?? 0),
      };
      const estimate = {
        tool: tool.key,
        fromAmount: String(fromAmount),
        fromAmountUSD: from && (Number(formatUnits(fromAmount, from.decimals)) * Number(from.priceUSD)).toFixed(2),
        toAmount: String(toAmount),
        toAmountUSD: to && (Number(formatUnits(toAmount, to.decimals)) * Number(to.priceUSD)).toFixed(2),
        toAmountMin: String(toAmount),
        approvalAddress: swapperAddress,
        executionDuration: fromChain === toChain ? 1 : query.order === "FASTEST" ? 60 : 1200,
        feeCosts: [],
        gasCosts: [
          {
            type: "SEND",
            price: String(price),
            estimate: String(gas),
            limit: String((gas * 125n) / 100n),
            amount: String(gas * price),
            amountUSD: (Number(formatUnits(gas * price, 18)) * Number(eth?.priceUSD)).toFixed(4),
            token: eth,
          },
        ],
      };
      return c.json({
        type: "lifi",
        id: crypto.randomUUID(),
        tool: tool.key,
        toolDetails: tool,
        action,
        estimate,
        includedSteps: [
          {
            id: crypto.randomUUID(),
            type: fromChain === toChain ? "swap" : "cross",
            tool: tool.key,
            toolDetails: tool,
            action,
            estimate,
          },
        ],
        transactionRequest: { from: fromAddress, to: swapperAddress, chainId: fromChain, data, value: "0x0" },
      });
    })
    .get("/v1/status", async (c) => {
      const txHash = c.req.query("txHash") as Hash;
      const ids = c.req.query("fromChain") ? [Number(c.req.query("fromChain"))] : chains.map(({ id }) => id);
      for (const id of ids) {
        const receipt = await client(id)
          .getTransactionReceipt({ hash: txHash })
          .catch(() => undefined);
        if (!receipt) continue;
        const [started] = parseEventLogs({ abi: mockSwapperAbi, eventName: "LiFiTransferStarted", logs: receipt.logs });
        const sending = { txHash, chainId: id };
        if (!started) {
          const [swapped] = parseEventLogs({
            abi: mockSwapperAbi,
            eventName: "LiFiGenericSwapCompleted",
            logs: receipt.logs,
          });
          return c.json(
            swapped ? { status: "DONE", tool: tool.key, sending, receiving: sending } : { status: "NOT_FOUND" },
          );
        }
        const { transactionId, destinationChainId } = started.args.bridgeData;
        if (Number(destinationChainId) === solana.id) {
          return c.json({
            transactionId,
            status: "DONE",
            tool: tool.key,
            sending,
            receiving: { chainId: solana.id },
            ...receivers.get(transactionId),
          });
        }
        const [completed] = await client(Number(destinationChainId)).getContractEvents({
          address: swapperAddress,
          abi: mockSwapperAbi,
          eventName: "LiFiTransferCompleted",
          args: { transactionId },
          fromBlock: 0n,
        });
        return c.json({
          transactionId,
          status: completed ? "DONE" : "PENDING",
          tool: tool.key,
          sending,
          ...(completed && { receiving: { txHash: completed.transactionHash, chainId: Number(destinationChainId) } }),
        });
      }
      return c.json({ status: "NOT_FOUND" });
    });
}
