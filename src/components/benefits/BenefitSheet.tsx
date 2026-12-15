import React from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { ExternalLink } from "../../generated/icons/ExternalLink";
import { X } from "../../generated/icons/X";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import IconButton from "../shared/IconButton";
import Image from "../shared/Image";
import ModalSheet, { Scroll } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Benefit } from "./BenefitsSection";

type BenefitSheetProperties = {
  benefit: Benefit | undefined;
  onClose: () => void;
  open: boolean;
};

export default function BenefitSheet({ benefit, open, onClose }: BenefitSheetProperties) {
  const {
    t,
    i18n: { language },
  } = useTranslation();

  if (!benefit) return null;

  const LogoComponent = benefit.logo;

  return (
    <ModalSheet open={open} onClose={onClose} scrollsUnderInset>
      <SafeView
        paddingTop="s0"
        fullScreen
        borderTopLeftRadius="r4"
        borderTopRightRadius="r4"
        backgroundColor="backgroundSoft"
      >
        <View position="absolute" top="s5" right="s5" zIndex={10}>
          <IconButton icon={X} size={25} color="uiNeutralSecondary" aria-label={t("Close")} onPress={onClose} />
        </View>
        <Scroll>
          <YStack gap="s3" paddingHorizontal="s5" paddingTop="s7">
            <YStack gap="s3" paddingBottom="s4">
              {benefit.image ? (
                <Image
                  source={benefit.image}
                  contentFit="contain"
                  width="100%"
                  aspectRatio={1}
                  maxHeight="s14"
                  alignSelf="center"
                  role="img"
                  aria-label={t(benefit.partner)}
                />
              ) : (
                <XStack alignItems="center" gap="s3">
                  <LogoComponent width={32} height={32} />
                  <Text emphasized title3>
                    {t(benefit.partner)}
                  </Text>
                </XStack>
              )}
              <Text emphasized title centered={!!benefit.image}>
                {t(benefit.longTitle ?? benefit.title)}
              </Text>
              {benefit.features && (
                <YStack gap="s5" paddingTop="s4">
                  {benefit.features.map(({ icon: Icon, title, description }) => (
                    <XStack key={title} gap="s4">
                      <Icon size={24} color="uiBrandSecondary" />
                      <YStack flex={1} gap="s2">
                        <Text emphasized headline>
                          {t(title)}
                        </Text>
                        <Text footnote secondary>
                          {t(description)}
                        </Text>
                      </YStack>
                    </XStack>
                  ))}
                </YStack>
              )}
              {benefit.descriptions && (
                <YStack gap="s4">
                  {benefit.descriptions.map((description) => (
                    <Text key={description} subHeadline secondary>
                      {t(description)}
                    </Text>
                  ))}
                </YStack>
              )}
            </YStack>
            <Button
              backgroundColor="interactiveBaseBrandDefault"
              justifyContent="space-between"
              minHeight="s9"
              padding="s4"
              onPress={() => {
                const { url, external } = benefit;
                if (!url) return;
                openBrowser(
                  url.replace("{language}", () => language.split("-", 1)[0] ?? "en"),
                  { external },
                ).catch(reportError);
              }}
            >
              <Button.Text emphasized subHeadline color="interactiveOnBaseBrandDefault">
                {benefit.buttonText ? t(benefit.buttonText) : t("Get benefit")}
              </Button.Text>
              <ExternalLink size={20} color="interactiveOnBaseBrandDefault" />
            </Button>
          </YStack>
        </Scroll>
      </SafeView>
    </ModalSheet>
  );
}
