import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { Separator, XStack, YStack } from "tamagui";

import chain from "@exactly/common/generated/chain";

import calendarRollover from "../../assets/images/calendar-rollover.svg";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Calendar } from "../../generated/icons/Calendar";
import { CirclePercent } from "../../generated/icons/CirclePercent";
import { Siren } from "../../generated/icons/Siren";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useRolloverCheck from "../../utils/useRolloverCheck";
import Hero from "../shared/Hero";
import ModalSheet from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";

export default function RolloverIntroSheet({
  payment,
  onClose,
}: {
  onClose: () => void;
  payment?: { chainId: number; maturity: string };
}) {
  const router = useRouter();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [displayPayment, setDisplayPayment] = useState(payment);
  const { checking, check, cancel } = useRolloverCheck(displayPayment?.chainId ?? chain.id);

  if (payment) {
    if (payment !== displayPayment) setDisplayPayment(payment);
    if (!open) setOpen(true);
  }

  const close = useCallback(() => {
    cancel();
    setOpen(false);
    onClose();
  }, [cancel, onClose]);

  useEffect(() => cancel, [cancel, displayPayment]);

  const navigate = useCallback(() => {
    check()
      .then((ok) => {
        if (!ok) return;
        queryClient.setQueryData<boolean>(["settings", "rollover-intro-shown"], true);
        close();
        router.navigate({
          pathname: "/roll-debt",
          params: { maturity: displayPayment?.maturity, chainId: displayPayment && String(displayPayment.chainId) },
        });
      })
      .catch(reportError);
  }, [check, close, router, displayPayment]);

  return (
    <ModalSheet open={open} onClose={close} scrollsUnderInset>
      <Hero ratio={2} picture={<ThemedSvg xml={calendarRollover} width="100%" height="100%" />}>
        <Separator height={1} borderColor="borderNeutralSoft" />
        <YStack gap="s7" paddingTop="s6" paddingHorizontal="s5">
          <YStack gap="s4_5">
            <Text primary emphasized title3>
              {t("Refinance your debt")}
            </Text>
            <Text secondary subHeadline>
              {t(
                "Roll over your debt to avoid penalties and gain more time to repay. It’s a smart way to manage your cash flow and possibly reduce your rate.",
              )}
            </Text>
          </YStack>
          <YStack gap="s4">
            <XStack gap="s3" alignItems="center" justifyContent="center">
              <Siren strokeWidth={2.5} color="uiBrandSecondary" />
              <Text color="uiBrandSecondary" emphasized subHeadline>
                {t("Avoid penalties by extending your deadline")}
              </Text>
            </XStack>
            <XStack gap="s3" alignItems="center" justifyContent="center">
              <CirclePercent strokeWidth={2.5} color="uiBrandSecondary" />
              <Text color="uiBrandSecondary" emphasized subHeadline>
                {t("Refinance at a better rate")}
              </Text>
            </XStack>
            <XStack gap="s3" alignItems="center" justifyContent="center">
              <Calendar strokeWidth={2.5} color="uiBrandSecondary" />
              <Text color="uiBrandSecondary" emphasized subHeadline>
                {t("Get more time to repay")}
              </Text>
            </XStack>
          </YStack>
          <Button primary loading={checking} onPress={navigate}>
            <Button.Text>{t("Review refinance details")}</Button.Text>
            <Button.Icon>
              <ArrowRight />
            </Button.Icon>
          </Button>
        </YStack>
      </Hero>
    </ModalSheet>
  );
}
