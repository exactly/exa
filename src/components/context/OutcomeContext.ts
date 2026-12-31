import { createContext } from "react";

import type useOutcome from "../shared/useOutcome";

export default createContext<ReturnType<typeof useOutcome> | undefined>(undefined);
