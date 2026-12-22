import React, { useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { XStack, YStack, type ScrollView } from "tamagui";

import CreditLine from "./CreditLine";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { presentArticle } from "../../utils/intercom";
import { refreshNetworks } from "../../utils/networkOptions";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import PaymentSheet from "../pay/PaymentSheet";
import RolloverIntroSheet from "../pay/RolloverIntroSheet";
import UpcomingPayments from "../pay/UpcomingPayments";
import Bleed from "../shared/Bleed";
import IconButton from "../shared/IconButton";
import InsetScroll from "../shared/InsetScroll";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Loans() {
  const { t } = useTranslation();
  const router = useRouter();
  const [rolloverIntro, setRolloverIntro] = useState<{ chainId: number; maturity: string }>();
  return (
    <SafeView fullScreen tab paddingLeft="s0" paddingRight="s0" backgroundColor="backgroundSoft">
      <View fullScreen backgroundColor="backgroundMild">
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <InsetScroll
          ref={loansScrollReference}
          backgroundColor="transparent"
          contentContainerStyle={{ flexGrow: 1, backgroundColor: "backgroundMild" }}
          flex={1}
          refreshControl={
            <RefreshControl
              onRefresh={() =>
                Promise.all([refreshNetworks(), queryClient.invalidateQueries({ queryKey: ["activity"], exact: true })])
              }
            />
          }
        >
          <>
            <View backgroundColor="backgroundSoft" padded>
              <Bleed />
              <YStack paddingBottom="s3" gap="s4_5">
                <XStack alignItems="center" justifyContent="space-between">
                  <IconButton
                    icon={ArrowLeft}
                    aria-label={t("Back")}
                    onBack={() => {
                      if (router.canGoBack()) {
                        router.back();
                      } else {
                        router.dismissTo("/defi");
                      }
                    }}
                  />
                  <Text emphasized subHeadline textAlign="center">
                    {t("Exactly Protocol")}
                  </Text>
                  <IconButton
                    icon={CircleHelp}
                    color="uiNeutralSecondary"
                    aria-label={t("Help")}
                    onPress={() => {
                      presentArticle("11541409").catch(reportError);
                    }}
                  />
                </XStack>
                <Text subHeadline secondary>
                  {t(
                    "Get fixed-interest funding using your assets as collateral, no credit check needed. Choose an amount and repayment plan to receive USDC.",
                  )}
                </Text>
              </YStack>
            </View>
            <View gap="s6" padded>
              <CreditLine />
              <UpcomingPayments
                onSelect={(maturity, chainId) =>
                  router.setParams({ maturity: String(maturity), chainId: String(chainId) })
                }
              />
            </View>
            <XStack gap="s4" alignItems="flex-start" padding="s4" flexWrap="wrap">
              <Text caption2 color="interactiveOnDisabled">
                {t(
                  "You are accessing a decentralized protocol using your crypto as collateral. The Exa App does not issue funding or provide credit. No credit checks or intermediaries are involved.",
                )}
              </Text>
            </XStack>
            <PaymentSheet onRolloverIntro={setRolloverIntro} />
            <RolloverIntroSheet payment={rolloverIntro} onClose={() => setRolloverIntro(undefined)} />
          </>
        </InsetScroll>
      </View>
    </SafeView>
  );
}

export const loansScrollReference: RefObject<null | ScrollView> = { current: null };
