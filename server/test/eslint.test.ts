import { RuleTester } from "eslint";
import { describe, it } from "vitest";

import base from "@exactly/common/eslint/base.mjs";
import rules from "@exactly/common/eslint/rules.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
  languageOptions: {
    parser: base.find(({ languageOptions }) => languageOptions?.parser)?.languageOptions?.parser,
    parserOptions: { projectService: { allowDefaultProject: ["*.ts"] }, tsconfigRootDir: import.meta.dirname },
  },
});

const chain = `import { createPublicClient, http } from "viem";
import { vi } from "vitest";
const publicClient = createPublicClient({ transport: http() });
`;

tester.run("real-chain-state", rules["real-chain-state"], {
  valid: [
    `${chain}vi.spyOn(publicClient, "getBalance").mockRejectedValueOnce(new Error("boom"));`,
    `${chain}vi.spyOn(publicClient, "getBalance").mockImplementationOnce(() => { throw new Error("boom"); });`,
    `${chain}vi.spyOn(publicClient, "getBalance").mockImplementation(() => Promise.reject(new Error("boom")));`,
    `${chain}const balance = vi.spyOn(publicClient, "getBalance"); balance.mockClear();`,
    `${chain}const other = { request: () => 1, transport: {} }; vi.spyOn(other, "request").mockReturnValue(2);`,
  ],
  invalid: [
    {
      code: `${chain}vi.spyOn(publicClient, "getBalance").mockResolvedValueOnce(1n);`,
      errors: [{ messageId: "fake" }],
    },
    {
      code: `${chain}vi.spyOn(publicClient, "getBalance").mockImplementation(() => Promise.resolve(1n));`,
      errors: [{ messageId: "fake" }],
    },
    {
      code: `${chain}vi.spyOn(publicClient, "getBalance").mockImplementationOnce(async () => 1n);`,
      errors: [{ messageId: "fake" }],
    },
    {
      code: `${chain}const balance = vi.spyOn(publicClient, "getBalance"); balance.mockResolvedValue(1n);`,
      errors: [{ messageId: "fake" }],
    },
    {
      code: `${chain}let balance = vi.spyOn(publicClient, "getBlockNumber");
balance = vi.spyOn(publicClient, "getBalance");
balance.mockReturnValueOnce(Promise.resolve(1n));`,
      errors: [{ messageId: "fake" }],
    },
    { code: `${chain}vi.mocked(publicClient.getBalance).mockResolvedValue(1n);`, errors: [{ messageId: "fake" }] },
    {
      code: `${chain}const client = publicClient; vi.spyOn(client, "getBalance").mockResolvedValue(1n);`,
      errors: [{ messageId: "fake" }],
    },
    {
      code: `${chain}const clients = { default: publicClient }; vi.spyOn(clients.default, "getBalance").mockResolvedValue(1n);`,
      errors: [{ messageId: "fake" }],
    },
  ],
});

const queue = `import { Queue } from "bullmq";
import { vi } from "vitest";
`;

tester.run("no-queue-mock", rules["no-queue-mock"], {
  valid: [
    `${queue}const add = vi.spyOn(Queue.prototype, "add"); add.mockClear(); add.mockReset(); add.mockRestore();`,
    `${queue}import { Job } from "bullmq";
vi.spyOn(Job.prototype, "moveToFailed").mockRejectedValueOnce(new Error("lost"));`,
    `${queue}const cart = { add: (item: string) => item.length, remove: (item: string) => item.length };
vi.spyOn(cart, "add").mockReturnValue(0);
vi.spyOn(cart, "remove").mockReturnValueOnce(0);`,
    `${queue}const buffer = { drain: () => [], obliterate: () => undefined }; buffer.drain(); buffer.obliterate();`,
  ],
  invalid: [
    {
      code: `${queue}vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(new Error("boom"));`,
      errors: [{ messageId: "mock" }],
    },
    {
      code: `${queue}const add = vi.spyOn(Queue.prototype, "addBulk"); add.mockResolvedValue([]);`,
      errors: [{ messageId: "mock" }],
    },
    {
      code: `${queue}const instance = new Queue("pay");
const pay = { getJob: (id: string) => instance.getJob(id) };
vi.spyOn(pay, "getJob").mockRejectedValueOnce(new Error("boom"));`,
      errors: [{ messageId: "mock" }],
    },
    {
      code: `${queue}await new Queue("pay").obliterate(); await new Queue("pay").drain();`,
      errors: [{ messageId: "drain" }, { messageId: "drain" }],
    },
  ],
});
