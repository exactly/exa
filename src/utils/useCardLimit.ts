import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";

import { useQuery } from "@tanstack/react-query";
import { addHours, addYears } from "date-fns";

import { newMessage } from "./intercom";
import { startCardLimitKYC } from "./persona";
import reportError from "./reportError";

import type { CardActivity, CardDetails, KYCStatus } from "./server";

export default function useCardLimit(card?: CardDetails, enabled = false) {
  const { t } = useTranslation();
  const { cardId, limit: { amount, frequency } = {} } = card ?? {};
  const [now, setNow] = useState(Date.now);
  const { data: { spent, expires } = { spent: 0 } } = useQuery<
    CardActivity[],
    Error,
    { expires?: number; spent: number }
  >({
    queryKey: ["activity", "card"],
    select: (activity: CardActivity[]) => selectSpending(activity, now, cardId, frequency),
  });
  useEffect(() => {
    if (expires === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(expires - Date.now(), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [expires, now]);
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
  now: number,
  cardId?: string,
  frequency?: NonNullable<CardDetails>["limit"]["frequency"],
) {
  if (!frequency || frequency === "perAuthorization") return { spent: 0 };
  const until = {
    per24HourPeriod: (time: Date) => addHours(time, 24),
    per7DayPeriod: (time: Date) => addHours(time, 7 * 24),
    per30DayPeriod: (time: Date) => addHours(time, 30 * 24),
    perYearPeriod: (time: Date) => addYears(time, 1),
    allTime: undefined,
  }[frequency];
  let spent = 0;
  let expires: number | undefined;
  for (const item of activity) {
    if (item.type !== "panda" || item.cardId !== cardId || item.status === "declined") continue;
    const end = until?.(new Date(item.timestamp)).getTime();
    if (end !== undefined && end <= now) continue;
    spent += item.usdAmount;
    if (end !== undefined) expires = Math.min(expires ?? Infinity, end);
  }
  return { spent, expires };
}
