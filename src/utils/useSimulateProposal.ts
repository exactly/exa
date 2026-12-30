import { keepPreviousData } from "@tanstack/react-query";
import {
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  ethAddress,
  multicall3Abi,
  parseAbi,
  slice,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { ChainNotConfiguredError, useReadContract, useReadContracts } from "wagmi";

import chain, {
  alchemyChains,
  appPreviewerDeployedCode,
  proposalManagerAddress,
} from "@exactly/common/generated/chain";
import {
  appPreviewerAbi,
  auditorAbi,
  exaPluginAbi,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/hooks";
import ProposalType, {
  crossRepayAtMaturityParameters,
  outdatedCrossRepayAtMaturityParameters,
} from "@exactly/common/ProposalType";

import executeBatch from "./executeBatch";
import { collectDebit, enterMarket, exaPlugin } from "./useExaPlugin";
import { isWaiting, useUpgradeCalls, withdrawal } from "./useUpgrade";
import useSimulateBlocks from "./wagmi/useSimulateBlocks";

export default function useSimulateProposal({
  account,
  amount,
  chainId,
  enabled = true,
  fresh,
  market,
  poll = false,
  ...proposal
}: {
  account: Address | undefined;
  amount: bigint | undefined;
  chainId: number;
  enabled?: boolean;
  fresh?: () => boolean;
  market: Address | undefined;
  poll?: boolean;
} & (
  | {
      assetOut: Address | undefined;
      minAmountOut: bigint | undefined;
      proposalType: typeof ProposalType.Swap;
      route: Hex | undefined;
    }
  | { assets: bigint | undefined; proposalType: typeof ProposalType.Redeem; receiver: Address | undefined }
  | {
      borrowMaturity: bigint | undefined;
      maxRepayAssets: bigint | undefined;
      percentage: bigint | undefined;
      proposalType: typeof ProposalType.RollDebt;
      repayMaturity: bigint | undefined;
    }
  | {
      marketOut: Address | undefined;
      maturity: bigint | undefined;
      maxRepay: bigint | undefined;
      positionAssets: bigint | undefined;
      proposalType: typeof ProposalType.CrossRepayAtMaturity;
      route: Hex | undefined;
    }
  | {
      maturity: bigint | undefined;
      maxAssets: bigint | undefined;
      proposalType: typeof ProposalType.BorrowAtMaturity;
      receiver: Address | undefined;
    }
  | {
      maturity: bigint | undefined;
      positionAssets: bigint | undefined;
      proposalType: typeof ProposalType.RepayAtMaturity;
    }
  | { proposalType: typeof ProposalType.Withdraw; receiver: Address | undefined }
)) {
  const proposalPreview = useProposalPreview({ account, chainId, enabled, poll, fresh: true });
  const { preview, delay, timestamp, blockNumber, plugin } = proposalPreview;
  const nonce = preview?.queueNonce;
  const executed = preview?.nonce;
  const proposalData =
    proposal.proposalType === ProposalType.BorrowAtMaturity
      ? encodeBorrowAtMaturity(proposal)
      : proposal.proposalType === ProposalType.CrossRepayAtMaturity
        ? encodeCrossRepayAtMaturity(proposal)
        : proposal.proposalType === ProposalType.RepayAtMaturity
          ? encodeRepayAtMaturity(proposal)
          : proposal.proposalType === ProposalType.RollDebt
            ? encodeRollDebt(proposal)
            : proposal.proposalType === ProposalType.Swap
              ? encodeSwap(proposal)
              : encodeAddress(proposal.receiver);
  const request = proposeRequest(account, market, amount, proposal.proposalType, proposalData);
  const calldata = request && encodeFunctionData(request);
  const { upgrade, outdated: stale, isLoading: isUpgradeLoading } = useUpgradeCalls(account, chainId, plugin);
  const upgradable = upgrade.length > 0;
  const managed = preview?.proposalManager === proposalManagerAddress;
  const manager = useReadContracts({
    contracts: [
      {
        address: proposalManagerAddress,
        abi: proposalManagerAbi,
        chainId,
        functionName: "queueNonces",
        args: account && [account],
      },
      { address: proposalManagerAddress, abi: proposalManagerAbi, chainId, functionName: "delay" },
    ],
    allowFailure: false,
    query: { enabled: enabled && stale && !managed, gcTime: 0 },
  });
  const [upgradedNonce, upgradedDelay] = managed ? [nonce, delay] : (manager.data ?? []);
  const upgraded = useSimulateBlocks({
    chainId,
    blockNumber,
    blocks: blocks(
      account,
      upgradable && account && calldata ? executeBatch([...upgrade, { to: account, data: calldata }]) : undefined,
      executeProposal(upgradedNonce),
      timestamp,
      upgradedDelay,
      account && plugin && [withdrawal(account, plugin)],
    ),
    query: {
      enabled: () =>
        enabled && upgradable && calldata !== undefined && upgradedNonce !== undefined && (fresh?.() ?? true),
      placeholderData: keepPreviousData,
    },
  });
  const [upgradedPropose, upgradedExecute] = upgraded.data?.map(({ calls }) => calls.at(-1)) ?? [];
  const upgrades =
    upgradedPropose?.status === "success" &&
    upgradedExecute?.status === "success" &&
    !isWaiting(upgraded.data?.[0]?.calls[0]);
  const isUpgradePending =
    isUpgradeLoading ||
    (upgradable && !manager.error && !upgraded.error && (upgraded.data === undefined || upgraded.isPlaceholderData));
  const direct = enabled && !isUpgradePending && !upgrades;
  const execution = executeProposal(nonce);
  const simulation = useSimulateBlocks({
    chainId,
    blockNumber,
    blocks: blocks(account, calldata, execution, timestamp, delay),
    query: {
      enabled: () =>
        direct &&
        calldata !== undefined &&
        execution !== undefined &&
        blockNumber !== undefined &&
        delay !== undefined &&
        timestamp !== undefined &&
        (fresh?.() ?? true),
    },
  });
  const [propose, execute] = simulation.data?.map(({ calls: [call] }) => call) ?? [];
  const outdated =
    proposal.proposalType === ProposalType.CrossRepayAtMaturity
      ? proposeRequest(
          account,
          market,
          amount,
          proposal.proposalType,
          encodeCrossRepayAtMaturity({ ...proposal, marketOut: undefined }),
        )
      : request;
  const legacyAmount = proposal.proposalType === ProposalType.Redeem ? proposal.assets : amount;
  const legacy =
    (proposal.proposalType === ProposalType.Withdraw || proposal.proposalType === ProposalType.Redeem) &&
    request !== undefined &&
    legacyAmount !== undefined &&
    proposal.receiver !== undefined
      ? { ...request, abi: outdatedAbi, args: [request.args[0], legacyAmount, proposal.receiver] as const }
      : undefined;
  const fallback = missing(propose, calldata)
    ? legacy && [encodeFunctionData(legacy), encodeFunctionData({ abi: outdatedAbi, functionName: "withdraw" })]
    : missing(execute, execution)
      ? outdated && [
          encodeFunctionData(outdated),
          encodeFunctionData({ abi: outdatedAbi, functionName: "executeProposal" }),
        ]
      : proposal.proposalType === ProposalType.CrossRepayAtMaturity &&
          execute?.status === "failure" &&
          execute.data === "0x"
        ? outdated && [encodeFunctionData(outdated), execution]
        : undefined;
  const retry = useSimulateBlocks({
    chainId,
    blockNumber,
    blocks: blocks(account, fallback?.[0], fallback?.[1], timestamp, delay),
    query: {
      enabled: () =>
        direct &&
        fallback !== undefined &&
        blockNumber !== undefined &&
        delay !== undefined &&
        timestamp !== undefined &&
        (fresh?.() ?? true),
    },
  });
  const [retryPropose, retryExecute] = retry.data?.map(({ calls: [call] }) => call) ?? [];
  const settled = upgrades
    ? { simulation: upgraded, data: calldata, propose: upgradedPropose, execute: upgradedExecute }
    : fallback === undefined || (propose?.status === "success" && retryPropose?.status === "failure")
      ? { simulation, data: calldata, propose, execute }
      : { simulation: retry, data: fallback[0], propose: retryPropose, execute: retryExecute };
  const queued = enabled && nonce !== undefined && executed !== undefined && nonce > executed;
  const error =
    proposalPreview.error ??
    settled.simulation.error ??
    (settled.propose?.status === "failure" ? settled.propose.error : null) ??
    (settled.execute?.status === "failure" ? settled.execute.error : null);
  return {
    calls:
      account &&
      settled.data &&
      !isUpgradePending &&
      settled.propose?.status === "success" &&
      settled.execute?.status === "success"
        ? [...(upgrades ? upgrade : []), { to: account, data: settled.data }]
        : undefined,
    upgrade: upgrades ? upgrade : [],
    isPending: !error && (isUpgradePending || settled.simulation.isPending),
    error,
    delay: upgrades ? upgradedDelay : delay,
    queued,
    refetch: () =>
      Promise.all([
        proposalPreview.refetch(),
        manager.error && manager.refetch(),
        upgraded.error && upgraded.refetch(),
        simulation.error && simulation.refetch(),
        retry.error && retry.refetch(),
      ]),
  };
}

export function useProposalPreview({
  account,
  chainId,
  enabled = true,
  fresh = false,
  poll = false,
}: {
  account: Address | undefined;
  chainId: number;
  enabled?: boolean;
  fresh?: boolean;
  poll?: boolean;
}) {
  const multicall3Address = alchemyChains.get(chainId)?.contracts?.multicall3?.address;
  const reads = useReadContracts({
    chainId,
    multicallAddress: multicall3Address,
    contracts: [
      {
        address: ethAddress,
        abi: appPreviewerAbi,
        functionName: "preview",
        args: account
          ? [account, [], { auditor: zeroAddress, previewer: zeroAddress, ratePreviewer: zeroAddress }]
          : undefined,
      },
      { address: multicall3Address, abi: multicall3Abi, functionName: "getCurrentBlockTimestamp" },
      {
        address: multicall3Address,
        abi: [
          {
            type: "function",
            name: "getBlockNumber",
            inputs: [],
            outputs: [{ type: "uint256" }],
            stateMutability: "view",
          },
        ],
        functionName: "getBlockNumber",
      },
      {
        address: account,
        abi: upgradeableModularAccountAbi,
        functionName: "getExecutionFunctionConfig",
        args: [collectDebit],
      },
      {
        address: account,
        abi: upgradeableModularAccountAbi,
        functionName: "getExecutionFunctionConfig",
        args: [enterMarket],
      },
    ] as const,
    allowFailure: false,
    stateOverride: [{ address: ethAddress, code: appPreviewerDeployedCode }],
    query: {
      enabled: enabled && !!account && !!multicall3Address,
      refetchInterval: ({ state: { data, error } }) =>
        error
          ? 20_000
          : poll &&
              chainId !== chain.id &&
              data &&
              data[0].wallet.proposalManager.queueNonce > data[0].wallet.proposalManager.nonce
            ? 5000
            : false,
      meta: { events: ["proposal"] },
    },
  });
  const data = !fresh || reads.isFetchedAfterMount ? reads.data : undefined;
  const preview = data?.[0].wallet.proposalManager;
  const outdated = preview?.proposalManager === zeroAddress;
  const plugin = exaPlugin(data?.[3], data?.[4]);
  const outdatedDelay = useReadContract({
    address: plugin,
    abi: outdatedAbi,
    functionName: "PROPOSAL_DELAY",
    chainId,
    query: {
      enabled: enabled && outdated && plugin !== undefined,
      staleTime: Infinity,
      refetchInterval: ({ state: { error } }) => (error ? 20_000 : false),
    },
  });
  return {
    preview,
    delay: outdated ? outdatedDelay.data : preview?.delay,
    timestamp: data?.[1],
    blockNumber: data?.[2],
    plugin,
    isLoading: reads.isLoading || outdatedDelay.isLoading,
    error: enabled && !multicall3Address ? chainNotConfigured : (reads.error ?? outdatedDelay.error),
    refetch: () => Promise.all([reads.refetch(), outdatedDelay.error && outdatedDelay.refetch()]),
  };
}

function executeProposal(nonce: bigint | undefined) {
  return nonce === undefined
    ? undefined
    : encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] });
}

