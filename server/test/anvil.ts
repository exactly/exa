import { $ } from "execa";
import { spawn } from "node:child_process";
import { access, glob, readdir, readFile, rm } from "node:fs/promises";
import { Agent, createServer, request } from "node:http";
import { env, stderr, stdout } from "node:process";
import { text } from "node:stream/consumers";
import { Instance } from "prool";
import { array, is, literal, nullable, number, object, optional, parse, string, tuple, union, unknown } from "valibot";
import {
  concat,
  createTestClient,
  encodeAbiParameters,
  erc20Abi,
  http,
  keccak256,
  numberToHex,
  padHex,
  parseAbi,
  publicActions,
  toBytes,
  toHex,
  walletActions,
  zeroAddress,
  type Hex,
} from "viem";
import {
  entryPoint06Address,
  formatUserOperation,
  getUserOperationHash,
  type RpcUserOperation,
} from "viem/account-abstraction";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, foundry, moonbeamDev, optimism } from "viem/chains";

import { Address, Hash } from "@exactly/common/validation";
import deploy from "@exactly/plugin/deploy.json";

import anvilClient from "./anvilClient";

async function start(dump = false) {
  await Promise.all([
    $`anvil --version`.then(({ stdout: output }) => {
      const minimum = "1.10.1";
      if ((/\d+\.\d+\.\d+/.exec(output)?.[0] ?? "0").localeCompare(minimum, undefined, { numeric: true }) < 0) {
        throw new Error(`anvil must be v${minimum} or above`);
      }
    }),
    !env.NX_TASK_TARGET_PROJECT &&
      $({ cwd: "..", env: { CHAIN_ID: String(foundry.id) }, preferLocal: true })`nx prepare server`,
  ]);
  const state =
    !dump &&
    env.NODE_ENV !== "e2e" &&
    (await Promise.all(chains.map((_, index) => access(snapshot(index)))).then(
      () => true,
      () => false,
    ));
  const instances = chains.map(({ id, rpcUrls }, index) =>
    Instance.anvil({
      codeSizeLimit: 69_000,
      blockBaseFeePerGas: 1n,
      chainId: id,
      ...(state && { loadState: snapshot(index), maxPersistedStates: 1_000_000 }),
      ...(dump && { dumpState: snapshot(index), preserveHistoricalStates: true }),
      port: Number(new URL(rpcUrls.default.http[0]).port) + (dump ? 0 : 1),
    }),
  );
  await Promise.all(instances.map((instance) => instance.start()));
  const rpcs = dump ? [] : await Promise.all(chains.map((chain) => alchemy(chain)));
  const docker = env.NODE_ENV === "e2e" && !env.CI && (await $`docker info`.then(() => true).catch(() => false));
  if (docker) {
    await $({ cwd: "test" })`docker compose down`;
    await $({ cwd: "test" })`docker compose up -d --wait`;
    spawn(
      "node",
      [
        "-e",
        'process.stdin.resume();process.stdin.on("end",()=>require("child_process").execSync("docker compose down",{cwd:"test"}))',
      ],
      { detached: true, stdio: ["pipe", "ignore", "ignore"] },
    ).unref();
  }

  const keeper = privateKeyToAccount(padHex("0x69"));
  await anvilClient.setBalance({ address: keeper.address, value: 10n ** 24n });
  if (env.NODE_ENV === "e2e") {
    for (const instance of instances) {
      instance.on("stderr", (message) => stderr.write(message));
      instance.on("stdout", (message) => stdout.write(message));
    }
  }

  const deployer = await anvilClient
    .getAddresses()
    .then(([address]) => address ?? zeroAddress)
    .catch(() => zeroAddress);
  const shell = {
    cwd: "node_modules/@exactly/plugin",
    env: {
      FOUNDRY_PROFILE: "tooling",
      ETHERSCAN_KEY: "",
      ISSUER_ADDRESS: privateKeyToAddress(padHex("0x420")),
      PAYISSUER_ADDRESS: privateKeyToAddress(padHex("0x421")), // cspell:ignore payissuer
      KEEPER_ADDRESS: keeper.address,
      DEPLOYER_ADDRESS: deployer,
      ADMIN_ADDRESS: deployer,
    } as Record<string, string>,
  };

  function forge(...args: string[]) {
    return Promise.all(
      chains.map(
        ({ rpcUrls }) =>
          $(shell)`forge script ${args}
              --unlocked --sender ${deployer} --rpc-url ${rpcUrls.default.http[0]} --broadcast --skip-simulation --offline`,
      ),
    );
  }

  const bob = privateKeyToAddress(padHex("0xb0b"));
  if (state) {
    await Promise.all(
      chains.map(async (chain) => {
        const client = createTestClient({ chain, mode: "anvil", transport: http() }).extend(publicActions);
        const [{ timestamp }, now] = [await client.getBlock(), BigInt(Math.floor(Date.now() / 1000))];
        if (now > timestamp) await client.setNextBlockTimestamp({ timestamp: now });
        await client.mine({ blocks: 1 });
      }),
    );
  } else {
    for await (const run of glob(
      [anvil.id, moonbeamDev.id].map((id) => `{broadcast,cache/tooling}/*/${id}`),
      { cwd: shell.cwd },
    )) {
      await rm(`${shell.cwd}/${run}`, { recursive: true });
    }
    await $(shell)`forge compiler resolve`;
    await forge("test/mocks/Protocol.s.sol", "--disable-code-size-limit");
  }

  const protocol = parse(
    Protocol,
    JSON.parse(await readFile("node_modules/@exactly/plugin/broadcast/Protocol.s.sol/31337/run-latest.json", "utf8")),
  ).transactions;
  const auditor = protocol[1].contractAddress;
  const exa = protocol[2].contractAddress;
  const marketEXA = protocol[4].contractAddress;
  const usdc = protocol[9].contractAddress;
  const marketUSDC = protocol[11].contractAddress;
  const weth = protocol[16].contractAddress;
  const marketWETH = protocol[18].contractAddress;
  const balancer = protocol[23].contractAddress;
  const debtManager = protocol[24].contractAddress;
  const previewer = protocol[28].contractAddress;
  const integrationPreviewer = protocol[29].contractAddress;
  const ratePreviewer = protocol[30].contractAddress;
  const installmentsRouter = protocol[31].contractAddress;

  // cspell:ignoreRegExp [\b_][A-Z]+_ADDRESS\b
  shell.env.PROTOCOL_AUDITOR_ADDRESS = auditor;
  shell.env.PROTOCOL_EXA_ADDRESS = exa;
  shell.env.PROTOCOL_MARKETEXA_ADDRESS = marketEXA;
  shell.env.PROTOCOL_USDC_ADDRESS = usdc;
  shell.env.PROTOCOL_MARKETUSDC_ADDRESS = marketUSDC;
  shell.env.PROTOCOL_WETH_ADDRESS = weth;
  shell.env.PROTOCOL_MARKETWETH_ADDRESS = marketWETH;
  shell.env.PROTOCOL_BALANCER2VAULT_ADDRESS = balancer;
  shell.env.PROTOCOL_DEBTMANAGER_ADDRESS = debtManager;
  shell.env.PROTOCOL_PREVIEWER_ADDRESS = previewer;
  shell.env.PROTOCOL_INTEGRATIONPREVIEWER_ADDRESS = integrationPreviewer;
  shell.env.PROTOCOL_RATEPREVIEWER_ADDRESS = ratePreviewer;
  shell.env.PROTOCOL_INSTALLMENTSROUTER_ADDRESS = installmentsRouter;
  shell.env.PROTOCOL_ESEXA_ADDRESS = padHex("0x666", { size: 20 });
  shell.env.PROTOCOL_REWARDSCONTROLLER_ADDRESS = padHex("0x666", { size: 20 });

  if (!state) {
    await forge("test/mocks/Mocks.s.sol");

    await forge("test/mocks/Account.s.sol");
  }
  const [plugin, , paymaster] = parse(
    object({
      transactions: tuple([
        object({ contractName: literal("WebauthnOwnerPlugin"), contractAddress: Address }),
        object({ contractName: literal("UpgradeableModularAccount") }),
        object({ contractName: literal("VerifyingPaymaster"), contractAddress: Address }),
      ]),
    }),
    JSON.parse(await readFile("node_modules/@exactly/plugin/broadcast/Account.s.sol/31337/run-latest.json", "utf8")),
  ).transactions;
  shell.env.BROADCAST_WEBAUTHNOWNERPLUGIN_ADDRESS = plugin.contractAddress;
  const started = Promise.all(rpcs.map((rpc) => rpc.start(paymaster.contractAddress)));
  if (!state) {
    await forge("test/mocks/ExaBusinessTenant.s.sol");
    await forge("script/IssuerChecker.s.sol");
    await forge("script/ProposalManager.s.sol");
    await forge("script/Refunder.s.sol");
    await forge("script/ExaPreviewer.s.sol");
    await forge("script/ExaPlugin.s.sol");
    await forge("script/ExaAccountFactory.s.sol");
    await forge("script/Depositor.s.sol");
    await forge("test/mocks/Legacy.s.sol");
    await forge("script/PayRefunder.s.sol");

    await Promise.all([
      anvilClient.impersonateAccount({ address: bob }),
      anvilClient.impersonateAccount({ address: keeper.address }),
    ]);
    await $(shell)`forge script test/mocks/Bob.s.sol
        --unlocked --rpc-url ${foundry.rpcUrls.default.http[0]} --broadcast --skip-simulation --offline`;
    await Promise.all([
      anvilClient.stopImpersonatingAccount({ address: bob }),
      anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[foundry.id] }),
    ]);
    await $(shell)`forge script test/mocks/BobExecute.s.sol --tc BobExecuteScript
        --unlocked --rpc-url ${foundry.rpcUrls.default.http[0]} --broadcast --skip-simulation --offline`;
    await anvilClient.stopImpersonatingAccount({ address: keeper.address });
  }
  if (dump) {
    await Promise.all(instances.map((instance) => instance.stop()));
    return () => Promise.resolve();
  }

  const [exaBusinessTenant, refunder, exaPlugin, legacyPlugins, releases] = await Promise.all([
    readFile("node_modules/@exactly/plugin/broadcast/ExaBusinessTenant.s.sol/31337/run-latest.json", "utf8"),
    readFile("node_modules/@exactly/plugin/broadcast/Refunder.s.sol/31337/run-latest.json", "utf8"),
    readFile("node_modules/@exactly/plugin/broadcast/ExaPlugin.s.sol/31337/run-latest.json", "utf8"),
    readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
    readFile("node_modules/@exactly/plugin/broadcast/Bob.s.sol/31337/run-latest.json", "utf8"),
  ]).then(
    ([exaBusinessTenant_, refunder_, exaPlugin_, legacy_, bob_]) =>
      [
        parse(object({ returns: object({ manager: object({ value: Address }) }) }), JSON.parse(exaBusinessTenant_))
          .returns.manager.value,
        parse(object({ transactions: tuple([object({ contractAddress: Address })]) }), JSON.parse(refunder_))
          .transactions[0].contractAddress,
        parse(object({ transactions: tuple([object({ contractAddress: Address })]) }), JSON.parse(exaPlugin_))
          .transactions[0].contractAddress,
        Object.values(
          parse(
            object({
              returns: object({
                plugin: object({ value: Address }),
                v0Plugin: object({ value: Address }),
                rotationPlugin: object({ value: Address }),
              }),
            }),
            JSON.parse(legacy_),
          ).returns,
        ).map(({ value }) => value),
        Object.values(
          parse(
            object({ returns: object({ release: object({ value: Address }), isolated: object({ value: Address }) }) }),
            JSON.parse(bob_),
          ).returns,
        ).map(({ value }) => value),
      ] as const,
  );

  const files = await readdir(__dirname, { recursive: true }); // eslint-disable-line unicorn/prefer-module
  const swapper = parse(Address, deploy.accounts.swapper.default);
  const signers = [
    ...files
      .filter((file) => file.endsWith(".test.ts") || file.endsWith("e2e.ts"))
      .map((file) => privateKeyToAddress(keccak256(toBytes(file)))),
    ...(env.MOCKFI_PRIVATE_KEY ? [privateKeyToAddress(parse(Hash, env.MOCKFI_PRIVATE_KEY))] : []),
  ];
  const verified = Promise.all(
    chains.slice(1).map(async (chain) => {
      const client = createTestClient({ chain, mode: "anvil", transport: http() })
        .extend(publicActions)
        .extend(walletActions);
      await $(shell)`forge script test/mocks/Protocol.s.sol
          --sig anvil2() --disable-code-size-limit
          --unlocked --sender ${deployer} --rpc-url ${chain.rpcUrls.default.http[0]} --broadcast --skip-simulation --offline`;
      const firewall = await client.readContract({
        address: auditor,
        functionName: "firewall",
        abi: parseAbi(["function firewall() view returns (address)"]),
      });
      for (const address of signers) {
        await client.setBalance({ address, value: 10n ** 24n });
        for (const [contract, role] of [
          [exaPlugin, "KEEPER_ROLE"],
          [firewall, "ALLOWER_ROLE"],
        ] as const) {
          await client.waitForTransactionReceipt({
            hash: await client.writeContract({
              address: contract,
              functionName: "grantRole",
              args: [keccak256(toHex(role)), address],
              abi: parseAbi(["function grantRole(bytes32 role, address account)"]),
              account: null,
            }),
          });
        }
        await client.waitForTransactionReceipt({
          hash: await client.writeContract({
            address: swapper,
            functionName: "setRelayer",
            args: [address, true],
            abi: parseAbi(["function setRelayer(address relayer, bool allowed)"]),
            account: null,
          }),
        });
      }
      for (const collector of ["0x5e7", "0x5e8"] as const) {
        await client.waitForTransactionReceipt({
          hash: await client.writeContract({
            address: await client.readContract({
              address: exaPlugin,
              functionName: "proposalManager",
              abi: parseAbi(["function proposalManager() view returns (address)"]),
            }),
            functionName: "grantRole",
            args: [keccak256(toHex("COLLECTOR_ROLE")), padHex(collector, { size: 20 })],
            abi: parseAbi(["function grantRole(bytes32 role, address account)"]),
            account: null,
          }),
        });
      }
      if (
        !(await client.readContract({
          address: parse(
            object({ returns: object({ frozen: object({ value: Address }) }) }),
            JSON.parse(
              // eslint-disable-next-line security/detect-non-literal-fs-filename -- controlled path from broadcast directory
              await readFile(
                `node_modules/@exactly/plugin/broadcast/Protocol.s.sol/${chain.id}/anvil2-latest.json`,
                "utf8",
              ),
            ),
          ).returns.frozen.value,
          functionName: "isFrozen",
          abi: parseAbi(["function isFrozen() view returns (bool)"]),
        }))
      ) {
        throw new Error("market not frozen");
      }
      await Promise.all([
        client.impersonateAccount({ address: bob }),
        client.setBalance({ address: bob, value: 10n ** 18n }),
      ]);
      await $(shell)`forge script test/mocks/Bob.s.sol --sig anvil2()
          --unlocked --rpc-url ${chain.rpcUrls.default.http[0]} --broadcast --skip-simulation --offline`;
      await client.stopImpersonatingAccount({ address: bob });
    }),
  );

  for (const address of signers) {
    await anvilClient.setBalance({ address, value: 10n ** 24n });
    for (const contract of [exaPlugin, ...legacyPlugins, ...releases, refunder]) {
      await anvilClient.waitForTransactionReceipt({
        hash: await anvilClient.writeContract({
          address: contract,
          functionName: "grantRole",
          args: [keccak256(toHex("KEEPER_ROLE")), address],
          abi: [
            {
              type: "function",
              name: "grantRole",
              stateMutability: "nonpayable",
              inputs: [{ type: "bytes32" }, { type: "address" }],
              outputs: [],
            },
          ],
          account: null,
        }),
      });
    }
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: swapper,
        functionName: "setRelayer",
        args: [address, true],
        abi: parseAbi(["function setRelayer(address relayer, bool allowed)"]),
        account: null,
      }),
    });
  }

  await verified;
  const height = await anvilClient.getBlockNumber();
  await Promise.all(
    chains.slice(1).map(async (chain) => {
      const client = createTestClient({ chain, mode: "anvil", transport: http() }).extend(publicActions);
      const behind = height - (await client.getBlockNumber());
      if (behind > 0n) await client.mine({ blocks: Number(behind) });
    }),
  );
  await started;

  if (docker) {
    const entries = await readdir("node_modules/@exactly/plugin/broadcast", { withFileTypes: true });
    const broadcasts = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) =>
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- controlled path from broadcast directory
          readFile(`node_modules/@exactly/plugin/broadcast/${entry.name}/31337/run-latest.json`, "utf8").catch(
            () => null,
          ),
        ),
    );
    const verify = (address: string, name: string, args?: Hex) =>
      $(shell)`forge verify-contract ${address} ${name} ${args ? [`--constructor-args=${args}`] : []}
          -c 31337 --verifier=sourcify --verifier-url=http://localhost:5555`;
    await Promise.all([
      ...broadcasts
        .filter((content): content is string => content !== null)
        .flatMap((content) =>
          (
            JSON.parse(content) as {
              transactions: {
                contractAddress?: string;
                contractName?: string;
                function?: string;
                transactionType: string;
              }[];
            }
          ).transactions
            .flatMap((tx, index, txs) => [
              ...(tx.transactionType === "CREATE" && tx.contractName && tx.contractAddress
                ? [{ contractAddress: tx.contractAddress, contractName: tx.contractName }]
                : []),
              ...((next) =>
                tx.transactionType === "CALL" &&
                (tx.function === "deploy(bytes32,bytes)" || tx.function === "deployCreate3(bytes32,bytes)") &&
                next?.contractName &&
                next.contractAddress
                  ? [{ contractAddress: next.contractAddress, contractName: next.contractName }]
                  : [])(txs[index + 1]),
            ])
            .map(({ contractAddress, contractName }) => ({
              contractAddress,
              contractName:
                {
                  ERC1967Proxy: "node_modules/@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
                  MockERC20: "node_modules/solmate/src/test/utils/mocks/MockERC20.sol:MockERC20",
                  MockWETH: "node_modules/@exactly/protocol/contracts/mocks/MockWETH.sol:MockWETH",
                }[contractName] ?? contractName,
            })),
        )
        .map(({ contractAddress, contractName }) => verify(contractAddress, contractName)),
      verify("0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789", "EntryPoint"),
      verify(exaBusinessTenant, "AccessManager", encodeAbiParameters([{ type: "address" }], [deployer])),
      verify(
        "0x0046000000000151008789797b54fdb500E2a61e",
        "UpgradeableModularAccount",
        encodeAbiParameters([{ type: "address" }], ["0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789"]),
      ),
    ]);
  }

  return async function teardown() {
    if (docker) await $({ cwd: "test" })`docker compose down`;
    await Promise.all(rpcs.map((rpc) => rpc.stop()));
    await Promise.all(instances.map((instance) => instance.stop()));
  };
}

