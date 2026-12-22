import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { cancelAnimation, Easing, useSharedValue, withTiming } from "react-native-reanimated";
import { Carousel } from "react-native-reanimated-carousel";

import { useRouter } from "expo-router";

import { useWindowDimensions } from "tamagui";

import { AddMiniApp, sdk } from "@farcaster/miniapp-sdk";
import { TimeToFullDisplay } from "@sentry/react-native";
import { useQuery } from "@tanstack/react-query";
import { array, is, string } from "valibot";

import MAX_INSTALLMENTS from "@exactly/common/MAX_INSTALLMENTS";
import tenants from "@exactly/common/tenants";

import ListItem from "./ListItem";
import Pagination from "./Pagination";
import SignInDialog from "./SignInDialog";
import calendar from "../../assets/images/calendar.webp";
import creditCard from "../../assets/images/credit-card.webp";
import earnArrow from "../../assets/images/earn-arrow.webp";
import { Headset } from "../../generated/icons/Headset";
import { LogIn } from "../../generated/icons/LogIn";
import { UserPlus } from "../../generated/icons/UserPlus";
import { loginUnidentified, present } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import { origin } from "../../utils/server";
import useAspectRatio from "../../utils/useAspectRatio";
import useAuth from "../../utils/useAuth";
import { narrow, useWindowInsets } from "../../utils/useInsets";
import usePose from "../../utils/usePose";
import ConnectSheet from "../shared/ConnectSheet";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { EmbeddingContext } from "../../utils/queryClient";

