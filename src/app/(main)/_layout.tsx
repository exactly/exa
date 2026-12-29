import React, { useEffect } from "react";
import { Platform, useColorScheme } from "react-native";

import { Stack } from "expo-router";

import { useIsMutating, useQuery } from "@tanstack/react-query";
import { encodeFunctionData, multicall3Abi } from "viem";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, { marketUSDCAddress, previewerAbi, previewerAddress } from "@exactly/common/generated/chain";
import MAX_INSTALLMENTS from "@exactly/common/MAX_INSTALLMENTS";

import AppSheet from "../../components/apps/AppSheet";
import Intro from "../../components/business/Intro";
import labels from "../../components/home/widgetLabels";
import { actions, payMode, scan } from "../../components/home/widgets";
import { availabilityOptions } from "../../components/qr/RateSheet";
import View from "../../components/shared/View";
import { base } from "../../utils/connectivity";
import { enablePrompt } from "../../utils/onesignal";
import { isPromoted } from "../../utils/promo";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { cardModeMutationOptions } from "../../utils/server";
import useBackgroundColor from "../../utils/useBackgroundColor";
import useBeginKYC from "../../utils/useBeginKYC";
import useCardInstallments from "../../utils/useCardInstallments";
import useEvents from "../../utils/useEvents";
import { RATE_SAMPLE } from "../../utils/useInstallmentRates";
import useIntents from "../../utils/useIntents";
import useIsBusiness from "../../utils/useIsBusiness";
import useTimeZone from "../../utils/useTimeZone";

import type { PayMode } from "../../components/home/widgets";
import type { CardDetails, KYCStatus } from "../../utils/server";

const quote = {
  amount: Number(RATE_SAMPLE),
  body: JSON.stringify({
    id: 1,
    jsonrpc: "2.0",
    method: "eth_call",
    params: [
      {
        to: chain.contracts.multicall3.address, // the only contract that the rpc lets the app call
        data: encodeFunctionData({
          abi: multicall3Abi,
          functionName: "aggregate3",
          args: [
            Array.from({ length: MAX_INSTALLMENTS }, (_, index) => ({
              target: previewerAddress,
              allowFailure: false,
              callData: encodeFunctionData({
                abi: previewerAbi,
                functionName: "previewBorrowAtAllMaturities",
                args: [marketUSDCAddress, RATE_SAMPLE / BigInt(index + 1)],
              }),
            })),
          ],
        }),
      },
      "latest",
    ],
  }),
  every: 50 * 60_000, // android asks every hour, so a shorter time never skips one
  url: `${chain.rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`,
};

export default function AppLayout() {
  const business = useIsBusiness();
  useBackgroundColor();
  useEvents();
  useIntents();
  const { data: pay, isPending: loading } = useQuery({ ...availabilityOptions(useTimeZone()), enabled: false });
  const {
    data: card,
    dataUpdatedAt,
    isFetchedAfterMount,
    isSuccess,
  } = useQuery<CardDetails>({ queryKey: ["card", "details"], enabled: false });
  const { data: expires } = useQuery<number>({ queryKey: ["auth"] });
  const { data: acknowledged } = useQuery<boolean>({ queryKey: ["manual-repayment-acknowledged"] });
  const { last, max } = useCardInstallments();
  const changing = useIsMutating({ mutationKey: cardModeMutationOptions.mutationKey }) > 0;
  const scheme = useColorScheme();
  const available = !business && !!pay && (pay.available || pay.step !== undefined);
  const unknown = !business && loading;
  const loaded = isSuccess && isFetchedAfterMount && expires !== undefined;
  const snapshot = JSON.stringify({
    labels,
    ...(card && {
      api: card.status === "FROZEN" ? undefined : base,
      expires,
      last: acknowledged || card.mode > 0 ? last : undefined,
      mode: card.mode,
      options: Array.from({ length: max }, (_, index) => ({ promo: isPromoted(index + 1) })),
      refresh: { ...quote, until: expires ?? 0 },
      updated: dataUpdatedAt,
    }),
  } satisfies PayMode);
  useEffect(() => {
    if (unknown) return;
    try {
      actions.updateSnapshot({ labels, qr: available });
    } catch (error) {
      reportError(error);
    }
  }, [available, unknown]);
  useEffect(() => {
    if (!loaded || changing) return;
    const content = JSON.parse(snapshot) as PayMode;
    const { expires: end = 0 } = content;
    if (content.mode === 0) {
      payMode
        .getTimeline()
        .then(([entry]) => {
          const { picked } = entry?.props ?? {};
          if (picked) queryClient.setQueryData(["settings", "installments"], picked);
        })
        .catch(reportError);
    }
    const now = Date.now();
    const dates = end > now ? [now, end] : [now];
    try {
      payMode.updateTimeline(dates.map((date) => ({ date: new Date(date), props: content })));
    } catch (error) {
      reportError(error);
    }
  }, [changing, dataUpdatedAt, loaded, snapshot]);
  useEffect(() => {
    try {
      actions.reload();
      payMode.reload();
      scan.reload();
    } catch (error) {
      reportError(error);
    }
  }, [scheme]);
  const { mutate: beginKYC, isPending: beginning } = useBeginKYC();
  useEffect(() => {
    enablePrompt();
  }, []);
  const { data, isPending } = useQuery<KYCStatus>({ queryKey: ["kyc", "status"], enabled: business });
  if (business && isPending) {
    return (
      <View fullScreen justifyContent="center" alignItems="center" backgroundColor="backgroundSoft">
        {Platform.OS === "web" && React.createElement("div", { className: "spinner" })}
      </View>
    );
  }
  if (business && data && "code" in data && data.code === "not started")
    return <Intro beginKYC={beginKYC} beginning={beginning} />;
  return (
    <>
      <Stack screenOptions={{ headerShown: false }} />
      <AppSheet />
    </>
  );
}