export const chains = [anvil, { ...moonbeamDev, name: "Anvil2" }].map((chain) => ({
  ...chain,
  blockTime: optimism.blockTime,
}));

const Protocol = object({
  transactions: tuple([
    object({ transactionType: literal("CREATE"), contractName: literal("Auditor") }),
    object({ transactionType: literal("CREATE"), contractName: literal("ERC1967Proxy"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockERC20"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("Market") }),
    object({ transactionType: literal("CREATE"), contractName: literal("ERC1967Proxy"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("InterestRateModel") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockPriceFeed") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockERC20"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("Market") }),
    object({ transactionType: literal("CREATE"), contractName: literal("ERC1967Proxy"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("InterestRateModel") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockPriceFeed") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockWETH"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("Market") }),
    object({ transactionType: literal("CREATE"), contractName: literal("ERC1967Proxy"), contractAddress: Address }),
    object({ transactionType: literal("CREATE"), contractName: literal("InterestRateModel") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("MockPriceFeed") }),
    object({ transactionType: literal("CALL") }),
    object({
      transactionType: literal("CREATE"),
      contractName: literal("MockBalancerVault"),
      contractAddress: Address,
    }),
    object({ transactionType: literal("CREATE"), contractName: literal("DebtManager"), contractAddress: Address }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CALL") }),
    object({ transactionType: literal("CREATE"), contractName: literal("Previewer"), contractAddress: Address }),
    object({
      transactionType: literal("CREATE"),
      contractName: literal("IntegrationPreviewer"),
      contractAddress: Address,
    }),
    object({ transactionType: literal("CREATE"), contractName: literal("RatePreviewer"), contractAddress: Address }),
    object({
      transactionType: literal("CREATE"),
      contractName: literal("InstallmentsRouter"),
      contractAddress: Address,
    }),
  ]),
});

async function alchemy(chain: (typeof chains)[number]) {
  const port = Number(new URL(chain.rpcUrls.default.http[0]).port);
  const bundler = Instance.alto({
    entrypoints: [entryPoint06Address],
    executorPrivateKeys: [padHex("0x4337")],
    utilityPrivateKey: padHex("0x4337"),
    rpcUrl: `http://localhost:${port + 1}`,
    safeMode: true,
    maxBlockRange: 10_000,
    port: port + 2,
  });
  const agent = new Agent({ keepAlive: true });
  const client = createTestClient({ chain, mode: "anvil", transport: http(`http://localhost:${port + 1}`) }).extend(
    publicActions,
  );
  const signer = privateKeyToAccount(padHex("0x4337"));
  let paymaster: Hex;
  const server = createServer({ keepAliveTimeout: 0 }, (incoming, outgoing) => {
    outgoing.setHeader("access-control-allow-origin", "*");
    if (incoming.method === "OPTIONS") {
      outgoing
        .writeHead(204, {
          "access-control-allow-headers": incoming.headers["access-control-request-headers"] ?? "*",
          "access-control-max-age": "7200",
        })
        .end();
      return;
    }
    text(incoming)
      .then(async (body) => {
        const message = JSON.parse(body) as unknown;
        if (incoming.url !== "/") {
          const entries = Array.isArray(message) ? (message as unknown[]) : [message];
          const blocked = entries.map((entry) => unlisted(chain, entry));
          if (blocked.some(Boolean)) {
            const responses = await Promise.all(
              entries.map(async (entry, index) => {
                const address = blocked[index];
                if (!address) {
                  const response = await fetch(`http://localhost:${port}`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(entry),
                  });
                  return response.json();
                }
                return {
                  jsonrpc: "2.0",
                  id: (entry as { id?: unknown }).id,
                  error: { code: -32_600, message: `Address ${address} is not whitelisted` },
                };
              }),
            );
            outgoing
              .writeHead(Array.isArray(message) ? 200 : 403, { "content-type": "application/json" })
              .end(JSON.stringify(Array.isArray(message) ? responses : responses[0]));
            return;
          }
        }
        if (
          is(array(object({ id: optional(number()), method: optional(string()) })), message) &&
          message.some(
            ({ method }) => method !== undefined && /^(?:alchemy_|pm_|rundler_)|UserOperation|EntryPoints/.test(method),
          )
        ) {
          const results = await Promise.all(
            message.map((call) =>
              fetch(`http://localhost:${port}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(call),
              }).then(async (response) => {
                const result = await response.text();
                try {
                  return JSON.parse(result) as unknown;
                } catch {
                  return {
                    jsonrpc: "2.0",
                    id: call.id,
                    error: { code: -32_603, message: `${response.status} ${result}` },
                  };
                }
              }),
            ),
          );
          outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(results));
          return;
        }
        const { id, method, params } = message as {
          id?: number;
          method?: string;
          params?: [unknown];
        };
        if (method === "alchemy_getTokenBalances" && chain.id !== anvil.id) {
          outgoing
            .writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32_600, message: "unsupported method" } }));
          return;
        }
        if (method === "alchemy_getTokenBalances" && params) {
          const owner = parse(Address, params[0]);
          const tokens = await client.getContractEvents({
            abi: erc20Abi,
            eventName: "Transfer",
            args: { to: owner },
            fromBlock: 0n,
          });
          outgoing.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                address: owner,
                tokenBalances: await Promise.all(
                  [...new Set(tokens.map(({ address }) => address))].map(async (contractAddress) => ({
                    contractAddress,
                    tokenBalance: numberToHex(
                      await client.readContract({
                        address: contractAddress,
                        abi: erc20Abi,
                        functionName: "balanceOf",
                        args: [owner],
                      }),
                      { size: 32 },
                    ),
                  })),
                ),
              },
            }),
          );
          return;
        }
        if (method?.startsWith("pm_") && params) {
          outgoing.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                paymasterAndData: concat([
                  paymaster,
                  await signer.signMessage({
                    message: {
                      raw: getUserOperationHash({
                        chainId: chain.id,
                        entryPointAddress: entryPoint06Address,
                        entryPointVersion: "0.6",
                        userOperation: {
                          ...formatUserOperation(params[0] as RpcUserOperation<"0.6">),
                          paymasterAndData: paymaster,
                        },
                      }),
                    },
                  }),
                ]),
              },
            }),
          );
          return;
        }
        request(
          {
            port: /UserOperation|EntryPoints/.test(method ?? "") ? bundler.port : port + 1,
            method: "POST",
            headers: { "content-type": "application/json" },
            agent,
          },
          (upstream) =>
            upstream.pipe(outgoing.writeHead(upstream.statusCode ?? 502, { "content-type": "application/json" })),
        )
          .on("error", (error) => outgoing.writeHead(502).end(error.message))
          .end(
            method === "rundler_maxPriorityFeePerGas" // cspell:ignore rundler
              ? JSON.stringify({ jsonrpc: "2.0", id, method: "eth_maxPriorityFeePerGas", params: [] })
              : body,
          );
      })
      .catch((error: unknown) => {
        if (!outgoing.headersSent) outgoing.writeHead(500);
        outgoing.end(String(error));
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(port, env.NODE_ENV === "e2e" ? undefined : "127.0.0.1", resolve);
  });
  return {
    async start(address: Hex) {
      paymaster = address;
      await client.setBalance({ address: signer.address, value: 10n ** 24n });
      await bundler.start();
    },
    async stop() {
      server.close();
      await bundler.stop();
    },
  };
}

function unlisted(chain: (typeof chains)[number], entry: unknown) {
  if (!is(object({ method: string(), params: optional(array(unknown())) }), entry)) return;
  const multicall3 = (chain.contracts?.multicall3?.address ?? defaultMulticall3).toLowerCase();
  const [first] = entry.params ?? [];
  switch (entry.method) {
    case "eth_call": {
      const to = is(object({ to: optional(nullable(string())) }), first) ? first.to?.toLowerCase() : undefined;
      return to && to !== multicall3 ? to : undefined;
    }
    case "eth_getCode":
    case "eth_getStorageAt": {
      const address = is(string(), first) ? first.toLowerCase() : undefined;
      return address && address !== multicall3 ? address : undefined;
    }
    case "eth_getLogs": {
      const filter = is(object({ address: optional(nullable(union([string(), array(string())]))) }), first)
        ? first.address
        : undefined;
      const addresses = (typeof filter === "string" ? [filter] : (filter ?? [])).map((address) =>
        address.toLowerCase(),
      );
      return addresses.length > 0 && !addresses.includes(multicall3) ? addresses[0] : undefined;
    }
  }
}

const defaultMulticall3 = "0xca11bde05977b3631167028862be2a173976ca11";

function snapshot(index: number) {
  return `generated/anvil${index === 0 ? "" : index + 1}.json`;
}

export default function setup() {
  return start();
}

export async function generate() {
  const teardown = await start(true);
  await teardown();
}
