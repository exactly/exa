import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { setStringAsync } from "expo-clipboard";

import { toast } from "@tamagui/toast";
import { getTokens, Spinner, XStack, YStack } from "tamagui";

import { keepPreviousData, useIsMutating, useMutation, useQuery } from "@tanstack/react-query";
import { useConnection } from "wagmi";

import shortenHex from "@exactly/common/shortenHex";

import Image from "./Image";
import ModalSheet, { Scroll, ScrollView } from "./ModalSheet";
import SafeView from "./SafeView";
import SearchInput from "./SearchInput";
import Skeleton from "./Skeleton";
import Button from "./StyledButton";
import Text from "./Text";
import View from "./View";
import Logo from "../../assets/images/logo.svg";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { Copy } from "../../generated/icons/Copy";
import { Download } from "../../generated/icons/Download";
import { ExternalLink } from "../../generated/icons/ExternalLink";
import { QrCode } from "../../generated/icons/QrCode";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { Wallet as WalletIcon } from "../../generated/icons/Wallet";
import errorToast from "../../utils/errorToast";
import openApp from "../../utils/openApp";
import reportError, { classifyError } from "../../utils/reportError";
import useOutage from "../../utils/useOutage";
import ownerConfig from "../../utils/wagmi/owner";
import {
  cancel,
  choose,
  connectWallet,
  extend,
  forget,
  launch,
  pair,
  settle,
  stay,
  walletsOptions,
  type Handoff,
  type Wallet,
} from "../../utils/wallet";
import QR from "../add-funds/QR";

import type { AuthMethod } from "../../utils/queryClient";
import type { Credential } from "@exactly/common/validation";

export default function WalletSheet() {
  const { data: handoff = idle } = useQuery<Handoff>({ queryKey: ["wallet", "handoff"] });
  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
  const { connector } = useConnection({ config: ownerConfig });
  const signing =
    useIsMutating({ mutationKey: ["auth"] }) > 0 && method === "siwe" && connector?.id === "walletConnect";
  const [hidden, setHidden] = useState(false);
  if (hidden && !signing) setHidden(false);
  const open = !!handoff.open || !!handoff.cancel || !!handoff.lost || (signing && !hidden);
  const [shown, setShown] = useState(handoff);
  if (open && shown !== handoff) setShown(handoff);
  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (handoff.open) settle(false);
        else if (handoff.cancel) cancel();
        else {
          forget();
          setHidden(true);
        }
      }}
      dismissible={!handoff.transaction}
      scrollsUnderInset
    >
      <Scroll>
        <SafeView
          borderTopLeftRadius="r4"
          borderTopRightRadius="r4"
          backgroundColor="backgroundSoft"
          paddingHorizontal="s5"
          paddingTop="web:s5"
        >
          {shown.open ? (
            shown.wallet ? (
              <Connection handoff={shown} wallet={shown.wallet} />
            ) : (
              <Picker handoff={shown} />
            )
          ) : shown.lost && !shown.cancel ? (
            <Lost />
          ) : (
            <Approval handoff={shown} />
          )}
        </SafeView>
      </Scroll>
    </ModalSheet>
  );
}

function Picker({ handoff: { failed, uri } }: { handoff: Handoff }) {
  const { t } = useTranslation();
  const [code, setCode] = useState(!phone);
  const offline = useOutage() === "internet" && failed !== "unapproved";
  const extensions = ownerConfig.connectors.filter(({ id, type }) => type === "injected" && id !== "injected");
  const { mutate } = useMutation({
    mutationFn: extend,
    onError: (error) => {
      if (classifyError(error).walletRejected) return;
      errorToast(error, t("Something went wrong. Please try again."));
      reportError(error);
    },
  });
  return (
    <YStack gap="s5">
      <YStack gap="s3">
        <Text primary title3>
          {t("Connect your wallet")}
        </Text>
        <Text secondary subHeadline>
          {code
            ? offline
              ? t("We’ll connect when you’re back online.")
              : t("Scan this code with your wallet app.")
            : t("Choose the app where you keep your assets.")}
        </Text>
      </YStack>
      {extensions.length > 0 && (
        <YStack>
          {extensions.map((connector) => (
            <Row
              key={connector.uid}
              icon={connector.icon}
              title={connector.name}
              onPress={() => {
                mutate(connector);
              }}
            />
          ))}
        </YStack>
      )}
      {code ? <Code failed={failed} offline={offline} uri={uri} /> : <Wallets />}
      {phone && (
        <Button
          transparent
          onPress={() => {
            setCode(!code);
          }}
        >
          <Button.Text>{code ? t("Choose a wallet on this phone") : t("Use a wallet on another device")}</Button.Text>
          <Button.Icon>{code ? <WalletIcon /> : <QrCode />}</Button.Icon>
        </Button>
      )}
    </YStack>
  );
}

