import React, { useRef } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import OnHidden from "./OnHidden";
import { ExternalLink } from "../../generated/icons/ExternalLink";
import { Headset } from "../../generated/icons/Headset";
import { QrCode } from "../../generated/icons/QrCode";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import useTimeZone from "../../utils/useTimeZone";
import { availabilityOptions } from "../qr/RateSheet";
import ModalSheet from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

import type { refusal as getRefusal } from "../../utils/server";

export default function Unavailable({
  open,
  onClose,
  message,
  refusal,
}: {
  message?: string;
  onClose: () => void;
  open: boolean;
  refusal?: ReturnType<typeof getRefusal>;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const timeZone = useTimeZone();
  const { data: pay } = useQuery({ ...availabilityOptions(timeZone), enabled: open && !!refusal });
  const messageRef = useRef<null | string>(null);
  const payable = !!refusal && (pay?.available === true || pay?.step !== undefined);
  function contact() {
    messageRef.current = message ?? t("Hi! My Exa Card is unavailable. Could you tell me more?");
    onClose();
  }
  return (
    <ModalSheet open={open} onClose={onClose}>
      <YStack gap="s7" backgroundColor="backgroundSoft">
        <YStack gap="s5" paddingTop="s7" paddingHorizontal="s5">
          <Text emphasized headline>
            {refusal === "region"
              ? t("We can’t issue cards for your ID’s issuing country or country of residence yet")
              : refusal === "account"
                ? t("We can’t issue a card for your account")
                : t("Your Exa Card is unavailable")}
          </Text>
          <Text subHeadline color="uiNeutralSecondary">
            {refusal
              ? payable
                ? t("You can still add funds, send and pay with QR.")
                : t("You can still add funds and send.")
              : t("Contact our support team for more details.")}
          </Text>
        </YStack>
        <YStack gap="s4" paddingHorizontal="s5">
          {payable ? (
            <Button
              primary
              width="100%"
              onPress={() => {
                onClose();
                router.navigate(pay.available ? "/qr" : "/qr/setup");
              }}
            >
              <Button.Text>{t("Pay with QR")}</Button.Text>
              <Button.Icon>
                <QrCode />
              </Button.Icon>
            </Button>
          ) : (
            refusal !== "region" && (
              <Button primary width="100%" onPress={contact}>
                <Button.Text>{t("Contact support")}</Button.Text>
                <Button.Icon>
                  <Headset />
                </Button.Icon>
              </Button>
            )
          )}
          {refusal === "region" && (
            <Button
              primary={!payable}
              secondary={payable}
              width="100%"
              onPress={() => {
                presentArticle("8979641").catch(reportError);
              }}
            >
              <Button.Text>{t("See supported countries")}</Button.Text>
              <Button.Icon>
                <ExternalLink />
              </Button.Icon>
            </Button>
          )}
          {(refusal === "region" || payable) && (
            <Text
              cursor="pointer"
              emphasized
              footnote
              color="interactiveBaseBrandDefault"
              textAlign="center"
              onPress={refusal === "region" ? onClose : contact}
            >
              {refusal === "region" ? t("Close") : t("Contact support")}
            </Text>
          )}
        </YStack>
      </YStack>
      <OnHidden message={messageRef} />
    </ModalSheet>
  );
}
