import React, { use, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { XStack, YStack, type ScrollView } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { formatDistanceStrict } from "date-fns";

import chain, { alchemyChains } from "@exactly/common/generated/chain";
import { WAD } from "@exactly/lib";

import Empty from "./Empty";
import EmptyMessage from "./EmptyMessage";
import HistorySheet from "./HistorySheet";
import OverduePayments from "./OverduePayments";
import PaymentHistory from "./PaymentHistory";
import PaymentSheet from "./PaymentSheet";
import RolloverIntroSheet from "./RolloverIntroSheet";
import UpcomingPayments from "./UpcomingPayments";
import { Check } from "../../generated/icons/Check";
import { Coins } from "../../generated/icons/Coins";
import { ExternalLink } from "../../generated/icons/ExternalLink";
import { Eye } from "../../generated/icons/Eye";
import { EyeOff } from "../../generated/icons/EyeOff";
import { FileText } from "../../generated/icons/FileText";
import { Info } from "../../generated/icons/Info";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { date } from "../../i18n";
import { presentArticle } from "../../utils/intercom";
import { refreshNetworks } from "../../utils/networkOptions";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useBlurReset from "../../utils/useBlurReset";
import useDebts from "../../utils/useDebts";
import useNetwork from "../../utils/useNetwork";
import usePendingOperations from "../../utils/usePendingOperations";
import { useOpen } from "../../utils/usePose";
import useRolloverCheck from "../../utils/useRolloverCheck";
import useStatements from "../../utils/useStatements";
import useTabPress from "../../utils/useTabPress";
import TabBarContext from "../context/TabBarContext";
import Amount from "../shared/Amount";
import Band from "../shared/Band";
import IconButton from "../shared/IconButton";
import InfoSheet from "../shared/InfoSheet";
import InsetScroll from "../shared/InsetScroll";
import Panes from "../shared/Panes";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Pay() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { debts, complete } = useDebts({ refetchInterval: 30_000 });
  const first = debts[0];
  const {
    checking: checkingRollover,
    check: checkRollover,
    cancel: cancelRollover,
  } = useRolloverCheck(first?.chainId ?? chain.id);
  useFocusEffect(useCallback(() => cancelRollover, [cancelRollover]));

  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const { data: rolloverIntroShown } = useQuery<boolean>({ queryKey: ["settings", "rollover-intro-shown"] });
  const [rolloverIntro, setRolloverIntro] = useState<{ chainId: number; maturity: string }>();
  const [historyMaturity, setHistoryMaturity] = useState<number>();
  const [infoType, setInfoType] = useState<"discount" | "fees" | "total" | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  useTabPress("pay-mode", () => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    refresh().catch(reportError);
  });

  const open = useOpen();
  const parameters = useLocalSearchParams();
  const requested = useNetwork();
  const hasPayments = debts.length > 0;
  const split = hasPayments && open;
  const selected = split
    ? (debts.find((debt) => String(debt.maturity) === parameters.maturity && debt.chainId === requested) ?? first)
    : undefined;
  useBlurReset(cleared, split);
  const statements = useStatements();
  const empty = !hasPayments && statements?.length === 0;

  const { isProcessing } = usePendingOperations();

  const totalOutstandingUSD = useMemo(
    () => debts.reduce((sum, { decimals, previewValue }) => sum + Number(previewValue) / 10 ** decimals, 0),
    [debts],
  );

  const viewStatement = useCallback(() => {
    if (first) router.navigate({ pathname: "/statement", params: { maturity: String(first.maturity) } });
  }, [router, first]);

  const onSelect = useCallback(
    (maturity: bigint, chainId: number) => {
      cancelRollover();
      const params = { maturity: String(maturity), chainId: String(chainId) };
      if (split) router.dismissTo({ pathname: "/pay-mode", params });
      else router.setParams(params);
    },
    [cancelRollover, router, split],
  );

  return (
    <SafeView fullScreen tab paddingLeft="s0" paddingRight="s0" backgroundColor="backgroundSoft">
      <View fullScreen backgroundColor={empty || split ? "backgroundSoft" : "backgroundMild"}>
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <Panes
          side={
            selected && (
              <PaymentSheet
                pane={selected}
                processing={isProcessing(selected.maturity, selected.chainId)}
                onRolloverIntro={setRolloverIntro}
              />
            )
          }
        >
          <InsetScroll
            ref={scrollRef}
            backgroundColor="transparent"
            contentContainerStyle={{
              flexGrow: 1,
              paddingBottom: use(TabBarContext),
              backgroundColor: empty || split ? "backgroundSoft" : "backgroundMild",
            }}
            flex={1}
            refreshControl={<RefreshControl onRefresh={refresh} reloads />}
          >
            {empty ? (
              <Empty />
            ) : (
              <Band flexDirection="row" paddingVertical="s3" justifyContent="space-between" alignItems="center">
                <Text emphasized title3>
                  {t("Payments")}
                </Text>
                <IconButton
                  icon={hidden ? EyeOff : Eye}
                  color="uiNeutralSecondary"
                  aria-label={hidden ? t("Show sensitive") : t("Hide sensitive")}
                  onPress={() => {
                    queryClient.setQueryData(["settings", "sensitive"], !hidden);
                  }}
                />
              </Band>
            )}
            {hasPayments && (
              <>
                <TotalOutstandingCard
                  amount={totalOutstandingUSD}
                  count={debts.length}
                  split={split}
                  t={t}
                  onInfoPress={() => setInfoType("total")}
                />
                <View padded paddingTop={split ? "s0" : "s5"} paddingHorizontal={split ? "s0" : "s4"} gap="s5">
                  {first && !split && (
                    <FirstMaturityCard
                      chainId={first.chainId}
                      maturity={first.maturity}
                      summary={first}
                      language={language}
                      processing={isProcessing(first.maturity, first.chainId)}
                      checkingRollover={checkingRollover}
                      t={t}
                      onInfoPress={() => setInfoType(first.overdue ? "fees" : "discount")}
                      onPay={() =>
                        router.navigate({
                          pathname: "/pay",
                          params: { maturity: String(first.maturity), chainId: String(first.chainId) },
                        })
                      }
                      onViewStatement={viewStatement}
                      onRollover={() => {
                        if (rolloverIntroShown) {
                          checkRollover()
                            .then((ok) => {
                              if (ok) {
                                router.navigate({
                                  pathname: "/roll-debt",
                                  params: { maturity: String(first.maturity), chainId: String(first.chainId) },
                                });
                              }
                            })
                            .catch(reportError);
                          return;
                        }
                        setRolloverIntro({ chainId: first.chainId, maturity: String(first.maturity) });
                      }}
                    />
                  )}
                  <OverduePayments exclude={split ? undefined : first} selected={selected} onSelect={onSelect} />
                  <UpcomingPayments exclude={split ? undefined : first} selected={selected} onSelect={onSelect} />
                </View>
                {!split && <PaymentSheet onRolloverIntro={setRolloverIntro} />}
                <RolloverIntroSheet payment={rolloverIntro} onClose={() => setRolloverIntro(undefined)} />
                <InfoSheet open={infoType === "total"} onClose={() => setInfoType(null)} title={t("Total outstanding")}>
                  <Text body color="uiNeutralSecondary">
                    {t("This total includes all your purchases, loans, interest, and any applicable late fees.")}
                  </Text>
                  <Button primary onPress={() => setInfoType(null)}>
                    <Button.Text>{t("Got it!")}</Button.Text>
                    <Button.Icon>
                      <Check />
                    </Button.Icon>
                  </Button>
                </InfoSheet>
                <InfoSheet
                  open={infoType === "discount"}
                  onClose={() => setInfoType(null)}
                  title={t("Early repayment discount")}
                >
                  <Text body color="uiNeutralSecondary">
                    {t(
                      "You can repay early and save on interest. The final amount updates automatically before you confirm.",
                    )}
                  </Text>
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
                    onPress={() => setInfoType(null)}
                  >
                    {t("Close")}
                  </Text>
                </InfoSheet>
                <InfoSheet open={infoType === "fees"} onClose={() => setInfoType(null)} title={t("Late payment fees")}>
                  <Text body color="uiNeutralSecondary">
                    {t(
                      "Late fees are charged daily after the due date. The rate applies to your full balance (principal + interest) and keeps adding up until you pay.",
                    )}
                  </Text>
                  <Text emphasized body color="uiNeutralSecondary">
                    {t("Example: On a $100 balance, a 0.45% daily fee adds $0.45 per day.")}
                  </Text>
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
                    onPress={() => setInfoType(null)}
                  >
                    {t("Close")}
                  </Text>
                </InfoSheet>
              </>
            )}
            {!empty && (
              <YStack
                paddingHorizontal={split ? "s0" : "s4"}
                paddingTop={hasPayments ? "s4" : "s6"}
                paddingBottom="s6"
                gap="s6"
              >
                {!hasPayments && complete && (
                  <View
                    backgroundColor="backgroundSoft"
                    borderRadius="r3"
                    paddingHorizontal="s4"
                    paddingTop="s4"
                    paddingBottom="s5"
                    shadowColor="backgroundStrong"
                    shadowOffset={{ width: 0, height: 6 }}
                    shadowOpacity={0.6}
                    shadowRadius={28}
                  >
                    <EmptyMessage
                      emoji="🎉"
                      title={t("No payments pending")}
                      description={t("Payments from Pay Later purchases will appear here.")}
                    />
                  </View>
                )}
                <PaymentHistory onSelect={setHistoryMaturity} />
              </YStack>
            )}
          </InsetScroll>
        </Panes>
      </View>
      <HistorySheet maturity={historyMaturity} onClose={() => setHistoryMaturity(undefined)} />
    </SafeView>
  );
}

