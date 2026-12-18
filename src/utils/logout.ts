import { disconnect, getConnection } from "@wagmi/core";

import { logout as logoutIntercom } from "./intercom";
import { logout as logoutOnesignal } from "./onesignal";
import { cancelKYC } from "./persona";
import queryClient, { migrateContacts } from "./queryClient";
import { reset as resetSegment } from "./segment";
import exaConfig from "./wagmi/exa";

export default async function logout() {
  cancelKYC();
  migrateContacts(getConnection(exaConfig).address);
  await Promise.all([queryClient.cancelQueries(), logoutIntercom()]);
  logoutOnesignal();
  resetSegment();
  queryClient.getMutationCache().clear();
  queryClient.removeQueries({ queryKey: ["auth"] });
  queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens"] });
  queryClient.removeQueries({ queryKey: ["user", "name"] });
  await queryClient.resetQueries({ queryKey: ["credential"] });
  queryClient.unmount();
  await disconnect(exaConfig);
}
