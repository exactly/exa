import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useLocalSearchParams, useRouter } from "expo-router";

import { XStack, YStack, type YStackProps } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { formatDistanceStrict, isAfter } from "date-fns";
import { digits, pipe, safeParse, string } from "valibot";

import chain from "@exactly/common/generated/chain";
import { WAD } from "@exactly/lib";

import Breakdown from "./Breakdown";
import StatementActions from "./StatementActions";
import { Coins } from "../../generated/icons/Coins";
import { ExternalLink } from "../../generated/icons/ExternalLink";
import { Info } from "../../generated/icons/Info";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { date } from "../../i18n";
import { presentArticle } from "../../utils/intercom";
import { network } from "../../utils/networkOptions";
import reportError from "../../utils/reportError";
import useAsset from "../../utils/useAsset";
import useNetwork from "../../utils/useNetwork";
import useRolloverCheck from "../../utils/useRolloverCheck";
import Amount from "../shared/Amount";
import IconButton from "../shared/IconButton";
import InfoSheet from "../shared/InfoSheet";
import ModalSheet from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function PaymentSheet({
  onRolloverIntro,
}: {
  onRolloverIntro?: (payment: { chainId: number; maturity: string }) => void;
}) {
  const parameters = useLocalSearchParams();
  const router = useRouter();
  const maturity = Array.isArray(parameters.maturity) ? parameters.maturity[0] : parameters.maturity;
  const chainId = useNetwork();
  const [displayChain, setDisplayChain] = useState(chainId);
  const { checking: checkingRollover, check: checkRollover, cancel: cancelRollover } = useRolloverCheck(displayChain);
  const { market: USDCMarket, timestamp } = useAsset(network(displayChain).marketUSDC, displayChain);
  const [infoOpen, setInfoOpen] = useState(false);
  const [open, setOpen] = useState(() => !!maturity);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [displayMaturity, setDisplayMaturity] = useState(maturity);
  const { data: rolloverIntroShown } = useQuery<boolean>({ queryKey: ["settings", "rollover-intro-shown"] });
  const {
    t,
    i18n: { language },
  } = useTranslation();
  if (maturity) {
    if (maturity !== displayMaturity || chainId !== displayChain) {
      setDisplayMaturity(maturity);
      setDisplayChain(chainId);
      setBreakdownOpen(false);
      setInfoOpen(false);
    }
    if (!open) setOpen(true);
  }

  const borrow = useMemo<
    | undefined
    | {
        discount: number;
        dueDate: Date;
        dueStatus: string;
        isUpcoming: boolean;
        positionValue: bigint;
        previewValue: bigint;
      }
  >(() => {
    if (!USDCMarket) return;
    const { success, output: maturityValue } = safeParse(pipe(string(), digits()), displayMaturity);
    if (!success) return;
    const { fixedBorrowPositions, usdPrice, decimals } = USDCMarket;
    const position = fixedBorrowPositions.find((b) => b.maturity === BigInt(maturityValue));
    if (!position || position.previewValue === 0n || position.position.principal + position.position.fee === 0n) return;
    const previewValue = (position.previewValue * usdPrice) / 10n ** BigInt(decimals);
    const positionValue = ((position.position.principal + position.position.fee) * usdPrice) / 10n ** BigInt(decimals);
    const discount = Number(WAD - (previewValue * WAD) / positionValue) / 1e18;
    const dueDate = new Date(Number(displayMaturity) * 1000);
    const now = new Date(Number(timestamp) * 1000);
    const isUpcoming = isAfter(dueDate, now);
    const timeDistance = formatDistanceStrict(isUpcoming ? now : dueDate, isUpcoming ? dueDate : now, {
      locale: date(),
    });
    const dueStatus = isUpcoming
      ? t("Due in {{time}}", { time: timeDistance })
      : t("{{time}} past due", { time: timeDistance });
    return { discount, dueDate, dueStatus, isUpcoming, positionValue, previewValue };
  }, [displayMaturity, USDCMarket, timestamp, t]);

  const close = useCallback(() => {
    cancelRollover();
    setInfoOpen(false);
    setBreakdownOpen(false);
    setOpen(false);
    router.setParams({ ...parameters, maturity: undefined, chainId: undefined });
  }, [cancelRollover, parameters, router]);

  useEffect(() => cancelRollover, [cancelRollover, displayMaturity, displayChain]);

  const navigateToRepay = useCallback(() => {
    close();
    router.navigate({ pathname: "/pay", params: { maturity: displayMaturity, chainId: String(displayChain) } });
  }, [close, router, displayMaturity, displayChain]);

  const navigateToRollover = useCallback(() => {
    if (!rolloverIntroShown && onRolloverIntro && displayMaturity) {
      close();
      onRolloverIntro({ chainId: displayChain, maturity: displayMaturity });
      return;
    }
    checkRollover()
      .then((ok) => {
        if (!ok) return;
        close();
        router.navigate({
          pathname: "/roll-debt",
          params: { maturity: displayMaturity, chainId: String(displayChain) },
        });
      })
      .catch(reportError);
  }, [rolloverIntroShown, onRolloverIntro, displayMaturity, displayChain, close, router, checkRollover]);

  const renderContent = () => {
    if (!displayMaturity || !USDCMarket || !borrow) return <NotAvailableView onClose={close} />;
    if (breakdownOpen)
      return (
        <Frame>
          <Breakdown maturity={Number(displayMaturity)} onBack={() => setBreakdownOpen(false)} onClose={close} />
        </Frame>
      );
    return (
      <DetailsView
        borrow={borrow}
        language={language}
        maturity={Number(displayMaturity)}
        onBreakdown={() => setBreakdownOpen(true)}
        onClose={close}
        onInfoPress={() => setInfoOpen(true)}
        onRepayPress={navigateToRepay}
        onRolloverPress={navigateToRollover}
        checkingRollover={checkingRollover}
        statement={displayChain === chain.id}
      />
    );
  };

  return (
    <>
      <ModalSheet open={open} onClose={close}>
        {renderContent()}
      </ModalSheet>
      {open && borrow && (
        <InfoSheet
          open={infoOpen}
          onClose={() => setInfoOpen(false)}
          title={borrow.isUpcoming ? t("Early repayment discount") : t("Late payment fees")}
        >
          {borrow.isUpcoming ? (
            <Text body color="uiNeutralSecondary">
              {t(
                "You can repay early and save on interest. The final amount updates automatically before you confirm.",
              )}
            </Text>
          ) : (
            <>
              <Text body color="uiNeutralSecondary">
                {t(
                  "Late fees are charged daily after the due date. The rate applies to your full balance (principal + interest) and keeps adding up until you pay.",
                )}
              </Text>
              <Text emphasized body color="uiNeutralSecondary">
                {t("Example: On a $100 balance, a 0.45% daily fee adds $0.45 per day.")}
              </Text>
            </>
          )}
          <Button
            primary
            onPress={() => {
              presentArticle("10245778").catch(reportError);
            }}
          >
            <Button.Text>{t("Learn more")}</Button.Text>
            <Button.Icon>
              <ExternalLink />
            </Button.Icon>
          </Button>
          <Text
            footnote
            emphasized
            color="interactiveTextBrandDefault"
            cursor="pointer"
            textAlign="center"
            onPress={() => setInfoOpen(false)}
          >
            {t("Close")}
          </Text>
        </InfoSheet>
      )}
    </>
  );
}

