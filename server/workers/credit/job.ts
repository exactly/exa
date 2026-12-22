import type { Address } from "@exactly/common/validation";

export const name = "credit";
export const attempts = 16;
export const floor = 10n ** 19n;

export type Job = {
  account: Address;
  sentryBaggage?: string;
  sentryTrace?: string;
};
