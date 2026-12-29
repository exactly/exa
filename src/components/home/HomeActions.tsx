import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { XStack } from "tamagui";

import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowUpRight } from "../../generated/icons/ArrowUpRight";
import { HandCoins } from "../../generated/icons/HandCoins";
import { Repeat } from "../../generated/icons/Repeat";
import Button from "../shared/StyledButton";

export default function HomeActions({ deployed, funded }: { deployed: boolean; funded: boolean }) {
  const unlocked = deployed || funded;
  const router = useRouter();
  const { t } = useTranslation();
  const actions = useMemo(
    () => [
      { key: "deposit", title: t("Deposit"), Icon: ArrowDownToLine },
      { key: "send", title: t("Send", { context: "home" }), Icon: ArrowUpRight },
      ...(unlocked ? [{ key: "swap" as const, title: t("Swap", { context: "home" }), Icon: Repeat }] : []),
      ...(deployed ? [{ key: "borrow" as const, title: t("Borrow", { context: "home" }), Icon: HandCoins }] : []),
    ],
    [deployed, unlocked, t],
  );
  const [column, setColumn] = useState(0);
  const [labels, setLabels] = useState<Record<string, number>>({});
  const widest = Math.max(0, ...actions.map(({ title }) => labels[title] ?? 0));
  const scale = column && widest ? Math.min(1, (column * 0.94) / widest) : 1;

  return (
    <XStack gap="s3" justifyContent="space-between" width="100%">
      {actions
        .filter(({ title }) => !labels[title])
        .map(({ title }) => (
          <Button.Label
            key={title}
            aria-hidden
            position="absolute"
            opacity={0}
            pointerEvents="none"
            fontSize={probe}
            onLayout={({ nativeEvent }) => {
              if (!nativeEvent.layout.width) return;
              setLabels((current) => ({ ...current, [title]: nativeEvent.layout.width }));
            }}
          >
            {title}
          </Button.Label>
        ))}
      {actions.map(({ key, title, Icon }) => {
        const disabled = key !== "deposit" && !unlocked;
        const handlePress = disabled
          ? undefined
          : () => {
              switch (key) {
                case "deposit":
                  router.navigate("/add-funds");
                  break;
                case "send":
                  router.navigate("/send-funds");
                  break;
                case "swap":
                  router.navigate("/swaps");
                  break;
                case "borrow":
                  router.navigate("/loan");
                  break;
              }
            };
        return (
          <Button.Column
            key={key}
            primary={key === "deposit"}
            secondary={key !== "deposit"}
            disabled={disabled}
            flex={1}
            flexBasis={0}
            aria-label={title}
            onPress={handlePress}
            onLayout={({ nativeEvent }) => {
              setColumn(nativeEvent.layout.width);
            }}
          >
            <Button width="100%" padding="s3_5" justifyContent="center" minHeight="auto" aria-hidden>
              <Button.Icon>
                <Icon />
              </Button.Icon>
            </Button>
            <Button.Label fontSize={probe * scale}>{title}</Button.Label>
          </Button.Column>
        );
      })}
    </XStack>
  );
}

const probe = 14;