function Frame({ children, ...properties }: YStackProps & { children: React.ReactNode }) {
  return (
    <YStack
      borderTopLeftRadius="r5"
      borderTopRightRadius="r5"
      backgroundColor="backgroundSoft"
      paddingTop="s5"
      paddingHorizontal="s5"
      {...properties}
    >
      {children}
    </YStack>
  );
}

function NotAvailableView({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Frame>
      <YStack
        flex={1}
        justifyContent="center"
        alignItems="center"
        gap="s4"
        borderTopLeftRadius="r5"
        borderTopRightRadius="r5"
      >
        <Text secondary body textAlign="center">
          {t("This payment is no longer available")}
        </Text>
        <Button secondary onPress={onClose}>
          <Button.Text>{t("Close")}</Button.Text>
        </Button>
      </YStack>
    </Frame>
  );
}

function DetailsView({
  borrow,
  checkingRollover,
  language,
  maturity,
  onBreakdown,
  onClose,
  onInfoPress,
  onRepayPress,
  onRolloverPress,
  statement,
}: {
  borrow: {
    discount: number;
    dueDate: Date;
    dueStatus: string;
    isUpcoming: boolean;
    positionValue: bigint;
    previewValue: bigint;
  };
  checkingRollover: boolean;
  language: string;
  maturity: number;
  onBreakdown: () => void;
  onClose: () => void;
  onInfoPress: () => void;
  onRepayPress: () => void;
  onRolloverPress: () => void;
  statement: boolean;
}) {
  const { t } = useTranslation();
  const { previewValue, positionValue, discount, dueDate, isUpcoming, dueStatus } = borrow;

  const penaltyPercent = Math.abs(discount);
  const originalAmount = Number(positionValue) / 1e18;

  return (
    <Frame>
      <YStack backgroundColor="backgroundSoft" gap="s5">
        <YStack gap="s1">
          <XStack gap="s2" alignItems="center">
            <Text emphasized headline flexShrink={1} color={isUpcoming ? "uiNeutralPrimary" : "uiErrorSecondary"}>
              {dueStatus}
            </Text>
          </XStack>
          <Text caption color="uiNeutralSecondary">
            {dueDate.toLocaleDateString(language, { year: "numeric", month: "short", day: "numeric" })}
            {` - ${dueDate.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" })}`}
          </Text>
        </YStack>
        <XStack gap="s3_5" alignItems="center">
          <Amount amount={Number(previewValue) / 1e18} status={isUpcoming ? "success" : "danger"} flex={1} />
          <YStack alignItems="flex-end" gap="s3">
            {isUpcoming ? (
              discount >= 0.001 ? (
                <>
                  <Text sensitive body strikeThrough color="uiNeutralSecondary">
                    {`$${originalAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </Text>
                  <Text emphasized subHeadline color="uiSuccessSecondary">
                    {t("{{percent}} OFF", {
                      percent: discount.toLocaleString(language, {
                        style: "percent",
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      }),
                    })}
                  </Text>
                </>
              ) : null
            ) : (
              <>
                <Text sensitive body color="uiErrorSecondary">
                  {penaltyPercent.toLocaleString(language, {
                    style: "percent",
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}
                </Text>
                <Text emphasized subHeadline color="uiErrorSecondary">
                  {t("Late payment fee")}
                </Text>
              </>
            )}
          </YStack>
          <IconButton
            icon={Info}
            size={16}
            color="interactiveBaseBrandDefault"
            aria-label={t("Payment info")}
            onPress={onInfoPress}
          />
        </XStack>
        <YStack>
          <XStack gap="s3">
            <Button primary flex={1} onPress={onRepayPress}>
              <Button.Text>{t("Pay")}</Button.Text>
              <Button.Icon>
                <Coins />
              </Button.Icon>
            </Button>
            <Button secondary flex={1} loading={checkingRollover} onPress={onRolloverPress}>
              <Button.Text>{t("Rollover")}</Button.Text>
              <Button.Icon>
                <RefreshCw />
              </Button.Icon>
            </Button>
          </XStack>
        </YStack>
        {statement && <StatementActions maturity={maturity} onBreakdown={onBreakdown} onClose={onClose} />}
      </YStack>
    </Frame>
  );
}
