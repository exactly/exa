import React from "react";
import { useTranslation } from "react-i18next";
import { Linking, Platform } from "react-native";

import {
  createEventInCalendarAsync,
  getCalendarPermissionsAsync,
  requestCalendarPermissionsAsync,
} from "expo-calendar/legacy";
import { useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { Separator, YStack } from "tamagui";

import domain from "@exactly/common/domain";

import { Calendar } from "../../generated/icons/Calendar";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { FileText } from "../../generated/icons/FileText";
import { List } from "../../generated/icons/List";
import reportError from "../../utils/reportError";
import { cover } from "../../utils/update";
import useSingleMutation from "../../utils/useSingleMutation";
import Button from "../shared/StyledButton";

export default function StatementActions({
  calendar = false,
  maturity,
  onBreakdown,
  onClose,
}: {
  calendar?: boolean;
  maturity: number;
  onBreakdown: () => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const { mutate: addToCalendar } = useSingleMutation({
    mutationFn: async () => {
      if (Platform.OS === "ios" && Number.parseInt(Platform.Version, 10) < 17) {
        const { canAskAgain } = await getCalendarPermissionsAsync();
        const { granted } = await requestCalendarPermissionsAsync();
        if (!granted) {
          if (!canAskAgain) await Linking.openSettings();
          return;
        }
      }
      const date = new Date(maturity * 1000);
      const uncover = cover({ native: true });
      await createEventInCalendarAsync(
        {
          title: t("Exa due date"),
          startDate: date,
          endDate: date,
          alarms: [{ relativeOffset: date.getTime() - Date.now() > 24 * 60 * 60_000 ? -24 * 60 : -60 }],
          notes: `${t("Repay in Exa before this time. If you already repaid or rolled over, delete this event.")}\n\nhttps://${domain}/pay-mode?maturity=${maturity}`,
        },
        { startNewActivityTask: false },
      ).catch((error: unknown) => {
        uncover();
        throw error;
      });
      if (Platform.OS !== "android") uncover();
    },
    onError: (error) => {
      reportError(error);
      toast.error(t("Couldn't open your calendar."), { duration: 3000 });
    },
  });
  return (
    <YStack>
      {calendar && Platform.OS !== "web" && (
        <>
          <Action icon={Calendar} label={t("Add to calendar")} onPress={() => addToCalendar()} />
          <Separator borderColor="borderNeutralSoft" marginHorizontal="s4" />
        </>
      )}
      <Action icon={List} label={t("Breakdown")} onPress={onBreakdown} />
      <Separator borderColor="borderNeutralSoft" marginHorizontal="s4" />
      <Action
        icon={FileText}
        label={t("View statement")}
        onPress={() => {
          onClose?.();
          router.navigate({ pathname: "/statement", params: { maturity: String(maturity) } });
        }}
      />
    </YStack>
  );
}

function Action({ icon: Icon, label, onPress }: { icon: typeof FileText; label: string; onPress: () => void }) {
  return (
    <Button transparent aria-label={label} onPress={onPress}>
      <Icon size={20} color="uiNeutralPrimary" />
      <Button.Text emphasized={false} color="uiNeutralPrimary">
        {label}
      </Button.Text>
      <Button.Icon>
        <ChevronRight size={20} color="interactiveBaseBrandDefault" />
      </Button.Icon>
    </Button>
  );
}
