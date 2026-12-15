import type React from "react";
import { useMemo } from "react";
import QRCode, { useQRCodeData } from "react-native-qrcode-styled";
import { Path } from "react-native-svg";

import { View } from "tamagui";

export default function QR({
  children,
  data,
  size,
}: {
  children?: (size: number) => React.ReactNode;
  data: string;
  size: number;
}) {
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

const clear = 9;
const radius = 2;
const withLogo = { errorCorrectionLevel: "H" } as const;
const withoutLogo = { errorCorrectionLevel: "M" } as const;
