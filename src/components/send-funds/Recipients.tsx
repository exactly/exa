import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { ContactField } from "expo-contacts";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, Spinner, XStack, YStack } from "tamagui";

import { keyDetector } from "@pix.js/qrcode";
import { useMutation, useQuery } from "@tanstack/react-query";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Contact } from "../../generated/icons/Contact";
import { Mail } from "../../generated/icons/Mail";
import { PencilLine } from "../../generated/icons/PencilLine";
import { QrCode } from "../../generated/icons/QrCode";
import { Settings } from "../../generated/icons/Settings";
import { Smartphone } from "../../generated/icons/Smartphone";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { bridgeMethods, isValidCurrency } from "../../utils/currencies";
import { presentArticle } from "../../utils/intercom";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import sameName from "../../utils/sameName";
import { APIError, deleteExternalAccount, listExternalAccounts } from "../../utils/server";
import useBack from "../../utils/useBack";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import usePickContact, { legacy } from "../../utils/usePickContact";
import AddFundsOption from "../add-funds/AddFundsOption";
import Blocky from "../shared/Blocky";
import IconButton from "../shared/IconButton";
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
  const back = useBack();
  const insets = useInsets();
  const { currency, provider } = useLocalSearchParams();
  const [choices, setChoices] = useState<{ key?: string; name: string; phone: boolean }[]>();

  const {
    data: allRecipients,
    isPending,
    isError,
  } = useQuery({
    queryKey: ["ramp", "external-accounts"],
    queryFn: listExternalAccounts,
  });

  const deleteMutation = useMutation({
    mutationFn: deleteExternalAccount,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["ramp", "external-accounts"] }).catch(reportError);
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

  const { mutate: pick, isPending: picking } = usePickContact(({ fullName, phones = [], emails = [] }) => {
    const name = fullName ?? "";
    const keys = [
      ...new Set([
        ...phones.flatMap(({ number }) => {
          const mobile = /^(?:(?:\+|00)?55)?(?:0(?:\d{2})?)?([1-9]{2}9\d{8})$/.exec(
            (number ?? "").replaceAll(/[^\d+]/g, ""),
          )?.[1];
          return mobile ? [`+55${mobile}`] : [];
        }),
        ...emails
          .map(({ address }) => (address ?? "").trim().toLowerCase())
          .filter((address) => keyDetector.isEmail(address)),
      ]),
    ];
    if (keys.length > 1) setChoices(keys.map((key) => ({ key, name, phone: keyDetector.isPhone(key) })));
    else if (keys[0]) fill(name, keys[0]);
    else toast.warning(t("This contact has no Pix key to use. Choose another contact."), { duration: 3000 });
  });

  function select({ id, addressValid }: { addressValid?: boolean; id: string }) {
    if (addressValid === false) {
      toast.warning(t("This contact needs review before you can send."), { duration: 3000 });
      return;
    }
    router.navigate({
      pathname: "/send-funds/send-amount",
      params: { currency: String(currency), provider, contactId: id },
    });
  }

  function fill(name: string, key: string) {
    const saved = queryClient.getQueryData<Record<string, string>>(["contacts", "offramp", "pix"])?.[key];
    const recipient = allRecipients?.find(({ id }) => id === saved);
    if (recipient) {
      select(recipient);
      return;
    }
    queryClient.setQueryData(["draft", `send-funds/new-recipient/${String(currency)}`], {
      values: { accountOwnerName: name, account_pixKey: key },
    });
    router.navigate({
      pathname: "/send-funds/new-recipient",
      params: { currency: String(currency), provider, contact: "1" },
    });
  }

  if (typeof currency !== "string" || !isValidCurrency(currency) || provider !== "bridge") {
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
              back(() => {
                router.replace("/send-funds");
              });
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
              <AddFundsOption
                icon={<Settings size={24} color="iconBrandDefault" />}
                title={t("Transfer to a new beneficiary")}
                subtitle={method ? t("Via {{method}}", { method: t(method) }) : t("Add new beneficiary")}
                onPress={() => {
                  router.navigate({ pathname: "/send-funds/new-recipient", params: { currency, provider } });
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
                      router.navigate({
                        pathname: "/send-funds/new-recipient",
                        params: { currency, provider, scan: "1" },
                      });
                    }}
                  />
                  {Platform.OS !== "web" && (
                    <AddFundsOption
                      icon={<Contact size={24} color="iconBrandDefault" />}
                      title={t("Send to a phone contact")}
                      subtitle={t("Pix to a phone number or email")}
                      disabled={picking}
                      onPress={() => {
                        if (legacy) setChoices([true, false].map((phone) => ({ name: "", phone })));
                        else pick([ContactField.PHONES, ContactField.EMAILS]);
                      }}
                    />
                  )}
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
                        select(recipient);
                      }}
                      onEdit={() => {
                        router.navigate({
                          pathname: "/send-funds/edit-recipient",
                          params: { id: recipient.id, currency, provider },
                        });
                      }}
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
      <ModalSheet
        open={!!choices}
        onClose={() => {
          setChoices(undefined);
        }}
      >
        <SafeView backgroundColor="backgroundSoft" paddingHorizontal="s5" paddingTop="s7">
          <YStack gap="s5">
            <Text emphasized headline primary>
              {t("Which Pix key do you want to use?")}
            </Text>
            <YStack gap="s3_5">
              {choices?.map(({ key, name, phone }) => {
                const Icon = phone ? Smartphone : Mail;
                const kind = t(phone ? "Phone number" : "Email");
                return (
                  <AddFundsOption
                    key={key ?? kind}
                    icon={<Icon size={24} color="iconBrandDefault" />}
                    title={key?.replace(/^(\+55)(\d{2})(\d{5})/, "$1 $2 $3-") ?? kind}
                    subtitle={key && kind}
                    onPress={() => {
                      setChoices(undefined);
                      if (key) fill(name, key);
                      else pick([phone ? ContactField.PHONES : ContactField.EMAILS]);
                    }}
                  />
                );
              })}
            </YStack>
          </YStack>
        </SafeView>
      </ModalSheet>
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
  onEdit: () => void;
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
