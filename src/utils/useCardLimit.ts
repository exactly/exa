import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";

import { useQuery } from "@tanstack/react-query";
import { isAfter, subHours, subYears } from "date-fns";

import { newMessage } from "./intercom";
import { startCardLimitKYC } from "./persona";
import reportError from "./reportError";

import type { CardActivity, CardDetails, KYCStatus } from "./server";

export default function useCardLimit(card?: CardDetails, enabled = false) {
  const { t } = useTranslation();
  const { cardId, limit: { amount, frequency } = {} } = card ?? {};
  const { data: spent = 0 } = useQuery<CardActivity[], Error, number>({
    queryKey: ["activity", "card"],
    select: (activity: CardActivity[]) => selectSpending(activity, cardId, frequency),
  });
  const limit = amount ? amount / 100 : undefined;
  const usage = limit ? spent / limit : 0;
  const { data: status, isPending } = useQuery<KYCStatus>({
    queryKey: ["kyc", "cardLimit"],
    enabled: enabled || usage >= 0.9,
  });
  function increase() {
    if (status?.code !== "not started") {
      newMessage(t("I want to increase my spending limit")).catch(reportError);
      return;
    }
    startCardLimitKYC()
      .catch((error: unknown) => {
        reportError(error);
        return { status: "error" } as const;
      })
      .then((result) => {
        if (result.status === "error") toast.error(t("Something went wrong. Please try again."));
      })
      .catch(reportError);
  }
  return {
    increase,
    limit,
    spent,
    usage,
    pending: isPending,
    processing: status?.code === "processing",
    period: frequency
      ? {
          per24HourPeriod: {
            title: t("Daily"),
            limit: t("Daily spending limit"),
            warning: t("You've reached 90% of your daily card spending limit."),
          },
          per7DayPeriod: {
            title: t("Weekly"),
            limit: t("Weekly spending limit"),
            warning: t("You've reached 90% of your weekly card spending limit."),
          },
          per30DayPeriod: {
            title: t("Monthly"),
            limit: t("Monthly spending limit"),
            warning: t("You've reached 90% of your monthly card spending limit."),
          },
          perYearPeriod: {
            title: t("Yearly"),
            limit: t("Yearly spending limit"),
            warning: t("You've reached 90% of your yearly card spending limit."),
          },
          allTime: {
            title: t("Total"),
            limit: t("Total spending limit"),
            warning: t("You've reached 90% of your total card spending limit."),
          },
          perAuthorization: { title: t("Per purchase"), limit: t("Per-purchase spending limit"), warning: "" },
        }[frequency]
      : { title: t("Spending limit"), limit: t("Spending limit"), warning: "" },
  };
}

function selectSpending(
  activity: CardActivity[],
  cardId?: string,
  frequency?: NonNullable<CardDetails>["limit"]["frequency"],
) {
  if (!frequency || frequency === "perAuthorization") return 0;
  const now = new Date();
  const since = {
    per24HourPeriod: subHours(now, 24),
    per7DayPeriod: subHours(now, 7 * 24),
    per30DayPeriod: subHours(now, 30 * 24),
    perYearPeriod: subYears(now, 1),
    allTime: undefined,
  }[frequency];
  return activity.reduce(
    (total, item) =>
      item.type === "panda" &&
      item.cardId === cardId &&
      item.status !== "declined" &&
      (!since || isAfter(new Date(item.timestamp), since))
        ? total + item.usdAmount
        : total,
    0,
  );
}
