import React from "react";

import { YStack } from "tamagui";

import LoadingRow from "./LoadingRow";
import Skeleton from "../shared/Skeleton";
import View from "../shared/View";

export default function Loading({ dateHeight }: { dateHeight: number }) {
  return (
    <YStack flex={1}>
      {groups.map((rows, group) => (
        <YStack key={rows}>
          <View height={dateHeight} paddingHorizontal="s4" justifyContent="center" backgroundColor="backgroundSoft">
            <Skeleton width={84} height={14} />
          </View>
          {Array.from({ length: rows }, (_, index) => (
            <LoadingRow key={index} isLast={group === groups.length - 1 && index === rows - 1} />
          ))}
        </YStack>
      ))}
    </YStack>
  );
}

const groups = [3, 5];