export function proposeRequest(
  account: Address | undefined,
  market: Address | undefined,
  amount: bigint | undefined,
  proposalType: ProposalType,
  data: Hex | undefined,
) {
  return account === undefined ||
    market === undefined ||
    market === zeroAddress ||
    amount === undefined ||
    data === undefined
    ? undefined
    : {
        account,
        address: account,
        abi: proposeAbi,
        functionName: "propose" as const,
        args: [market, amount, proposalType, data] as const,
      };
}

function blocks(
  account: Address | undefined,
  propose: Hex | undefined,
  execute: Hex | undefined,
  timestamp: bigint | undefined,
  delay: bigint | undefined,
  reads: { data: Hex; to: Address }[] = [],
) {
  return [
    {
      blockOverrides: timestamp === undefined ? undefined : { time: timestamp + 1n },
      calls: account === undefined || propose === undefined ? [] : [...reads, { account, to: account, data: propose }],
    },
    {
      blockOverrides: timestamp === undefined || delay === undefined ? undefined : { time: timestamp + delay + 1n },
      calls: account === undefined || execute === undefined ? [] : [{ account, to: account, data: execute }],
    },
  ];
}

function missing(call: undefined | { data: Hex; status: "failure" | "success" }, calldata: Hex | undefined) {
  return (
    call?.status === "failure" &&
    calldata !== undefined &&
    call.data ===
      encodeErrorResult({
        abi: upgradeableModularAccountAbi,
        errorName: "RuntimeValidationFunctionMissing",
        args: [slice(calldata, 0, 4)],
      })
  );
}

