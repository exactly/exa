import { vi } from "vitest";

import type * as PandaModule from "../../utils/panda";
import type { VerifySignature } from "../../utils/verifySignature";

type Panda = ReturnType<typeof PandaModule.default>;

const mock = vi.hoisted(() => {
  let instance: Panda | undefined;
  function current() {
    if (!instance) throw new Error("panda not initialized");
    return instance;
  }
  return {
    set(value: Panda) {
      instance = value;
    },
    panda: {
      createCard: (...parameters: Parameters<Panda["createCard"]>) => current().createCard(...parameters),
      createCompanyApplication: (...parameters: Parameters<Panda["createCompanyApplication"]>) =>
        current().createCompanyApplication(...parameters),
      createCompanyUser: (...parameters: Parameters<Panda["createCompanyUser"]>) =>
        current().createCompanyUser(...parameters),
      createPaymentRoute: (...parameters: Parameters<Panda["createPaymentRoute"]>) =>
        current().createPaymentRoute(...parameters),
      createUser: (...parameters: Parameters<Panda["createUser"]>) => current().createUser(...parameters),
      deletePaymentAccount: (...parameters: Parameters<Panda["deletePaymentAccount"]>) =>
        current().deletePaymentAccount(...parameters),
      deletePaymentRoute: (...parameters: Parameters<Panda["deletePaymentRoute"]>) =>
        current().deletePaymentRoute(...parameters),
      getApplicationStatus: (...parameters: Parameters<Panda["getApplicationStatus"]>) =>
        current().getApplicationStatus(...parameters),
      getCard: (...parameters: Parameters<Panda["getCard"]>) => current().getCard(...parameters),
      getCards: (...parameters: Parameters<Panda["getCards"]>) => current().getCards(...parameters),
      getCompany: (...parameters: Parameters<Panda["getCompany"]>) => current().getCompany(...parameters),
      getCompanyApplication: (...parameters: Parameters<Panda["getCompanyApplication"]>) =>
        current().getCompanyApplication(...parameters),
      getCompanyUsers: (...parameters: Parameters<Panda["getCompanyUsers"]>) =>
        current().getCompanyUsers(...parameters),
      getContracts: (...parameters: Parameters<Panda["getContracts"]>) => current().getContracts(...parameters),
      getNonce: (...parameters: Parameters<Panda["getNonce"]>) => current().getNonce(...parameters),
      getPaymentAccounts: (...parameters: Parameters<Panda["getPaymentAccounts"]>) =>
        current().getPaymentAccounts(...parameters),
      getPaymentRoutes: (...parameters: Parameters<Panda["getPaymentRoutes"]>) =>
        current().getPaymentRoutes(...parameters),
      getPIN: (...parameters: Parameters<Panda["getPIN"]>) => current().getPIN(...parameters),
      getProcessorDetails: (...parameters: Parameters<Panda["getProcessorDetails"]>) =>
        current().getProcessorDetails(...parameters),
      getSecrets: (...parameters: Parameters<Panda["getSecrets"]>) => current().getSecrets(...parameters),
      getTransfers: (...parameters: Parameters<Panda["getTransfers"]>) => current().getTransfers(...parameters),
      getUser: (...parameters: Parameters<Panda["getUser"]>) => current().getUser(...parameters),
      getWebhook: (...parameters: Parameters<Panda["getWebhook"]>) => current().getWebhook(...parameters),
      getWithdrawal: (...parameters: Parameters<Panda["getWithdrawal"]>) => current().getWithdrawal(...parameters),
      applicant: (...parameters: Parameters<Panda["applicant"]>) => current().applicant(...parameters),
      issuing: (...parameters: Parameters<Panda["issuing"]>) => current().issuing(...parameters),
      program: (tenant: Parameters<Panda["program"]>[0]) =>
        tenant === current().tenants()[0] ? mock.panda : current().program(tenant),
      setPIN: (...parameters: Parameters<Panda["setPIN"]>) => current().setPIN(...parameters),
      submitApplication: (...parameters: Parameters<Panda["submitApplication"]>) =>
        current().submitApplication(...parameters),
      tenants: () => current().tenants(),
      updateApplication: (...parameters: Parameters<Panda["updateApplication"]>) =>
        current().updateApplication(...parameters),
      updateCard: (...parameters: Parameters<Panda["updateCard"]>) => current().updateCard(...parameters),
      updateCompanyUser: (...parameters: Parameters<Panda["updateCompanyUser"]>) =>
        current().updateCompanyUser(...parameters),
      updateUser: (...parameters: Parameters<Panda["updateUser"]>) => current().updateUser(...parameters),
      verify: (...parameters: Parameters<Panda["verify"]>) => current().verify(...parameters),
      verifyPandaSignature: (...parameters: Parameters<Panda["verifyPandaSignature"]>) =>
        current().verifyPandaSignature(...parameters),
    },
  };
});
const { panda } = mock;

vi.mock("../../utils/panda", async (importOriginal) => {
  const module = await importOriginal<typeof PandaModule>();
  return {
    ...module,
    signIssuerOp: vi.fn(module.signIssuerOp),
    default: (...parameters: Parameters<typeof module.default>) => {
      mock.set(module.default(...parameters));
      return panda;
    },
  };
});

vi.mock("../../utils/verifySignature", () => ({
  default: ({ signature, signingKey }: VerifySignature) => signature !== "bad" && signingKey === "panda",
}));
