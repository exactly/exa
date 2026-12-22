import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, Separator, XStack, YStack } from "tamagui";

import { MATURITY_INTERVAL } from "@exactly/lib";

import ExportSheet from "./ExportSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleCheck } from "../../generated/icons/CircleCheck";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Coins } from "../../generated/icons/Coins";
import { CreditCard } from "../../generated/icons/CreditCard";
import { FileText } from "../../generated/icons/FileText";
import { Upload } from "../../generated/icons/Upload";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import statement from "../../utils/statement";
import useInsets from "../../utils/useInsets";
import useStatement from "../../utils/useStatement";
import Animation from "../shared/Animation";
import Bleed from "../shared/Bleed";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Statement() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const insets = useInsets();
  const parameter = useLocalSearchParams().maturity;
  const raw = Array.isArray(parameter) ? parameter[0] : parameter;
  const maturity = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
  const { data, isLoading, isError, isFetching, refetch } = useStatement(maturity);
  const [exportOpen, setExportOpen] = useState(false);

  const money = (value: number) => value.toLocaleString(language, { style: "currency", currency: "USD" });
  const percent = (value: number) =>
    value.toLocaleString(language, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const day = (value: number | string) =>
    new Date(typeof value === "number" ? value * 1000 : value).toLocaleDateString(language, {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

  const period =
    maturity === undefined
      ? undefined
      : t("{{start}} to {{end}}", { start: day(maturity - MATURITY_INTERVAL), end: day(maturity) });

  const summary = useMemo(() => statement(data ?? []), [data]);
  const { cards, payments, paid, due } = summary;
  const empty = cards.length === 0 && payments.length === 0;
  const ready = !isLoading && !empty;
  const lastCard = cards.length - 1;

  return (
    <SafeView fullScreen paddingBottom="s0" backgroundColor="backgroundSoft">
      <View
        padded
        flexDirection="row"
        gap="s3_5"
        paddingBottom="s4"
        justifyContent="space-between"
        alignItems="center"
        backgroundColor="backgroundSoft"
      >
        <IconButton
          icon={ArrowLeft}
          aria-label={t("Back")}
          onBack={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.dismissTo("/pay-mode");
            }
          }}
        />
        <IconButton
          icon={CircleHelp}
          aria-label={t("Help")}
          onPress={() => {
            presentArticle("10245778").catch(reportError);
          }}
        />
      </View>
      <ScrollView backgroundColor="backgroundSoft" showsVerticalScrollIndicator={false} flex={1}>
        <View backgroundColor="backgroundSoft" paddingHorizontal="s5" paddingBottom="s5" gap="s2">
          <XStack gap="s3" alignItems="center">
            <FileText size={20} color="uiNeutralPrimary" />
            <Text emphasized title3 flex={1}>
              {t("Statement")}
            </Text>
            {ready && (
              <XStack
                gap="s2"
                alignItems="center"
                cursor="pointer"
                role="button"
                aria-label={t("Export")}
                onPress={() => {
                  setExportOpen(true);
                }}
              >
                <Text emphasized footnote color="interactiveBaseBrandDefault">
                  {t("Export")}
                </Text>
                <Upload size={16} color="interactiveBaseBrandDefault" />
              </XStack>
            )}
          </XStack>
          {period && (
            <Text footnote color="uiNeutralSecondary">
              {period}
            </Text>
          )}
        </View>

        {isLoading ? (
          <YStack padding="s5" gap="s3">
            <Skeleton height={48} width="100%" radius={12} />
            <Skeleton height={48} width="100%" radius={12} />
            <Skeleton height={48} width="100%" radius={12} />
            <Skeleton height={48} width="100%" radius={12} />
          </YStack>
        ) : isError && !data ? (
          <YStack paddingHorizontal="s5">
            <InfoAlert
              variant="error"
              exiting={null}
              title={t("Couldn't load your statement. Please try again.")}
              actionText={t("Retry")}
              loading={isFetching}
              onPress={() => {
                refetch().catch(reportError);
              }}
            />
          </YStack>
        ) : empty ? (
          <YStack flex={1} alignItems="center" justifyContent="center" gap="s4" paddingVertical="s7">
            <Animation name="empty" width="s12" height="s12" />
            <Text emphasized headline color="uiNeutralSecondary">
              {t("No statement for this period")}
            </Text>
          </YStack>
        ) : (
          <YStack paddingHorizontal="s5" paddingTop="s3">
            {cards.map((card, index) => (
              <React.Fragment key={card.id}>
                <TimelineRow node={<CreditCard size={16} color="uiNeutralPrimary" />} first={index === 0}>
                  <SectionTitle>{t("Card **** {{lastFour}} installments", { lastFour: card.lastFour })}</SectionTitle>
                </TimelineRow>
                {card.dates.map((dates) => (
                  <React.Fragment key={dates.key}>
                    <TimelineRow bullet>
                      <Text emphasized caption2 color="uiNeutralSecondary">
                        {day(dates.label)}
                      </Text>
                    </TimelineRow>
                    {dates.rows.map((row) => (
                      <TimelineRow key={row.id}>
                        <XStack gap="s3" alignItems="center">
                          <YStack flex={1} gap="s1">
                            <Text subHeadline color="uiNeutralPrimary">
                              {row.merchant}
                            </Text>
                            {row.total > 1 && (
                              <Text footnote color="uiNeutralSecondary">
                                {t("Installment {{current}} of {{total}}", {
                                  current: row.current,
                                  total: row.total,
                                })}
                              </Text>
                            )}
                          </YStack>
                          <Text sensitive subHeadline color="uiNeutralSecondary">
                            {money(row.amount)}
                          </Text>
                        </XStack>
                      </TimelineRow>
                    ))}
                  </React.Fragment>
                ))}
                <TimelineRow
                  node={<CircleCheck size={16} color="uiBrandSecondary" />}
                  last={payments.length === 0 && index === lastCard}
                >
                  <XStack gap="s3" alignItems="center">
                    <YStack flex={1}>
                      <Text emphasized subHeadline color="uiNeutralPrimary">
                        {t("Total installments")}
                      </Text>
                      <Text footnote color="uiNeutralSecondary">
                        {t("Card **** {{lastFour}}", { lastFour: card.lastFour })}
                      </Text>
                    </YStack>
                    <Text sensitive emphasized headline color="uiNeutralPrimary">
                      {money(card.total)}
                    </Text>
                  </XStack>
                </TimelineRow>
              </React.Fragment>
            ))}

            {payments.length > 0 && (
              <>
                <TimelineRow node={<Coins size={16} color="uiNeutralSecondary" />}>
                  <SectionTitle>{t("Payments")}</SectionTitle>
                </TimelineRow>
                {payments.map((payment) => {
                  const off =
                    payment.positionAmount > 0 ? (payment.positionAmount - payment.amount) / payment.positionAmount : 0;
                  return (
                    <TimelineRow key={payment.id} bullet>
                      <XStack gap="s3" alignItems="center">
                        <YStack flex={1} gap="s1">
                          <Text emphasized caption2 color="uiNeutralSecondary">
                            {day(payment.timestamp)}
                          </Text>
                          {off >= 0.0001 ? (
                            <Text sensitive footnote color="uiSuccessSecondary">
                              {t("{{percent}} OFF", { percent: percent(off) })}
                            </Text>
                          ) : off <= -0.0001 ? (
                            <Text sensitive footnote color="uiErrorSecondary">
                              {t("{{percent}} late fee", { percent: percent(-off) })}
                            </Text>
                          ) : null}
                        </YStack>
                        <Text sensitive subHeadline color="uiNeutralSecondary">
                          {money(-payment.positionAmount)}
                        </Text>
                      </XStack>
                    </TimelineRow>
                  );
                })}
                <TimelineRow node={<CircleCheck size={16} color="uiBrandSecondary" />} last>
                  <XStack gap="s3" alignItems="center">
                    <Text flex={1} emphasized subHeadline color="uiNeutralPrimary">
                      {t("Total payments")}
                    </Text>
                    <Text sensitive emphasized headline color="uiNeutralPrimary">
                      {money(-paid)}
                    </Text>
                  </XStack>
                </TimelineRow>
              </>
            )}
          </YStack>
        )}
      </ScrollView>

      <View backgroundColor={ready ? "backgroundStrong" : "backgroundSoft"} paddingBottom={insets.bottom}>
        <Bleed backgroundColor={ready ? "backgroundStrong" : "backgroundSoft"} />
        {ready && (
          <XStack paddingHorizontal="s5" paddingVertical="s4" gap="s3" alignItems="center">
            <FileText size={20} color="uiNeutralPrimary" />
            <Text flex={1} emphasized headline color="uiNeutralPrimary">
              {t("Total due")}
            </Text>
            <Text sensitive emphasized title3 color="uiNeutralPrimary">
              {money(due)}
            </Text>
          </XStack>
        )}
      </View>
      {maturity !== undefined && period && (
        <ExportSheet
          open={exportOpen}
          onClose={() => {
            setExportOpen(false);
          }}
          maturity={maturity}
          period={period}
          data={summary}
        />
      )}
    </SafeView>
  );
}

