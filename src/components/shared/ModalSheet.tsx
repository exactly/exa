import React, { createContext, use, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Modal, Platform } from "react-native";
import { CaptureProtection } from "react-native-capture-protection";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { Easing } from "react-native-reanimated";
import { FullWindowOverlay } from "react-native-screens";

import {
  getTokens,
  Sheet,
  ScrollView as TamaguiScrollView,
  useAnimatedNumberStyle,
  useSheetContext,
  useWindowDimensions,
  View,
  type GetProps,
} from "tamagui";

import { useQuery } from "@tanstack/react-query";

import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useCover from "../../utils/useCover";
import useInsets from "../../utils/useInsets";
import SheetContext from "../context/SheetContext";

import type { Query } from "@tanstack/react-query";

export default function ModalSheet({
  open,
  onClose,
  children,
  heightPercent,
  dismissible = true,
  backgroundColor = "backgroundSoft",
  queued = false,
  scrollsUnderInset = false,
  secret = false,
}: {
  backgroundColor?: "backgroundMild" | "backgroundSoft" | "black";
  children: React.ReactNode;
  dismissible?: boolean;
  heightPercent?: number;
  onClose: () => void;
  open: boolean;
  queued?: boolean;
  scrollsUnderInset?: boolean;
  secret?: boolean;
}) {
  const { data: lock } = useQuery<number>({ queryKey: ["lock"] });
  const [secure, setSecure] = useState(!secret || Platform.OS === "web");
  useEffect(() => {
    if (!open || !secret || lock || Platform.OS === "web") return;
    let closed = false;
    secrets++;
    CaptureProtection.prevent({ screenshot: true })
      .catch(reportError)
      .finally(() => {
        if (!closed) setSecure(true);
      });
    return () => {
      closed = true;
      secrets--;
      setSecure(false);
      clearTimeout(exposure);
      exposure = setTimeout(() => {
        if (!secrets) CaptureProtection.allow({ screenshot: true }).catch(reportError);
      }, motion.duration);
    };
  }, [open, secret, lock]);
  const waiting = useSyncExternalStore(
    subscribe,
    () => queued && !!queryClient.getQueryData<number>(["sheets"]),
    () => false,
  );
  const [shown, setShown] = useState(false);
  if (shown !== (open && secure && !waiting) && (shown || !lock)) setShown(!shown);
  useLayoutEffect(() => {
    if (Platform.OS === "web" || !shown) return;
    Keyboard.dismiss();
    return () => Keyboard.dismiss();
  }, [shown]);
  useCover(shown);
  useLayoutEffect(() => {
    if (!open || queued) return;
    queryClient.setQueryData<number>(["sheets"], (count = 0) => count + 1);
    return () => {
      queryClient.setQueryData<number>(["sheets"], (count = 0) => Math.max(count - 1, 0));
    };
  }, [open, queued]);
  const { top } = useInsets();
  const { height } = useWindowDimensions();
  const full = heightPercent === 100;
  const offset = full ? top : 0;
  return (
    <RequestCloseContext value={dismissible ? onClose : undefined}>
      <Sheet
        open={shown}
        dismissOnSnapToBottom={dismissible}
        unmountChildrenWhenHidden
        disableRemoveScroll={!shown}
        transitionConfig={motion}
        dismissOnOverlayPress={dismissible}
        onOpenChange={(isOpen: boolean) => {
          if (!isOpen) onClose();
        }}
        snapPoints={heightPercent ? [heightPercent] : undefined}
        snapPointsMode={heightPercent ? "percent" : "fit"}
        zIndex={100_000}
        disableDrag={!dismissible}
        moveOnKeyboardChange={!full}
        modal
        {...(Platform.OS === "web" ? {} : { containerComponent: SheetWindow, portalProps: { passThrough: true } })}
      >
        <Sheet.Overlay backgroundColor="transparent" transition="sheet" opacity="1 exit:0.99">
          <Dim />
        </Sheet.Overlay>
        <Sheet.Container
          className={Platform.OS === "web" ? "sheet-frame" : undefined}
          accessibilityViewIsModal
          onAccessibilityEscape={dismissible ? onClose : undefined}
        >
          <Sheet.Background backgroundColor={backgroundColor} borderTopLeftRadius="r6" borderTopRightRadius="r6" />
          <View
            flexGrow={heightPercent ? 1 : 0}
            flexShrink={1}
            maxHeight={Platform.OS === "web" && !full ? height - top : undefined}
            paddingTop={offset}
            borderTopLeftRadius="r6"
            borderTopRightRadius="r6"
            overflow="hidden"
          >
            <SheetContext value>
              {heightPercent || scrollsUnderInset ? children : <Scroll>{children}</Scroll>}
            </SheetContext>
            {!!heightPercent && !scrollsUnderInset && <Inset />}
            {dismissible && <Handle offset={offset} onClose={onClose} />}
          </View>
        </Sheet.Container>
      </Sheet>
    </RequestCloseContext>
  );
}

function Dim() {
  const { value, screenSize, minY } = Sheet.useAnimatedPosition();
  const height = screenSize - minY;
  const [range, setRange] = useState(height);
  if (height > 0 && (range <= 0 || height < range)) setRange(height);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        { flex: 1, backgroundColor: "black" },
        useAnimatedNumberStyle(
          value,
          /* istanbul ignore next */ (y: number) => {
            "worklet";
            return { opacity: range > 0 ? 0.4 * Math.min(Math.max((screenSize - y) / range, 0), 1) : 0 };
          },
        ),
      ]}
    />
  );
}