const cleared = { maturity: undefined, chainId: undefined };

function TotalOutstandingCard({
  amount,
  count,
  onInfoPress,
  split,
  t,
}: {
  amount: number;
  count: number;
  onInfoPress: () => void;
  split: boolean;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  return (
    <Band pad={split ? "s4" : "s6"} paddingTop="s4" paddingBottom="s5" gap="s4">
      <XStack gap="s3" justifyContent="space-between" alignItems="center">
        <XStack gap="s2" alignItems="center">
          <Text emphasized headline>
            {t("Total outstanding")}
          </Text>
          <IconButton
            icon={Info}
            size={16}
            color="interactiveBaseBrandDefault"
            aria-label={t("Total outstanding info")}
            onPress={onInfoPress}
          />
        </XStack>
      </XStack>
      <XStack justifyContent="space-between" alignItems="center" flexWrap="wrap" gap="s2">
        <Amount amount={amount} />
        {count > 0 && (
          <Text body color="uiNeutralSecondary">
            {t("in {{count}} payments", { count })}
          </Text>
        )}
      </XStack>
    </Band>
  );
}

function FirstMaturityCard({
  checkingRollover,
  chainId,
  summary,
  language,
  maturity,
  processing,
  onInfoPress,
  onPay,
  onRollover,
  onViewStatement,
  t,
}: {
  chainId: number;
  checkingRollover: boolean;
  language: string;
  maturity: bigint;
  onInfoPress: () => void;
  onPay: () => void;
  onRollover: () => void;
  onViewStatement: () => void;
  processing: boolean;
  summary: ReturnType<typeof useDebts>["debts"][number];
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const { previewValue, position: positionAmount, overdue: isOverdue } = summary;
  const maturityDate = useMemo(() => new Date(Number(maturity) * 1000), [maturity]);
  const now = useMemo(() => new Date(Number(summary.now) * 1000), [summary.now]);
  const timeDistance = formatDistanceStrict(isOverdue ? maturityDate : now, isOverdue ? now : maturityDate, {
    locale: date(),
  });

  const discount = Number(WAD - (previewValue * WAD) / positionAmount) / 1e18;
  const penaltyPercent = isOverdue ? Math.abs(discount) : discount;
  const originalAmount = Number(positionAmount) / 10 ** summary.decimals;

  return (
    <View
      backgroundColor="backgroundSoft"
      borderRadius="r3"
      overflow="hidden"
      shadowColor="uiNeutralSecondary"
      shadowOffset={{ width: 0, height: 2 }}
      shadowOpacity={0.15}
      shadowRadius="s3"
    >
      <YStack padding="s4" gap="s1">
        <XStack gap="s3" alignItems="center">
          <XStack gap="s2" alignItems="center" flex={1}>
            <Text emphasized headline color={isOverdue ? "uiErrorSecondary" : "uiNeutralPrimary"}>
              {isOverdue
                ? t("{{time}} past due", { time: timeDistance })
                : t("Due in {{time}}", { time: timeDistance })}
            </Text>
          </XStack>
          {chainId === chain.id && (
            <XStack gap="s1" alignItems="center" cursor="pointer" onPress={onViewStatement}>
              <Text emphasized footnote color="interactiveBaseBrandDefault">
                {t("View statement")}
              </Text>
              <FileText size={16} color="interactiveBaseBrandDefault" />
            </XStack>
          )}
        </XStack>
        <Text caption color="uiNeutralSecondary">
          {maturityDate.toLocaleDateString(language, { year: "numeric", month: "short", day: "numeric" })}
          {` - ${maturityDate.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" })}`}
        </Text>
        {chainId !== chain.id && (
          <Text caption color="uiNeutralSecondary">
            {alchemyChains.get(chainId)?.name}
          </Text>
        )}
      </YStack>
      <XStack padding="s4" gap="s3_5" alignItems="center">
        <Amount
          amount={Number(previewValue) / 10 ** summary.decimals}
          status={isOverdue ? "danger" : "success"}
          flex={1}
        />
        <YStack alignItems="flex-end" gap="s3">
          {processing ? (
            <Text emphasized subHeadline color="interactiveTextDisabled">
              {t("Processing")}
            </Text>
          ) : isOverdue ? (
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
          ) : discount >= 0.001 ? (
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
          ) : null}
        </YStack>
        <IconButton
          icon={Info}
          size={16}
          color="interactiveBaseBrandDefault"
          aria-label={t("Payment info")}
          onPress={onInfoPress}
        />
      </XStack>
      <View padding="s4">
        <XStack gap="s3">
          <Button primary flex={1} disabled={processing} onPress={onPay}>
            <Button.Text>{t("Pay")}</Button.Text>
            <Button.Icon>
              <Coins />
            </Button.Icon>
          </Button>
          <Button secondary flex={1} disabled={processing} loading={checkingRollover} onPress={onRollover}>
            <Button.Text>{t("Rollover")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        </XStack>
      </View>
    </View>
  );
}

function refresh() {
  return Promise.all([
    refreshNetworks(),
    queryClient.invalidateQueries({ queryKey: ["activity"], exact: true }),
    queryClient.invalidateQueries({ queryKey: ["activity", "statement"] }),
  ]);
}
