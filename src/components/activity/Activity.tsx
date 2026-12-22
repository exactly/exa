import React, { memo, use, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PixelRatio, useWindowDimensions } from "react-native";

import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, useTheme } from "tamagui";

import { FlashList, type FlashListRef, type ListRenderItemInfo } from "@shopify/flash-list";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";

import ActivityItem from "./ActivityItem";
import { Details } from "./details/ActivityDetails";
import Empty from "./Empty";
import Loading from "./Loading";
import { refreshNetworks } from "../../utils/networkOptions";
import queryClient, { type ActivityItem as ActivityEvent } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useBlurReset from "../../utils/useBlurReset";
import useInsets, { useCorner } from "../../utils/useInsets";
import usePose, { useOpen } from "../../utils/usePose";
import useTabPress from "../../utils/useTabPress";
import TabBarContext from "../context/TabBarContext";
import Panes from "../shared/Panes";
import ProcessingBalanceBanner from "../shared/ProcessingBalanceBanner";
import ProposalBanner from "../shared/ProposalBanner";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import useClock from "../shared/useClock";
import View from "../shared/View";

export default function Activity() {
  const { data: activity, isPending } = useQuery<ActivityEvent[]>({ queryKey: ["activity"] });
  const { fontScale } = useWindowDimensions();
  const theme = useTheme();
  const [limit, setLimit] = useState(page);
  const insets = useInsets();
  const pose = usePose();
  const covered = useClock();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const open = useOpen();
  const selected = open ? (id ?? activity?.[0]?.id) : undefined;

  const layout = useMemo(() => {
    const events = activity?.slice(0, limit) ?? [];
    const items: ActivityItemType[] = [];
    const stickies: number[] = [];
    const dateHeight = PixelRatio.roundToNearestPixel(21 * fontScale) + 16;
    let currentDate: string | undefined;

    for (const [index, event] of events.entries()) {
      const date = format(event.timestamp, "yyyy-MM-dd");
      if (date !== currentDate) {
        stickies.push(items.length);
        items.push({ type: "header", date, height: dateHeight });
        currentDate = date;
      }
      const isLast = index === events.length - 1;
      const rowHeight = PixelRatio.roundToNearestPixel(Math.max(40, 38 * fontScale + 4)) + (isLast ? 24 : 16);
      items.push({ type: "event", event, height: rowHeight, isLast });
    }

    return { items, stickies, dateHeight };
  }, [activity, fontScale, limit]);
  const filled = layout.items.length > 0 || isPending;
  const background = filled && !pose ? "backgroundMild" : "backgroundSoft";

  const listRef = useRef<FlashListRef<ActivityItemType>>(null);
  useFocusEffect(
    useCallback(() => {
      queryClient.invalidateQueries({ queryKey: ["activity"], exact: true }).catch(reportError);
    }, []),
  );
  useFocusEffect(
    useCallback(() => {
      if (open || !id) return;
      router.setParams({ id: undefined });
      router.navigate({ pathname: "/activity-details", params: { id } });
    }, [id, open, router]),
  );
  useBlurReset(cleared, open);
  useTabPress("activity", () => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
    refresh()
      .then(() => setLimit(page))
      .catch(reportError);
  });

  return (
    <SafeView fullScreen tab paddingLeft="s0" paddingRight="s0" backgroundColor="backgroundSoft">
      <View fullScreen gap="s5" flex={1} backgroundColor={background}>
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <Panes side={selected && <Details key={selected} id={selected} pane />}>
          <FlashList<ActivityItemType>
            ref={listRef}
            maintainVisibleContentPosition={{ disabled: true }}
            contentContainerStyle={{
              flexGrow: 1,
              paddingBottom: use(TabBarContext),
              paddingLeft: insets.left,
              paddingRight: selected ? 0 : insets.right,
              backgroundColor: theme[background].val,
            }}
            showsVerticalScrollIndicator={false}
            refreshControl={<RefreshControl onRefresh={refresh} reloads />}
            ListHeaderComponent={<ListHeader title={filled} />}
            ListEmptyComponent={isPending ? <Loading dateHeight={layout.dateHeight} /> : <Empty />}
            data={layout.items}
            extraData={selected}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            getItemType={getItemType}
            onEndReachedThreshold={1}
            onEndReached={() =>
              setLimit((current) => (activity && current < activity.length ? current + page : current))
            }
            stickyHeaderIndices={layout.stickies}
            {...covered?.events}
          />
          {covered?.clock}
        </Panes>
      </View>
    </SafeView>
  );
}

const page = 40;
const cleared = { id: undefined };

type ActivityItemType =
  | { date: string; height: number; type: "header" }
  | { event: ActivityEvent; height: number; isLast: boolean; type: "event" };

const ListHeader = memo(function ListHeader({ title }: { title: boolean }) {
  const { t } = useTranslation();
  const corner = useCorner();
  return (
    <View paddingLeft={corner.left} paddingRight={corner.right}>
      {title && (
        <View
          padded
          backgroundColor="backgroundSoft"
          {...(corner.left + corner.right > 0 && { minHeight: 112, justifyContent: "center" })}
        >
          <Text fontSize={20} emphasized>
            {t("All Activity")}
          </Text>
        </View>
      )}
      <ProposalBanner />
      <ProcessingBalanceBanner />
    </View>
  );
});
ListHeader.displayName = "ListHeader";

const HeaderRow = memo(function HeaderRow({ date, height, sticky }: { date: string; height: number; sticky: boolean }) {
  const { left } = useInsets();
  return (
    <View
      height={height}
      paddingRight="s4"
      paddingLeft={(sticky ? left : 0) + getTokens().space.s4.val}
      paddingVertical="s3"
      backgroundColor="backgroundSoft"
    >
      <Text subHeadline color="uiNeutralSecondary">
        {date}
      </Text>
    </View>
  );
});
HeaderRow.displayName = "HeaderRow";

function refresh() {
  return Promise.all([queryClient.invalidateQueries({ queryKey: ["activity"], exact: true }), refreshNetworks()]);
}

function renderItem({ item, extraData, target }: ListRenderItemInfo<ActivityItemType>) {
  if (item.type === "header") {
    return <HeaderRow date={item.date} height={item.height} sticky={target === "StickyHeader"} />;
  }
  return (
    <MemoizedActivityItem
      item={item.event}
      height={item.height}
      isLast={item.isLast}
      selected={extraData === undefined ? undefined : extraData === item.event.id}
    />
  );
}

function getItemType(item: ActivityItemType) {
  return item.type;
}

function keyExtractor(item: ActivityItemType) {
  return item.type === "header" ? `header-${item.date}` : `event-${item.event.id}`;
}

const MemoizedActivityItem = memo(ActivityItem);
MemoizedActivityItem.displayName = "MemoizedActivityItem";
