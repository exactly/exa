import { vi } from "vitest";

import type * as MantecaModule from "../../utils/ramps/manteca";

type Manteca = ReturnType<typeof MantecaModule.default>;

const mock = vi.hoisted(() => {
  let instance: Manteca | undefined;
  function current() {
    if (!instance) throw new Error("manteca not initialized");
    return instance;
  }
  return {
    set(value: Manteca) {
      instance = value;
    },
    manteca: {
      acceptTermsAndConditions: (...parameters: Parameters<Manteca["acceptTermsAndConditions"]>) =>
        current().acceptTermsAndConditions(...parameters),
      assignVirtualAccount: (...parameters: Parameters<Manteca["assignVirtualAccount"]>) =>
        current().assignVirtualAccount(...parameters),
      balances: (...parameters: Parameters<Manteca["balances"]>) => current().balances(...parameters),
      cashingOut: (...parameters: Parameters<Manteca["cashingOut"]>) => current().cashingOut(...parameters),
      holdOn: (...parameters: Parameters<Manteca["holdOn"]>) => current().holdOn(...parameters),
      checkCredit: (...parameters: Parameters<Manteca["checkCredit"]>) => current().checkCredit(...parameters),
      convertBalanceToUsdc: (...parameters: Parameters<Manteca["convertBalanceToUsdc"]>) =>
        current().convertBalanceToUsdc(...parameters),
      convertFiat: (...parameters: Parameters<Manteca["convertFiat"]>) => current().convertFiat(...parameters),
      createOfframp: (...parameters: Parameters<Manteca["createOfframp"]>) => current().createOfframp(...parameters),
      createOrder: (...parameters: Parameters<Manteca["createOrder"]>) => current().createOrder(...parameters),
      createPriceLock: (...parameters: Parameters<Manteca["createPriceLock"]>) =>
        current().createPriceLock(...parameters),
      executePayment: (...parameters: Parameters<Manteca["executePayment"]>) => current().executePayment(...parameters),
      getAccountBalance: (...parameters: Parameters<Manteca["getAccountBalance"]>) =>
        current().getAccountBalance(...parameters),
      getDeposit: (...parameters: Parameters<Manteca["getDeposit"]>) => current().getDeposit(...parameters),
      getDepositDetails: (...parameters: Parameters<Manteca["getDepositDetails"]>) =>
        current().getDepositDetails(...parameters),
      getDestination: (...parameters: Parameters<Manteca["getDestination"]>) => current().getDestination(...parameters),
      getLimits: (...parameters: Parameters<Manteca["getLimits"]>) => current().getLimits(...parameters),
      getMinimum: (...parameters: Parameters<Manteca["getMinimum"]>) => current().getMinimum(...parameters),
      getOfframp: (...parameters: Parameters<Manteca["getOfframp"]>) => current().getOfframp(...parameters),
      getOwner: (...parameters: Parameters<Manteca["getOwner"]>) => current().getOwner(...parameters),
      getPayCountries: (...parameters: Parameters<Manteca["getPayCountries"]>) =>
        current().getPayCountries(...parameters),
      getPaymentLock: (...parameters: Parameters<Manteca["getPaymentLock"]>) => current().getPaymentLock(...parameters),
      getProvider: (...parameters: Parameters<Manteca["getProvider"]>) => current().getProvider(...parameters),
      getFullWithdraw: (...parameters: Parameters<Manteca["getFullWithdraw"]>) =>
        current().getFullWithdraw(...parameters),
      getOrder: (...parameters: Parameters<Manteca["getOrder"]>) => current().getOrder(...parameters),
      getRampSynthetic: (...parameters: Parameters<Manteca["getRampSynthetic"]>) =>
        current().getRampSynthetic(...parameters),
      getRefund: (...parameters: Parameters<Manteca["getRefund"]>) => current().getRefund(...parameters),
      getQuote: (...parameters: Parameters<Manteca["getQuote"]>) => current().getQuote(...parameters),
      getSettlement: (...parameters: Parameters<Manteca["getSettlement"]>) => current().getSettlement(...parameters),
      getSettlements: (...parameters: Parameters<Manteca["getSettlements"]>) => current().getSettlements(...parameters),
      getSynthetic: (...parameters: Parameters<Manteca["getSynthetic"]>) => current().getSynthetic(...parameters),
      getTopUp: (...parameters: Parameters<Manteca["getTopUp"]>) => current().getTopUp(...parameters),
      getTransfer: (...parameters: Parameters<Manteca["getTransfer"]>) => current().getTransfer(...parameters),
      getUser: (...parameters: Parameters<Manteca["getUser"]>) => current().getUser(...parameters),
      getVirtualAccount: (...parameters: Parameters<Manteca["getVirtualAccount"]>) =>
        current().getVirtualAccount(...parameters),
      initiateOnboarding: (...parameters: Parameters<Manteca["initiateOnboarding"]>) =>
        current().initiateOnboarding(...parameters),
      lockPayment: (...parameters: Parameters<Manteca["lockPayment"]>) => current().lockPayment(...parameters),
      offrampState: (...parameters: Parameters<Manteca["offrampState"]>) => current().offrampState(...parameters),
      onboarding: (...parameters: Parameters<Manteca["onboarding"]>) => current().onboarding(...parameters),
      rampOn: (...parameters: Parameters<Manteca["rampOn"]>) => current().rampOn(...parameters),
      refundPayment: (...parameters: Parameters<Manteca["refundPayment"]>) => current().refundPayment(...parameters),
      topUp: (...parameters: Parameters<Manteca["topUp"]>) => current().topUp(...parameters),
      uploadIdentityFile: (...parameters: Parameters<Manteca["uploadIdentityFile"]>) =>
        current().uploadIdentityFile(...parameters),
      withdrawBalance: (...parameters: Parameters<Manteca["withdrawBalance"]>) =>
        current().withdrawBalance(...parameters),
      withdrawOrder: (...parameters: Parameters<Manteca["withdrawOrder"]>) => current().withdrawOrder(...parameters),
    },
  };
});
const { manteca } = mock;

vi.mock("../../utils/ramps/manteca", async (importOriginal) => {
  const module = await importOriginal<typeof MantecaModule>();
  return {
    ...module,
    default: (...parameters: Parameters<typeof module.default>) => {
      mock.set(module.default(...parameters));
      return manteca;
    },
  };
});
