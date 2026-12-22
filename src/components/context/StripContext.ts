import { createContext } from "react";

import type { GetProps, View } from "tamagui";

export default createContext<((button: StripButton) => () => void) | undefined>(undefined);

export type StripButton = {
  disabled?: boolean;
  label?: string;
  press: NonNullable<GetProps<typeof View>["onPress"]>;
  slot: "back" | "help";
};
