import React, { memo, use, useCallback, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, PixelRatio, useWindowDimensions } from "react-native";

import { useFocusEffect } from "expo-router";

import { Spinner, useTheme } from "tamagui";

import { useInfiniteQuery } from "@tanstack/react-query";
import { format } from "date-fns";

import ActivityItem from "./ActivityItem";
import Empty from "./Empty";
import Loading from "./Loading";
import { refreshNetworks } from "../../utils/networkOptions";
import queryClient, { type ActivityItem as ActivityEvent } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { activityOptions, mergeActivity, refreshActivity } from "../../utils/server";
import useTabPress from "../../utils/useTabPress";
import TabBarContext from "../context/TabBarContext";
import ProcessingBalanceBanner from "../shared/ProcessingBalanceBanner";
import ProposalBanner from "../shared/ProposalBanner";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Activity() {
  const {
    data: activity,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    isPending,
  } = useInfiniteQuery({ ...activityOptions, select: ({ pages }) => pages.flat() });
  const { t } = useTranslation();
  const { fontScale } = useWindowDimensions();
  const theme = useTheme();
  const [headerHeight, setHeaderHeight] = useState<number>();

  const layout = useMemo(() => {
    const events: ActivityEvent[] = activity ?? [];
    const items: ActivityItemType[] = [];
    const offsets: number[] = [];
    const stickies: number[] = [];
    const dateHeight = PixelRatio.roundToNearestPixel(21 * fontScale) + 16;
    let currentDate: string | undefined;
    let offset = 0;

    for (const [index, event] of events.entries()) {
      const date = format(event.timestamp, "yyyy-MM-dd");
      if (date !== currentDate) {
        stickies.push(items.length + 1);
        offsets.push(offset);
        offset += dateHeight;
        items.push({ type: "header", date, height: dateHeight });
        currentDate = date;
      }
      const isLast = index === events.length - 1;
      const rowHeight = PixelRatio.roundToNearestPixel(Math.max(40, 38 * fontScale + 4)) + (isLast ? 24 : 16);
      offsets.push(offset);
      offset += rowHeight;
      items.push({ type: "event", event, height: rowHeight, isLast });
    }
    offsets.push(offset);

    return { items, offsets, stickies, dateHeight };
  }, [activity, fontScale]);
  const filled = layout.items.length > 0 || isPending;

  const onHeaderLayout = useCallback<NonNullable<ComponentPropsWithoutRef<typeof View>["onLayout"]>>(
    (event) => setHeaderHeight(event.nativeEvent.layout.height),
    [],
  );

  const listRef = useRef<FlatList<ActivityItemType>>(null);
  useFocusEffect(
    useCallback(() => {
      const pages = queryClient.getQueryData(activityOptions.queryKey)?.pages.length ?? 0;
      Promise.all([
        pages > 1
          ? mergeActivity()
          : queryClient.invalidateQueries({ queryKey: activityOptions.queryKey, exact: true }),
        queryClient.invalidateQueries({ queryKey: ["activity", "card"], exact: true }),
      ]).catch(reportError);
    }, []),
  );
  useTabPress("activity", () => {
    if (layout.items.length > 0) listRef.current?.scrollToIndex({ index: 0, animated: true });
    refresh().catch(reportError);
  });

  return (
    <SafeView fullScreen tab backgroundColor="backgroundSoft">
      <View fullScreen gap="s5" flex={1} backgroundColor={filled ? "backgroundMild" : "backgroundSoft"}>
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <FlatList<ActivityItemType>
          ref={listRef}
          style={{ flex: 1 }}
          onScrollToIndexFailed={() => undefined}
          contentContainerStyle={{
            flexGrow: 1,
            paddingBottom: use(TabBarContext),
            backgroundColor: filled ? theme.backgroundMild.val : theme.backgroundSoft.val,
          }}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl onRefresh={refresh} reloads />}
          ListHeaderComponent={<ListHeader onLayout={onHeaderLayout} title={filled} />}
          ListEmptyComponent={isPending ? <Loading dateHeight={layout.dateHeight} /> : <Empty />}
          ListFooterComponent={
            isFetchingNextPage ? (
              <View padded alignItems="center">
                <Spinner color="uiBrandSecondary" />
              </View>
            ) : isFetchNextPageError ? (
              <View padded alignItems="center">
                <Button
                  outlined
                  onPress={() => {
                    fetchNextPage({ cancelRefetch: false }).catch(reportError);
                  }}
                >
                  <Button.Text>{t("Retry")}</Button.Text>
                </Button>
              </View>
            ) : null
          }
          data={layout.items}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          getItemLayout={
            headerHeight === undefined
              ? undefined
              : (_, index) => ({
                  length: (layout.offsets[index + 1] ?? 0) - (layout.offsets[index] ?? 0),
                  offset: headerHeight + (layout.offsets[index] ?? 0),
                  index,
                })
          }
          initialNumToRender={14}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews={false}
          onEndReachedThreshold={1}
          onEndReached={() => {
            if (!hasNextPage || isFetchingNextPage) return;
            const refetching = isFetching;
            fetchNextPage({ cancelRefetch: false })
              .then((result) =>
                refetching && result.hasNextPage ? fetchNextPage({ cancelRefetch: false }) : undefined,
              )
              .catch(reportError);
          }}
          stickyHeaderIndices={layout.stickies}
        />
      </View>
    </SafeView>
  );
}

type ActivityItemType =
  | { date: string; height: number; type: "header" }
  | { event: ActivityEvent; height: number; isLast: boolean; type: "event" };

const ListHeader = memo(function ListHeader({
  onLayout,
  title,
}: {
  onLayout: ComponentPropsWithoutRef<typeof View>["onLayout"];
  title: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View onLayout={onLayout}>
      {title && (
        <View padded backgroundColor="backgroundSoft">
          <Text fontSize={20} fontWeight="bold">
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

const HeaderRow = memo(function HeaderRow({ date, height }: { date: string; height: number }) {
  return (
    <View height={height} paddingHorizontal="s4" paddingVertical="s3" backgroundColor="backgroundSoft">
      <Text subHeadline color="uiNeutralSecondary">
        {date}
      </Text>
    </View>
  );
});
HeaderRow.displayName = "HeaderRow";

function refresh() {
  return Promise.all([
    refreshActivity(),
    queryClient.invalidateQueries({ queryKey: ["activity", "card"], exact: true }),
    refreshNetworks(),
  ]);
}

function renderItem({ item }: { item: ActivityItemType }) {
  if (item.type === "header") return <HeaderRow date={item.date} height={item.height} />;
  return <MemoizedActivityItem item={item.event} height={item.height} isLast={item.isLast} />;
}

function keyExtractor(item: ActivityItemType) {
  return item.type === "header" ? `header-${item.date}` : `event-${item.event.id}`;
}

const MemoizedActivityItem = memo(ActivityItem);
MemoizedActivityItem.displayName = "MemoizedActivityItem";