export function encodeBorrowAtMaturity({
  maturity,
  maxAssets,
  receiver,
}: {
  maturity: bigint | undefined;
  maxAssets: bigint | undefined;
  receiver: Address | undefined;
}) {
  return maturity === undefined || maxAssets === undefined || receiver === undefined
    ? undefined
    : encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { name: "maturity", type: "uint256" },
              { name: "maxAssets", type: "uint256" },
              { name: "receiver", type: "address" },
            ],
          },
        ],
        [{ maturity, maxAssets, receiver }],
      );
}

function encodeCrossRepayAtMaturity({
  marketOut,
  maturity,
  maxRepay,
  positionAssets,
  route,
}: {
  marketOut?: Address;
  maturity: bigint | undefined;
  maxRepay: bigint | undefined;
  positionAssets: bigint | undefined;
  route: Hex | undefined;
}) {
  if (maturity === undefined || positionAssets === undefined || maxRepay === undefined || route === undefined) return;
  return marketOut === undefined
    ? encodeAbiParameters(outdatedCrossRepayAtMaturityParameters, [{ maturity, positionAssets, maxRepay, route }])
    : encodeAbiParameters(crossRepayAtMaturityParameters, [{ maturity, positionAssets, marketOut, maxRepay, route }]);
}

function encodeRepayAtMaturity({
  maturity,
  positionAssets,
}: {
  maturity: bigint | undefined;
  positionAssets: bigint | undefined;
}) {
  return maturity === undefined || positionAssets === undefined
    ? undefined
    : encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { name: "maturity", type: "uint256" },
              { name: "positionAssets", type: "uint256" },
            ],
          },
        ],
        [{ maturity, positionAssets }],
      );
}

