import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Linking, Platform, StyleSheet } from "react-native";
import Svg, { Path } from "react-native-svg";

import { CameraView, scanFromURLAsync, useCameraPermissions } from "expo-camera";
import { launchImageLibraryAsync } from "expo-image-picker";
import { useFocusEffect } from "expo-router";

import { getTokens, Spinner, useWindowDimensions, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Flashlight } from "../../generated/icons/Flashlight";
import { FlashlightOff } from "../../generated/icons/FlashlightOff";
import { Image } from "../../generated/icons/Image";
import { X } from "../../generated/icons/X";
import reportError from "../../utils/reportError";
import { cover } from "../../utils/update";
import useInsets from "../../utils/useInsets";
import zxing from "../../utils/zxing";
import IconButton from "../shared/IconButton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Scanner({
  children,
  error: rejection,
  onClose,
  onScan,
  paused = false,
}: {
  children?: React.ReactNode;
  error?: string;
  onClose: () => void;
  onScan: (data: string) => boolean;
  paused?: boolean;
}) {
  const { top, bottom } = useInsets();
  const windowSize = useWindowDimensions();
  const [layout, setLayout] = useState<{ height: number; width: number }>();
  const { height, width } = layout ?? windowSize;

  const [active, setActive] = useState(true);
  const [torch, setTorch] = useState(false);
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const {
    isSuccess: ready,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["zxing"],
    queryFn: zxing,
    initialData: Platform.OS === "web" ? undefined : null,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const [footer, setFooter] = useState(0);
  const [notice, setNotice] = useState(0);
  const header = top + getTokens().space.s3.val + getTokens().size["3.5"].val;
  const footerTop = height - bottom - getTokens().space.s7.val - footer - getTokens().space.s4.val;
  const alertHeight = Math.max(notice, getTokens().space.s4_5.val * 2 + getTokens().iconSize.xl.val);
  const floor =
    footerTop -
    Math.max(
      isError ? 0 : getTokens().space.s5.val + getTokens().size["3.5"].val,
      getTokens().space.s4.val + getTokens().space.s4_5.val * 2 + getTokens().iconSize.xl.val,
    );
  const side = Math.min(width, height);
  const corners = Math.min(side * (340 / 390), Math.max(floor - header, side / 4));
  const hole = corners * (288 / 340);
  const y = Math.max(
    header + (corners - hole) / 2,
    Math.min(
      header + getTokens().space.s9.val + (corners - hole) / 2,
      (height - hole) / 2,
      floor - (hole + corners) / 2,
    ),
  );
  const controls = y + (hole + corners) / 2 + getTokens().space.s5.val;
  const { t } = useTranslation();
  const {
    mutate: choose,
    data: codes,
    isError: unreadable,
    isPending: choosing,
    reset,
  } = useMutation({
    mutationFn: async () => {
      const { assets } = await launchImageLibraryAsync({ mediaTypes: ["images"] }).finally(cover({ native: true }));
      const uri = assets?.[0]?.uri;
      if (!uri) return;
      if (!ready) await refetch({ throwOnError: true });
      const results = await scanFromURLAsync(uri, ["qr"]);
      return [...new Set(results.map(({ data }) => data).filter(Boolean))];
    },
    onError: reportError,
  });
  const missed = unreadable
    ? t("We couldn't read this photo. Try another one.")
    : codes?.length === 0
      ? t("We couldn't find a QR code in this photo. Try another one.")
      : codes && codes.length > 1
        ? t("This photo has more than one QR code. Crop it and try again.")
        : undefined;
  const error = rejection ?? missed;
  const lastRef = useRef<string>(undefined);
  const handledRef = useRef(false);
  const [asked, setAsked] = useState(false);
  const ask = !!permission && !permission.granted && permission.canAskAgain && !asked;

  useEffect(() => {
    if (!ask) return;
    const uncover = cover();
    requestPermission()
      .catch(reportError)
      .finally(() => {
        uncover();
        setAsked(true);
      });
  }, [ask, requestPermission]);

  useEffect(() => {
    if (!missed) return;
    const timer = setTimeout(reset, 4000);
    return () => clearTimeout(timer);
  }, [missed, reset]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") getPermission().catch(reportError);
    });
    return () => subscription.remove();
  }, [getPermission]);

  useFocusEffect(
    useCallback(() => {
      lastRef.current = undefined;
      handledRef.current = false;
      setActive(true);
      return () => {
        setActive(false);
      };
    }, []),
  );

  function choosePhoto() {
    if (handledRef.current) return;
    choose(undefined, {
      onSuccess: ([code, another] = []) => {
        if (code === undefined || another !== undefined || !onScan(code)) return;
        handledRef.current = true;
        setActive(false);
      },
    });
  }

  if (!permission || ask) {
    return (
      <View fullScreen backgroundColor="grayscaleLight12">
        <Back onClose={onClose} />
      </View>
    );
  }
  if (!permission.granted) {
    return (
      <Denied
        choosing={choosing}
        error={error}
        onClose={onClose}
        onPhoto={choosePhoto}
        onSettings={() => {
          if (Platform.OS === "web" || permission.canAskAgain) {
            const uncover = cover();
            requestPermission().catch(reportError).finally(uncover);
          } else Linking.openSettings().catch(reportError);
        }}
      />
    );
  }
  return (
    <View
      fullScreen
      backgroundColor="backgroundSoft"
      onLayout={({ nativeEvent }) => {
        setLayout({ height: nativeEvent.layout.height, width: nativeEvent.layout.width });
      }}
    >
      {active && (
        <CameraView
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={
            ready && !paused && !choosing
              ? ({ data, cornerPoints }) => {
                  if (handledRef.current || lastRef.current === data) return;
                  if (Platform.OS !== "web" && cornerPoints.length > 0) {
                    // HACK expo-camera web reports wrong view coordinates
                    const cx = cornerPoints.reduce((sum, point) => sum + point.x, 0) / cornerPoints.length;
                    const cy = cornerPoints.reduce((sum, point) => sum + point.y, 0) / cornerPoints.length;
                    if (cx < (width - hole) / 2 || cx > (width + hole) / 2 || cy < y || cy > y + hole) return;
                  }
                  lastRef.current = data;
                  if (!onScan(data)) return;
                  handledRef.current = true;
                  setActive(false);
                }
              : undefined
          }
          facing="back"
          enableTorch={torch}
          style={styles.cameraView}
        />
      )}
      {isError ? (
        <View position="absolute" fullScreen justifyContent="center" alignItems="center">
          <YStack gap="s4" padding="s4">
            <Text subHeadline color="white" textAlign="center">
              {t("An error occurred. Please try again later.")}
            </Text>
            <Button
              secondary
              alignSelf="center"
              onPress={() => {
                refetch().catch(reportError);
              }}
            >
              <Button.Text>{t("Try again")}</Button.Text>
            </Button>
          </YStack>
        </View>
      ) : (
        <Frame corners={corners} height={height} hole={hole} width={width} x={(width - hole) / 2} y={y} />
      )}
      <YStack
        position="absolute"
        left={0}
        right={0}
        bottom={bottom + getTokens().space.s7.val}
        alignItems="center"
        gap="s4"
      >
        {error && (
          <XStack
            role="alert"
            onLayout={({ nativeEvent }) => {
              setNotice(nativeEvent.layout.height);
            }}
            alignSelf="stretch"
            marginBottom={
              !isError && footerTop - alertHeight < controls + getTokens().size["3.5"].val
                ? footerTop - controls + getTokens().space.s5.val
                : 0
            }
            alignItems="center"
            gap="s3"
            marginHorizontal="s5"
            paddingVertical="s4_5"
            paddingLeft="s3"
            paddingRight="s8"
            borderRadius="r_0"
            backgroundColor="grayscaleLight2"
            shadowColor="grayscaleLight6"
            shadowOpacity={0.6}
            shadowRadius="s4_5"
            shadowOffset={{ width: 0, height: 6 }}
          >
            <X
              size={getTokens().iconSize.xl.val}
              color="uiErrorSecondary"
              strokeWidth={getTokens().iconStroke.xxl.val}
            />
            <Text caption flex={1} color="grayscaleLight12">
              {error}
            </Text>
          </XStack>
        )}
        {children ? (
          <View
            alignItems="center"
            onLayout={({ nativeEvent }) => {
              setFooter(nativeEvent.layout.height);
            }}
          >
            {children}
          </View>
        ) : undefined}
      </YStack>
      {!isError && (
        <XStack position="absolute" top={controls} left={0} right={0} justifyContent="center" gap="s3">
          {Platform.OS !== "web" && (
            <View
              width="3.5"
              height="3.5"
              borderRadius="r_0"
              justifyContent="center"
              alignItems="center"
              backgroundColor="grayscaleLight11"
            >
              <IconButton
                icon={torch ? FlashlightOff : Flashlight}
                color={getTokens().color.grayscaleLight1.val}
                aria-label={torch ? t("Turn off flashlight") : t("Turn on flashlight")}
                onPress={() => {
                  setTorch(!torch);
                }}
              />
            </View>
          )}
          <XStack
            role="button"
            tabIndex={0}
            aria-disabled={choosing}
            disabled={choosing}
            alignItems="center"
            gap="s3"
            height="3.5"
            paddingHorizontal="s4"
            borderRadius="r_0"
            backgroundColor="grayscaleLight11"
            cursor="pointer"
            opacity="1 press:0.7"
            onPress={choosePhoto}
          >
            {choosing ? (
              <Spinner width={24} height={24} color="grayscaleLight1" />
            ) : (
              <Image size={24} color={getTokens().color.grayscaleLight1.val} />
            )}
            <Text footnote emphasized color="grayscaleLight1">
              {t("Choose a photo")}
            </Text>
          </XStack>
        </XStack>
      )}
      <Back onClose={onClose} />
    </View>
  );
}

