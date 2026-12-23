import React, { useState } from "react";
import type { ComponentProps } from "react";
import { StyleSheet } from "react-native";
import { Easing, LinearTransition, useReducedMotion } from "react-native-reanimated";
import { Carousel } from "react-native-reanimated-carousel";

import { LinearGradient } from "expo-linear-gradient";
import { useRouter } from "expo-router";

import { useTheme, View } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { isBase } from "@exactly/common/generated/chain";
import { BASE_PRODUCT_ID } from "@exactly/common/panda";

import BenefitCard from "./BenefitCard";
import BenefitSheet from "./BenefitSheet";
import BusinessImage from "../../assets/images/business.webp";
import ExaLogo from "../../assets/images/exa-logo.svg";
import exaPromo from "../../assets/images/exa-promo.svg";
import PaxLogo from "../../assets/images/pax.svg";
import PaxImage from "../../assets/images/pax.webp";
import TokenizedStocksImage from "../../assets/images/tokenized-stocks.webp";
import BankAccountImage from "../../assets/images/us-eu-bank-account.webp";
import VisaBaseImage from "../../assets/images/visa-base.webp";
import VisaLogo from "../../assets/images/visa.svg";
import VisaImage from "../../assets/images/visa.webp";
import { Banknote } from "../../generated/icons/Banknote";
import { CreditCard } from "../../generated/icons/CreditCard";
import { Landmark } from "../../generated/icons/Landmark";
import { isPromoActive } from "../../utils/promo";
import { getRampProviders, origin } from "../../utils/server";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import { businessOrigin } from "../auth/SignInDialog";
import AnimatedView from "../shared/AnimatedView";
import Image from "../shared/Image";
import Skeleton from "../shared/Skeleton";
import ThemedSvg from "../shared/ThemedSvg";

import type { CardDetails } from "../../utils/server";

function ExaBackground() {
  return (
    <View style={StyleSheet.absoluteFill} backgroundColor="backgroundBrand">
      <ThemedSvg xml={exaPromo} width="100%" height="100%" preserveAspectRatio="xMaxYMid meet" />
    </View>
  );
}

function RasterBackground({ source }: { source: ComponentProps<typeof Image>["source"] }) {
  const theme = useTheme();
  const brandColor = theme.interactiveBaseBrandDefault.val;
  return (
    <>
      <Image source={source} style={StyleSheet.absoluteFill} contentFit="cover" />
      <LinearGradient
        colors={[brandColor, `${brandColor}00`]}
        locations={[0.2444, 0.7542]}
        start={{ x: 0, y: 0.5 }}
        end={{ x: 1, y: 0.5 }}
        style={StyleSheet.absoluteFill}
      />
    </>
  );
}

function IllustrationBackground({ source }: { source: ComponentProps<typeof Image>["source"] }) {
  return (
    <View style={StyleSheet.absoluteFill} backgroundColor="uiBrandSecondary">
      <Image source={source} position="absolute" top="s3_5" right="s3_5" width={136} height={136} />
    </View>
  );
}

const BENEFITS = [
  {
    id: "exa" as const,
    partner: "Exa Card",
    title: "Pay Later in 3 at 0% interest",
    logo: ExaLogo,
    Background: ExaBackground,
    linkText: "Choose installments",
  },
  {
    id: "accounts" as const,
    partner: "Virtual bank accounts",
    title: "Send and receive USD and EUR",
    logo: ExaLogo,
    Background: () => <IllustrationBackground source={BankAccountImage} />,
    linkText: "Create account",
  },
  {
    id: "business" as const,
    partner: "Exa for Business",
    title: "Financial tools for your company",
    longTitle: "Financial services for your company",
    logo: ExaLogo,
    Background: () => (
      <View style={StyleSheet.absoluteFill} backgroundColor="backgroundBrand">
        <Image
          source={BusinessImage}
          contentFit="contain"
          position="absolute"
          top={0}
          right={0}
          bottom={0}
          width="40%"
        />
      </View>
    ),
    linkText: "Learn more",
    image: BusinessImage,
    features: [
      {
        icon: Landmark,
        title: "US bank account",
        description: "Open a bank account for your company to send and receive USD.",
      },
      {
        icon: CreditCard,
        title: "Visa Corporate cards for your team",
        description: "Spend worldwide anywhere Visa is accepted, with no spending limit.",
      },
      {
        icon: Banknote,
        title: "Fund it your way",
        description: "Deposit from a bank account or bring your digital assets. Your money, your choice.",
      },
    ],
    buttonText: "Create business account",
    url: businessOrigin,
    external: true,
  },
  {
    id: "stocks" as const,
    partner: "Stocks",
    title: "Tokenized stocks are here!",
    logo: ExaLogo,
    Background: () => <IllustrationBackground source={TokenizedStocksImage} />,
    linkText: "Start investing",
  },
  {
    id: "pax" as const,
    partner: "Pax Assistance",
    title: "Discounts on travel insurance",
    longTitle: "Exclusive discounts on travel insurance",
    descriptions: [
      "Stay safe around the world. Pay with the Exa Card to get exclusive discounts on Pax Assistance's insurance plans.",
    ],
    logo: PaxLogo,
    Background: () => <RasterBackground source={PaxImage} />,
    buttonText: "Go to Pax Assistance",
    url: "https://www.paxassistance.com/exacard",
    external: true,
  },
  {
    id: "visa" as const,
    partner: "Visa",
    title: "Visa Signature benefits",
    longTitle: "Visa Signature Exa Card benefits",
    descriptions: [
      "A world of benefits.",
      "Your Visa Signature Exa Card comes with multiple benefits including car rental discounts, travel assistance, and more.",
      "Learn more about all Visa Signature benefits.",
    ],
    logo: VisaLogo,
    Background: () => (
      <RasterBackground
        source={
          useQuery<CardDetails>({ queryKey: ["card", "details"] }).data?.productId === BASE_PRODUCT_ID
            ? VisaBaseImage
            : VisaImage
        }
      />
    ),
    linkText: "Learn more",
    buttonText: "Go to Visa",
    url: "https://help.exactly.app/{language}/articles/11172343-visa-signature-benefits-with-your-exa-card",
  },
];

