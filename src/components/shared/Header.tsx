import React, { use } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { XStack } from "tamagui";

import IconButton from "./IconButton";
import Text from "./Text";
import View from "./View";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import useBack from "../../utils/useBack";
import StripContext from "../context/StripContext";

export default function Header({ title }: { title: string }) {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  return (
    <XStack justifyContent={use(StripContext) ? "flex-start" : "space-around"} alignItems="center">
      <View position="absolute" left="s0">
        <IconButton
          icon={ArrowLeft}
          aria-label={t("Back")}
          onBack={() => {
            back(() => {
              router.dismissTo("/(main)/(home)");
            });
          }}
        />
      </View>
      <Text emphasized subHeadline color="uiNeutralPrimary">
        {title}
      </Text>
    </XStack>
  );
}
