import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { useMutation } from "@tanstack/react-query";

import { TextField } from "./recipientForm";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Landmark } from "../../generated/icons/Landmark";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { presentArticle } from "../../utils/intercom";
import {
  destinationLabel,
  holderQuery,
  isDestination,
  offrampCurrency,
  type OfframpCurrency,
} from "../../utils/offramp";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, getRecipient } from "../../utils/server";
import useBack from "../../utils/useBack";
import useDraft from "../../utils/useDraft";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Destination() {
  const { t } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const { currency: currencyParameter } = useLocalSearchParams();
  const currency = offrampCurrency(currencyParameter);
  const copy = {
    ARS: {
      placeholder: t("Enter a CBU/CVU or Alias"),
      invalid: t("Enter a 22-digit CBU/CVU or an alias of 6 to 20 characters."),
      notFound: t("We couldn't find an account for this CBU, CVU or alias."),
      hint: "",
    },
    BRL: {
      placeholder: t("Enter a Pix key"),
      invalid: t("Enter a CPF, phone with +55, email or random Pix key."),
      hint: t("Phone keys need +55."),
      notFound: t("We couldn't find an account for this Pix key."),
    },
    COP: {
      placeholder: t("Enter a Bre-B key"),
      invalid: t("Enter a Bre-B key: @ key, phone with +57, document or email."),
      hint: t("Phone keys need +57."),
      notFound: t("We couldn't find an account for this Bre-B key."),
    },
  };
  const restored = useDraft("send-funds/destination", (): string => value);
  const [value, setValue] = useState(() => restored ?? "");
  const [found, setFound] = useState<{ destination: string; legalId: string; name: string }>();

  const destination = value.trim();
  const valid = isDestination(destination, currency);

  const searchRef = useRef(0);
  const lookup = useMutation({
    mutationFn: ({ input, code }: { code: OfframpCurrency; input: string; search: number }) =>
      getRecipient(input, code),
    onSuccess: (holder, { input, code, search }) => {
      if (search !== searchRef.current) return;
      queryClient.setQueryData(holderQuery(input, code).queryKey, holder);
      setFound({ destination: input, name: holder.name, legalId: holder.legalId });
    },
    onError: (error) => {
      if (error instanceof APIError && error.text === "invalid key") return;
      reportError(error);
    },
  });

  if (!currency) return <Redirect href="/send-funds" />;

  const code = lookup.error instanceof APIError ? lookup.error.text : undefined;
  const error = lookup.isError
    ? code === "invalid key"
      ? copy[currency].notFound
      : t("Couldn't search this account. Please try again.")
    : destination && !valid
      ? copy[currency].invalid
      : undefined;

  function choose(chosen: string) {
    setFound(undefined);
    queryClient.setQueryData(["offramp", "destination"], chosen);
    router.navigate({ pathname: "/send-funds/cash-out-amount", params: { currency } });
  }

  return (
    <SafeView fullScreen backgroundColor="backgroundMild">
      <View gap="s5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              back(() => {
                router.replace({ pathname: "/send-funds", params: { type: "fiat" } });
              });
            }}
          />
          <Text subHeadline color="uiNeutralSecondary">
            {t("Send")} /{" "}
            <Text emphasized subHeadline primary>
              {currency}
            </Text>
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle("8950801").catch(reportError);
            }}
          />
        </XStack>

        <ScrollView flex={1}>
          <YStack gap="s3">
            <Text emphasized footnote color="uiNeutralSecondary">
              {t("Search recipient")}
            </Text>
            <TextField
              autoCapitalize="none"
              placeholder={copy[currency].placeholder}
              value={value}
              onChangeText={(text) => {
                setValue(text);
                searchRef.current += 1;
                lookup.reset();
              }}
            />
            {!error && !!copy[currency].hint && (
              <Text secondary caption>
                {copy[currency].hint}
              </Text>
            )}
            {error && (
              <XStack gap="s3" alignItems="center">
                <TriangleAlert size={getTokens().size.s4.val} color="uiErrorSecondary" />
                <Text secondary caption flex={1}>
                  {error}
                </Text>
              </XStack>
            )}
          </YStack>
        </ScrollView>

        <Button
          primary
          loading={lookup.isPending}
          disabled={!valid || lookup.isPending}
          onPress={() => {
            searchRef.current += 1;
            lookup.mutate({ input: destination, code: currency, search: searchRef.current });
          }}
        >
          <Button.Text>{destination ? t("Search account") : t("Enter recipient's information")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>

      <ModalSheet
        open={!!found}
        onClose={() => {
          setFound(undefined);
        }}
      >
        <SafeView backgroundColor="backgroundSoft" paddingHorizontal="s5" paddingVertical="s7">
          <YStack gap="s5">
            <Text emphasized headline primary>
              {t("Account found")}
            </Text>
            {found && (
              <XStack
                role="button"
                aria-label={found.name}
                gap="s3_5"
                alignItems="center"
                paddingHorizontal="s4"
                paddingVertical="s4_5"
                borderRadius="r5"
                borderWidth={1}
                borderColor="borderNeutralSoft"
                backgroundColor="backgroundSoft"
                cursor="pointer"
                opacity="press:0.7"
                tabIndex={0}
                onPress={() => {
                  choose(found.destination);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  choose(found.destination);
                }}
              >
                <View width="s7" height="s7" borderRadius="r3" justifyContent="center" alignItems="center">
                  <Landmark size={getTokens().iconSize.lg.val} color="iconBrandDefault" />
                </View>
                <YStack flex={1} gap="s3_5">
                  <Text emphasized subHeadline primary numberOfLines={1}>
                    {found.name}
                  </Text>
                  <Text footnote secondary numberOfLines={1}>
                    {destinationLabel(found.destination, currency)} {found.destination}
                  </Text>
                  {found.legalId && (
                    <Text footnote secondary numberOfLines={1}>
                      {found.legalId}
                    </Text>
                  )}
                </YStack>
                <ChevronRight size={getTokens().iconSize.lg.val} color="iconBrandDefault" />
              </XStack>
            )}
          </YStack>
        </SafeView>
      </ModalSheet>
    </SafeView>
  );
}
