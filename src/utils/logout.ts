import { deleteDonationsAsync } from "expo-app-intents";

import { disconnect, getConnection } from "@wagmi/core";

import { clear as clearClipboard } from "./clipboard";
import { logout as logoutIntercom } from "./intercom";
import { logout as logoutOnesignal } from "./onesignal";
import { cancelKYC } from "./persona";
import queryClient, { migrateAccount } from "./queryClient";
import reportError from "./reportError";
import saveWallet from "./saveWallet";
import { reset as resetSegment } from "./segment";
import exaConfig from "./wagmi/exa";

export default async function logout() {
  cancelKYC();
  migrateAccount(getConnection(exaConfig).address);
  await Promise.all([queryClient.cancelQueries(), logoutIntercom()]);
  clearClipboard().catch(reportError);
  deleteDonationsAsync({ intent: "payWithQR" }).catch(reportError);
  logoutOnesignal();
  saveWallet("cards");
  saveWallet("session");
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
  queryClient.unmount();
  await disconnect(exaConfig);
}
