import { Input, styled } from "tamagui";

import { alternates, tabular } from "./Text";

export default styled(Input, {
  size: false,
  // @ts-expect-error tamagui 3 types font variants as an impossible string and array intersection
  fontVariant: ["stylistic-one", "stylistic-two", "stylistic-three"],
  ...alternates,
  fontSize: 15,
  lineHeight: "web:4",
  letterSpacing: "4",
  height: "4",
  padding: "s3",
  borderColor: "borderBrandStrong hover:borderBrandStrong focus:borderBrandStrong focus-visible:borderBrandStrong",
  color: "uiNeutralPrimary",
  borderRadius: "r3",
  placeholderTextColor: "uiNeutralSecondary",
  outlineWidth: "focus-visible:0px",
  outlineColor: "focus-visible:borderBrandStrong",
  variants: {
    tabular: { true: { fontVariant: tabular as never } },
  } as const,
});
