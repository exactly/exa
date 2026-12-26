import React, { Fragment, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";

import { View, XStack, YStack } from "tamagui";

import { FlashList } from "@shopify/flash-list";

import ModalSheet, { Inset, ScrollArea, ScrollView } from "./ModalSheet";
import SearchInput from "./SearchInput";
import Text from "./Text";
import { Check } from "../../generated/icons/Check";
import { Search } from "../../generated/icons/Search";

export default function SelectSheet(properties: ComponentProps<typeof OptionList>) {
  return (
    <ModalSheet
      open={properties.open}
      onClose={properties.onClose}
      heightPercent={properties.heightPercent}
      scrollsUnderInset
    >
      <OptionList {...properties} />
    </ModalSheet>
  );
}

function OptionList({
  open,
  onClose,
  title,
  options,
  value,
  onChange,
  heightPercent,
  searchable,
}: {
  heightPercent?: number;
  onChange: (value: string) => void;
  onClose: () => void;
  open: boolean;
  options: Option[];
  searchable?: boolean;
  title: string;
  value: string;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  if (!open && query) setQuery("");
  const filtered =
    searchable && query.trim()
      ? options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()))
      : options;
  function renderOption(option: Option) {
    return (
      <XStack
        paddingVertical="s4"
        paddingHorizontal="s3"
        borderRadius="r3"
        backgroundColor={option.value === value ? "interactiveBaseBrandSoftDefault" : "transparent"}
        justifyContent="space-between"
        alignItems="center"
        cursor={option.disabled ? "default" : "pointer"}
        opacity={option.disabled ? 0.5 : "1 press:0.7"}
        aria-disabled={option.disabled}
        onPress={
          option.disabled
            ? undefined
            : () => {
                onChange(option.value);
                onClose();
              }
        }
      >
        <XStack alignItems="center" gap="s3">
          {option.icon}
          <Text emphasized headline primary>
            {option.label}
          </Text>
        </XStack>
        {option.value === value && <Check size={20} color="interactiveBaseBrandDefault" />}
      </XStack>
    );
  }
  return (
    <YStack
      gap="s3"
      flex={heightPercent ? 1 : undefined}
      flexShrink={1}
      backgroundColor="backgroundSoft"
      paddingTop="s5"
      paddingHorizontal="s4"
    >
      <YStack gap="s5">
        <Text emphasized headline centered>
          {title}
        </Text>
        {searchable && (
          <XStack
            alignItems="center"
            gap="s2"
            paddingLeft="s3_5"
            borderWidth={1}
            borderColor="borderNeutralSoft"
            borderRadius="r3"
            overflow="hidden"
          >
            <Search size={20} color="uiNeutralPlaceholder" />
            <SearchInput
              flex={1}
              borderWidth={0}
              backgroundColor="transparent"
              placeholder={t("Search")}
              placeholderTextColor="uiNeutralPlaceholder"
              value={query}
              onChangeText={setQuery}
            />
          </XStack>
        )}
      </YStack>
      {heightPercent ? (
        <ScrollArea flex={1}>
          <FlashList
            data={filtered}
            renderItem={({ item }) => renderOption(item)}
            keyExtractor={({ value: key }) => key}
            ItemSeparatorComponent={Separator}
            maintainVisibleContentPosition={{ disabled: true }}
            ListFooterComponent={<Inset offset="s4" />}
            {...scrollProperties}
          />
        </ScrollArea>
      ) : (
        <ScrollView flex={1} {...scrollProperties} keyboardDismissMode={searchable ? "on-drag" : "none"}>
          <YStack gap="s2">
            {filtered.map((option) => (
              <Fragment key={option.value}>{renderOption(option)}</Fragment>
            ))}
          </YStack>
          <Inset offset="s4" />
        </ScrollView>
      )}
    </YStack>
  );
}

type Option = { disabled?: boolean; icon?: React.ReactNode; label: string; value: string };

const scrollProperties = {
  showsVerticalScrollIndicator: false,
  keyboardShouldPersistTaps: "handled",
  keyboardDismissMode: "on-drag",
} as const;

function Separator() {
  return <View height="s2" />;
}
