import { createWidget } from "expo-widgets";

import type { Labels } from "./widgetLabels";

export const actions = createWidget<Actions>("QuickActions", () => null as never);
export const payMode = createWidget<PayMode>("PayMode", () => null as never);
export const scan = createWidget<Scan>("PayWithQR", () => null as never);

export type Actions = { labels: Labels; qr?: boolean };
export type PayMode = {
  answer?: string;
  api?: string;
  busy?: number;
  expires?: number;
  labels: Labels;
  last?: number;
  lost?: boolean;
  mode?: number;
  options?: { promo: boolean }[];
  picked?: number;
  refresh?: { amount: number; body: string; every: number; until: number; url: string };
  refreshed?: number;
  updated?: number;
};
export type Scan = { labels: Labels };
