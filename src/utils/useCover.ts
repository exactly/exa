import { useEffect } from "react";

import { cover } from "./update";

export default function useCover(active: boolean) {
  useEffect(() => (active ? cover() : undefined), [active]);
}
