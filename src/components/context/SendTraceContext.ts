import { createContext } from "react";

import type { Span } from "@sentry/react-native";

export default createContext<{ busy?: boolean; closed?: boolean; root?: Span; screen?: Span }>({});
