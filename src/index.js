import "./utils/clock";
import "./utils/polyfill";
import "./utils/debug";

import { Platform } from "react-native";

import "expo-router/entry";

import "@tamagui/native/setup-burnt";

import chain from "@exactly/common/generated/chain";

if (chain.id === 10) chain.name = `Optimism (${chain.name})`;
if (Platform.OS !== "web") require("@tamagui/native/setup-teleport"); // on web it changes the first render, so the exported html fails to hydrate
