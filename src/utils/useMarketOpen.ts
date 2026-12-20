import { useEffect, useState } from "react";

import { marketOpen } from "./lifi";

export default function useMarketOpen() {
  const [open, setOpen] = useState(marketOpen);
  useEffect(() => {
    const timer = setInterval(() => setOpen(marketOpen()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return open;
}