export default function Auth() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const [activeIndex, setActiveIndex] = useState(0);
  const [signUpModalOpen, setSignUpModalOpen] = useState(false);
  const [signInModalOpen, setSignInModalOpen] = useState(false);
  const playing = !signUpModalOpen && !signInModalOpen;
  const playingRef = useRef(playing);

  const progress = useSharedValue(0);
  const scrollOffset = useSharedValue(0);
  const isScrolling = useSharedValue(false);

  const { width, height, fontScale } = useWindowDimensions();
  const aspectRatio = useAspectRatio();
  const pose = usePose();
  const wide = pose === "wide";
  const split = wide || pose === "tall";
  const insets = useWindowInsets();
  const itemWidth = Math.max(
    wide ? width / 2 : Platform.OS === "web" ? height * aspectRatio : width - insets.left - insets.right,
    250,
  );

  const pages = useSyncExternalStore(
    subscribe,
    () => business ?? retail,
    () => retail,
  );
  const currentItem = pages[activeIndex] ?? pages[0];
  const layout = `${width}:${fontScale}:${i18n.language}:${pages[0].title}`;
  const [title, setTitle] = useState({ heights: {} as Record<string, number>, layout, size: 30 });
  if (title.layout !== layout) setTitle({ heights: {}, layout, size: 30 });
  const [subtitles, setSubtitles] = useState<Record<string, number>>({});
  const [stage, setStage] = useState<number>();
  const measured = pages.every((page) => page.title in title.heights && page.subtitle in subtitles);

  const { data: isMiniApp } = useQuery({ queryKey: ["is-miniapp"] });
  const { data: isOwnerAvailable, isPending: loadingOwner } = useQuery({ queryKey: ["is-owner-available"] });
  const { data: embeddingContext, isPending: loadingContext } = useQuery<EmbeddingContext>({
    queryKey: ["embedding-context"],
  });

  const startProgressAnimation = useCallback(() => {
    cancelAnimation(progress);
    progress.value = 0;
    if (playingRef.current) progress.value = withTiming(1, { duration: 5000, easing: Easing.linear });
  }, [progress]);

  const handleSnapToItem = useCallback(
    (index: number) => {
      setActiveIndex(index);
      isScrolling.value = false;
      startProgressAnimation();
    },
    [isScrolling, startProgressAnimation],
  );

  const handleProgressChange = useCallback(
    (absoluteProgress: number) => {
      const previousOffset = scrollOffset.value;
      const delta = Math.abs(absoluteProgress - previousOffset);
      scrollOffset.value = absoluteProgress;

      const nearestIndex = Math.round(absoluteProgress);
      const distanceFromRest = Math.abs(absoluteProgress - nearestIndex);
      const scrolling = distanceFromRest > 0.01 && delta > 0.001;

      if (scrolling && !isScrolling.value) {
        isScrolling.value = true;
        cancelAnimation(progress);
        progress.value = 0;
      }
    },
    [scrollOffset, isScrolling, progress],
  );

  useEffect(() => {
    playingRef.current = playing;
    startProgressAnimation();
  }, [playing, startProgressAnimation]);

  const {
    signIn,
    dialog,
    isPending: loadingAuth,
  } = useAuth(() => {
    if (isMiniApp) addMiniApp(embeddingContext).catch(reportError);
  });

  const loading = loadingAuth || loadingContext || loadingOwner;

  return (
    <SafeView
      fullScreen
      backgroundColor="backgroundSoft"
      {...(split && { padding: "s0", flexDirection: wide ? "row" : "column" })}
    >
      {!loadingContext && !embeddingContext && (
        <View
          padded
          paddingBottom="s0"
          flexDirection="row"
          justifyContent="flex-end"
          alignSelf="stretch"
          zIndex={1}
          {...(split && { position: "absolute", top: insets.top, right: insets.right })}
        >
          <IconButton
            icon={Headset}
            color="uiNeutralSecondary"
            aria-label={t("Contact support")}
            onPress={() => {
              loginUnidentified().then(present).catch(reportError);
            }}
          />
        </View>
      )}
      <View
        {...(wide ? { width: width / 2 } : { height: 0, flexGrow: 1 })}
        {...(split && {
          paddingTop: insets.top,
          paddingBottom: "s6",
          backgroundColor: "interactiveBaseBrandSoftDefault",
        })}
      >
        <View flex={1} overflow="hidden" onLayout={({ nativeEvent }) => setStage(nativeEvent.layout.height)}>
          {stage !== undefined && (
            <Carousel
              key={Platform.OS === "web" ? undefined : itemWidth}
              data={pages}
              defaultIndex={activeIndex}
              itemSize={itemWidth}
              style={{ width: itemWidth, height: stage }}
              loop
              autoplay={playing}
              autoplayInterval={5000}
              animation={{ type: "timing", duration: 512, easing: Easing.bezier(0.7, 0, 0.3, 1) }}
              onSnapToItem={handleSnapToItem}
              onProgressChange={handleProgressChange}
              renderItem={({ item, relativeProgress }) => <ListItem item={item} animationValue={relativeProgress} />}
            />
          )}
        </View>
      </View>
      <View
        padded
        flexDirection="column"
        alignSelf="stretch"
        alignItems="center"
        justifyContent="flex-end"
        {...(split && {
          width: wide ? width / 2 : undefined,
          paddingTop: "s6",
          paddingBottom: insets.bottom + 16,
          paddingRight: insets.right + 16,
        })}
      >
        <View
          flexDirection="column"
          alignSelf="stretch"
          gap="s6"
          {...(split && { maxWidth: narrow, width: "100%", alignSelf: "center" })}
        >
          <View flexDirection="row" justifyContent="center">
            <Pagination
              length={pages.length}
              scrollOffset={scrollOffset}
              progress={progress}
              isScrolling={isScrolling}
            />
          </View>
          <View gap="s3" paddingHorizontal="s5" opacity={measured ? 1 : 0}>
            <View>
              {pages.map((page) => (
                <Text
                  key={`${title.layout}:${page.title}`}
                  emphasized
                  title
                  centered
                  fontSize={title.size}
                  lineHeight={`${title.size * 1.3}px`}
                  position="absolute"
                  left="s0"
                  right="s0"
                  opacity={0}
                  pointerEvents="none"
                  aria-hidden
                  onLayout={({ nativeEvent }) => {
                    setTitle((previous) => {
                      if (previous.size !== title.size || previous.layout !== title.layout) return previous;
                      if (nativeEvent.layout.height > title.size * 2.6 * fontScale + 1 && previous.size > 20) {
                        return { ...previous, heights: {}, size: previous.size - 1 };
                      }
                      if (Math.abs((previous.heights[page.title] ?? 0) - nativeEvent.layout.height) < 1)
                        return previous;
                      return { ...previous, heights: { ...previous.heights, [page.title]: nativeEvent.layout.height } };
                    });
                  }}
                >
                  {t(page.title)}
                </Text>
              ))}
              <Text
                emphasized
                title
                centered
                fontSize={title.size}
                lineHeight={`${title.size * 1.3}px`}
                height={Math.max(title.size * 2.6 * fontScale, ...pages.map((page) => title.heights[page.title] ?? 0))}
              >
                {t(currentItem.title)}
              </Text>
            </View>
            <View>
              {pages.map((page) => (
                <Text
                  key={page.subtitle}
                  callout
                  secondary
                  centered
                  position="absolute"
                  left="s0"
                  right="s0"
                  opacity={0}
                  pointerEvents="none"
                  aria-hidden
                  onLayout={({ nativeEvent }) =>
                    setSubtitles((previous) =>
                      Math.abs((previous[page.subtitle] ?? 0) - nativeEvent.layout.height) < 1
                        ? previous
                        : { ...previous, [page.subtitle]: nativeEvent.layout.height },
                    )
                  }
                >
                  {t(page.subtitle, { max: MAX_INSTALLMENTS })}
                </Text>
              ))}
              <Text
                callout
                secondary
                centered
                height={Math.max(0, ...pages.map((page) => subtitles[page.subtitle] ?? 0))}
              >
                {t(currentItem.subtitle, { max: MAX_INSTALLMENTS })}
              </Text>
            </View>
          </View>
          <View alignItems="stretch" alignSelf="stretch" gap="s3">
            <View flexDirection="row" alignSelf="stretch">
              <Button
                primary
                loading={loading}
                disabled={loading}
                flex={1}
                alignItems="center"
                onPress={() => {
                  if (loading) return;
                  if (embeddingContext) {
                    signIn({ method: "siwe" });
                    return;
                  }
                  if (isOwnerAvailable) {
                    setSignUpModalOpen(true);
                  } else {
                    router.navigate("/passkeys");
                  }
                }}
              >
                <Button.Text>
                  {loading ? t("Please wait...") : embeddingContext ? t("Sign in") : t("Create new account")}
                </Button.Text>
                <Button.Icon>
                  <UserPlus />
                </Button.Icon>
              </Button>
            </View>
            <View flexDirection="row" justifyContent="center">
              {!embeddingContext && (
                <Button
                  transparent
                  disabled={loading}
                  flex={1}
                  alignItems="center"
                  hitSlop={15}
                  onPress={() => {
                    if (loading) return;
                    if (isOwnerAvailable) setSignInModalOpen(true);
                    else signIn({ method: "webauthn" });
                  }}
                >
                  <Button.Text>{t("I already have an account")}</Button.Text>
                  <Button.Icon>
                    <LogIn />
                  </Button.Icon>
                </Button>
              )}
            </View>
          </View>
        </View>
      </View>
      <SignInDialog {...dialog} />
      {isOwnerAvailable ? (
        <>
          <ConnectSheet
            open={signInModalOpen}
            onClose={(method) => {
              setSignInModalOpen(false);
              if (!method) return;
              signIn({ method });
            }}
            title={t("Log in")}
            description={t("Choose your preferred authentication method")}
            webAuthnText={t("Log in with Passkey")}
            siweText={t("Log in with browser wallet")}
          />
          <ConnectSheet
            open={signUpModalOpen}
            onClose={(method) => {
              setSignUpModalOpen(false);
              if (!method) return;
              if (method === "webauthn") {
                setSignUpModalOpen(false);
                router.navigate("/passkeys");
                return;
              }
              signIn({ method });
            }}
            title={t("Create account")}
            description={t("Choose your preferred authentication method")}
            webAuthnText={t("Sign up with Passkey")}
            siweText={t("Sign up with browser wallet")}
          />
        </>
      ) : null}
      <TimeToFullDisplay ready={stage !== undefined && measured} />
    </SafeView>
  );
}

