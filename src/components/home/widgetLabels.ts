import es from "../../i18n/es.json";
import pt from "../../i18n/pt.json";

export default {
  en: {
    apr: "{{rate}} APR",
    card: "Card",
    deposit: "Deposit",
    later: "Pay Later",
    mode: "Exa Card pay mode",
    now: "Pay Now",
    payments: ["in {{count}} payment", "in {{count}} payments"],
    promo: "0% APR*",
    scan: "Pay with QR",
    send: "Send",
    units: ["payment", "payments"],
    updated: "Updated {{time}}",
  },
  es: {
    apr: es["{{rate}} APR"],
    card: es.Card,
    deposit: es.Deposit,
    later: es["Pay Later"],
    mode: es["Exa Card pay mode"],
    now: es["Pay Now"],
    payments: [es["in {{count}} payments_one"], es["in {{count}} payments_other"]],
    promo: es["0% APR*"],
    scan: es["Pay with QR"],
    send: es.Send_home,
    units: [es.payments_one, es.payments_other],
    updated: es["Updated {{time}}"],
  },
  pt: {
    apr: pt["{{rate}} APR"],
    card: pt.Card,
    deposit: pt.Deposit,
    later: pt["Pay Later"],
    mode: pt["Exa Card pay mode"],
    now: pt["Pay Now"],
    payments: [pt["in {{count}} payments_one"], pt["in {{count}} payments_other"]],
    promo: pt["0% APR*"],
    scan: pt["Pay with QR"],
    send: pt.Send_home,
    units: [pt.payments_one, pt.payments_other],
    updated: pt["Updated {{time}}"],
  },
} satisfies Labels;

export type Labels = Record<string, Words> & { en: Words };

type Words = Record<
  "apr" | "card" | "deposit" | "later" | "mode" | "now" | "promo" | "scan" | "send" | "updated",
  string
> &
  Record<"payments" | "units", [one: string, other: string]>;
