import React, { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Keyboard } from "react-native";

import { useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { AnimatePresence, getTokens, ScrollView, Spinner, XStack, YStack, type TamaguiElement } from "tamagui";

import { ChainType } from "@lifi/sdk";
import { useForm, useStore } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { getConnection } from "@wagmi/core";
import { safeParse } from "valibot";
import { useConnection } from "wagmi";

import chain from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";
import { Address } from "@exactly/common/validation";

import AdvancedSheet from "./AdvancedSheet";
import ContactSheet from "./ContactSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ArrowUp } from "../../generated/icons/ArrowUp";
import { Check } from "../../generated/icons/Check";
import { Contact as ContactIcon } from "../../generated/icons/Contact";
import { Pencil } from "../../generated/icons/Pencil";
import { Plus } from "../../generated/icons/Plus";
import { QrCode } from "../../generated/icons/QrCode";
import { Search } from "../../generated/icons/Search";
import { Settings } from "../../generated/icons/Settings";
import { Wallet } from "../../generated/icons/Wallet";
import { X } from "../../generated/icons/X";
import ensOptions, { ensName } from "../../utils/ensOptions";
import { chainTypeOf, lifiChainsOptions, receiverSchema } from "../../utils/lifi";
import queryClient, { migrateContacts } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useBack from "../../utils/useBack";
import useDraft from "../../utils/useDraft";
import useInsets from "../../utils/useInsets";
import ownerConfig from "../../utils/wagmi/owner";
import { connectWallet } from "../../utils/wallet";
import Blocky from "../shared/Blocky";
import ChainLogo from "../shared/ChainLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Spotlight from "../shared/Spotlight";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import TextInput from "../shared/TextInput";
import View from "../shared/View";

export default function ReceiverSelection() {
  const router = useRouter();
  const back = useBack();
  const insets = useInsets();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { receiver, network, asset, fromChain } = useLocalSearchParams();

  const { data: advanced } = useQuery<boolean>({ queryKey: ["settings", "advanced-mode"] });
  const { data: spotlightSeen } = useQuery<boolean>({ queryKey: ["settings", "advanced-spotlight"] });
  const { data: chains } = useQuery(lifiChainsOptions);
  const [settings, setSettings] = useState(false);
  const cogRef = useRef<TamaguiElement>(null);

  const { address: account } = useAccount();
  const { address: wallet } = useConnection({ config: ownerConfig });
  useEffect(() => migrateContacts(account), [account]);
  const { data: savedContacts } = useQuery<Contact[] | undefined>({ queryKey: ["contacts", "saved", account] });
  const { data: recentContacts } = useQuery<Contact[] | undefined>({ queryKey: ["contacts", "recent", account] });
  const [editing, setEditing] = useState<{ address: string; ens: string; list: "recent" | "saved" }>();
  const scannedRef = useRef(
    useDraft("send-funds/receiver/scan", (): undefined | { network: string; receiver: string } => scannedRef.current),
  );
  const selectionRef = useRef(0);

  function setAdvanced(enabled: boolean) {
    queryClient.setQueryData(["settings", "advanced-mode"], enabled);
    toast.success(enabled ? t("Advanced mode enabled") : t("Advanced mode disabled"));
  }

  const restored = useDraft("send-funds/receiver", (): string => value);
  const form = useForm({ defaultValues: { receiver: restored ?? "" } });
  useEffect(() => {
    if (typeof receiver !== "string") return;
    form.setFieldValue("receiver", receiver);
    selectionRef.current += 1;
    scannedRef.current = typeof network === "string" ? { network, receiver } : undefined;
    router.setParams({ receiver: undefined, network: undefined });
  }, [form, network, receiver, router]);
  const value = useStore(form.store, ({ values }) => values.receiver);
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 300);
    return () => clearTimeout(timer);
  }, [value]);
  const name = ensName(value);
  const { data: resolved, isPending: resolving } = useQuery(ensOptions(settled === value ? name : undefined, chain.id));

  const chainType = chainTypeOf(value);
  const incompatible = !advanced && !!chainType && chainType !== ChainType.EVM;
  const parsed = chainType && safeParse(receiverSchema(chainType), value);
  const target = resolved ?? (parsed?.success ? parsed.output : undefined);
  const ready = name ? !!resolved : !!chainType && !incompatible;

  function submit(to: string, type: ChainType, ens?: string) {
    selectionRef.current += 1;
    const preset = safeParse(Address, asset);
    const locked = scannedRef.current?.receiver === to ? scannedRef.current.network : undefined;
    router.navigate(
      preset.success && type === ChainType.EVM && (!locked || locked === fromChain)
        ? {
            pathname: "/send-funds/amount",
            params: {
              receiver: to,
              ens,
              chainType: type,
              network: locked,
              asset: preset.output,
              ...(typeof fromChain === "string" && { fromChain, toChain: fromChain }),
            },
          }
        : { pathname: "/send-funds/asset", params: { receiver: to, ens, chainType: type, network: locked } },
    );
  }

  return (
    <SafeView fullScreen paddingBottom="s0" keyboard>
      <View gap="s4_5" fullScreen padded paddingBottom="s0">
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
            {t("Send to")}
          </Text>
          <View ref={cogRef}>
            <IconButton
              icon={Settings}
              aria-label={t("Send settings")}
              onPress={() => {
                setSettings(true);
              }}
            />
          </View>
        </XStack>
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom + getTokens().space.s4.val }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <YStack flex={1} justifyContent="space-between" gap="s5">
            <YStack gap="s4">
              <YStack gap="s5">
                <form.Field name="receiver">
                  {({ state: { meta }, handleBlur, handleChange }) => (
                    <YStack gap="s2">
                      <XStack
                        alignItems="center"
                        gap="s2"
                        paddingLeft="s3_5"
                        borderWidth={1}
                        borderColor="borderNeutralSoft"
                        borderRadius="r3"
                        overflow="hidden"
                      >
                        <Search size={20} color="uiNeutralPlaceholder" />
                        <TextInput
                          flex={1}
                          borderWidth={0}
                          backgroundColor="transparent"
                          placeholder={t("Enter ENS or wallet address")}
                          placeholderTextColor="uiNeutralPlaceholder"
                          value={value}
                          onChangeText={handleChange}
                          onBlur={handleBlur}
                          autoCapitalize="none"
                        />
                        {name && resolving ? (
                          <View
                            width="s7"
                            height="s7"
                            backgroundColor="backgroundMild"
                            alignItems="center"
                            justifyContent="center"
                          >
                            <Spinner size="small" color="uiBrandSecondary" />
                          </View>
                        ) : value ? (
                          <View
                            padding="s3"
                            backgroundColor="backgroundMild"
                            cursor="pointer"
                            opacity="press:0.7"
                            role="button"
                            aria-label={t("Clear")}
                            onPress={() => {
                              handleChange("");
                            }}
                          >
                            <X size={24} color="iconBrandDefault" />
                          </View>
                        ) : (
                          <View
                            padding="s3"
                            backgroundColor="backgroundMild"
                            cursor="pointer"
                            opacity="press:0.7"
                            role="button"
                            aria-label={t("Scan QR code")}
                            onPress={() => {
                              router.navigate("/send-funds/qr");
                            }}
                          >
                            <QrCode size={24} color="iconBrandDefault" />
                          </View>
                        )}
                      </XStack>
                      {name && !resolved && !resolving ? (
                        <Text padding="s3" footnote color="uiErrorSecondary">
                          {t("No address found for {{name}}", { name })}
                        </Text>
                      ) : !name && value && meta.isBlurred && !chainType ? (
                        <Text padding="s3" footnote color="uiErrorSecondary">
                          {t("Invalid receiver address")}
                        </Text>
                      ) : undefined}
                    </YStack>
                  )}
                </form.Field>
                <AnimatePresence>
                  {advanced && (
                    <XStack
                      key="advanced"
                      transition={{ preset: "default", properties: "opacity, transform" }}
                      opacity="enter:0 exit:0"
                      transform="enter:translateY(-8px) exit:translateY(-8px)"
                      gap="s2"
                      alignSelf="center"
                      alignItems="center"
                      paddingHorizontal="s3_5"
                      paddingVertical="s3"
                      borderRadius="r3"
                      backgroundColor="backgroundStrong"
                    >
                      <Text caption2 secondary>
                        {t("Advanced mode on.")}
                      </Text>
                      <Text
                        emphasized
                        caption2
                        brand
                        textDecorationLine="underline"
                        role="button"
                        cursor="pointer"
                        opacity="press:0.7"
                        onPress={() => {
                          setAdvanced(false);
                        }}
                      >
                        {t("Turn off")}
                      </Text>
                    </XStack>
                  )}
                </AnimatePresence>
                {incompatible && (
                  <View padding="s3_5" borderRadius="r3" backgroundColor="interactiveBaseErrorSoftDefault">
                    <Text caption2 color="uiErrorSecondary">
                      {t("This is a {{network}} address. Turn on Advanced mode to send to other networks.", {
                        network: chains?.find((item) => item.chainType === chainType)?.name ?? "",
                      })}{" "}
                      <Text
                        emphasized
                        caption2
                        brand
                        textDecorationLine="underline"
                        role="link"
                        cursor="pointer"
                        opacity="press:0.7"
                        onPress={() => {
                          setAdvanced(true);
                        }}
                      >
                        {t("Turn it on")}
                      </Text>
                    </Text>
                  </View>
                )}
              </YStack>
              {!!target && (
                <YStack gap="s4">
                  <XStack
                    gap="s3"
                    alignItems="center"
                    cursor="pointer"
                    opacity="press:0.7"
                    role="button"
                    aria-label={name ?? target}
                    onPress={() => {
                      submit(target, chainType ?? ChainType.EVM, name);
                    }}
                  >
                    <View padding="s3" borderRadius="r3" backgroundColor="backgroundMild">
                      <Wallet size={20} color="uiNeutralPrimary" />
                    </View>
                    <Text flex={1} subHeadline primary mono={!name} numberOfLines={1}>
                      {name ?? shortenHex(target, 6, 6)}
                    </Text>
                    <Check size={16} color="uiSuccessSecondary" />
                  </XStack>
                  {!savedContacts?.some(({ address }) => address === target) && (
                    <XStack
                      gap="s3"
                      alignItems="center"
                      cursor="pointer"
                      opacity="press:0.7"
                      role="button"
                      aria-label={t("Save contact")}
                      onPress={() => {
                        queryClient.setQueryData<Contact[] | undefined>(["contacts", "saved", account], (old) => [
                          { address: target, chainType: chainType ?? ChainType.EVM, ens: name ?? "" },
                          ...(old ?? []),
                        ]);
                        toast.success(t("Contact saved successfully"), { duration: 2000 });
                      }}
                    >
                      <View padding="s3" borderRadius="r3" backgroundColor="backgroundMild">
                        <Plus size={20} color="interactiveOnBaseBrandSoft" />
                      </View>
                      <Text subHeadline primary>
                        {t("Save contact")}
                      </Text>
                    </XStack>
                  )}
                </YStack>
              )}
              {!value && (
                <YStack gap="s6">
                  <XStack
                    gap="s3"
                    alignItems="center"
                    cursor="pointer"
                    opacity="press:0.7"
                    role="button"
                    aria-label={t("Your wallet")}
                    onPress={() => {
                      if (wallet) {
                        submit(wallet, ChainType.EVM);
                        return;
                      }
                      connectWallet()
                        .then((connected) => {
                          const { address } = getConnection(ownerConfig);
                          if (connected && address) submit(address, ChainType.EVM);
                        })
                        .catch(reportError);
                    }}
                  >
                    <View padding="s3" borderRadius="r3" backgroundColor="backgroundMild">
                      <Wallet size={20} color="uiNeutralPrimary" />
                    </View>
                    <YStack gap="s2" flex={1}>
                      <Text subHeadline primary>
                        {t("Your wallet")}
                      </Text>
                      <Text caption secondary numberOfLines={1}>
                        {wallet ? shortenHex(wallet, 6, 6) : t("MetaMask, Trust Wallet, and more")}
                      </Text>
                    </YStack>
                  </XStack>
                  {(
                    [
                      {
                        title: t("Contacts"),
                        contacts: savedContacts,
                        list: "saved",
                      },
                      {
                        title: t("Recent"),
                        contacts: recentContacts,
                        list: "recent",
                      },
                    ] as const
                  ).map(({ title, contacts, list }) =>
                    contacts?.length ? (
                      <YStack key={title} gap="s5">
                        <XStack gap="s3" alignItems="center">
                          <ContactIcon size={16} color="uiNeutralSecondary" />
                          <Text flex={1} subHeadline color="uiNeutralSecondary">
                            {title}
                          </Text>
                          {list === "recent" && (
                            <XStack
                              gap="s2"
                              alignItems="center"
                              cursor="pointer"
                              opacity="press:0.7"
                              role="button"
                              aria-label={t("Clear all")}
                              onPress={() => {
                                queryClient.setQueryData<Contact[]>(["contacts", "recent", account], []);
                                toast.success(t("Recent contacts cleared"), { duration: 2000 });
                              }}
                            >
                              <Text emphasized footnote brand>
                                {t("Clear all")}
                              </Text>
                              <X size={16} color="interactiveBaseBrandDefault" />
                            </XStack>
                          )}
                        </XStack>
                        <YStack gap="s5">
                          {contacts.map((contact) => (
                            <XStack
                              key={contact.address}
                              gap="s3"
                              alignItems="center"
                              cursor="pointer"
                              opacity="press:0.7"
                              role="button"
                              aria-label={contact.ens || contact.address}
                              onPress={() => {
                                const type = contact.chainType ?? ChainType.EVM;
                                if (type !== ChainType.EVM && !advanced) setAdvanced(true);
                                if (contact.ens) {
                                  const current = ++selectionRef.current;
                                  queryClient
                                    .fetchQuery(ensOptions(contact.ens, chain.id))
                                    .then((address) => {
                                      if (current === selectionRef.current)
                                        submit(address ?? contact.address, type, contact.ens);
                                    })
                                    .catch(() => {
                                      if (current === selectionRef.current) submit(contact.address, type, contact.ens);
                                    });
                                } else {
                                  submit(contact.address, type);
                                }
                              }}
                            >
                              <View>
                                <View borderRadius="r_0" overflow="hidden">
                                  <Blocky seed={contact.address} />
                                </View>
                                {!!contact.chainType && contact.chainType !== ChainType.EVM && (
                                  <View
                                    position="absolute"
                                    bottom={-2}
                                    right={-2}
                                    borderWidth={1}
                                    borderColor="backgroundSoft"
                                    borderRadius="r_0"
                                    overflow="hidden"
                                  >
                                    <ChainLogo
                                      chainId={chains?.find((item) => item.chainType === contact.chainType)?.id}
                                      size={16}
                                    />
                                  </View>
                                )}
                              </View>
                              <YStack gap="s2" flex={1}>
                                <Text subHeadline primary>
                                  {contact.ens || shortenHex(contact.address, 6, 6)}
                                </Text>
                                {!!contact.date && (
                                  <Text caption secondary numberOfLines={1}>
                                    {t("Sent on {{date}}", {
                                      date: new Date(contact.date).toLocaleDateString(language, {
                                        month: "long",
                                        day: "numeric",
                                      }),
                                    })}
                                  </Text>
                                )}
                              </YStack>
                              {list === "recent" ? (
                                !savedContacts?.some(({ address }) => address === contact.address) && (
                                  <IconButton
                                    icon={Plus}
                                    size={16}
                                    color="uiBrandSecondary"
                                    aria-label={t("Save contact")}
                                    onPress={(event) => {
                                      event.stopPropagation();
                                      queryClient.setQueryData<Contact[] | undefined>(
                                        ["contacts", "saved", account],
                                        (old) => [
                                          { address: contact.address, chainType: contact.chainType, ens: contact.ens },
                                          ...(old ?? []),
                                        ],
                                      );
                                      toast.success(t("Contact saved successfully"), { duration: 2000 });
                                    }}
                                  />
                                )
                              ) : (
                                <IconButton
                                  icon={Pencil}
                                  size={16}
                                  color="uiBrandSecondary"
                                  aria-label={t("Edit contact")}
                                  onPress={(event) => {
                                    event.stopPropagation();
                                    Keyboard.dismiss();
                                    setEditing({ address: contact.address, ens: contact.ens, list });
                                  }}
                                />
                              )}
                            </XStack>
                          ))}
                        </YStack>
                      </YStack>
                    ) : undefined,
                  )}
                </YStack>
              )}
            </YStack>
            <Button
              primary
              disabled={!ready}
              onPress={() => {
                if (!chainType && !resolved) return;
                submit(
                  resolved ?? (parsed?.success ? parsed.output : value),
                  resolved ? ChainType.EVM : (chainType ?? ChainType.EVM),
                  resolved ? name : undefined,
                );
              }}
            >
              <Button.Text>{ready ? t("Continue") : t("Enter recipient's address")}</Button.Text>
              <Button.Icon>{ready ? <ArrowRight size={20} /> : <ArrowUp size={20} />}</Button.Icon>
            </Button>
          </YStack>
        </ScrollView>
      </View>
      <AdvancedSheet
        advanced={!!advanced}
        open={settings}
        onChange={setAdvanced}
        onClose={() => {
          setSettings(false);
        }}
      />
      {!spotlightSeen && (
        <Spotlight
          label={t("Turn on Advanced mode at any time")}
          targetRef={cogRef}
          onDismiss={() => {
            queryClient.setQueryData(["settings", "advanced-spotlight"], true);
          }}
          onPress={() => {
            setSettings(true);
          }}
        >
          <Text footnote centered>
            <Trans
              i18nKey="Turn on <strong>Advanced mode</strong> at any time"
              components={{ strong: <Text emphasized footnote /> }}
            />
          </Text>
        </Spotlight>
      )}
      <ContactSheet
        contact={editing}
        onClose={() => {
          setEditing(undefined);
        }}
        onDelete={() => {
          if (!editing) return;
          queryClient.setQueryData<Contact[] | undefined>(["contacts", editing.list, account], (old) =>
            old?.filter(({ address }) => address !== editing.address),
          );
          setEditing(undefined);
        }}
      />
    </SafeView>
  );
}

type Contact = { address: string; chainType?: ChainType; date?: number; ens: string };
