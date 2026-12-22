import React from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import accountCreated from "../../assets/images/account-created.webp";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { useOpen } from "../../utils/usePose";
import Animation from "../shared/Animation";
import Art from "../shared/Art";
import Image from "../shared/Image";
import Poster from "../shared/Poster";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Success() {
  const { t } = useTranslation();
  const router = useRouter();
  const text = (
    <View gap="s5" justifyContent="center">
      <Text emphasized title brand centered>
        {t("Account created successfully!")}
      </Text>
    </View>
  );
  const footer = (
    <View>
      <View flexDirection="row" alignSelf="stretch">
        <Button
          primary
          flex={1}
          marginTop="s4"
          marginBottom="s5"
          onPress={() => {
            router.replace("/(main)/(home)");
          }}
        >
          <Button.Text>{t("Get started")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </View>
  );
  const confetti = <Animation name="confetti" position="absolute" top={0} left={0} right={0} height={480} />;
  if (useOpen()) {
    return (
      <>
        <Poster
          picture={<Image source={accountCreated} contentFit="contain" width="100%" height="100%" />}
          footer={footer}
        >
          {text}
        </Poster>
        {confetti}
      </>
    );
  }
  return (
    <SafeView fullScreen backgroundColor="backgroundSoft">
      <View fullScreen padded>
        <View justifyContent="center" alignItems="center" flexGrow={1} flexShrink={1}>
          <Art flexShrink={1}>
            <Image source={accountCreated} contentFit="contain" width="100%" height="100%" paddingHorizontal="s5" />
          </Art>
          {text}
        </View>
        {footer}
      </View>
      {confetti}
    </SafeView>
  );
}