function Code({ failed, offline, uri }: Pick<Handoff, "failed" | "uri"> & { offline: boolean }) {
  const { t } = useTranslation();
  if (failed) {
    return (
      <YStack gap="s4">
        {!offline && (
          <Text secondary subHeadline>
            {failed === "unreachable"
              ? t("Check your connection, then try again.")
              : t("The connection wasn’t approved.")}
          </Text>
        )}
        <Button primary onPress={pair}>
          <Button.Text>{t("Try again")}</Button.Text>
          <Button.Icon>
            <RefreshCw />
          </Button.Icon>
        </Button>
      </YStack>
    );
  }
  return (
    <YStack gap="s4">
      {uri ? (
        <QR data={uri} size={264}>
          {(size) => (
            <View
              width={size}
              height={size}
              borderRadius="r1"
              backgroundColor="grayscaleLight12"
              alignItems="center"
              justifyContent="center"
            >
              <Logo width={size / 2} height={size / 2} color={getTokens().color.grayscaleLight1.val} />
            </View>
          )}
        </QR>
      ) : (
        <View alignSelf="center">
          <Skeleton width={264} height={264} />
        </View>
      )}
      <Button
        transparent
        disabled={!uri}
        onPress={() => {
          if (!uri) return;
          setStringAsync(uri)
            .then(() => toast.success(t("Link copied"), { duration: 2000 }))
            .catch(reportError);
        }}
      >
        <Button.Text>{t("Copy link")}</Button.Text>
        <Button.Icon>
          <Copy />
        </Button.Icon>
      </Button>
    </YStack>
  );
}

function Wallets() {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(value.trim()), 300);
    return () => clearTimeout(timer);
  }, [value]);
  const {
    data: wallets,
    isError,
    isFetching,
  } = useQuery({
    ...walletsOptions(search),
    placeholderData: keepPreviousData,
  });
  return (
    <YStack gap="s4">
      <SearchInput placeholder={t("Search wallets")} value={value} onChangeText={setValue} />
      <ScrollView
        height={320}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
      >
        {wallets?.map((wallet) => (
          <Row
            key={wallet.id}
            icon={wallet.icon}
            title={wallet.name}
            subtitle={wallet.installed ? t("Installed") : undefined}
            onPress={() => {
              choose(wallet);
            }}
          />
        ))}
        {!wallets && !isError && isFetching
          ? Array.from({ length: 5 }, (_, index) => (
              <XStack key={index} gap="s3" alignItems="center" height="s9">
                <Skeleton width={40} height={40} radius={12} />
                <Skeleton width={140} height={16} />
              </XStack>
            ))
          : null}
        {!isFetching && !wallets?.length && (
          <>
            {!isError && (
              <Text secondary subHeadline paddingVertical="s4">
                {t("No wallets found")}
              </Text>
            )}
            <Row
              title={t("Another wallet app")}
              onPress={() => {
                choose({ id: "other", name: "" });
              }}
            />
          </>
        )}
      </ScrollView>
    </YStack>
  );
}

function Row({
  icon,
  title,
  subtitle,
  onPress,
}: {
  icon?: string;
  onPress: () => void;
  subtitle?: string;
  title: string;
}) {
  return (
    <XStack
      gap="s3"
      alignItems="center"
      height="s9"
      cursor="pointer"
      opacity="press:0.7"
      role="button"
      aria-label={title}
      tabIndex={0}
      onPress={onPress}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onPress();
      }}
    >
      <Badge icon={icon} />
      <YStack flex={1}>
        <Text emphasized headline primary numberOfLines={1}>
          {title}
        </Text>
        {subtitle && (
          <Text caption color="uiSuccessSecondary">
            {subtitle}
          </Text>
        )}
      </YStack>
      <ChevronRight size={20} color="uiNeutralSecondary" />
    </XStack>
  );
}

function Badge({ icon, large }: { icon?: string; large?: boolean }) {
  const size = large ? "s9" : "s7";
  const radius = large ? "r6" : "r4";
  return icon ? (
    <Image source={{ uri: icon }} width={size} height={size} borderRadius={radius} backgroundColor="backgroundMild" />
  ) : (
    <View
      width={size}
      height={size}
      borderRadius={radius}
      backgroundColor="interactiveBaseBrandSoftDefault"
      alignItems="center"
      justifyContent="center"
    >
      <WalletIcon size={large ? 40 : 24} color="iconBrandDefault" />
    </View>
  );
}

