import { styled } from "tamagui";

import Input from "./Input";

export default styled(Input, {
  role: "searchbox",
  enterKeyHint: "search",
  autoComplete: "off",
  autoCapitalize: "none",
  autoCorrect: false,
});
