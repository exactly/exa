import React, { use, useCallback, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { InputAccessoryView, Keyboard, Platform } from "react-native";

import { XStack, YStack } from "tamagui";

import { useForm } from "@tanstack/react-form";
import { nonEmpty, pipe, string } from "valibot";
import { formatUnits } from "viem";

import { WAD } from "@exactly/lib";

import parseAmount from "../../utils/parseAmount";
import precision, { trim } from "../../utils/precision";
import OutcomeContext from "../context/OutcomeContext";
import AmountInput from "../shared/AmountInput";
import AssetLogo from "../shared/AssetLogo";
import Sheen from "../shared/Sheen";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Token } from "@lifi/sdk";

export default function TokenInput({
  label,
  subLabel,
  token,
  amount,
  balance,
  disabled,
  isLoading = false,
  isActive,
  isDanger,
  max,
  onTokenSelect,
  onFocus,
  onChange,
  onUseMax,
  usdValue,
}: {
  amount: bigint;
  balance: bigint;
  disabled?: boolean;
  isActive: boolean;
  isDanger?: boolean;
  isLoading?: boolean;
  label: string;
  max?: boolean;
  onChange?: (amount: bigint) => void;
  onFocus?: () => void;
  onTokenSelect: () => void;
  onUseMax?: (amount: bigint) => void;
  subLabel?: string;
  token?: Token;
  usdValue?: number;
}) {
  const { Field, setFieldValue, getFieldValue } = useForm({
    defaultValues: { amountInput: token && amount > 0n ? formatUnits(amount, token.decimals) : "" },
  });
  const id = useId();
  const faded = use(OutcomeContext)?.faded;
  const {
    t,
    i18n: { language },
  } = useTranslation();

  const valueUSD =
    usdValue ??
    (amount && token ? Number(formatUnits((amount * parseAmount(token.priceUSD, 18)) / WAD, token.decimals)) : 0);
  const balanceUSD =
    token && balance ? Number(formatUnits((balance * parseAmount(token.priceUSD, 18)) / WAD, token.decimals)) : 0;
  const significantDecimals = precision(token);
  const balanceAmount = token
    ? Number(formatUnits(balance, token.decimals)).toLocaleString(language, {
        maximumFractionDigits: significantDecimals,
      })
    : "0";
  const canUseMax = !!token && !!onUseMax;
  const loading = isLoading && !isActive;

  const handleAmountChange = useCallback(
    (value: string) => {
      setFieldValue("amountInput", value);
      if (!token) return;
      const inputAmount = parseAmount(value, token.decimals);
      onChange?.(inputAmount);
    },
    [setFieldValue, token, onChange],
  );

  const useMax = useCallback(() => {
    if (!token) return;
    setFieldValue("amountInput", formatUnits(trim(balance, token.decimals), token.decimals));
    onChange?.(balance);
    onUseMax?.(balance);
  }, [balance, onChange, onUseMax, setFieldValue, token]);

  useEffect(() => {
    if (!isActive && token) {
      const value = formatUnits(amount, token.decimals);
      setFieldValue(
        "amountInput",
        amount > 0n
          ? disabled
            ? trimDecimals(value, significantDecimals)
            : value
          : disabled
            ? ""
            : getFieldValue("amountInput"),
      );
    }
  }, [isActive, amount, token, disabled, significantDecimals, setFieldValue, getFieldValue]);

  const tokenKey = token && `${token.chainId}:${token.address.toLowerCase()}`;
  const tokenRef = useRef(tokenKey);
  useEffect(() => {
    if (tokenRef.current === tokenKey) return;
    tokenRef.current = tokenKey;
    setFieldValue("amountInput", isActive && token && amount > 0n ? formatUnits(amount, token.decimals) : "");
  }, [amount, isActive, setFieldValue, token, tokenKey]);

  return (
    <YStack
      borderWidth={1}
      borderColor="transparent"
      borderRadius="r3"
      padding="s3_5"
      gap="s2"
      backgroundColor="backgroundSoft"
    >
      <View
        position="absolute"
        inset={-1}
        borderWidth={1}
        borderColor={isDanger ? "borderErrorStrong" : isActive ? "borderBrandStrong" : "borderNeutralSoft"}
        borderRadius="r3"
        pointerEvents="none"
        {...faded}
      />
      <XStack alignItems="center" justifyContent="space-between" {...faded}>
        <YStack gap="s1">
          <Text emphasized subHeadline color="uiNeutralPrimary">
            {label}
          </Text>
          {subLabel ? (
            <Text footnote color="uiNeutralSecondary">
              {subLabel}
            </Text>
          ) : null}
        </YStack>
        {canUseMax ? (
          <View
            paddingVertical="s2"
            paddingHorizontal="s3"
            borderRadius="r2"
            backgroundColor="interactiveBaseBrandSoftDefault"
            onPress={useMax}
            cursor="pointer"
            opacity="press:0.85"
          >
            <Text emphasized footnote color="interactiveOnBaseBrandSoft">
              {t("MAX")}
            </Text>
          </View>
        ) : onUseMax ? (
          <Skeleton height={26} width={45} />
        ) : null}
      </XStack>
      <YStack gap="s3_5">
        <XStack gap="s3_5" alignItems="center">
          <View
            aria-label={t("Select token")}
            onPress={onTokenSelect}
            cursor="pointer"
            hitSlop={20}
            width="s7"
            height="s7"
          >
            {token ? (
              <AssetLogo
                symbol={token.symbol}
                uri={token.logoURI}
                chainId={token.chainId}
                width={40}
                height={40}
                network
              />
            ) : (
              <Skeleton radius="round" height={40} width={40} />
            )}
          </View>
          <YStack flex={1}>
            <Field name="amountInput" validators={{ onChange: pipe(string(), nonEmpty("empty")) }}>
              {({ state: { value } }) => (
                <Sheen backdrop="backgroundSoft" width="100%">
                  <AmountInput
                    value={max && token ? formatUnits(trim(amount, token.decimals), token.decimals) : value}
                    decimals={token?.decimals ?? 18}
                    onChangeText={handleAmountChange}
                    onFocus={onFocus}
                    disabled={disabled}
                    cursor={disabled ? undefined : "pointer"}
                    placeholder={token ? formatUnits(amount, token.decimals) : String(amount)}
                    color={isDanger ? "uiErrorSecondary" : isActive ? "uiNeutralPrimary" : "uiNeutralPlaceholder"}
                    fontSize={28}
                    fontWeight="bold"
                    letterSpacing={-0.2}
                    textAlign="left"
                    enterKeyHint="done"
                    inputAccessoryViewID={id}
                    borderWidth="s0"
                    height="4"
                    numberOfLines={1}
                    flex={1}
                    width="100%"
                    opacity={loading ? 0 : 1}
                    aria-hidden={loading}
                  />
                  {loading && (
                    <YStack position="absolute" top="s0" bottom="s0" left="s0" right="s0" justifyContent="center">
                      <Skeleton height={28} width="100%" />
                    </YStack>
                  )}
                  {Platform.OS === "ios" && !disabled && (
                    // eslint-disable-next-line @typescript-eslint/no-deprecated -- react native names no replacement yet
                    <InputAccessoryView
                      nativeID={id}
                      style={{ pointerEvents: "box-none" }} // HACK react/react-native#59354
                    >
                      <XStack
                        justifyContent="flex-end"
                        paddingHorizontal="s4"
                        paddingVertical="s3"
                        backgroundColor="backgroundSoft"
                        borderTopWidth={1}
                        borderColor="borderNeutralSoft"
                      >
                        <Text
                          emphasized
                          callout
                          color="interactiveOnBaseBrandSoft"
                          role="button"
                          hitSlop={8}
                          onPress={() => Keyboard.dismiss()}
                        >
                          {t("Done")}
                        </Text>
                      </XStack>
                    </InputAccessoryView>
                  )}
                </Sheen>
              )}
            </Field>
            <XStack justifyContent="space-between" alignItems="flex-start" {...faded}>
              {loading ? (
                <View flex={1}>
                  <Skeleton height={16} width={120} />
                </View>
              ) : (
                <Text callout color="uiNeutralPlaceholder">
                  {`${valueUSD > 0 ? "≈" : ""}$${valueUSD.toLocaleString(language, {
                    style: "decimal",
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}`}
                </Text>
              )}
              {token ? (
                <YStack alignItems="flex-end" gap="s1">
                  <Text footnote color="uiNeutralSecondary" numberOfLines={1}>
                    {t("Balance: {{value}}", {
                      value: `$${balanceUSD.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                    })}
                  </Text>
                  <Text caption color="uiNeutralPlaceholder" numberOfLines={1}>
                    {`${balanceAmount} ${token.symbol}`}
                  </Text>
                </YStack>
              ) : (
                <YStack alignItems="flex-end" gap="s1">
                  <Skeleton height={18} width={100} />
                  <Skeleton height={17} width={60} />
                </YStack>
              )}
            </XStack>
          </YStack>
        </XStack>
      </YStack>
    </YStack>
  );
}

function trimDecimals(value: string, decimals: number) {
  const [whole, fraction = ""] = value.split(".");
  const trimmed = fraction.slice(0, decimals).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : (whole ?? value);
}
