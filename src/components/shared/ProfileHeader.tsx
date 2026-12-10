import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { setStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";

import { getTokens, useTheme } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import CopyAddressSheet from "./CopyAddressSheet";
import IconButton from "./IconButton";
import StatusIndicator from "./StatusIndicator";
import Logo from "../../assets/images/logo.svg";
import { ClockArrowUp } from "../../generated/icons/ClockArrowUp";
import { Eye } from "../../generated/icons/Eye";
import { EyeOff } from "../../generated/icons/EyeOff";
import { Settings } from "../../generated/icons/Settings";
import openShare from "../../utils/openShare";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import usePendingOperations from "../../utils/usePendingOperations";
import Text from "../shared/Text";
import View from "../shared/View";

import type { CardDetails } from "../../utils/server";

export default function ProfileHeader() {
  const { t } = useTranslation();
  const { address } = useAccount();
  const [copyAddressShown, setCopyAddressShown] = useState(false);
  const router = useRouter();
  const theme = useTheme();
  const {
    count,
    pending,
    settled,
    proposals: { isFetching: pendingProposalsFetching },
  } = usePendingOperations();
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"] });
  const [hour, setHour] = useState(() => new Date().getHours());
  const first = hidden ? undefined : card?.displayName?.split(" ")[0];
  const greeting = first
    ? t("Hi, {{name}}", { name: first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() })
    : [t("Good evening!"), t("Good morning!"), t("Good afternoon!"), t("Good evening!")][
        Number(hour >= 5) + Number(hour >= 12) + Number(hour >= 20)
      ];
  const [initial, setInitial] = useState(greeting);
  if (initial !== undefined && initial !== greeting) setInitial(undefined);
  useEffect(() => {
    if (first) return;
    const timer = setInterval(() => setHour(new Date().getHours()), 60_000);
    return () => clearInterval(timer);
  }, [first]);
  function toggle() {
    queryClient.setQueryData(["settings", "sensitive"], !hidden);
  }
  return (
    <View padded backgroundColor="backgroundSoft">
      <View display="flex" flexDirection="row" justifyContent="space-between" gap="s4">
        <Pressable
          hitSlop={15}
          style={{ flexShrink: 1 }}
          aria-label={greeting}
          disabled={!address}
          onPress={() => {
            if (!address) return;
            setStringAsync(address)
              .then(() => {
                setCopyAddressShown(true);
              })
              .catch(async (error: unknown) => {
                reportError(error);
                await openShare({ message: address });
              })
              .catch(reportError);
          }}
        >
          <View display="flex" flexDirection="row" alignItems="center" gap="s3">
            <View position="relative">
              <View
                width="s6"
                height="s6"
                borderRadius="r_0"
                backgroundColor="uiNeutralPrimary"
                alignItems="center"
                justifyContent="center"
              >
                <Logo
                  width={getTokens().iconSize.sm.val}
                  height={getTokens().iconSize.sm.val}
                  color={theme.backgroundSoft.val}
                />
              </View>
            </View>
            <Greeting key={greeting} text={greeting} enter={initial === undefined} />
          </View>
        </Pressable>
        <View display="flex" flexDirection="row" alignItems="center" gap="s4">
          <IconButton
            icon={hidden ? EyeOff : Eye}
            color="uiNeutralSecondary"
            aria-label={hidden ? t("Show sensitive") : t("Hide sensitive")}
            onPress={toggle}
          />
          {pending + settled > 0 && (
            <Pressable
              aria-label={t("Pending operations")}
              disabled={pendingProposalsFetching && pending + settled === count}
              onPress={() => {
                router.push("/pending-proposals");
              }}
              hitSlop={15}
            >
              {pending > 0 && <StatusIndicator type="notification" />}
              <ClockArrowUp color="uiNeutralSecondary" />
            </Pressable>
          )}
          <IconButton
            icon={Settings}
            color="uiNeutralSecondary"
            aria-label={t("Settings")}
            onPress={() => {
              router.push("/settings");
            }}
          />
        </View>
      </View>
      <CopyAddressSheet
        open={copyAddressShown}
        onClose={() => {
          setCopyAddressShown(false);
        }}
      />
    </View>
  );
}

function Greeting({ enter, text }: { enter: boolean; text?: string }) {
  const [natural, setNatural] = useState<number>();
  const [width, setWidth] = useState<number>();
  return (
    <View
      transition={{ preset: "quick", properties: "opacity" }}
      opacity={enter ? "1 enter:0" : 1}
      flexDirection="row"
      flexShrink={1}
      aria-hidden
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
    >
      <Text callout emphasized numberOfLines={1} opacity={0}>
        {text}
      </Text>
      <View position="absolute" onLayout={({ nativeEvent }) => setNatural(nativeEvent.layout.width)}>
        <Text
          callout
          emphasized
          whiteSpace="nowrap"
          transformOrigin="left"
          transform={[{ scale: natural && width ? width / natural : 1 }]}
        >
          {text}
        </Text>
      </View>
    </View>
  );
}