function Handle({ offset, onClose }: { offset: number; onClose: () => void }) {
  const { t } = useTranslation();
  const { scrollBridge } = useSheetContext();
  const button = { role: "button", "aria-label": t("Dismiss") } as const;
  return (
    <View
      position="absolute"
      top={offset}
      alignSelf="center"
      alignItems="center"
      width="50%"
      height="s5"
      paddingTop="s2"
      zIndex={1}
      onTouchStart={() => {
        if (scrollBridge) scrollBridge.scrollNodeTouched = false;
      }}
      {...(Platform.OS !== "web" && {
        ...button,
        onStartShouldSetResponder: () => true,
        accessible: true,
        accessibilityActions: [{ name: "activate" }],
        onAccessibilityAction: onClose,
        onAccessibilityTap: onClose,
      })}
    >
      <View
        width="3"
        height="s2_5"
        borderRadius="r_0"
        backgroundColor="borderNeutralDisabled"
        pointerEvents="none"
        {...(Platform.OS === "web" && { ...button, onPress: onClose })}
      />
    </View>
  );
}

let secrets = 0;
let exposure: ReturnType<typeof setTimeout> | undefined;
const motion = { type: "timing", duration: 300, easing: Easing.bezier(0.32, 0.72, 0, 1) } as const;
export const RequestCloseContext = createContext<(() => void) | undefined>(undefined);

function subscribe(listener: () => void) {
  return queryClient.getQueryCache().subscribe(({ query }: { query: Query }) => {
    if (query.queryKey[0] === "sheets") listener();
  });
}

export function SheetWindow({ children }: { children: React.ReactNode }) {
  const content = <GestureHandlerRootView collapsable={false}>{children}</GestureHandlerRootView>;
  if (Platform.OS === "ios") {
    return <FullWindowOverlay>{content}</FullWindowOverlay>;
  }
  return <SheetDialog>{content}</SheetDialog>;
}

function SheetDialog({ children }: { children: React.ReactNode }) {
  const requestClose = use(RequestCloseContext);
  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={requestClose}
      onShow={() => {
        if (secrets) CaptureProtection.allow().catch(reportError);
      }}
    >
      {children}
    </Modal>
  );
}

export function Inset({
  keyboard,
  offset = "s0",
}: {
  keyboard?: boolean;
  offset?: keyof ReturnType<typeof getTokens>["space"];
}) {
  const { bottom } = useInsets();
  const [height, setHeight] = useState(() => (Platform.OS === "web" ? 0 : (Keyboard.metrics()?.height ?? 0)));
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", ({ endCoordinates }) => setHeight(endCoordinates.height));
    const hide = Keyboard.addListener("keyboardDidHide", () => setHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const { space } = getTokens();
  const inset =
    Platform.OS === "android" ? bottom + space.s6.val : height ? space.s6.val : Math.max(bottom, space.s6.val);
  return <View height={(keyboard ? inset + height : inset) - space[offset].val} />;
}

export function ScrollArea(properties: GetProps<typeof View>) {
  return <View {...useScrollTouch()} {...properties} />;
}

function useScrollTouch(scrollable = true) {
  const { scrollBridge } = useSheetContext();
  return {
    onTouchStart() {
      if (scrollBridge && scrollable) scrollBridge.scrollNodeTouched = true;
    },
    onTouchEnd({ nativeEvent }) {
      if (scrollBridge && nativeEvent.touches.length === 0) scrollBridge.scrollNodeTouched = false;
    },
    onTouchCancel() {
      if (scrollBridge) scrollBridge.scrollNodeTouched = false;
    },
  } satisfies Pick<GetProps<typeof View>, "onTouchCancel" | "onTouchEnd" | "onTouchStart">;
}

export function ScrollView({
  horizontal,
  keyboardDismissMode,
  onLayout,
  onContentSizeChange,
  ...properties
}: GetProps<typeof TamaguiScrollView>) {
  const dimensions = useWindowDimensions();
  const { top } = useInsets();
  const sizesRef = useRef({ viewport: 0, content: 0 });
  const [overflows, setOverflows] = useState(false);
  const scrollable = overflows || keyboardDismissMode === "on-drag";
  const touch = useScrollTouch(scrollable);
  const measure = (key: "content" | "viewport", size: number) => {
    sizesRef.current[key] = size;
    setOverflows(sizesRef.current.content > sizesRef.current.viewport + 1);
  };
  return (
    <TamaguiScrollView
      maxHeight={dimensions.height - top}
      scrollEnabled={scrollable}
      {...touch}
      {...properties}
      horizontal={horizontal}
      keyboardDismissMode={keyboardDismissMode}
      onLayout={(event) => {
        measure("viewport", horizontal ? event.nativeEvent.layout.width : event.nativeEvent.layout.height);
        onLayout?.(event);
      }}
      onContentSizeChange={(width, height) => {
        measure("content", horizontal ? width : height);
        onContentSizeChange?.(width, height);
      }}
    />
  );
}

export function Header(properties: GetProps<typeof View>) {
  return <View {...(Platform.OS === "android" && { onStartShouldSetResponder: () => true })} {...properties} />;
}

export function Scroll({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView alwaysBounceVertical={false}>
      {children}
      <Inset />
    </ScrollView>
  );
}
