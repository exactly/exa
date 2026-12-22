import React from "react";
import { useTranslation } from "react-i18next";

import { YStack } from "tamagui";

import Article from "./Article";
import Help from "./Help";
import documents from "../../assets/images/documents.webp";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import errorToast from "../../utils/errorToast";
import { APIError } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { useOpen } from "../../utils/usePose";
import Art from "../shared/Art";
import Image from "../shared/Image";
import Poster from "../shared/Poster";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

import type useBeginKYC from "../../utils/useBeginKYC";

export default function Intro({
  beginKYC,
  beginning,
}: {
  beginKYC: ReturnType<typeof useBeginKYC>["mutate"];
  beginning: boolean;
}) {
  const { t } = useTranslation();
  const picture = <Image source={documents} contentFit="contain" width="100%" height="100%" />;
  const text = (
    <YStack gap="s4" paddingHorizontal="s4">
      <Text title emphasized textAlign="center" color="interactiveTextBrandDefault">
        {t("Add your business details")}
      </Text>
      <Text footnote textAlign="center" color="uiNeutralPlaceholder">
        {t("Your account is ready. We need a few details before you can start using it.")}
      </Text>
      <Article center id="18925751" label={t("What you need")} />
    </YStack>
  );
  const footer = (
    <YStack gap="s5">
      <Button
        primary
        disabled={beginning}
        loading={beginning}
        onPress={() => {
          beginKYC(undefined, {
            onError(error) {
              if (error instanceof APIError && error.code === 400) return;
              errorToast(error, t("Error verifying business"), { duration: 1000 });
              reportError(error);
            },
          });
        }}
      >
        <Button.Text>{t("Continue")}</Button.Text>
        <Button.Icon>
          <ArrowRight />
        </Button.Icon>
      </Button>
      <Help />
    </YStack>
  );
  if (useOpen()) {
    return (
      <Poster picture={picture} footer={footer}>
        {text}
      </Poster>
    );
  }
  return (
    <SafeView fullScreen backgroundColor="backgroundSoft">
      <View fullScreen padded gap="s7">
        <YStack flex={1} justifyContent="center" gap="s6">
          <Art>{picture}</Art>
          {text}
        </YStack>
        {footer}
      </View>
    </SafeView>
  );
}
