import React, { useState } from "react";
import { useTranslation } from "react-i18next";

import { selectionAsync } from "expo-haptics";
import { useRouter } from "expo-router";

import { useQuery } from "@tanstack/react-query";

import chain, { alchemyChains } from "@exactly/common/generated/chain";

import AssetRow from "./AssetRow";
import AssetSection from "./AssetSection";
import MarketRow from "./MarketRow";
import { isUnsupported, revalidateUnsupported } from "../../utils/deployedOptions";
import formatTokenAmount from "../../utils/formatTokenAmount";
import { lifiChainsOptions } from "../../utils/lifi";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useDeployments from "../../utils/useDeployments";
import exaConfig from "../../utils/wagmi/exa";
import { Trend } from "../shared/PriceChart";
import SetupSheet from "../shared/SetupSheet";
import UnsupportedSheet from "../shared/UnsupportedSheet";

import type { ExternalAsset, PortfolioAsset } from "../../utils/usePortfolio";

export default function ExternalAssets({ assets }: { assets: PortfolioAsset[] }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { address: exaAccount } = useAccount({ config: exaConfig });
  const { data: lifiChains } = useQuery(lifiChainsOptions);
  const [pendingUnsupported, setPendingUnsupported] = useState<null | { asset: ExternalAsset; chainName: string }>(
    null,
  );
  const [setup, setSetup] = useState({ chainId: chain.id, open: false });

  const crossChainIds = [
    ...new Set(
      assets
        .flatMap((asset) => (asset.type === "external" ? [asset.chainId] : []))
        .filter((chainId) => chainId !== chain.id && alchemyChains.get(chainId)?.smartAccount),
    ),
  ];

  const { deployedChains, pendingChains, deployableChains } = useDeployments(exaAccount, crossChainIds);

  if (assets.length === 0) return null;

  return (
    <>
      <AssetSection
        title={t("Other assets")}
        description={t("Can’t be used with your Exa Card. Swap or bridge them in-app to a collateral asset above.")}
      >
        {assets.map((asset) => {
          if (asset.type === "protocol") {
            return (
              <MarketRow
                key={`${asset.chainId}:${asset.market}`}
                asset={asset.asset}
                chainId={asset.chainId}
                decimals={asset.decimals}
                floatingDepositAssets={asset.floatingDepositAssets}
                market={asset.market}
                symbol={asset.symbol}
                value={asset.usdValue}
              >
                <Trend chainId={asset.chainId} address={asset.asset} symbol={asset.symbol} />
              </MarketRow>
            );
          }
          const deployable = deployableChains.has(asset.chainId);
          const unsupported = !deployable && isUnsupported(asset.chainId, deployedChains);
          return (
            <AssetRow
              key={`${asset.chainId}:${asset.address}`}
              chainId={asset.chainId}
              symbol={asset.symbol}
              uri={asset.logoURI}
              name={asset.symbol}
              balance={`${formatTokenAmount(asset.amount ?? 0n, asset.decimals, language)} ${asset.symbol}`}
              value={asset.usdValue}
              disabled={unsupported}
              setup={deployable}
              pending={pendingChains.has(asset.chainId)}
              onPress={() => {
                if (!exaAccount) return;
                if (deployable) {
                  revalidateUnsupported().catch(reportError);
                  setSetup({ chainId: asset.chainId, open: true });
                  return;
                }
                if (unsupported) {
                  setPendingUnsupported({
                    asset,
                    chainName: lifiChains?.find(({ id }) => id === asset.chainId)?.name ?? `Chain ${asset.chainId}`,
                  });
                  return;
                }
                selectionAsync().catch(reportError);
                router.navigate({
                  pathname: "/asset",
                  params: { chainId: String(asset.chainId), address: asset.address },
                });
              }}
            >
              <Trend chainId={asset.chainId} address={asset.address} symbol={asset.symbol} />
            </AssetRow>
          );
        })}
      </AssetSection>
      <UnsupportedSheet
        open={pendingUnsupported !== null}
        asset={pendingUnsupported?.asset}
        chainName={pendingUnsupported?.chainName}
        onClose={() => {
          setPendingUnsupported(null);
        }}
      />
      <SetupSheet
        open={setup.open}
        account={exaAccount}
        chainId={setup.chainId}
        onClose={() => {
          setSetup({ ...setup, open: false });
        }}
      />
    </>
  );
}