function Back({ onClose }: { onClose: () => void }) {
  const { top } = useInsets();
  const { t } = useTranslation();
  return (
    <View position="absolute" borderRadius="r_0" backgroundColor="transparent" top={top} left="s4" padding="s3">
      <IconButton
        icon={ArrowLeft}
        color={getTokens().color.grayscaleLight1.val}
        aria-label={t("Back")}
        onBack={onClose}
      />
    </View>
  );
}

function Denied({
  choosing,
  error,
  onClose,
  onPhoto,
  onSettings,
}: {
  choosing: boolean;
  error?: string;
  onClose: () => void;
  onPhoto: () => void;
  onSettings: () => void;
}) {
  const { bottom } = useInsets();
  const { t } = useTranslation();
  return (
    <View
      fullScreen
      backgroundColor="grayscaleLight12"
      paddingHorizontal="s4"
      paddingBottom={bottom + getTokens().space.s7.val}
    >
      <YStack flex={1} justifyContent="center" paddingHorizontal="s5">
        <Text title emphasized textAlign="center" color="grayscaleLight1">
          {t("Turn on camera access in Settings to scan QR codes")}
        </Text>
        {error && (
          <Text role="alert" footnote textAlign="center" color="uiErrorSecondary" marginTop="s5">
            {error}
          </Text>
        )}
      </YStack>
      <YStack gap="s5">
        <Button primary onPress={onSettings}>
          <Button.Text>{t("Open settings")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
        <Button secondary loading={choosing} disabled={choosing} onPress={onPhoto}>
          <Button.Text>{t("Choose a photo")}</Button.Text>
          <Button.Icon>
            <Image />
          </Button.Icon>
        </Button>
        <Text
          emphasized
          footnote
          textAlign="center"
          color="interactiveBaseBrandDefault"
          role="button"
          cursor="pointer"
          onPress={onClose}
        >
          {t("Not now")}
        </Text>
      </YStack>
    </View>
  );
}

function Frame({
  corners,
  height,
  hole,
  width,
  x,
  y,
}: {
  corners: number;
  height: number;
  hole: number;
  width: number;
  x: number;
  y: number;
}) {
  const radius = getTokens().radius.r5.val;
  return (
    <>
      <Svg width={width} height={height} style={StyleSheet.absoluteFill} pointerEvents="none">
        <Path
          fill={getTokens().color.grayscaleLight12.val}
          fillOpacity={0.8}
          fillRule="evenodd"
          d={`M0 0H${width}V${height}H0Z M${x + radius} ${y}H${x + hole - radius}A${radius} ${radius} 0 0 1 ${x + hole} ${y + radius}V${y + hole - radius}A${radius} ${radius} 0 0 1 ${x + hole - radius} ${y + hole}H${x + radius}A${radius} ${radius} 0 0 1 ${x} ${y + hole - radius}V${y + radius}A${radius} ${radius} 0 0 1 ${x + radius} ${y}Z`}
        />
      </Svg>
      <View position="absolute" top={y - (corners - hole) / 2} left={(width - corners) / 2} pointerEvents="none">
        <Svg width={corners} height={corners} viewBox="0 0 340 340">
          {cornerPaths.map((d) => (
            <Path key={d} d={d} fill={getTokens().color.grayscaleLight6.val} />
          ))}
        </Svg>
      </View>
    </>
  );
}

const cornerPaths = [
  "M10 310C10 321.046 18.9543 330 30 330H57C59.7614 330 62 332.239 62 335C62 337.761 59.7614 340 57 340H30C13.4315 340 0 326.569 0 310V283C0 280.239 2.23858 278 5 278C7.76142 278 10 280.239 10 283V310Z",
  "M340 310C340 326.569 326.569 340 310 340H283C280.239 340 278 337.761 278 335C278 332.239 280.239 330 283 330H310C321.046 330 330 321.046 330 310V283C330 280.239 332.239 278 335 278C337.761 278 340 280.239 340 283V310Z",
  "M62 5C62 7.76142 59.7614 10 57 10H30C18.9543 10 10 18.9543 10 30V57C10 59.7614 7.76142 62 5 62C2.23858 62 0 59.7614 0 57V30C0 13.4315 13.4315 0 30 0H57C59.7614 0 62 2.23858 62 5Z",
  "M310 0C326.569 0 340 13.4315 340 30V57C340 59.7614 337.761 62 335 62C332.239 62 330 59.7614 330 57V30C330 18.9543 321.046 10 310 10H283C280.239 10 278 7.76142 278 5C278 2.23858 280.239 0 283 0H310Z",
];

const styles = StyleSheet.create({ cameraView: { flex: 1 } });
