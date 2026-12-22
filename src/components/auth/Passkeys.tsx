import React from "react";
import { Trans, useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { XStack } from "tamagui";

import SignInDialog from "./SignInDialog";
import passkeys from "../../assets/images/passkeys.webp";
import { Key } from "../../generated/icons/Key";
import { X } from "../../generated/icons/X";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import useAuth from "../../utils/useAuth";
import { useOpen } from "../../utils/usePose";
import Animation from "../shared/Animation";
import Art from "../shared/Art";
import IconButton from "../shared/IconButton";
import Image from "../shared/Image";
import Poster from "../shared/Poster";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Passkeys() {
  const open = useOpen();
  const router = useRouter();
  const { t } = useTranslation();

  const { signIn, dialog, isPending: loading } = useAuth();

  const close = (
    <IconButton
      icon={X}
      size={25}
      color="uiNeutralSecondary"
      aria-label={t("Close")}
      onPress={() => {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace("/(auth)");
        }
      }}
    />
  );
  const text = (
    <View gap="s5" justifyContent="center">
      <Text emphasized title brand centered>
        {t("A secure and easy way to access your account")}
      </Text>
      <Text fontSize={13} color="uiNeutralSecondary" textAlign="center">
        {t(
          "To keep your account secure, Exa App uses passkeys, a passwordless authentication method protected by your device biometric verification.",
        )}
      </Text>
    </View>
  );
  const footer = (
    <View alignItems="stretch" alignSelf="stretch">
      <View flexDirection="row" alignSelf="stretch" justifyContent="center">
        <Text fontSize={11} color="uiNeutralPlaceholder">
          <Trans
            i18nKey="By continuing, I accept the <terms>Terms & Conditions</terms>"
            components={{
              terms: (
                <Text
                  role="link"
                  fontSize={11}
                  color="interactiveBaseBrandDefault"
                  onPress={() => {
                    openBrowser("https://intercom.help/exa-app/en/articles/9942510-exa-app-terms-and-conditions").catch(
                      reportError,
                    );
                  }}
                />
              ),
            }}
          />
        </Text>
      </View>
      <View>
        <View flexDirection="row" alignSelf="stretch">
          <Button
            primary
            flex={1}
            marginTop="s4"
            marginBottom="s5"
            loading={loading}
            disabled={loading}
            onPress={() => {
              if (loading) return;
              signIn({ method: "webauthn", register: true });
            }}
          >
            <Button.Text>{loading ? t("Creating account...") : t("Set passkey and create account")}</Button.Text>
            <Button.Icon>
              <Key />
            </Button.Icon>
          </Button>
        </View>
        <XStack justifyContent="center">
          <Text
            cursor="pointer"
            onPress={() => {
              router.push("/(auth)/(passkeys)/about");
            }}
            textAlign="center"
            fontSize={13}
            emphasized
            color="interactiveBaseBrandDefault"
          >
            {t("Learn more about passkeys")}
          </Text>
        </XStack>
      </View>
    </View>
  );
  const picture = (
    <Animation
      name="passkey"
      width="100%"
      height="100%"
      fallback={<Image source={passkeys} contentFit="contain" width="100%" height="100%" paddingHorizontal="s5" />}
    />
  );
  return (
    <>
      {open ? (
        <Poster header={close} picture={picture} footer={footer}>
          {text}
        </Poster>
      ) : (
        <SafeView fullScreen backgroundColor="backgroundSoft">
          <View fullScreen padded>
            <View position="absolute" right="s5" zIndex={1}>
              {close}
            </View>
            <View justifyContent="center" alignItems="center" flexGrow={1} flexShrink={1}>
              <Art width="60%" flexShrink={1}>
                {picture}
              </Art>
              {text}
            </View>
            {footer}
          </View>
        </SafeView>
      )}
      <SignInDialog {...dialog} />
    </>
  );
}
