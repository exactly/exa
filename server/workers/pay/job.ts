import type { Address } from "@exactly/common/validation";

export const name = "pay";
export const attempts = 7 * 24 * 6;

export type Job = {
  account: Address;
  amount?: string;
  code: string;
  expireAt?: null | string;
  missing?: boolean;
  reported?: string[];
  sentryBaggage?: string;
  sentryTrace?: string;
  settlement?: Address;
  synthetic?: string;
  timestamp: number;
  withdraws?: { assets: string; receiver: Address }[];
};
