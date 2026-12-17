import React, { useEffect, useRef, useState } from "react";
import { ScrollView, type ScrollViewInstance } from "react-native";

import { XStack, YStack } from "tamagui";

import ExaCard from "./exa-card/ExaCard";
import View from "../shared/View";

import type { Cards } from "../../utils/server";

export default function CardCarousel({
  cards,
  frozen,
  locked,
  onModePress,
  onPress,
  onSelect,
  revealing,
  selected,
}: {
  cards: Cards;
  frozen: boolean;
  locked: boolean;
  onModePress: (card: Cards[number]) => void;
  onPress: () => void;
  onSelect: (card: Cards[number]) => void;
  revealing: boolean;
  selected?: string;
}) {
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const index = Math.max(
    cards.findIndex(({ cardId }) => cardId === selected),
    0,
  );
  const shownRef = useRef(index);
  const settleRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(settleRef.current), []);
  useEffect(() => {
    if (!width || shownRef.current === index) return;
    shownRef.current = index;
    scrollRef.current?.scrollTo({ x: index * width, animated: true });
  }, [index, width]);
  if (cards.length <= 1) {
    const [card] = cards;
    return (
      <ExaCard
        productId={card?.productId}
        lastFour={card?.lastFour}
        mode={card?.mode}
        frozen={frozen}
        revealing={revealing}
        onPress={onPress}
        onModePress={
          card
            ? () => {
                onModePress(card);
              }
            : undefined
        }
      />
    );
  }
  return (
    <YStack
      width="100%"
      gap="s4"
      onLayout={({ nativeEvent }) => {
        setWidth(nativeEvent.layout.width);
      }}
    >
      {width > 0 && (
        <ScrollView
          ref={scrollRef}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          scrollEventThrottle={16}
          contentOffset={{ x: index * width, y: 0 }}
          scrollEnabled={!locked}
          onScroll={({ nativeEvent }) => {
            const page = Math.round(nativeEvent.contentOffset.x / width);
            clearTimeout(settleRef.current);
            settleRef.current = setTimeout(() => {
              const card = cards[page];
              if (!card || page === shownRef.current) return;
              shownRef.current = page;
              onSelect(card);
            }, SETTLE_DELAY);
          }}
        >
          {cards.map((card) => {
            const { cardId, lastFour, mode, productId, status } = card;
            return (
              <View key={cardId} width={width}>
                <ExaCard
                  productId={productId}
                  lastFour={lastFour}
                  mode={mode}
                  frozen={cardId === selected ? frozen : status === "FROZEN"}
                  revealing={cardId === selected && revealing}
                  onPress={cardId === selected ? onPress : undefined}
                  onModePress={() => {
                    onModePress(card);
                  }}
                />
              </View>
            );
          })}
        </ScrollView>
      )}
      <XStack justifyContent="center" alignItems="center" gap="s2">
        {cards.map(({ cardId }) => (
          <View
            key={cardId}
            height={4}
            width={cardId === selected ? 16 : 6}
            borderRadius="r_0"
            backgroundColor={cardId === selected ? "uiNeutralPrimary" : "uiNeutralTertiary"}
          />
        ))}
      </XStack>
    </YStack>
  );
}

const SETTLE_DELAY = 150;
