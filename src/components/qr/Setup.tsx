import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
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
import { startPayKYC } from "../../utils/persona";
import { APIError } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useBack from "../../utils/useBack";
import useTimeZone from "../../utils/useTimeZone";
import Animation from "../shared/Animation";
import IconButton from "../shared/IconButton";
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
  const { data: pay, refetch, isError, isFetching, isStale } = useQuery(availabilityOptions(timeZone));
  const unavailable = !isStale && !!pay && !pay.available && !pay.step;
  const { resume } = useLocalSearchParams();
  const resuming = resume === "1" && router.canGoBack();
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

  useEffect(() => {
    if (unavailable) toast.warning(t("Pay with QR is not available for your account."), { duration: 3000 });
  }, [t, unavailable]);

  function close() {
    back(() => {
      router.replace("/(main)/(home)");
    });
  }

  const { mutate: addDocument, isPending: starting } = useMutation({
    async mutationFn() {
      const result = await startPayKYC();
      if (result.status === "error") throw new Error("pay document inquiry failed");
      return result.status === "complete";
    },
    onSuccess(submitted) {
      if (!submitted) return;
      setVerifying(true);
      refetch().catch(reportError);
    },
    onError(error) {
      if (error instanceof APIError && error.code === 400 && error.text === "processing") {
        setVerifying(true);
        return;
      }
      reportError(error);
      if (error instanceof APIError && error.text === "failed") setSupport(true);
      else if (
        error instanceof APIError &&
        (error.text === "already approved" || error.text === "not started" || error.text === "not supported")
      )
        refetch().catch(reportError);
      else errorToast(error, t("Something went wrong. Please try again."));
    },
  });

  if (pay?.available) return resuming ? null : <Redirect href="/qr" />;
  if (unavailable) return <Redirect href="/(main)/(home)" />;
  if (!pay?.step) {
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

  return (
    <SafeView fullScreen>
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
                {t("Add your ID or passport to pay with QR")}
              </Text>
              <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                {t("Merchants need a national ID or passport to accept the payment.")}
              </Text>
            </YStack>
          </YStack>
        </ScrollView>
        {support && (
          <YStack gap="s3">
            <Text caption color="uiErrorSecondary" textAlign="center">
              {t("We couldn’t verify your document. Contact support so we can check what happened.")}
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
          disabled={starting}
          loading={starting}
          onPress={() => {
            addDocument();
          }}
        >
          <Button.Text>{t("Add document")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}