export type Benefit = (typeof BENEFITS)[number];

const styles = StyleSheet.create({
  overflow: { overflow: "visible" },
});

export default function BenefitsSection({
  onExaPress,
  onStocksPress,
}: {
  onExaPress?: () => void;
  onStocksPress?: () => void;
}) {
  const router = useRouter();
  const reducedMotion = useReducedMotion();
  const { approved: isKYCApproved } = useKYC();
  const isBusiness = useIsBusiness();
  const { data: country } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/add-funds`;
  const { data: providers, isLoading } = useQuery({
    queryKey: ["ramp", "providers", country, redirectURL],
    queryFn: () => getRampProviders(country, redirectURL),
    enabled: !!country && !isBase,
    staleTime: Infinity,
  });
  const bridge = providers?.bridge.status;
  const benefits = BENEFITS.filter(({ id }) => {
    switch (id) {
      case "business":
        return !isBusiness && !isBase && !!businessOrigin;
      case "exa":
        return isKYCApproved && isPromoActive() && !!onExaPress;
      case "accounts":
        return !!providers?.bridge.on.currencies.some((item) => typeof item === "string");
      case "stocks":
        return !!onStocksPress;
      default:
        return isKYCApproved;
    }
  }).map((benefit) =>
    benefit.id === "accounts" && bridge === "ACTIVE" ? { ...benefit, linkText: "View accounts" } : benefit,
  );
  const [selectedBenefit, setSelectedBenefit] = useState<Benefit>();
  const [sheetOpen, setSheetOpen] = useState(false);

  const [width, setWidth] = useState(0);
  const itemWidth = Math.max(width - 40, 250);
  const scrollable = benefits.length > 1;

  if (!isLoading && benefits.length === 0) return null;
  return (
    <>
      <AnimatedView
        layout={LinearTransition}
        backgroundColor="backgroundSoft"
        paddingVertical="s4_5"
        borderTopWidth={1}
        borderBottomWidth={1}
        borderColor="borderNeutralSoft"
      >
        <View
          height={HEIGHT}
          overflow="hidden"
          alignItems="center"
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        >
          {width === 0 ? undefined : isLoading ? (
            <Skeleton width={itemWidth - 8} height={HEIGHT} radius={12} />
          ) : (
            <Carousel
              style={[styles.overflow, { width: itemWidth, height: HEIGHT }]}
              contentContainerStyle={styles.overflow}
              itemSize={itemWidth}
              data={benefits}
              scrollEnabled={scrollable}
              loop={scrollable}
              autoplay={scrollable && !reducedMotion}
              autoplayInterval={5000}
              animation={{ type: "timing", duration: 512, easing: Easing.bezier(0.7, 0, 0.3, 1) }}
              onConfigurePanGesture={(gesture) => {
                gesture.config.touchAction = "pan-y";
                gesture.activeOffsetX([-10, 10]).failOffsetY([-5, 5]);
              }}
              renderItem={({ item }) => (
                <View paddingHorizontal="s2">
                  <BenefitCard benefit={item} onPress={() => open(item)} />
                </View>
              )}
            />
          )}
        </View>
      </AnimatedView>
      <BenefitSheet benefit={selectedBenefit} open={sheetOpen} onClose={() => setSheetOpen(false)} />
    </>
  );

  function open(benefit: Benefit) {
    switch (benefit.id) {
      case "exa":
        onExaPress?.();
        return;
      case "accounts":
        router.push(isKYCApproved ? { pathname: "/add-funds", params: { type: "fiat" } } : "/add-funds/welcome");
        return;
      case "stocks":
        onStocksPress?.();
        return;
    }
    if (benefit.id === "visa") (globalThis as { stallHome?: boolean }).stallHome = true;
    setSelectedBenefit(benefit);
    setSheetOpen(true);
  }
}

const HEIGHT = 160;
