import React, { useRef } from "react";
import { useTranslation } from "react-i18next";

import { YStack } from "tamagui";

import { alchemyChains } from "@exactly/common/generated/chain";

import ModalSheet from "./ModalSheet";
import Button from "./StyledButton";
import Text from "./Text";
import { PresentSupportOnHide } from "./UnsupportedSheet";
import { Headset } from "../../generated/icons/Headset";
import { ThumbsUp } from "../../generated/icons/ThumbsUp";
import { deploymentMessage } from "../../utils/deployedOptions";

import type { Address } from "viem";

export default function SetupSheet({
  account,
  chainId,
  onClose,
  open,
}: {
  account?: Address;
  chainId: number;
  onClose: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const pendingMessageRef = useRef<null | string>(null);
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag>
      <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
        <YStack gap="s5" paddingTop="s7" paddingHorizontal="s5">
          <Text emphasized headline>
            {t("Your funds are safe")}
          </Text>
          <YStack gap="s4">
            <Text subHeadline color="uiNeutralSecondary">
              {t(
                "Your account on {{network}} is being set up automatically, at no cost to you. We wait for low network fees, so this can take a while.",
                { network: alchemyChains.get(chainId)?.name ?? String(chainId) },
              )}
            </Text>
            <Text subHeadline color="uiNeutralSecondary">
              {t("Your funds stay in your account, and you can use them as soon as setup ends.")}
            </Text>
          </YStack>
        </YStack>
        <YStack gap="s3" paddingHorizontal="s5">
          <Button onPress={onClose} primary width="100%">
            <Button.Text>{t("Got it!")}</Button.Text>
            <Button.Icon>
              <ThumbsUp />
            </Button.Icon>
          </Button>
          {account && (
            <Button
              transparent
              width="100%"
              onPress={() => {
                pendingMessageRef.current = deploymentMessage(t, account, chainId);
                onClose();
              }}
            >
              <Button.Text>{t("Contact support")}</Button.Text>
              <Button.Icon>
                <Headset />
              </Button.Icon>
            </Button>
          )}
        </YStack>
      </YStack>
      <PresentSupportOnHide pendingMessage={pendingMessageRef} />
    </ModalSheet>
  );
}
