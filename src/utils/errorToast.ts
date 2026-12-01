import { toast } from "@tamagui/toast";

import { onlineManager } from "@tanstack/react-query";

import { ping } from "./connectivity";
import { NetworkError } from "./queryClient";
import reportError, { classifyError } from "./reportError";

export default function errorToast(error: unknown, title: string, options?: Parameters<typeof toast.error>[1]) {
  if (classifyError(error).network !== undefined) {
    if (!onlineManager.isOnline()) return;
    if (!(error instanceof NetworkError)) {
      Promise.race([ping(), new Promise((resolve) => setTimeout(resolve, 3000))])
        .then(() => {
          if (onlineManager.isOnline()) toast.error(title, options);
        })
        .catch(reportError);
      return;
    }
  }
  toast.error(title, options);
}
