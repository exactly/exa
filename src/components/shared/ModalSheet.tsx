import React, { createContext, use, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Modal, Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { Easing } from "react-native-reanimated";
import { FullWindowOverlay } from "react-native-screens";

import {
  getTokens,
  Sheet,
  ScrollView as TamaguiScrollView,
  useAnimatedNumberStyle,
  useWindowDimensions,
  View,
  type GetProps,
} from "tamagui";

import queryClient from "../../utils/queryClient";
import useCover from "../../utils/useCover";
import useInsets from "../../utils/useInsets";
import SheetContext from "../context/SheetContext";

export default function ModalSheet({
  open,
  onClose,
  children,
  heightPercent,
  disableDrag = false,
  dismissible = true,
  backgroundColor = "backgroundSoft",
  moveOnKeyboardChange = true,
  queued = false,
  scrollsUnderInset = false,
}: {
  backgroundColor?: "backgroundMild" | "backgroundSoft" | "black";
  children: React.ReactNode;
  disableDrag?: boolean;
  dismissible?: boolean;
  heightPercent?: number;
  moveOnKeyboardChange?: boolean;
  onClose: () => void;
  open: boolean;
  queued?: boolean;
  scrollsUnderInset?: boolean;
}) {
  const waiting = useSyncExternalStore(
    subscribe,
    () => queued && !!queryClient.getQueryData<number>(["sheets"]),
    () => false,
  );
  const shown = open && !waiting;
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
  const full = heightPercent === 100;
  const content = <SheetContext value>{children}</SheetContext>;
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
        moveOnKeyboardChange={moveOnKeyboardChange && !full}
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
          <Sheet.Background
            top={full ? 0 : "50%"}
            backgroundColor={backgroundColor}
            borderTopLeftRadius="r6"
            borderTopRightRadius="r6"
          />
          <View
            flexGrow={heightPercent ? 1 : 0}
            flexShrink={1}
            borderTopLeftRadius="r6"
            borderTopRightRadius="r6"
            overflow="hidden"
          >
            {full && <View height={top} backgroundColor={backgroundColor} />}
            {disableDrag || heightPercent ? (
              <View
                flexGrow={heightPercent ? 1 : 0}
                flexShrink={1}
                onStartShouldSetResponder={() => true}
                onResponderTerminationRequest={() => false}
              >
                {content}
              </View>
            ) : (
              content
            )}
            {!scrollsUnderInset && <Inset />}
            {dismissible && <Handle offset={full ? top : 0} onClose={onClose} />}
          </View>
        </Sheet.Container>
      </Sheet>
    </RequestCloseContext>
  );
}

function Dim() {
  const { value, screenSize, minY } = Sheet.useAnimatedPosition();
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        { flex: 1, backgroundColor: "black" },
        useAnimatedNumberStyle(
          value,
          /* istanbul ignore next */ (y: number) => {
            "worklet";
            const range = screenSize - minY;
            return { opacity: range > 0 ? 0.4 * Math.min(Math.max((screenSize - y) / range, 0), 1) : 0 };
          },
        ),
      ]}
    />
  );
}

function Handle({ offset, onClose }: { offset: number; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <View position="absolute" top={offset} left="s0" right="s0" alignItems="center" zIndex={1} pointerEvents="box-none">
      <View
        marginTop="s2"
        width={36}
        height={5}
        borderRadius="r_0"
        backgroundColor="borderNeutralDisabled"
        pointerEvents="none"
        role="button"
        aria-label={t("Close")}
        accessibilityActions={[{ name: "activate" }]}
        onAccessibilityAction={onClose}
        onPress={onClose}
      />
    </View>
  );
}

const motion = { type: "timing", duration: 300, easing: Easing.bezier(0.32, 0.72, 0, 1) } as const;
const RequestCloseContext = createContext<(() => void) | undefined>(undefined);
const subscribe = (listener: () => void) => queryClient.getQueryCache().subscribe(listener);

function SheetWindow({ children }: { children: React.ReactNode }) {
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

export function ScrollView({
  horizontal,
  onLayout,
  onContentSizeChange,
  ...properties
}: GetProps<typeof TamaguiScrollView>) {
  const sizesRef = useRef({ viewport: 0, content: 0 });
  const [scrollable, setScrollable] = useState(false);
  const measure = (key: "content" | "viewport", size: number) => {
    sizesRef.current[key] = size;
    setScrollable(sizesRef.current.content > sizesRef.current.viewport + 1);
  };
  return (
    <TamaguiScrollView
      scrollEnabled={scrollable}
      {...properties}
      horizontal={horizontal}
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

export function Scroll({ children }: { children: React.ReactNode }) {
  const { height } = useWindowDimensions();
  const { top } = useInsets();
  return (
    <ScrollView alwaysBounceVertical={false} maxHeight={height - top}>
      {children}
      <Inset />
    </ScrollView>
  );
}
