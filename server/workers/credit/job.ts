import type { Address } from "@exactly/common/validation";

export const name = "credit";
export const attempts = 16;

export type Job = {
  account: Address;
  sentryBaggage?: string;
  sentryTrace?: string;
};
