import React, { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";

import { LinearGradient } from "expo-linear-gradient";
import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Square, styled, useTheme, XStack, YStack } from "tamagui";

import { getTraceData, spanToTraceHeader } from "@sentry/browser";
import { startInactiveSpan, withActiveSpan, type Span } from "@sentry/react-native";
import { useQuery } from "@tanstack/react-query";
import { safeParse } from "valibot";
import { encodeFunctionData, formatUnits } from "viem";

import chain, { marketUSDCAddress, proposalManagerAddress } from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";
import { WAD } from "@exactly/lib";

import ReferenceSheet from "./ReferenceSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Info } from "../../generated/icons/Info";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { bridgeFee, bridgeFiatCurrencies, bridgeRails, getSymbol } from "../../utils/currencies";
import decodeProposal from "../../utils/decodeProposal";
import { presentArticle } from "../../utils/intercom";
import parseAmount from "../../utils/parseAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, getRampQuote, listExternalAccounts } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import { watch } from "../../utils/useBridges";
import useCover from "../../utils/useCover";
import useIsBusiness from "../../utils/useIsBusiness";
import useSend from "../../utils/useSend";
import useSimulateProposal from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import SendTraceContext from "../context/SendTraceContext";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import ExaSpinner from "../shared/Spinner";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

function isFiatCurrency(value: string): value is (typeof bridgeFiatCurrencies)[number] {
  return (bridgeFiatCurrencies as readonly string[]).includes(value);
}

const MINIMUM_USDC = 10;

