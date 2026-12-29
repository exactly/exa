import { deleteDonationsAsync } from "expo-app-intents";

import { disconnect, getConnection } from "@wagmi/core";

import { endAll } from "./apps";
import { clear as clearClipboard } from "./clipboard";
import { logout as logoutIntercom } from "./intercom";
import { logout as logoutOnesignal } from "./onesignal";
import { cancelKYC } from "./persona";
import queryClient, { migrateAccount } from "./queryClient";
import reportError from "./reportError";
import { reset as resetSegment } from "./segment";
import exaConfig from "./wagmi/exa";
import ownerConfig from "./wagmi/owner";
import { want } from "./wagmi/walletConnect";
import { quit } from "./wallet";
import labels from "../components/home/widgetLabels";
import { actions, payMode } from "../components/home/widgets";

export default async function logout({ keep = false } = {}) {
  cancelKYC();
  quit();
  migrateAccount(getConnection(exaConfig).address);
  await Promise.all([queryClient.cancelQueries(), logoutIntercom()]);
  clearClipboard().catch(reportError);
  deleteDonationsAsync({ intent: "payWithQR" }).catch(reportError);
  logoutOnesignal();
  resetSegment();
  queryClient.getMutationCache().clear();
  queryClient.removeQueries({ queryKey: ["auth"] });
  queryClient.removeQueries({ queryKey: ["contacts", "offramp"] });
  queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens"] });
  queryClient.removeQueries({ queryKey: ["ramp", "onboarding-intent"] });
  queryClient.removeQueries({ queryKey: ["user", "name"] });
  queryClient
    .getQueryCache()
    .find({ queryKey: ["kyc", "panda"] })
    ?.reset();
  await queryClient.resetQueries({ queryKey: ["credential"] });
  try {
    actions.updateSnapshot({ labels });
    payMode.updateSnapshot({ labels });
  } catch (error) {
    reportError(error);
  }
  queryClient.unmount();
  const { connector } = getConnection(ownerConfig);
  if (!keep) {
    queryClient.removeQueries({ queryKey: ["wallet", "app"] });
    if (connector?.id === "walletConnect") await disconnect(ownerConfig, { connector }).catch(reportError);
    want(false);
  }
  await endAll().catch(reportError);
  await disconnect(exaConfig);
}