function encodeRollDebt({
  borrowMaturity,
  maxRepayAssets,
  percentage,
  repayMaturity,
}: {
  borrowMaturity: bigint | undefined;
  maxRepayAssets: bigint | undefined;
  percentage: bigint | undefined;
  repayMaturity: bigint | undefined;
}) {
  return repayMaturity === undefined ||
    borrowMaturity === undefined ||
    maxRepayAssets === undefined ||
    percentage === undefined
    ? undefined
    : encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { name: "repayMaturity", type: "uint256" },
              { name: "borrowMaturity", type: "uint256" },
              { name: "maxRepayAssets", type: "uint256" },
              { name: "percentage", type: "uint256" },
            ],
          },
        ],
        [{ repayMaturity, borrowMaturity, maxRepayAssets, percentage }],
      );
}

function encodeSwap({
  assetOut,
  minAmountOut,
  route,
}: {
  assetOut: Address | undefined;
  minAmountOut: bigint | undefined;
  route: Hex | undefined;
}) {
  return assetOut === undefined || minAmountOut === undefined || route === undefined
    ? undefined
    : encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { name: "assetOut", type: "address" },
              { name: "minAmountOut", type: "uint256" },
              { name: "route", type: "bytes" },
            ],
          },
        ],
        [{ assetOut, minAmountOut, route }],
      );
}

function encodeAddress(receiver: Address | undefined) {
  return receiver && encodeAbiParameters([{ type: "address" }], [receiver]);
}

const chainNotConfigured = new ChainNotConfiguredError();
const proposeAbi = [...upgradeableModularAccountAbi, ...exaPluginAbi, ...proposalManagerAbi, ...auditorAbi];
const outdatedAbi = [
  ...upgradeableModularAccountAbi,
  ...parseAbi([
    "function PROPOSAL_DELAY() view returns (uint256)",
    "function executeProposal()",
    "function propose(address market, uint256 amount, address receiver)",
    "function withdraw()",
  ]),
];
