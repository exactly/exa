import React, { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";

import { LinearGradient } from "expo-linear-gradient";
import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Square, styled, useTheme, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { safeParse } from "valibot";
import { encodeFunctionData, formatUnits } from "viem";

import chain, { marketUSDCAddress } from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";
import { WAD } from "@exactly/lib";

import MissingTransferSheet from "./MissingTransferSheet";
import ReferenceSheet from "./ReferenceSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Info } from "../../generated/icons/Info";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { bridgeFee, bridgeFiatCurrencies, bridgeRails, getSymbol, pandaRails } from "../../utils/currencies";
import { presentArticle } from "../../utils/intercom";
import parseAmount from "../../utils/parseAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import routeErrors from "../../utils/routeErrors";
import sameName from "../../utils/sameName";
import { APIError, getRampQuote, listExternalAccounts, refreshActivity } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useCover from "../../utils/useCover";
import useIsBusiness from "../../utils/useIsBusiness";
import useSend from "../../utils/useSend";
import useSimulateProposal from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import AssetLogo from "../shared/AssetLogo";
import Chip from "../shared/Chip";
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
  const panda = providerString === "panda" ? providerString : undefined;
  const ready = !!fiatCurrency && !!contactString && amount > 0n && (providerString === "bridge" || !!panda);
  const symbol = getSymbol(currencyString);

  const { data: recipients } = useQuery({
    queryKey: ["ramp", "external-accounts", panda],
    queryFn: () => listExternalAccounts(panda),
  });
  const recipient = recipients?.find((account) => account.id === contactString);

  const {
    data: quote,
    error: quoteError,
    refetch: refetchQuote,
  } = useQuery({
    queryKey: [
      "ramp",
      "quote",
      "offramp",
      { currency: fiatCurrency, externalAccountId: contactString, provider: providerString },
    ],
    queryFn: () => {
      if (!fiatCurrency || !contactString) throw new Error("invalid params");
      if (providerString !== "panda") {
        return getRampQuote({
          provider: "bridge",
          direction: "off",
          currency: fiatCurrency,
          externalAccountId: contactString,
        });
      }
      if (fiatCurrency !== "USD" && fiatCurrency !== "MXN") throw new Error("invalid params");
      return getRampQuote({
        provider: "panda",
        direction: "off",
        currency: fiatCurrency,
        externalAccountId: contactString,
      });
    },
    enabled: ready,
    meta: { events: ["ramp"] },
  });
  const buy = quote?.quote?.buy;
  const rate = buy ? parseAmount(buy, 18) : undefined;
  const usdcAmount = rate ? (amount * WAD + rate - 1n) / rate : undefined;
  const depositInfo = quote?.depositInfo[0];
  const depositResult = depositInfo && "address" in depositInfo ? safeParse(Address, depositInfo.address) : undefined;
  const depositAddress = depositResult?.success ? depositResult.output : undefined;
  const reference = depositInfo && "reference" in depositInfo ? depositInfo.reference : undefined;
  const rail = depositInfo && "rail" in depositInfo ? depositInfo.rail : undefined;
  const missingTransfer = quoteError instanceof APIError && quoteError.text === "transfer not found";
  const replacedContact =
    providerString === "panda" && quoteError instanceof APIError && quoteError.text === "external account not found";
  const routeError = quoteError instanceof APIError && quoteError.text ? routeErrors[quoteError.text] : undefined;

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
    mutationFn: async () => {
      if (!submitted && !proposeSimulation) throw new Error("propose not ready");
      const receipt = await sendCalls(
        submitted || !proposeSimulation
          ? []
          : [{ to: proposeSimulation.address, data: encodeFunctionData(proposeSimulation) }],
      );
      return receipt?.transactionHash;
    },
    onSuccess: () => {
      refreshActivity().catch(reportError);
    },
    onError: (error) => {
      reportError(error);
      if (queryClient.getQueryData(queryKey)) return;
      toast.error(t("Transfer failed"), { duration: 3000 });
    },
  });

  const sending = transfer.isPending || status.isFetching;
  const sent = transfer.isSuccess || status.data?.status === "success";
  const focused = useIsFocused();
  useCover(focused && (sending || sent || !!submitted));
  const leaving = replacedContact && !sending && !sent && !submitted;
  useEffect(() => {
    if (!leaving) return;
    queryClient.invalidateQueries({ queryKey: ["ramp", "external-accounts"] }).catch(reportError);
    router.dismissTo({
      pathname: "/send-funds/recipients",
      params: { currency: currencyString, provider: providerString },
    });
  }, [currencyString, leaving, providerString, router]);

  if (!ready) return <Redirect href="/send-funds" />;

  const verifiedName = recipient && "verifiedName" in recipient ? recipient.verifiedName : undefined;
  const verifiedBank = recipient && "verifiedBank" in recipient ? recipient.verifiedBank : undefined;
  const recipientName = verifiedName ?? recipient?.ownerName ?? t("beneficiary");
  const recipientValid = !!recipient && recipient.currency === currencyString && recipient.addressValid !== false;
  const meetsMinimum = usdcAmount !== undefined && usdcAmount >= parseAmount(String(MINIMUM_USDC), 6);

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
                    {verifiedName ?? recipient?.ownerName ?? "—"}
                  </Text>
                  <Text emphasized primary>
                    {verifiedBank ?? recipient?.bankName ?? t("Bank account")}
                  </Text>
                  {recipient && verifiedName && !sameName(verifiedName, recipient.ownerName) && (
                    <Text caption color="uiNeutralSecondary">
                      {t("Saved as {{name}}", { name: recipient.ownerName })}
                    </Text>
                  )}
                  {providerString !== "panda" &&
                    (recipient?.currency === "BRL" || recipient?.currency === "MXN") &&
                    !verifiedName && (
                      <Text caption color="uiWarningSecondary">
                        {t("Name not confirmed by the bank")}
                      </Text>
                    )}
                </YStack>
              }
            />
            {rail && (
              <ReviewRow
                label={t("Transfer type")}
                value={
                  <Text emphasized primary>
                    {(panda ? pandaRails : bridgeRails)[rail].label}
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
                  {!panda && (
                    <Text emphasized strikeThrough color="uiNeutralSecondary">
                      {rail ? bridgeRails[rail].fee : bridgeFee(currencyString)}
                    </Text>
                  )}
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

        {quoteError && !missingTransfer && !replacedContact && (
          <XStack gap="s3" alignItems="flex-start">
            <TriangleAlert size={16} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {routeError ? t(routeError) : t("Couldn't load the exchange rate. Please try again.")}
            </Text>
            <Chip
              icon={null}
              label={t("Retry")}
              selected={false}
              onPress={() => {
                refetchQuote().catch(reportError);
              }}
            />
          </XStack>
        )}

        <MissingTransferSheet
          open={missingTransfer}
          contactId={contactString}
          currency={currencyString}
          provider={providerString}
        />

        <Button
          onPress={() => {
            transfer.mutate();
          }}
          primary
          disabled={!proposeSimulation || !recipientValid || !meetsMinimum || !!quoteError}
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
