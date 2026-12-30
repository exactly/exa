import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import { TextField } from "./recipientForm";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Contact as ContactIcon } from "../../generated/icons/Contact";
import { Landmark } from "../../generated/icons/Landmark";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import {
  isKey,
  keyLabel,
  offrampCurrency,
  recipientQuery,
  useOfframpOffered,
  type OfframpCurrency,
  type OfframpRecent,
  type OfframpUnsure,
} from "../../utils/offramp";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, getRecipient } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBack from "../../utils/useBack";
import useDraft from "../../utils/useDraft";
import exa from "../../utils/wagmi/exa";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function OfframpRecipient() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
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
  const restored = useDraft("send-funds/offramp-recipient", (): string => value);
  const [value, setValue] = useState(() => restored ?? "");
  const [found, setFound] = useState<{ legalId: string; name: string; to: string }>();

  const to = value.trim();
  const valid = isKey(to, currency);

  const searchRef = useRef(0);
  const lookup = useMutation({
    mutationFn: ({ input, code }: { code: OfframpCurrency; input: string; search: number }) =>
      getRecipient(input, code),
    onSuccess: (recipient, { input, code }) => {
      queryClient.setQueryData(recipientQuery(input, code).queryKey, recipient);
    },
    onError: (error) => {
      if (error instanceof APIError && error.text === "invalid key") return;
      reportError(error);
    },
  });

  const { address } = useAccount({ config: exa });
  const { data: unsure } = useQuery<null | OfframpUnsure>({ queryKey: ["offramp", "unsure", address] });
  const { offered } = useOfframpOffered(currency);
  const { data: history } = useQuery<OfframpRecent[] | undefined>({ queryKey: ["contacts", "offramp", address] });

  if (unsure) {
    return (
      <Redirect
        href={{ pathname: "/send-funds/offramp-review", params: { currency: unsure.currency, amount: unsure.amount } }}
      />
    );
  }
  if (!currency || offered === false) return <Redirect href="/send-funds" />;

  const error = lookup.isError
    ? lookup.error instanceof APIError && lookup.error.text === "invalid key"
      ? copy[currency].notFound
      : t("Couldn't search this account. Please try again.")
    : to && !valid
      ? copy[currency].invalid
      : undefined;

  const recent = history?.filter((item) => item.currency === currency) ?? [];

  function search(input: string, known?: string) {
    if (!currency) return;
    searchRef.current += 1;
    lookup.mutate(
      { input, code: currency, search: searchRef.current },
      {
        onSuccess: (recipient, { search: current }) => {
          if (current !== searchRef.current) return;
          if (recipient.name === known) choose(input);
          else setFound({ to: input, name: recipient.name, legalId: recipient.legalId });
        },
      },
    );
  }

  function choose(chosen: string) {
    setFound(undefined);
    queryClient.setQueryData(["offramp", "to"], chosen);
    router.navigate({ pathname: "/send-funds/offramp-amount", params: { currency } });
  }

  return (
    <SafeView fullScreen keyboard backgroundColor="backgroundMild">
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

        <ScrollView flex={1} keyboardShouldPersistTaps="handled">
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
          {!to && recent.length > 0 && (
            <YStack gap="s5" paddingTop="s6">
              <XStack gap="s3" alignItems="center">
                <ContactIcon size={getTokens().size.s4.val} color="uiNeutralSecondary" />
                <Text flex={1} subHeadline color="uiNeutralSecondary">
                  {t("Recent")}
                </Text>
                <XStack
                  gap="s2"
                  alignItems="center"
                  cursor="pointer"
                  opacity="press:0.7"
                  role="button"
                  aria-label={t("Clear all")}
                  onPress={() => {
                    queryClient.setQueryData<OfframpRecent[]>(["contacts", "offramp", address], (old) =>
                      old?.filter((item) => item.currency !== currency),
                    );
                    toast.success(t("Recent contacts cleared"), { duration: 2000 });
                  }}
                >
                  <Text emphasized footnote brand>
                    {t("Clear all")}
                  </Text>
                  <X size={getTokens().size.s4.val} color="interactiveBaseBrandDefault" />
                </XStack>
              </XStack>
              {recent.map((item) => (
                <XStack
                  key={item.to}
                  gap="s3_5"
                  alignItems="center"
                  cursor="pointer"
                  opacity="press:0.7"
                  role="button"
                  tabIndex={0}
                  onPress={() => {
                    search(item.to, item.name);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    search(item.to, item.name);
                  }}
                >
                  <View
                    width="s7"
                    height="s7"
                    borderRadius="r3"
                    justifyContent="center"
                    alignItems="center"
                    backgroundColor="backgroundSoft"
                  >
                    <Landmark size={getTokens().iconSize.md.val} color="iconBrandDefault" />
                  </View>
                  <YStack gap="s2" flex={1}>
                    <Text subHeadline primary numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text caption secondary numberOfLines={1}>
                      {keyLabel(item.to, currency)} {item.to}
                    </Text>
                    <Text caption secondary numberOfLines={1}>
                      {t("Sent on {{date}}", {
                        date: new Date(item.date).toLocaleDateString(language, { month: "long", day: "numeric" }),
                      })}
                    </Text>
                  </YStack>
                  <ChevronRight size={getTokens().iconSize.md.val} color="iconBrandDefault" />
                </XStack>
              ))}
            </YStack>
          )}
        </ScrollView>

        <Button
          primary
          loading={lookup.isPending}
          disabled={!valid || lookup.isPending}
          onPress={() => {
            search(to);
          }}
        >
          <Button.Text>{to ? t("Search account") : t("Enter recipient's information")}</Button.Text>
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
                  choose(found.to);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  choose(found.to);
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
                    {keyLabel(found.to, currency)} {found.to}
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
