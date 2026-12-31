import React, { useEffect, useMemo } from "react";
import { AppState, Platform } from "react-native";
import QRCode, { useQRCodeData } from "react-native-qrcode-styled";
import { Path } from "react-native-svg";

import { getBrightnessAsync, restoreSystemBrightnessAsync, setBrightnessAsync } from "expo-brightness";
import { useIsFocused } from "expo-router";

import { View } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import reportError from "../../utils/reportError";

export default function QR({
  children,
  data,
  size,
}: {
  children?: (size: number) => React.ReactNode;
  data: string;
  size: number;
}) {
  const focused = useIsFocused();
  const { data: lock } = useQuery<number>({ queryKey: ["lock"] });
  useEffect(() => {
    if (Platform.OS === "web" || !focused || lock) return;
    shown++;
    adjust();
    const subscription = AppState.addEventListener("change", adjust);
    return () => {
      subscription.remove();
      shown--;
      adjust();
    };
  }, [focused, lock]);
  const logo = !!children;
  const options = logo ? withLogo : withoutLogo;
  const { bitMatrix, qrCodeSize: modules } = useQRCodeData(data, options);
  const padding = (4 * size) / (modules + 8);
  const piece = (size - 2 * padding) / modules;
  const path = useMemo(() => {
    const start = (modules - clear) / 2;
    const dark = (x: number, y: number) =>
      bitMatrix[y]?.[x] === 1 && !(logo && x >= start && x < start + clear && y >= start && y < start + clear);
    const r = Number(Math.min(radius / piece, 0.5).toFixed(3));
    const arc = (round: boolean, dx: number, dy: number) => (round ? `a${r} ${r} 0 0 1 ${dx * r} ${dy * r}` : "");
    let d = "";
    for (let y = 0; y < modules; y++) {
      for (let x = 0; x < modules; x++) {
        if (!dark(x, y)) continue;
        const [left, top, right, bottom] = [dark(x - 1, y), dark(x, y - 1), dark(x + 1, y), dark(x, y + 1)];
        const [tl, tr, br, bl] = [!left && !top, !right && !top, !right && !bottom, !left && !bottom];
        d += `M${x} ${tl ? y + r : y}${arc(tl, 1, -1)}H${tr ? x + 1 - r : x + 1}${arc(tr, 1, 1)}`;
        d += `V${br ? y + 1 - r : y + 1}${arc(br, -1, 1)}H${bl ? x + r : x}${arc(bl, -1, -1)}Z`;
      }
    }
    return d;
  }, [bitMatrix, logo, modules, piece]);
  return (
    <View alignSelf="center" borderRadius="r4" backgroundColor="baseGray0">
      <QRCode
        {...options}
        data={data}
        size={size - 2 * padding}
        padding={padding}
        renderCustomPieceItem={({ x, y }) =>
          x === 0 && y === 0 ? <Path key="modules" d={path} transform={`scale(${piece})`} /> : null
        }
      />
      {children ? (
        <View position="absolute" top="s0" right="s0" bottom="s0" left="s0" alignItems="center" justifyContent="center">
          {children((clear - 2) * piece)}
        </View>
      ) : null}
    </View>
  );
}

function adjust() {
  adjusting = adjusting
    .then(async () => {
      const bright = shown > 0 && AppState.currentState === "active";
      if (bright === (previous !== undefined)) return;
      if (previous === undefined) {
        const level = Platform.OS === "android" ? 1 : await getBrightnessAsync();
        await setBrightnessAsync(1);
        previous = level;
      } else {
        const level = previous;
        previous = undefined;
        await (Platform.OS === "android" ? restoreSystemBrightnessAsync() : setBrightnessAsync(level));
      }
    })
    .catch(reportError);
}

let adjusting: Promise<unknown> = Promise.resolve();
let previous: number | undefined;
let shown = 0;
const clear = 9;
const radius = 2;
const withLogo = { errorCorrectionLevel: "H" } as const;
const withoutLogo = { errorCorrectionLevel: "M" } as const;
