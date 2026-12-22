import { arbitrum, bsc, mainnet, optimism } from "@account-kit/infra";
import { zora } from "viem/chains"; // cspell:ignore zora
import { vi } from "vitest";

import chain from "@exactly/common/generated/chain";

import appOrigin from "../../utils/appOrigin";

import type * as alchemy from "../../utils/alchemy";

const {
  activityChain,
  addWebhookAddresses,
  createAlchemy,
  createWebhook,
  deleteWebhook,
  getWebhookAddresses,
  getWebhooks,
  setWebhookActive,
  validated,
} = vi.hoisted(() => ({
  activityChain: vi.fn<typeof alchemy.activityChain>(),
  addWebhookAddresses: vi.fn<ReturnType<typeof alchemy.default>["addWebhookAddresses"]>().mockResolvedValue(),
  createAlchemy: vi.fn<(key: string) => void>(),
  createWebhook: vi.fn<ReturnType<typeof alchemy.default>["createWebhook"]>(),
  deleteWebhook: vi.fn<ReturnType<typeof alchemy.default>["deleteWebhook"]>().mockResolvedValue(),
  getWebhookAddresses: vi.fn<ReturnType<typeof alchemy.default>["getWebhookAddresses"]>().mockResolvedValue({
    data: [],
    pagination: { cursors: {}, total_count: 0 },
  }),
  getWebhooks: vi.fn<ReturnType<typeof alchemy.default>["getWebhooks"]>().mockResolvedValue([]),
  setWebhookActive: vi.fn<ReturnType<typeof alchemy.default>["setWebhookActive"]>().mockResolvedValue(),
  validated: vi.fn<(signingKeys: Set<string>) => void>(),
}));

vi.mock(import("../../utils/alchemy"), async (importOriginal) => {
  const original = await importOriginal();
  getWebhooks.mockResolvedValue([
    ...["ANVIL", "ANVIL2", "BNB_MAINNET", "ETH_MAINNET", "OPT_MAINNET"].map((network) => ({
      id: network === "ANVIL" ? "activity" : network,
      is_active: true,
      name: original.activityName,
      network,
      signing_key: "activity",
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://exa.test/hooks/activity",
    })),
    {
      id: "block",
      is_active: true,
      name: original.blockName,
      network: chain.alchemyNetwork,
      signing_key: "block",
      webhook_type: "GRAPHQL",
      webhook_url: `${appOrigin}/hooks/block`,
    },
  ]);
  createWebhook.mockImplementation(({ name, network, webhook_type, webhook_url }) =>
    Promise.resolve({
      id: "mock-webhook-id",
      is_active: true,
      name,
      network: network ?? chain.alchemyNetwork,
      signing_key: "mock-signing-key",
      webhook_type,
      webhook_url,
    }),
  );
  const extra = new Map(
    Object.entries({
      ARB_MAINNET: arbitrum,
      BNB_MAINNET: bsc,
      ETH_MAINNET: mainnet,
      OPT_MAINNET: optimism,
      ZORA_MAINNET: zora,
    }).map(([name, current]) => [
      name,
      { ...current, alchemyNetwork: name } as ReturnType<typeof original.activityChain>,
    ]),
  );
  activityChain.mockImplementation((network) => extra.get(network) ?? original.activityChain(network));
  return {
    ...original,
    activityChain,
    default: (key: string) => {
      createAlchemy(key);
      return {
        ...original.default(key),
        addWebhookAddresses,
        createWebhook,
        deleteWebhook,
        getWebhookAddresses,
        getWebhooks,
        setWebhookActive,
      };
    },
    headerValidator: (
      signingKeys: Parameters<typeof original.headerValidator>[0],
    ): ReturnType<typeof original.headerValidator> =>
      vi.fn<ReturnType<typeof original.headerValidator>>(async (c, next) => {
        validated(typeof signingKeys === "function" ? signingKeys(c) : signingKeys);
        return next();
      }),
  };
});

export {
  activityChain,
  addWebhookAddresses,
  createAlchemy,
  createWebhook,
  deleteWebhook,
  getWebhookAddresses,
  getWebhooks,
  setWebhookActive,
  validated,
};
