import { deleteDonationsAsync } from "expo-app-intents";

import { disconnect, getConnection } from "@wagmi/core";
import { t } from "i18next";

import { clear as clearClipboard } from "./clipboard";
import { logout as logoutIntercom } from "./intercom";
import { logout as logoutOnesignal } from "./onesignal";
import { cancelKYC } from "./persona";
import queryClient, { migrateContacts } from "./queryClient";
import reportError from "./reportError";
import { reset as resetSegment } from "./segment";
import exaConfig from "./wagmi/exa";
import { actions, payMode } from "../components/home/widgets";

export default async function logout() {
  cancelKYC();
  migrateContacts(getConnection(exaConfig).address);
  await Promise.all([queryClient.cancelQueries(), logoutIntercom()]);
  clearClipboard().catch(reportError);
  deleteDonationsAsync({ intent: "payWithQR" }).catch(reportError);
  try {
    actions.updateSnapshot({ card: t("Card"), deposit: t("Deposit"), send: t("Send", { context: "home" }) });
    payMode.updateSnapshot({ title: t("Exa Card pay mode") });
  } catch (error) {
    reportError(error);
  }
  logoutOnesignal();
  resetSegment();
  queryClient.getMutationCache().clear();
  queryClient.removeQueries({ queryKey: ["auth"] });
  queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens"] });
  queryClient.removeQueries({ queryKey: ["ramp", "onboarding-intent"] });
  queryClient.removeQueries({ queryKey: ["user", "name"] });
  await queryClient.resetQueries({ queryKey: ["credential"] });
  queryClient.unmount();
  await disconnect(exaConfig);
}
