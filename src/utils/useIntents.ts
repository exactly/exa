import { useTranslation } from "react-i18next";

import { clearPendingInvocationsAsync, useAppIntents } from "expo-app-intents";
import { useRouter } from "expo-router";

import { toast } from "@tamagui/toast";

import queryClient from "./queryClient";
import reportError from "./reportError";
import useAccount from "./useAccount";
import { isBusiness } from "./useIsBusiness";
import useTimeZone from "./useTimeZone";
import { availabilityOptions } from "../components/qr/RateSheet";

export default function useIntents() {
  const router = useRouter();
  const { t } = useTranslation();
  const { address } = useAccount();
  const timeZone = useTimeZone();
  const unavailable = () => toast.warning(t("Pay with QR is not available for your account."), { duration: 3000 });
  useAppIntents((pending) => {
    if (pending.length === 0) return;
    clearPendingInvocationsAsync().catch(reportError);
    if (!pending.some(({ name, createdAt }) => name === "payWithQR" && Date.now() - createdAt < 300_000)) return;
    if (isBusiness()) {
      unavailable();
      return;
    }
    const options = availabilityOptions(timeZone);
    const pay = queryClient.getQueryData(options.queryKey);
    if (pay && !pay.available && !pay.step) {
      unavailable();
      return;
    }
    if (address) {
      queryClient.setQueryData(["settings", "pay-intro-seen", address], true);
      queryClient.setQueryData(["settings", "pay-opened", address], true);
    }
    router.navigate(pay?.available ? "/qr" : "/qr/setup");
    if (pay) return;
    queryClient
      .fetchQuery(options)
      .then((fresh) => {
        if (!fresh.available && !fresh.step) unavailable();
      })
      .catch(reportError);
  });
}