export default function Review() {
  const business = useIsBusiness();
  const { t } = useTranslation();
  const theme = useTheme();
  const router = useRouter();
  const { currency, provider, contactId, amount: amountParameter } = useLocalSearchParams();
  const [openReference, setOpenReference] = useState(false);
  const currencyString = typeof currency === "string" ? currency : "";
  const contactString = typeof contactId === "string" ? contactId : "";
  const fiatCurrency = isFiatCurrency(currencyString) ? currencyString : undefined;
  const providerString = typeof provider === "string" ? provider : "";
  const amount = parseAmount(typeof amountParameter === "string" ? amountParameter : "0");
  const ready = !!fiatCurrency && !!contactString && amount > 0n && providerString === "bridge";
  const symbol = getSymbol(currencyString);
  const trace = use(SendTraceContext);
  const prepareRef = useRef<Span>(undefined);
  useEffect(() => {
    if (trace.root?.isRecording()) {
      trace.root.setStatus({ code: 0 }).setAttribute("offramp.failure", undefined);
      prepareRef.current = startInactiveSpan({
        name: "offramp.prepare",
        op: "offramp.prepare",
        parentSpan: trace.root,
      });
    }
    return () => leave();
  }, [trace]);

  const { data: recipients } = useQuery({
    queryKey: ["ramp", "external-accounts"],
    queryFn: listExternalAccounts,
  });
  const recipient = recipients?.find((account) => account.id === contactString);

  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the quote
  const { data: quote, error: quoteError } = useQuery({
    queryKey: ["ramp", "quote", "offramp", { currency: fiatCurrency, externalAccountId: contactString }],
    queryFn: () => {
      if (!fiatCurrency || !contactString) throw new Error("invalid params");
      const span = prepareRef.current?.isRecording()
        ? startInactiveSpan({ name: "offramp.quote", op: "offramp.quote", parentSpan: prepareRef.current })
        : undefined;
      return getRampQuote({
        provider: "bridge",
        direction: "offramp",
        currency: fiatCurrency,
        externalAccountId: contactString,
      }).then(
        (result) => {
          span?.setStatus({ code: 1 }).end();
          return result;
        },
        (error: unknown) => {
          span?.setStatus({ code: 2, message: "internal_error" }).end();
          throw error;
        },
      );
    },
    enabled: ready,
  });
  const buyRate = quote?.quote?.buyRate;
  const rate = buyRate ? parseAmount(buyRate, 18) : undefined;
  const usdcAmount = rate ? (amount * WAD + rate - 1n) / rate : undefined;
  const depositInfo = quote?.depositInfo[0];
  const depositResult = depositInfo && "address" in depositInfo ? safeParse(Address, depositInfo.address) : undefined;
  const depositAddress = depositResult?.success ? depositResult.output : undefined;
  const reference = depositInfo && "reference" in depositInfo ? depositInfo.reference : undefined;
  const rail = depositInfo && "rail" in depositInfo ? depositInfo.rail : undefined;
  const missingTransfer = quoteError instanceof APIError && quoteError.text === "transfer not found";

  const { address: userAddress } = useAccount({ config: exa });
  const { request: proposeSimulation } = useSimulateProposal({
    account: userAddress,
    chainId: chain.id,
    amount: usdcAmount,
    market: marketUSDCAddress,
    proposalType: ProposalType.Withdraw,
    receiver: depositAddress,
    enabled: !!userAddress && !!depositAddress && !!usdcAmount,
  });

  const { sendCalls, submitted, status, queryKey } = useSend(chain.id, {
    key: ["withdraw", userAddress, currencyString, contactString, String(amount)],
  });
  const transfer = useSingleMutation({
    onMutate: () => {
      trace.busy = true;
    },
    mutationFn: async () => {
      if (!submitted && !proposeSimulation) throw new Error("propose not ready");
      trace.root?.setAttributes({ "offramp.currency": currencyString, "offramp.rail": rail });
      return sendCalls(
        submitted || !proposeSimulation
          ? []
          : [{ to: proposeSimulation.address, data: encodeFunctionData(proposeSimulation) }],
        { parent: trace.root },
      );
    },
    onSuccess: (receipt) => {
      queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
      trace.busy = false;
      const root = trace.root;
      if (!root) return;
      const proposed = receipt && userAddress && decodeProposal(receipt, userAddress, proposalManagerAddress);
      if (proposed) {
        const { nonce, proposalManager, proposalType, since } = proposed;
        watch(userAddress, {
          chainId: chain.id,
          proposal: { nonce, proposalManager, since },
          trace: { parent: spanToTraceHeader(root), baggage: getTraceData({ span: root }).baggage, start: Date.now() },
          type: ProposalType[proposalType]?.toLowerCase(),
        });
      }
      if (!root.isRecording()) return;
      trace.screen?.end();
      root
        .setAttributes({ "offramp.state": proposed ? "processing" : undefined, "offramp.failure": undefined })
        .setStatus({ code: 1 })
        .end();
    },
    onError: (error) => {
      const { authKnown, bundleCancelled, passkeyCancelled, walletRejected } = withActiveSpan(trace.root ?? null, () =>
        reportError(error),
      );
      trace.root?.setAttribute("offramp.failure", authKnown ? "signature" : "send").setStatus({
        code: 2,
        message:
          bundleCancelled || passkeyCancelled || walletRejected
            ? "cancelled"
            : authKnown
              ? "unauthenticated"
              : "internal_error",
      });
      trace.busy = false;
      if (trace.closed) trace.root?.end();
      if (queryClient.getQueryData(queryKey)) return;
      toast.error(t("Transfer failed"), { duration: 3000 });
    },
  });

  const sending = transfer.isPending || status.isFetching;
  const sent = transfer.isSuccess || status.data?.status === "success";
  const focused = useIsFocused();
  useCover(focused && (sending || sent || !!submitted));

  const recipientValid = !!recipient && recipient.currency === currencyString && recipient.addressValid !== false;
  const meetsMinimum = usdcAmount !== undefined && usdcAmount >= parseAmount(String(MINIMUM_USDC), 6);
  const confirmable = !!proposeSimulation && recipientValid && meetsMinimum && !missingTransfer;
  useEffect(() => {
    if (confirmable && prepareRef.current?.isRecording()) prepareRef.current.setStatus({ code: 1 }).end();
  }, [confirmable]);
  const leave = useEffectEvent(() => {
    const reason = missingTransfer
      ? "transfer"
      : quoteError
        ? "quote"
        : usdcAmount !== undefined && !meetsMinimum
          ? "minimum"
          : undefined;
    const result = {
      code: 2,
      message: reason === undefined ? "cancelled" : reason === "quote" ? "internal_error" : "failed_precondition",
    } as const;
    if (prepareRef.current?.isRecording())
      prepareRef.current.setAttribute("offramp.failure", reason).setStatus(result).end();
    if (!reason || transfer.isPending || transfer.isError || sent || submitted || !trace.root?.isRecording()) return;
    trace.root.setAttribute("offramp.failure", reason).setStatus(result);
  });

  if (!ready) return <Redirect href="/send-funds" />;

  const recipientName = recipient?.ownerName ?? t("beneficiary");

  const failed = !!status.data && !sent && !submitted && !transfer.isError;
  if (sending || sent || submitted) {
    const unconfirmed = !sending && !sent;
    return (
      <View fullScreen backgroundColor="backgroundSoft">
        {sent && (
          <StyledGradient
            locations={[0.5, 1]}
            position="absolute"
            top="s0"
            left="s0"
            right="s0"
            height={220}
            opacity={0.2}
            colors={[theme.uiSuccessSecondary.val, theme.backgroundSoft.val]}
          />
        )}
        <SafeView fullScreen backgroundColor="transparent">
          <View gap="s5" fullScreen padded justifyContent="space-between">
            <YStack flex={1} justifyContent="center" alignItems="center" gap="s5">
              <Square
                borderRadius="r4"
                size="s10"
                backgroundColor={sent ? "interactiveBaseSuccessSoftDefault" : "backgroundStrong"}
              >
                {sent ? (
                  <Check size={32} color="uiSuccessSecondary" strokeWidth={2.5} />
                ) : (
                  <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />
                )}
              </Square>

              <YStack gap="s3" alignItems="center">
                <Text headline primary>
                  <Trans
                    i18nKey={
                      sent
                        ? "Sent to <em>{{recipient}}</em>"
                        : unconfirmed
                          ? "Couldn't confirm send to <em>{{recipient}}</em>"
                          : "Sending to <em>{{recipient}}</em>"
                    }
                    values={{ recipient: recipientName }}
                    components={{ em: <Text headline primary emphasized /> }}
                  />
                </Text>
                <Text title emphasized primary>
                  {`${symbol}${Number(formatUnits(amount, 6)).toFixed(2)}`}
                </Text>
                <XStack gap="s2" alignItems="center">
                  <AssetLogo symbol="USDC" width={16} height={16} />
                  <Text footnote color="uiNeutralSecondary">
                    {usdcAmount === undefined ? "—" : Number(formatUnits(usdcAmount, 6)).toFixed(2)}
                  </Text>
                </XStack>
              </YStack>
            </YStack>

            {unconfirmed ? (
              <YStack gap="s3" alignItems="center">
                <Button
                  onPress={() => {
                    transfer.mutate();
                  }}
                  primary
                >
                  <Button.Text>{t("Check status")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
                <Text
                  cursor="pointer"
                  emphasized
                  footnote
                  color="uiBrandSecondary"
                  onPress={() => {
                    router.dismissTo("/(main)/(home)");
                  }}
                >
                  {t("Close")}
                </Text>
              </YStack>
            ) : sent ? (
              <YStack gap="s3" alignItems="center">
                <Button
                  onPress={() => {
                    router.dismissTo("/activity");
                  }}
                  primary
                >
                  <Button.Text>{t("View pending requests")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
                <Text
                  cursor="pointer"
                  emphasized
                  footnote
                  color="uiBrandSecondary"
                  onPress={() => {
                    router.dismissTo("/(main)/(home)");
                  }}
                >
                  {t("Close")}
                </Text>
              </YStack>
            ) : (
              <XStack
                width="100%"
                backgroundColor="backgroundStrong"
                paddingHorizontal="s4"
                paddingVertical="s4"
                borderRadius="r3"
                justifyContent="space-between"
                alignItems="center"
              >
                <Text footnote color="uiNeutralSecondary">
                  {t("Processing transfer...")}
                </Text>
                <ExaSpinner backgroundColor="transparent" color="uiNeutralSecondary" containerSize={24} size={16} />
              </XStack>
            )}
          </View>
        </SafeView>
      </View>
    );
  }

  return (
    <SafeView fullScreen backgroundColor="backgroundMild">
      <View gap="s5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) router.back();
              else {
                router.replace({
                  pathname: "/send-funds/send-amount",
                  params: {
                    currency: currencyString,
                    provider: providerString,
                    contactId: contactString,
                    amount: String(amountParameter),
                  },
                });
              }
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Review and confirm")}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925774" : "8950801").catch(reportError);
            }}
          />
        </XStack>

        <ScrollView flex={1}>
          <YStack flex={1}>
            <ReviewRow
              label={t("Send")}
              value={
                <Text emphasized primary>
                  {`${symbol}${Number(formatUnits(amount, 6)).toFixed(2)}`}
                </Text>
              }
            />
            <ReviewRow
              label={t("To")}
              value={
                <YStack alignItems="flex-end" gap="s1">
                  <Text emphasized primary>
                    {recipient?.ownerName ?? "—"}
                  </Text>
                  <Text emphasized primary>
                    {recipient?.bankName ?? t("Bank account")}
                  </Text>
                </YStack>
              }
            />
            {rail && (
              <ReviewRow
                label={t("Transfer type")}
                value={
                  <Text emphasized primary>
                    {bridgeRails[rail].label}
                  </Text>
                }
              />
            )}
            {reference && (
              <ReviewRow
                label={t("Reference")}
                value={
                  <XStack gap="s2" alignItems="center" flex={1} justifyContent="flex-end">
                    <Text emphasized primary flexShrink={1} textAlign="right">
                      {reference}
                    </Text>
                    <IconButton
                      icon={Info}
                      size={16}
                      color="interactiveBaseBrandDefault"
                      aria-label={t("More info")}
                      onPress={() => {
                        setOpenReference(true);
                      }}
                    />
                  </XStack>
                }
              />
            )}
            <ReviewRow
              label={t("Transfer fee")}
              value={
                <XStack gap="s2" alignItems="center">
                  <Text emphasized strikeThrough color="uiNeutralSecondary">
                    {rail ? bridgeRails[rail].fee : bridgeFee(currencyString)}
                  </Text>
                  <Text emphasized color="uiSuccessSecondary">
                    {t("Free")}
                  </Text>
                </XStack>
              }
            />
            <ReviewRow
              label={t("Total")}
              value={
                <XStack gap="s2" alignItems="center">
                  <AssetLogo symbol="USDC" width={20} height={20} />
                  <Text emphasized primary>
                    {usdcAmount === undefined ? "—" : Number(formatUnits(usdcAmount, 6)).toFixed(2)}
                  </Text>
                </XStack>
              }
            />
          </YStack>
        </ScrollView>

        {failed && (
          <XStack gap="s3" alignItems="flex-start">
            <TriangleAlert size={16} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {t("Transfer failed")}
            </Text>
          </XStack>
        )}

        {missingTransfer && (
          <XStack gap="s3" alignItems="flex-start">
            <TriangleAlert size={16} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {t(
                "The transfer details saved for this contact aren't available. To send to them, delete the contact and add their account details again.",
              )}
            </Text>
          </XStack>
        )}

        <Button
          onPress={() => {
            transfer.mutate();
          }}
          primary
          disabled={!confirmable}
        >
          <Button.Text>{t("Confirm and send")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>

      <ReferenceSheet
        open={openReference}
        currency={currencyString}
        provider={providerString}
        onClose={() => {
          setOpenReference(false);
        }}
      />
    </SafeView>
  );
}

function ReviewRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <XStack
      paddingVertical="s4"
      borderBottomWidth={1}
      borderBottomColor="borderNeutralSoft"
      justifyContent="space-between"
      alignItems="flex-start"
    >
      <Text color="uiNeutralPlaceholder">{label}</Text>
      {value}
    </XStack>
  );
}

const StyledGradient = styled(LinearGradient, {});
