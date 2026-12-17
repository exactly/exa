import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { getTokens, View, XStack, YStack } from "tamagui";

import chain, { chains } from "@exactly/common/generated/chain";

import Callout from "./Callout";
import ChainLogo from "./ChainLogo";
import IconButton from "./IconButton";
import ModalSheet, { Scroll } from "./ModalSheet";
import SafeView from "./SafeView";
import Skeleton from "./Skeleton";
import Text from "./Text";
import Logo from "../../assets/images/logo.svg";
import { AlertTriangle } from "../../generated/icons/AlertTriangle";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CheckCircle } from "../../generated/icons/CheckCircle";
import { Info } from "../../generated/icons/Info";
import { presentArticle } from "../../utils/intercom";
import networkNames from "../../utils/networkNames";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAllowlists, { chains as allowedChains } from "../../utils/useAllowlists";
import useIsBusiness from "../../utils/useIsBusiness";
import useReceiveNetworks, { useCardNetworks } from "../../utils/useReceiveNetworks";
import QR from "../add-funds/QR";

export default function CopyAddressSheet({
  open,
  onClose,
  address: overrideAddress,
  asset,
  network,
}: {
  address?: string;
  asset?: string;
  network?: string;
  onClose: () => void;
  open: boolean;
}) {
  const { address: accountAddress } = useAccount();
  const { t } = useTranslation();
  const address = overrideAddress ?? accountAddress;
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag scrollsUnderInset>
      <Scroll>
        <SafeView
          borderTopLeftRadius="r4"
          borderTopRightRadius="r4"
          backgroundColor="backgroundSoft"
          paddingHorizontal="s5"
          paddingTop="web:s7"
        >
          {asset ? (
            <Copied
              address={address}
              warning={t(
                "Only send {{crypto}} on {{network}}. Sending other assets or using other networks may cause permanent loss.",
                { crypto: asset, network: network ?? chain.name },
              )}
              onClose={onClose}
            />
          ) : (
            <Networks address={address} onClose={onClose} />
          )}
        </SafeView>
      </Scroll>
    </ModalSheet>
  );
}

function Networks({ address, onClose }: { address?: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [othersShown, setOthersShown] = useState(false);
  const allowlists = useAllowlists();
  const ids = useMemo(
    () => new Set(allowedChains.filter((id) => !chains.has(id) && allowlists[String(id)]?.size)),
    [allowlists],
  );
  const { networks: others, isPending } = useReceiveNetworks(ids);
  const { networks: cards, isPending: checking } = useCardNetworks();
  const cardNetworks = [...chains.values()].filter(({ id }) => cards.has(id));
  if (othersShown) {
    return (
      <YStack gap="s7">
        <YStack gap="s4">
          <XStack gap="s3" alignItems="center">
            <IconButton icon={ArrowLeft} aria-label={t("Back")} onPress={() => setOthersShown(false)} />
            <Text emphasized headline primary flex={1}>
              {t("Supported networks")}
            </Text>
          </XStack>
          <Text subHeadline secondary>
            {t(
              "You can receive assets on these networks, but they can’t be used with your Exa Card. Once they arrive, bridge or swap them in-app to a collateral asset on {{networks}}.",
              {
                networks: networkNames(
                  t,
                  cardNetworks.map(({ name }) => name),
                ),
              },
            )}
          </Text>
        </YStack>
        <XStack flexWrap="wrap" gap="s4" justifyContent="center">
          {others.map(({ id, name }) => (
            <XStack
              key={id}
              gap="s2"
              alignItems="center"
              padding="s3"
              borderWidth={1}
              borderColor="borderNeutralMild"
              borderRadius="r_0"
            >
              <ChainLogo chainId={id} size={24} />
              <Text callout secondary>
                {name}
              </Text>
            </XStack>
          ))}
        </XStack>
        <Close onPress={onClose} />
      </YStack>
    );
  }
  return (
    <Copied
      address={address}
      qr
      warning={t("Only send on supported networks. Assets sent on any other network may be lost permanently.")}
      onClose={onClose}
    >
      <YStack gap="s4" alignItems="center">
        <YStack
          alignSelf="stretch"
          alignItems="center"
          gap="s4_5"
          paddingHorizontal="s6"
          paddingVertical="s4"
          borderRadius="r4"
          backgroundColor="backgroundMild"
        >
          <Text emphasized footnote primary centered>
            {t("Exa Card works with assets on")}
          </Text>
          {checking ? (
            <Skeleton height={32} width="100%" />
          ) : (
            <XStack flexWrap="wrap" gap="s4" justifyContent="center">
              {cardNetworks.map(({ id, name }) => (
                <XStack key={id} gap="s2" alignItems="center">
                  <ChainLogo chainId={id} size={32} />
                  <Text headline secondary>
                    {name}
                  </Text>
                </XStack>
              ))}
            </XStack>
          )}
        </YStack>
        {!isPending && others.length > 0 && (
          <Pressable role="button" onPress={() => setOthersShown(true)} hitSlop={20}>
            <XStack gap="s1" alignItems="center">
              <Text footnote secondary>
                {t("{{count}} more supported networks", { count: others.length })}
              </Text>
              <Info size={16} color="uiBrandSecondary" />
            </XStack>
          </Pressable>
        )}
      </YStack>
    </Copied>
  );
}

function Copied({
  address,
  children,
  onClose,
  qr,
  warning,
}: {
  address?: string;
  children?: React.ReactNode;
  onClose: () => void;
  qr?: boolean;
  warning: string;
}) {
  const business = useIsBusiness();
  const { t } = useTranslation();
  return (
    <YStack gap="s7">
      <XStack gap="s3" alignItems="center">
        <CheckCircle size={24} color="uiSuccessSecondary" />
        <Text emphasized headline color="uiSuccessSecondary">
          {t("Address copied")}
        </Text>
      </XStack>
      {qr && address && (
        <QR data={address} size={228}>
          {(size) => (
            <View
              width={size}
              height={size}
              borderRadius="r1"
              backgroundColor="grayscaleLight12"
              alignItems="center"
              justifyContent="center"
            >
              <Logo
                width={getTokens().iconSize.md.val}
                height={getTokens().iconSize.md.val}
                color={getTokens().color.grayscaleLight1.val}
              />
            </View>
          )}
        </QR>
      )}
      <Text mono primary title2 textAlign="center">
        {address}
      </Text>
      {children}
      <Callout
        background="interactiveBaseWarningSoftDefault"
        icon={<AlertTriangle size={16} width={16} height={16} color="uiWarningSecondary" />}
      >
        <Text caption2 primary>
          {warning}{" "}
          <Text
            role="link"
            cursor="pointer"
            caption2
            color="uiWarningSecondary"
            onPress={() => {
              presentArticle(business ? "18925786" : "8950801").catch(reportError);
            }}
          >
            {t("Learn more about adding funds.")}
          </Text>
        </Text>
      </Callout>
      <Close onPress={onClose} />
    </YStack>
  );
}

function Close({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <XStack alignSelf="center">
      <Pressable role="button" onPress={onPress} hitSlop={20}>
        <Text emphasized footnote color="interactiveTextBrandDefault">
          {t("Close")}
        </Text>
      </Pressable>
    </XStack>
  );
}
