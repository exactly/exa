import React, { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "react-native-reanimated";

import { useTheme, View } from "tamagui";

import { Fit, Layout, Rive, RiveFile, RuntimeLoader } from "@rive-app/canvas";
import wasm from "@rive-app/canvas/rive.wasm";
import fallbackWasm from "@rive-app/canvas/rive_fallback.wasm";

import animations, { paint, type AnimationName, type AnimationProperties } from "./animations";
import reportError from "../../utils/reportError";

import type { ViewModelInstance } from "@rive-app/canvas";

RuntimeLoader.setWasmUrl(wasm);
RuntimeLoader.setWasmFallbackUrl(fallbackWasm);

export default function Animation({
  artboard,
  name,
  colors: overrides,
  fallback,
  stretch,
  ref,
  trigger,
  ...properties
}: AnimationProperties) {
  const reduced = useReducedMotion();
  const theme = useTheme();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState<AnimationName>();
  const [rive, setRive] = useState<Rive>();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (reduced) return;
    const timer = setTimeout(() => setSlow(true), 300);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [name, reduced]);
  const key = JSON.stringify(paint(name, overrides, theme));
  useEffect(() => {
    const canvas = canvasRef.current;
    if (reduced || !canvas) return;
    let live = true;
    let instance: Rive | undefined;
    const observer = new ResizeObserver(() => instance?.resizeDrawingSurfaceToCanvas());
    load(name)
      .then(({ file: riveFile, runtime }) => {
        if (!live) return;
        const board = artboard ? runtime.artboardByName(artboard) : runtime.defaultArtboard();
        const machine = board.stateMachineCount() > 0 ? board.stateMachineByIndex(0).name : undefined;
        board.delete();
        instance = new Rive({
          canvas,
          riveFile,
          artboard,
          stateMachines: machine,
          autoplay: true,
          enableSettling: true,
          autoBind: true,
          layout: new Layout({ fit: stretch ? Fit.Fill : Fit.Contain }),
          onLoad: () => {
            if (!live || !instance) return;
            instance.resizeDrawingSurfaceToCanvas();
            setRive(instance);
          },
          onLoadError: (error) => {
            reportError(error);
            if (live) setFailed(name);
          },
        });
        observer.observe(canvas);
      })
      .catch((error: unknown) => {
        reportError(error);
        if (live) setFailed(name);
      });
    return () => {
      live = false;
      observer.disconnect();
      instance?.cleanup();
      setRive(undefined);
    };
  }, [artboard, name, reduced, stretch]);
  useEffect(() => {
    if (rive?.viewModelInstance) apply(rive.viewModelInstance, key);
  }, [rive, key]);
  useEffect(() => {
    if (trigger) rive?.viewModelInstance?.trigger(trigger)?.trigger();
  }, [rive, trigger]);
  if (reduced || failed === name)
    return fallback ? (
      <View ref={ref} alignItems="center" justifyContent="center" pointerEvents="none" {...properties}>
        {fallback}
      </View>
    ) : null;
  return (
    <View ref={ref} pointerEvents="none" {...properties}>
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%" }} />
      {!rive && slow && !!fallback && (
        <View position="absolute" inset={0} alignItems="center" justifyContent="center">
          {fallback}
        </View>
      )}
    </View>
  );
}

function load(name: AnimationName) {
  let pending = loads.get(name);
  if (!pending) {
    const file = new RiveFile({ src: animations[name].source as unknown as string, enableRiveAssetCDN: false });
    pending = file.init().then(() => ({ file, runtime: file.getInstance() }));
    pending.catch(() => loads.delete(name));
    loads.set(name, pending);
  }
  return pending;
}

function apply(instance: ViewModelInstance, key: string) {
  for (const [path, value] of JSON.parse(key) as [string, number][]) {
    const color = instance.color(path);
    if (color) color.value = value;
  }
}

const loads = new Map<AnimationName, Promise<{ file: RiveFile; runtime: ReturnType<RiveFile["getInstance"]> }>>();