function Connection({ handoff: { failed, missing, uri }, wallet }: { handoff: Handoff; wallet: Wallet }) {
  const { t } = useTranslation();
  const { store } = wallet;
  const offline = useOutage() === "internet" && failed !== "unapproved";
  const install = store && (
    <Button
      primary={missing}
      secondary={!missing}
      onPress={() => {
        openApp(store).catch(reportError);
      }}
    >
      <Button.Text>{t("Get {{wallet}}", { wallet: wallet.name })}</Button.Text>
      <Button.Icon>
        <Download />
      </Button.Icon>
    </Button>
  );
  return (
    <YStack gap="s6">
      <Step
        icon={wallet.icon}
        waiting={!failed && !missing}
        title={
          missing
            ? t("{{wallet}} isn’t on this phone", { wallet: wallet.name })
            : offline
              ? t("You’re offline")
              : failed === "unreachable"
                ? t("We couldn’t connect")
                : failed
                  ? t("The connection wasn’t approved.")
                  : wallet.name
                    ? t("Connect in {{wallet}}", { wallet: wallet.name })
                    : t("Connect your wallet")
        }
        description={
          missing
            ? t("Install it, then come back and try again.")
            : offline
              ? t("We’ll connect when you’re back online.")
              : failed === "unreachable"
                ? t("Check your connection, then try again.")
                : failed
                  ? t("Try again, or choose another wallet.")
                  : t("Approve the connection there, then come back to Exa.")
        }
      />
      <YStack gap="s3">
        {missing && install}
        <Button
          primary={!missing || !store}
          secondary={missing && !!store}
          loading={!failed && !uri}
          disabled={!failed && !uri}
          onPress={failed ? pair : launch}
        >
          <Button.Text>
            {failed || missing
              ? t("Try again")
              : wallet.name
                ? t("Open {{wallet}}", { wallet: wallet.name })
                : t("Open your wallet")}
          </Button.Text>
          <Button.Icon>{failed || missing ? <RefreshCw /> : <ExternalLink />}</Button.Icon>
        </Button>
        {Platform.OS === "web" && install}
        <Button
          transparent
          onPress={() => {
            choose();
          }}
        >
          <Button.Text>{t("Choose another wallet")}</Button.Text>
          <Button.Icon>
            <WalletIcon />
          </Button.Icon>
        </Button>
      </YStack>
    </YStack>
  );
}

function Approval({ handoff: { cancel: pending, href, leaving } }: { handoff: Handoff }) {
  const { t } = useTranslation();
  const { data: wallet } = useQuery<Wallet>({ queryKey: ["wallet", "app"] });
  return (
    <YStack gap="s6">
      <Step
        icon={wallet?.icon}
        waiting={!leaving}
        title={
          leaving
            ? t("Reject it in your wallet first")
            : wallet?.name
              ? t("Continue in {{wallet}}", { wallet: wallet.name })
              : t("Continue in your wallet")
        }
        description={
          leaving
            ? t("This transaction is still waiting in your wallet. If you approve it there later, it will go through.")
            : wallet?.link
              ? t("Approve the request there, then come back to Exa.")
              : t("Approve the request on the device where you have your wallet.")
        }
      />
      <YStack gap="s3">
        {wallet?.link && (
          <Button primary loading={!href} disabled={!href} onPress={launch}>
            <Button.Text>{t("Open {{wallet}}", { wallet: wallet.name })}</Button.Text>
            <Button.Icon>
              <ExternalLink />
            </Button.Icon>
          </Button>
        )}
        {leaving && !wallet?.link && (
          <Button primary onPress={stay}>
            <Button.Text textAlign="center">{t("Keep waiting")}</Button.Text>
          </Button>
        )}
        <Button transparent disabled={!pending} onPress={cancel}>
          <Button.Text textAlign="center">{leaving ? t("Cancel anyway") : t("Cancel")}</Button.Text>
        </Button>
      </YStack>
    </YStack>
  );
}

function Lost() {
  const { t } = useTranslation();
  const { data: wallet } = useQuery<Wallet>({ queryKey: ["wallet", "app"] });
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  return (
    <YStack gap="s6">
      <Step
        icon={wallet?.icon}
        waiting={false}
        title={t("Reconnect your wallet")}
        description={t("{{wallet}} was disconnected. Connect it again to approve payments and transfers.", {
          wallet: shortenHex(credential?.credentialId ?? ""),
        })}
      />
      <YStack gap="s3">
        <Button
          primary
          onPress={() => {
            connectWallet().catch(reportError);
          }}
        >
          <Button.Text>{t("Reconnect")}</Button.Text>
          <Button.Icon>
            <WalletIcon />
          </Button.Icon>
        </Button>
        <Button transparent onPress={forget}>
          <Button.Text textAlign="center">{t("Not now")}</Button.Text>
        </Button>
      </YStack>
    </YStack>
  );
}

function Step({
  description,
  icon,
  title,
  waiting,
}: {
  description: string;
  icon?: string;
  title: string;
  waiting: boolean;
}) {
  return (
    <YStack gap="s5" alignItems="center" paddingTop="s5">
      <Badge icon={icon} large />
      <YStack gap="s3">
        <Text primary title3 centered>
          {title}
        </Text>
        <Text secondary subHeadline centered>
          {description}
        </Text>
      </YStack>
      <View height="s6">{waiting && <Spinner size="small" color="uiBrandSecondary" />}</View>
    </YStack>
  );
}

const idle: Handoff = {};
const phone = Platform.OS !== "web" || /Android|iPhone|iPad|iPod/.test(globalThis.navigator.userAgent);
