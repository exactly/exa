import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import { availabilityOptions } from "./RateSheet";
import Status from "./Status";
import faceId from "../../assets/images/face-id.svg";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Headset } from "../../generated/icons/Headset";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import errorToast from "../../utils/errorToast";
import { present } from "../../utils/intercom";
import { startMantecaKYC } from "../../utils/persona";
import queryClient, { APIError } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { addPayTaxId, startPayDocument } from "../../utils/server";
import useBack from "../../utils/useBack";
import useDraft from "../../utils/useDraft";
import useTimeZone from "../../utils/useTimeZone";
import Animation from "../shared/Animation";
import IconButton from "../shared/IconButton";
import NumberInput from "../shared/NumberInput";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function Setup() {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  const timeZone = useTimeZone();
  const { data: pay, refetch, isError, isFetching } = useQuery(availabilityOptions(timeZone));
  const { resume } = useLocalSearchParams();
  const resuming = resume === "1" && router.canGoBack();
  const restored = useDraft("qr/setup/tin", (): string => tin);
  const [tin, setTin] = useState(restored ?? "");
  const [invalid, setInvalid] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [support, setSupport] = useState(false);

  useEffect(() => {
    if (!verifying) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refetch().catch(reportError);
    });
    return () => {
      subscription.remove();
    };
  }, [verifying, refetch]);

  useEffect(() => {
    if (pay?.available && resuming) router.back();
  }, [pay?.available, resuming, router]);

  function close() {
    back(() => {
      router.replace("/(main)/(home)");
    });
  }

  const { mutate: addTaxId, isPending: adding } = useMutation({
    mutationFn: () => addPayTaxId(tin),
    onSuccess(availability) {
      queryClient.setQueryData(availabilityOptions(timeZone).queryKey, availability);
    },
    onError(error) {
      if (error instanceof APIError && error.text === "bad tax id") {
        setInvalid(true);
        return;
      }
      reportError(error);
      if (error instanceof APIError && error.text === "tax id exists") setSupport(true);
      else if (error instanceof APIError && error.text === "not needed") refetch().catch(reportError);
      else errorToast(error, t("Something went wrong. Please try again."));
    },
  });

  const { mutate: addDocument, isPending: starting } = useMutation({
    async mutationFn() {
      const started = await startPayDocument();
      if ("code" in started) return true;
      const result = await startMantecaKYC(started);
      if (result.status === "error") throw new Error("pay document inquiry failed");
      return result.status === "complete";
    },
    onSuccess(submitted) {
      if (!submitted) return;
      setVerifying(true);
      refetch().catch(reportError);
    },
    onError(error) {
      reportError(error);
      if (error instanceof APIError && error.text === "failed") setSupport(true);
      else if (error instanceof APIError && error.text === "not needed") refetch().catch(reportError);
      else errorToast(error, t("Something went wrong. Please try again."));
    },
  });

  if (pay?.available) return resuming ? null : <Redirect href="/qr" />;
  if (pay && !pay.step) return <Redirect href="/(main)/(home)" />;
  if (!pay) {
    return (
      <SafeView fullScreen>
        {isError ? (
          <Status
            variant="error"
            title={t("Something’s not working as expected")}
            description={t("Try again in a moment")}
            onClose={close}
          >
            <Button
              primary
              width="100%"
              disabled={isFetching}
              loading={isFetching}
              onPress={() => {
                refetch().catch(reportError);
              }}
            >
              <Button.Text>{t("Try again")}</Button.Text>
              <Button.Icon>
                <RefreshCw />
              </Button.Icon>
            </Button>
          </Status>
        ) : (
          <Status variant="pending" title={t("Please wait...")} onClose={close} />
        )}
      </SafeView>
    );
  }

  if (verifying) {
    return (
      <SafeView fullScreen>
        <Status
          variant="pending"
          title={t("We’re verifying your document")}
          description={t("You’ll be able to pay with QR once it’s verified.")}
          onClose={close}
        />
      </SafeView>
    );
  }

  const tax = pay.step === "cuit";
  return (
    <SafeView fullScreen keyboard>
      <View gap="s4_5" fullScreen padded>
        <IconButton alignSelf="flex-start" icon={ArrowLeft} aria-label={t("Back")} onPress={close} />
        <ScrollView flex={1}>
          <YStack flex={1} padding="s4" gap="s6" justifyContent="center">
            <Animation
              name="verify"
              width="70%"
              aspectRatio={1}
              alignSelf="center"
              fallback={
                <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center">
                  <ThemedSvg xml={faceId} width="100%" height="100%" />
                </View>
              }
            />
            <YStack gap="s4">
              <Text title emphasized textAlign="center" color="interactiveTextBrandDefault">
                {tax ? t("Add your CUIT or CUIL to pay with QR") : t("Add your ID or passport to pay with QR")}
              </Text>
              <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                {tax
                  ? t("Merchants need your tax ID to accept the payment.")
                  : t("Merchants need a national ID or passport to accept the payment.")}
              </Text>
            </YStack>
            {tax && (
              <YStack gap="s2">
                <NumberInput
                  aria-label={t("CUIT or CUIL")}
                  placeholder="00-00000000-0"
                  value={tin}
                  onChangeText={(value) => {
                    setTin(value);
                    setInvalid(false);
                  }}
                />
                {invalid && (
                  <Text caption color="uiErrorSecondary">
                    {t("This CUIT or CUIL isn’t valid. Check the number and try again.")}
                  </Text>
                )}
              </YStack>
            )}
          </YStack>
        </ScrollView>
        {support && (
          <YStack gap="s3">
            <Text caption color="uiErrorSecondary" textAlign="center">
              {tax
                ? t("We couldn’t add this CUIT or CUIL. Contact support so we can check what happened.")
                : t("We couldn’t verify your document. Contact support so we can check what happened.")}
            </Text>
            <Button
              transparent
              onPress={() => {
                present().catch(reportError);
              }}
            >
              <Button.Text>{t("Contact support")}</Button.Text>
              <Button.Icon>
                <Headset />
              </Button.Icon>
            </Button>
          </YStack>
        )}
        <Button
          primary
          disabled={tax ? tin.replaceAll(/\D/g, "").length !== 11 || adding : starting}
          loading={adding || starting}
          onPress={() => {
            if (tax) addTaxId();
            else addDocument();
          }}
        >
          <Button.Text>{tax ? t("Continue") : t("Add document")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}
