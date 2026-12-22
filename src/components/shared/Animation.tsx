import React, { useCallback, useEffect, useState } from "react";
import { useReducedMotion } from "react-native-reanimated";

import { useFocusEffect } from "expo-router";

import { useTheme, View } from "tamagui";

import { Fit, RiveFileFactory, RiveView, useRive, useViewModelInstance } from "@rive-app/react-native";

import animations, { paint, type AnimationName, type AnimationProperties } from "./animations";
import reportError from "../../utils/reportError";

import type { RiveFile, ViewModelInstance } from "@rive-app/react-native";

export default function Animation({
  artboard,
  name,
  colors: overrides,
  fallback,
  paused,
  ref,
  trigger,
  ...properties
}: AnimationProperties) {
  const reduced = useReducedMotion();
  const theme = useTheme();
  const [settled, setSettled] = useState<{ failed: boolean; file?: RiveFile; name: AnimationName }>();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (reduced) return;
    const timer = setTimeout(() => setSlow(true), 300);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [name, reduced]);
  const riveFile = reduced ? undefined : ((settled?.name === name ? settled.file : undefined) ?? files.get(name));
  useEffect(() => {
    if (reduced) return;
    let live = true;
    load(name).then(
      (file) => {
        if (live)
          setSettled((previous) =>
            previous?.name === name && previous.file === file ? previous : { name, file, failed: false },
          );
      },
      (error: unknown) => {
        reportError(error);
        if (live) setSettled({ name, failed: true });
      },
    );
    return () => {
      live = false;
    };
  }, [name, reduced]);
  const palette = paint(name, overrides, theme);
  const key = JSON.stringify(palette);
  const { riveViewRef, setHybridRef } = useRive();
  const { instance, error: missing } = useViewModelInstance(palette.length > 0 || trigger ? riveFile : undefined, {
    async: true,
    onInit: (created) => apply(created, key),
  });
  useEffect(() => {
    if (instance) apply(instance, key);
  }, [instance, key]);
  useEffect(() => {
    if (instance && riveViewRef && trigger) instance.triggerProperty(trigger)?.trigger();
  }, [instance, riveViewRef, trigger]);
  useFocusEffect(
    useCallback(() => {
      riveViewRef?.playIfNeeded(); // HACK android can lose the only frame that a finished animation draws on return
    }, [riveViewRef]),
  );
  if (reduced || (settled?.name === name && settled.failed) || missing || instance === null)
    return fallback ? (
      <View ref={ref} alignItems="center" justifyContent="center" pointerEvents="none" {...properties}>
        {fallback}
      </View>
    ) : null;
  const loaded = !!riveFile && (palette.length === 0 || !!instance);
  return (
    <View ref={ref} pointerEvents="none" {...properties}>
      {!loaded && slow && !!fallback && (
        <View position="absolute" inset={0} alignItems="center" justifyContent="center">
          {fallback}
        </View>
      )}
      {loaded && (
        <RiveView
          hybridRef={setHybridRef}
          file={riveFile}
          artboardName={artboard}
          dataBind={instance ?? undefined}
          fit={Fit.Contain}
          autoPlay
          paused={paused}
          style={{ flex: 1 }}
        />
      )}
    </View>
  );
}

function load(name: AnimationName) {
  let pending = loads.get(name);
  if (!pending) {
    pending = RiveFileFactory.fromSource(animations[name].source, undefined); // eslint-disable-line unicorn/no-useless-undefined -- required argument
    pending.then(
      (file) => files.set(name, file),
      () => loads.delete(name),
    );
    loads.set(name, pending);
  }
  return pending;
}

function apply(instance: ViewModelInstance, key: string) {
  for (const [path, value] of JSON.parse(key) as [string, number][]) instance.colorProperty(path)?.set(value);
}

const files = new Map<AnimationName, RiveFile>();
const loads = new Map<AnimationName, Promise<RiveFile>>();