async function addMiniApp(host: EmbeddingContext | undefined) {
  try {
    const capabilities = await sdk.getCapabilities().catch(() => undefined);
    if (!is(array(string()), capabilities) || !capabilities.includes("actions.addMiniApp")) return;
    await sdk.actions.addMiniApp();
  } catch (error) {
    if (error instanceof AddMiniApp.RejectedByUser) return;
    reportError(error, { level: "warning", tags: { host } });
  }
}

export type Page = {
  image: number;
  subtitle: string;
  title: string;
};

const business: [Page, ...Page[]] | undefined =
  Platform.OS === "web" && Object.hasOwn(tenants, origin)
    ? [
        {
          image: require("../../assets/images/expenses.webp") as number, // eslint-disable-line unicorn/prefer-module
          title: "One Visa card for every business expense",
          subtitle: "Pay for ads, software, and cloud services worldwide.",
        },
        {
          image: require("../../assets/images/briefcase.webp") as number, // eslint-disable-line unicorn/prefer-module
          title: "A US bank account for your business",
          subtitle: "Get account and routing numbers. No US company needed.",
        },
        {
          image: require("../../assets/images/deposits.webp") as number, // eslint-disable-line unicorn/prefer-module
          title: "Fund it your way",
          subtitle: "Deposit by ACH, wire, SEPA, or USDC. Your funds stay under your control.",
        },
      ]
    : undefined;

const retail: [Page, ...Page[]] = [
  {
    image: creditCard,
    title: "Spend your digital assets worldwide",
    subtitle: "Do it with a free Visa Signature card and a US virtual bank account.",
  },
  {
    image: calendar,
    title: "Pay later and hold your digital assets",
    subtitle: "Split any purchase into up to {{max}} fixed-rate installments.",
  },
  {
    image: earnArrow,
    title: "Your assets grow while you spend",
    subtitle: "Earn yield on your digital assets and still spend against them.",
  },
];

const subscribe = () => unsubscribe;
const unsubscribe = () => undefined;
