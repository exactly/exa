import { createWidget } from "expo-widgets";

export const actions = createWidget<Actions>("QuickActions", () => null as never);
export const payMode = createWidget<PayMode>("PayMode", () => null as never);

export type Actions = Partial<Record<"card" | "deposit" | "qr" | "send", string>>;
export type PayMode = { installments?: string; mode?: number; title?: string; updated?: string };
