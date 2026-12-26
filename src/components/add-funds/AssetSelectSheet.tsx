import React, { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack, YStack } from "tamagui";

import { formatUnits } from "viem";

import { Check } from "../../generated/icons/Check";
import { ChevronDown } from "../../generated/icons/ChevronDown";
import { Network } from "../../generated/icons/Network";
import { Search } from "../../generated/icons/Search";
import { X } from "../../generated/icons/X";
import AssetLogo from "../shared/AssetLogo";
import ChainLogo from "../shared/ChainLogo";
import IconButton from "../shared/IconButton";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import SearchInput from "../shared/SearchInput";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Chain, Token } from "@lifi/sdk";

export default function AssetSelectSheet({
  open,
  groups,
  selected,
  onSelect,
  onClose,
  hideBalances = false,
  label,
}: {
  groups: {
    assets: { balance: bigint; token: Token; usdValue: number }[];
    chain: Pick<Chain, "id" | "logoURI" | "name">;
    note?: string;
  }[];
  hideBalances?: boolean;
  label?: string;
  onClose: () => void;
  onSelect: (chainId: number, token: Token) => void;
  open: boolean;
  selected?: { address: string; chain: number };
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const [chainFilter, setChainFilter] = useState<number>();
  const [filterOpen, setFilterOpen] = useState(false);
  const displayLabel = label ?? t("Select asset");

  const filteredGroups = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const activeChain = groups.some((group) => group.chain.id === chainFilter) ? chainFilter : undefined;
    return groups
      .filter((group) => activeChain === undefined || group.chain.id === activeChain)
      .map((group) => {
        if (!normalizedQuery) return group;
        const assets = group.assets.filter(({ token }) => {
          const symbol = token.symbol.toLowerCase();
          const name = token.name.toLowerCase();
          const address = token.address.toLowerCase();
          return (
            symbol.includes(normalizedQuery) || name.includes(normalizedQuery) || address.includes(normalizedQuery)
          );
        });
        return { ...group, assets };
      })
      .filter((group) => group.assets.length > 0);
  }, [groups, searchQuery, chainFilter]);

  const handleClose = useCallback(() => {
    setSearchQuery("");
    setChainFilter(undefined);
    setFilterOpen(false);
    onClose();
  }, [onClose]);

  return (
    <ModalSheet
      open={open}
      onClose={handleClose}
      heightPercent={100}
      backgroundColor="backgroundMild"
      scrollsUnderInset
    >
      <SafeView paddingTop="s0" fullScreen>
        <View padded paddingTop="s6" paddingBottom="s0" flex={1} gap="s4_5">
          <XStack alignItems="center" justifyContent="center">
            <Text fontSize={15} fontWeight="bold" textAlign="center" paddingHorizontal="s6">
              {displayLabel}
            </Text>
            <IconButton position="absolute" right="s0" icon={X} aria-label={t("Close")} onPress={handleClose} />
          </XStack>
          <View position="relative" zIndex={10}>
            <XStack
              borderColor="uiNeutralTertiary"
              width="100%"
              borderWidth={1}
              borderRadius="r3"
              backgroundColor="backgroundSoft"
              overflow="hidden"
              alignItems="center"
            >
              <XStack alignItems="center" gap="s2" flex={1} paddingHorizontal="s3">
                <Search size={18} color="uiNeutralSecondary" />
                <SearchInput
                  placeholder={t("Search tokens")}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholderTextColor="uiNeutralPlaceholder"
                  flex={1}
                  borderWidth={0}
                  borderColor="transparent focus:transparent focus-visible:transparent"
                  backgroundColor="transparent focus:transparent"
                  padding="s0"
                  minHeight={44}
                  color="uiNeutralPrimary"
                  outlineWidth="focus-visible:0px"
                  outlineColor="focus-visible:transparent"
                />
              </XStack>
              {groups.length > 1 && (
                <Pressable role="button" aria-label={t("Filter by network")} onPress={() => setFilterOpen(!filterOpen)}>
                  <XStack alignItems="center" gap="s2" paddingHorizontal="s3">
                    {chainFilter === undefined ? (
                      <Network size={20} color="uiNeutralSecondary" />
                    ) : (
                      <ChainLogo chainId={chainFilter} size={20} />
                    )}
                    <ChevronDown size={16} color="uiNeutralSecondary" />
                  </XStack>
                </Pressable>
              )}
            </XStack>
            {filterOpen && (
              <YStack
                position="absolute"
                top="100%"
                left="s0"
                right="s0"
                marginTop="s2"
                backgroundColor="backgroundSoft"
                borderRadius="r3"
                borderWidth={1}
                borderColor="borderNeutralSoft"
                overflow="hidden"
              >
                <ScrollView maxHeight={360} showsVerticalScrollIndicator={false}>
                  <FilterRow
                    active={chainFilter === undefined}
                    icon={<Network size={24} color="uiNeutralPrimary" />}
                    label={t("All networks")}
                    onPress={() => {
                      setChainFilter(undefined);
                      setFilterOpen(false);
                    }}
                  />
                  {groups.map((group) => (
                    <FilterRow
                      key={group.chain.id}
                      active={chainFilter === group.chain.id}
                      icon={<ChainLogo chainId={group.chain.id} size={24} />}
                      label={group.chain.name}
                      onPress={() => {
                        setChainFilter(group.chain.id);
                        setFilterOpen(false);
                      }}
                    />
                  ))}
                </ScrollView>
              </YStack>
            )}
          </View>
          <ScrollView
            flex={1}
            showsVerticalScrollIndicator={false}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
          >
            <YStack gap="s4">
              {filteredGroups.map((group) => (
                <YStack key={group.chain.id} gap="s4">
                  <YStack gap="s1" paddingHorizontal="s3">
                    <Text footnote color="uiNeutralPlaceholder">
                      {group.chain.name}
                    </Text>
                    {!!group.note && (
                      <Text footnote color="uiNeutralSecondary">
                        {group.note}
                      </Text>
                    )}
                  </YStack>
                  <YStack gap="s3">
                    {group.assets.map(({ token, balance, usdValue }) => {
                      const isSelected = selected?.chain === group.chain.id && selected.address === token.address;
                      return (
                        <Pressable
                          key={`${group.chain.id}:${token.address}`}
                          onPress={() => {
                            onSelect(group.chain.id, token);
                            handleClose();
                          }}
                        >
                          <XStack
                            padding="s3_5"
                            alignItems="center"
                            justifyContent="space-between"
                            borderRadius="r3"
                            backgroundColor={isSelected ? "interactiveBaseBrandSoftDefault" : "transparent"}
                            gap="s3_5"
                          >
                            <XStack gap="s3_5" alignItems="center" flex={1}>
                              <AssetLogo
                                symbol={token.symbol}
                                uri={token.logoURI}
                                chainId={group.chain.id}
                                width={36}
                                height={36}
                              />
                              <YStack flex={1}>
                                <Text emphasized subHeadline color="uiNeutralPrimary">
                                  {token.symbol}
                                </Text>
                                <Text footnote color="uiNeutralSecondary" numberOfLines={1}>
                                  {token.name}
                                </Text>
                              </YStack>
                            </XStack>
                            {!hideBalances && (
                              <YStack alignItems="flex-end" gap="s1">
                                <Text callout color="uiNeutralPrimary">
                                  {`$${usdValue.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                                </Text>
                                <Text footnote color="uiNeutralSecondary">
                                  {`${Number(formatUnits(balance, token.decimals)).toLocaleString(language, {
                                    minimumFractionDigits: 0,
                                    maximumFractionDigits: Math.min(
                                      8,
                                      Math.max(
                                        0,
                                        token.decimals - Math.ceil(Math.log10(Math.max(1, Number(balance) / 1e18))),
                                      ),
                                    ),
                                    useGrouping: false,
                                  })} ${token.symbol}`}
                                </Text>
                              </YStack>
                            )}
                          </XStack>
                        </Pressable>
                      );
                    })}
                  </YStack>
                </YStack>
              ))}
              {filteredGroups.length === 0 && (
                <View alignItems="center" paddingVertical="s8">
                  <Text footnote color="uiNeutralSecondary">
                    {searchQuery || chainFilter !== undefined
                      ? t("No assets match your filters.")
                      : t("No assets with balance available to bridge.")}
                  </Text>
                </View>
              )}
            </YStack>
            <Inset keyboard offset="s3_5" />
          </ScrollView>
        </View>
      </SafeView>
    </ModalSheet>
  );
}

function FilterRow({
  active,
  icon,
  label,
  onPress,
}: {
  active: boolean;
  icon: React.ReactElement;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable role="button" aria-label={label} onPress={onPress}>
      <XStack
        padding="s3_5"
        alignItems="center"
        gap="s3_5"
        backgroundColor={active ? "interactiveBaseBrandSoftDefault" : "transparent"}
      >
        {icon}
        <Text emphasized subHeadline color="uiNeutralPrimary" flex={1}>
          {label}
        </Text>
        {active && <Check size={16} color="uiBrandSecondary" />}
      </XStack>
    </Pressable>
  );
}