function TimelineRow({
  node,
  bullet,
  first,
  last,
  children,
}: {
  bullet?: boolean;
  children: React.ReactNode;
  first?: boolean;
  last?: boolean;
  node?: React.ReactNode;
}) {
  return (
    <XStack gap="s3">
      <YStack width="s5" alignItems="center">
        <View
          position="absolute"
          top={first ? 11 : 0}
          bottom={last ? undefined : 0}
          height={last ? 11 : undefined}
          left={11.25}
          width={1.5}
          backgroundColor="borderNeutralStrong"
        />
        {node ? (
          <YStack
            width="s5"
            height="s5"
            borderRadius="r4"
            backgroundColor="backgroundSoft"
            alignItems="center"
            justifyContent="center"
          >
            {node}
          </YStack>
        ) : bullet ? (
          <YStack height={22} justifyContent="center">
            <View width={7} height={7} borderRadius="r2" backgroundColor="uiNeutralSecondary" />
          </YStack>
        ) : null}
      </YStack>
      <YStack flex={1} paddingBottom="s4">
        {children}
      </YStack>
    </XStack>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <XStack alignItems="center" gap="s3" height="s5">
      <Text emphasized subHeadline color="uiNeutralPrimary">
        {children}
      </Text>
      <Separator flex={1} borderColor="borderNeutralStrong" />
    </XStack>
  );
}
