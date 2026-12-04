import React, { useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, Spinner, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Contact } from "../../generated/icons/Contact";
import { PencilLine } from "../../generated/icons/PencilLine";
import { QrCode } from "../../generated/icons/QrCode";
import { Settings } from "../../generated/icons/Settings";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { bridgeMethods, isValidCurrency } from "../../utils/currencies";
import { presentArticle } from "../../utils/intercom";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import sameName from "../../utils/sameName";
import { APIError, deleteExternalAccount, getRampProviders, listExternalAccounts, origin } from "../../utils/server";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import AddFundsOption from "../add-funds/AddFundsOption";
import Blocky from "../shared/Blocky";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Recipients() {
  const business = useIsBusiness();
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useInsets();
  const { currency, provider } = useLocalSearchParams();
  const panda = provider === "panda" ? provider : undefined;
  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/send-funds`;
  const { data: providers } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: provider === "bridge" && (business || !!countryCode),
  });
  const replaced =
    provider === "bridge" &&
    typeof currency === "string" &&
    !!providers &&
    "replacedCurrencies" in providers.bridge &&
    !!(providers.bridge.replacedCurrencies?.off as readonly string[] | undefined)?.includes(currency);

  const {
    data: allRecipients,
    isPending,
    isError,
  } = useQuery({
    queryKey: ["ramp", "external-accounts", panda],
    queryFn: () => listExternalAccounts(panda),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteExternalAccount(id, panda),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["ramp", "external-accounts", panda] }).catch(reportError);
      toast.success(t("Contact deleted"), { duration: 2000 });
    },
    meta: {
      toast: (error) => [
        error instanceof APIError && error.text === "withdrawal in progress"
          ? t("Can't delete this contact while a withdrawal is in progress.")
          : t("Couldn't delete the contact. Please try again."),
        { duration: 3000 },
      ],
    },
    onError: (error) => {
      if (!(error instanceof APIError && error.text === "withdrawal in progress")) reportError(error);
    },
  });

  if (typeof currency !== "string" || !isValidCurrency(currency) || (provider !== "bridge" && !panda)) {
    return <Redirect href="/send-funds" />;
  }

  const method = currency in bridgeMethods ? bridgeMethods[currency] : undefined;

  const recipients = allRecipients?.filter((recipient) => recipient.currency === currency) ?? [];

  return (
    <SafeView fullScreen backgroundColor="backgroundMild" paddingBottom="s0">
      <View gap="s5" fullScreen padded paddingBottom="s0">
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) router.back();
              else router.replace("/send-funds");
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Send / {{currency}}", { currency })}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925774" : "8950801").catch(reportError);
            }}
          />
        </XStack>
        <ScrollView flex={1} contentContainerStyle={{ paddingBottom: insets.bottom + getTokens().space.s4.val }}>
          <YStack flex={1} gap="s5">
            <YStack gap="s3_5">
              {replaced && (
                <InfoAlert title={t("These contacts are being replaced. New contacts use the new option.")} />
              )}
              <AddFundsOption
                icon={<Settings size={24} color="iconBrandDefault" />}
                title={t("Transfer to a new beneficiary")}
                subtitle={method ? t("Via {{method}}", { method: t(method) }) : t("Add new beneficiary")}
                onPress={() => {
                  router.push({
                    pathname: "/send-funds/new-recipient",
                    params: { currency, provider: replaced ? "panda" : provider },
                  });
                }}
              />
              {currency === "BRL" && (
                <>
                  <Text footnote color="uiNeutralPlaceholder">
                    {t("or")}
                  </Text>
                  <AddFundsOption
                    icon={<QrCode size={24} color="iconBrandDefault" />}
                    title={t("Scan QR code")}
                    onPress={() => {
                      router.push({
                        pathname: "/send-funds/new-recipient",
                        params: { currency, provider, scan: "1" },
                      });
                    }}
                  />
                </>
              )}
            </YStack>
            <YStack gap="s3_5" paddingHorizontal="s3_5">
              <XStack gap="s2" alignItems="center">
                <Contact size={16} color="interactiveBaseBrandDefault" />
                <Text emphasized footnote color="uiNeutralSecondary">
                  {t("Contacts")}
                </Text>
              </XStack>
              {isPending ? (
                <Skeleton width="100%" height={64} />
              ) : isError ? (
                <View
                  margin="s2"
                  borderRadius="r3"
                  backgroundColor="uiNeutralTertiary"
                  padding="s3_5"
                  alignSelf="center"
                >
                  <Text textAlign="center" subHeadline color="uiNeutralSecondary">
                    {t("Couldn't load your contacts. Please try again.")}
                  </Text>
                </View>
              ) : recipients.length === 0 ? (
                <View margin="s2" alignSelf="center">
                  <Text textAlign="center" subHeadline color="uiNeutralSecondary">
                    {t("You don't have any contacts yet.")}
                  </Text>
                </View>
              ) : (
                <YStack gap="s3_5">
                  {recipients.map((recipient) => (
                    <RecipientRow
                      key={recipient.id}
                      recipient={recipient}
                      fallbackBank={method ? t("Via {{method}}", { method: t(method) }) : t("Bank account")}
                      deleting={deleteMutation.isPending && deleteMutation.variables === recipient.id}
                      onSelect={() => {
                        if (recipient.addressValid === false) {
                          toast.warning(
                            "inReview" in recipient
                              ? t("Your bank details are under review. Try again later.")
                              : panda
                                ? t("These bank details can't be used. Contact support.")
                                : t("This contact needs review before you can send."),
                            { duration: 3000 },
                          );
                          return;
                        }
                        router.push({
                          pathname: "/send-funds/send-amount",
                          params: { currency, provider, contactId: recipient.id },
                        });
                      }}
                      onEdit={
                        panda && currency !== "USD"
                          ? undefined
                          : () => {
                              router.push({
                                pathname: "/send-funds/edit-recipient",
                                params: { id: recipient.id, currency, provider },
                              });
                            }
                      }
                      onDelete={() => {
                        deleteMutation.mutate(recipient.id);
                      }}
                    />
                  ))}
                </YStack>
              )}
            </YStack>
          </YStack>
        </ScrollView>
      </View>
    </SafeView>
  );
}

function RecipientRow({
  recipient,
  fallbackBank,
  deleting,
  onSelect,
  onEdit,
  onDelete,
}: {
  deleting: boolean;
  fallbackBank: string;
  onDelete: () => void;
  onEdit?: () => void;
  onSelect: () => void;
  recipient: {
    addressValid?: boolean;
    bankName?: string;
    id: string;
    ownerName: string;
    verifiedBank?: string;
    verifiedName?: string;
  };
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <XStack
      alignItems="center"
      gap="s3"
      paddingBottom="s3_5"
      borderBottomWidth={1}
      borderBottomColor="borderNeutralSoft"
      opacity={deleting ? 0.5 : 1}
    >
      <XStack
        flex={1}
        alignItems="center"
        gap="s3"
        cursor="pointer"
        opacity="press:0.7"
        onPress={deleting ? undefined : onSelect}
      >
        <View borderRadius="r_0" overflow="hidden">
          <Blocky seed={recipient.id} />
        </View>
        <YStack flex={1} gap="s1">
          <Text subHeadline primary>
            {recipient.verifiedName ?? recipient.ownerName}
          </Text>
          {recipient.verifiedName && !sameName(recipient.verifiedName, recipient.ownerName) && (
            <Text caption color="uiNeutralSecondary">
              {t("Saved as {{name}}", { name: recipient.ownerName })}
            </Text>
          )}
          <Text caption color="uiNeutralSecondary">
            {recipient.verifiedBank ?? recipient.bankName ?? fallbackBank}
          </Text>
        </YStack>
      </XStack>
      {deleting ? (
        <Spinner color="uiNeutralSecondary" />
      ) : (
        <>
          {recipient.addressValid === false && <TriangleAlert size={16} color="uiWarningSecondary" />}
          <IconButton
            icon={PencilLine}
            size={16}
            color="interactiveBaseBrandDefault"
            aria-label={t("Edit contact")}
            onPress={() => {
              setOpen(true);
            }}
          />
        </>
      )}
      <ModalSheet open={open} onClose={() => setOpen(false)}>
        <YStack gap="s4" backgroundColor="backgroundSoft" paddingTop="s6" paddingHorizontal="s5">
          {onEdit && (
            <Button
              primary
              onPress={() => {
                setOpen(false);
                onEdit();
              }}
            >
              <Button.Text>{t("Edit contact")}</Button.Text>
              <Button.Icon>
                <PencilLine size={20} />
              </Button.Icon>
            </Button>
          )}
          <Text
            emphasized
            footnote
            textAlign="center"
            color="uiErrorSecondary"
            cursor="pointer"
            opacity="press:0.7"
            onPress={() => {
              setOpen(false);
              onDelete();
            }}
          >
            {t("Delete contact")}
          </Text>
        </YStack>
      </ModalSheet>
    </XStack>
  );
}
