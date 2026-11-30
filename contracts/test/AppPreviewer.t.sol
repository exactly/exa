// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import { ForkTest } from "./Fork.t.sol";
import { EntryPoint } from "account-abstraction/core/EntryPoint.sol";
import { IAccountLoupe } from "modular-account-libs/interfaces/IAccountLoupe.sol";
import { IPlugin } from "modular-account-libs/interfaces/IPlugin.sol";
import { UpgradeableModularAccount } from "modular-account/src/account/UpgradeableModularAccount.sol";
import { ACCOUNT_IMPL, ENTRYPOINT } from "webauthn-owner-plugin/../script/Factory.s.sol";
import { OwnersLib } from "webauthn-owner-plugin/OwnersLib.sol";
import { WebauthnOwnerPlugin } from "webauthn-owner-plugin/WebauthnOwnerPlugin.sol";

import { DeployExaAccountFactory } from "../script/ExaAccountFactory.s.sol";
import { DeployExaPlugin } from "../script/ExaPlugin.s.sol";
import { AppPreviewer, MarketPreview } from "../src/AppPreviewer.sol";
import { IAuditor, IMarket } from "../src/IExaAccount.sol";
import { MockAccessControl, MockERC20, MockERC4626 } from "./ExaAccountFactory.t.sol";
import { DeployProtocol } from "./mocks/Protocol.s.sol";

contract AppPreviewerTest is ForkTest {
  AppPreviewer internal previewer;
  DeployProtocol internal p;
  IAuditor internal auditor;

  function setUp() external {
    previewer = AppPreviewer(makeAddr("previewer"));
    vm.etch(address(previewer), type(AppPreviewer).runtimeCode);

    set("deployer", address(this));
    p = new DeployProtocol();
    p.run();
    auditor = IAuditor(address(p.auditor()));
  }

  // solhint-disable func-name-mixedcase

  function test_markets_returnsMarkets() external view {
    MarketPreview[] memory markets = previewer.markets(auditor);
    assertEq(markets.length, 3);
    assertEq(markets[0].market, address(p.exaEXA()));
    assertEq(markets[1].market, address(p.exaUSDC()));
    assertEq(markets[2].market, address(p.exaWETH()));
    assertEq(markets[0].asset, address(p.exa()));
    assertEq(markets[1].asset, address(p.usdc()));
    assertEq(markets[2].asset, address(p.weth()));
    assertEq(markets[0].decimals, 18);
    assertEq(markets[1].decimals, 6);
    assertEq(markets[2].decimals, 18);
    assertEq(markets[0].usdPrice, 5e18);
    assertEq(markets[1].usdPrice, 1e18);
    assertEq(markets[2].usdPrice, 2500e18);
    assertEq(markets[0].symbol, "EXA");
    assertEq(markets[1].symbol, "USDC");
    assertEq(markets[2].symbol, "WETH");
    for (uint256 i = 0; i < markets.length; ++i) {
      assertFalse(markets[i].nonCollateral);
      assertFalse(markets[i].isFrozen);
    }
  }

  function test_markets_returnsFrozen() external {
    p.exaUSDC().setFrozen(true);
    MarketPreview[] memory markets = previewer.markets(auditor);
    assertFalse(markets[0].isFrozen);
    assertTrue(markets[1].isFrozen);
    assertFalse(markets[2].isFrozen);
  }

  function test_markets_returnsNonCollateral() external {
    IMarket market = IMarket(address(p.exaUSDC()));
    vm.mockCall(address(auditor), abi.encodeCall(IAuditor.markets, (market)), abi.encode(auditor.markets(market), true));
    MarketPreview[] memory markets = previewer.markets(auditor);
    assertFalse(markets[0].nonCollateral);
    assertTrue(markets[1].nonCollateral);
    assertFalse(markets[2].nonCollateral);
    assertEq(markets[1].usdPrice, 1e18);
  }

  // solhint-enable func-name-mixedcase
}

contract AppPreviewerAccountTest is ForkTest {
  using OwnersLib for address[];

  AppPreviewer internal previewer;
  WebauthnOwnerPlugin internal ownerPlugin;
  address internal exaPlugin;
  address internal account;

  function setUp() external {
    previewer = AppPreviewer(makeAddr("previewer"));
    vm.etch(address(previewer), type(AppPreviewer).runtimeCode);

    ownerPlugin = new WebauthnOwnerPlugin();
    vm.etch(address(ENTRYPOINT), address(new EntryPoint()).code);
    vm.etch(ACCOUNT_IMPL, address(new UpgradeableModularAccount(ENTRYPOINT)).code);

    set("admin", address(this));
    set("deployer", address(this));
    set("Auditor", address(this));
    set("MarketUSDC", address(new MockERC4626(new MockERC20())));
    set("MarketWETH", address(new MockERC4626(new MockERC20())));
    set("Balancer2Vault", address(this));
    set("DebtManager", address(this));
    set("InstallmentsRouter", address(this));
    set("IssuerChecker", address(this));
    set("ProposalManager", address(new MockAccessControl()));
    set("WebauthnOwnerPlugin", address(ownerPlugin));

    DeployExaPlugin p = new DeployExaPlugin();
    p.run();
    exaPlugin = address(p.exaPlugin());
    set("ExaPlugin", exaPlugin);

    DeployExaAccountFactory f = new DeployExaAccountFactory();
    f.run();
    address[] memory owners = new address[](1);
    owners[0] = makeAddr("owner");
    account = f.factory().createAccount(0, owners.toPublicKeys());
  }

  // solhint-disable func-name-mixedcase

  function test_isExaAccount_true_whenExaAccount() external view {
    assertTrue(previewer.isExaAccount(account));
  }

  function test_isExaAccount_true_whenExaPluginIsNotFirst() external {
    address[] memory plugins = new address[](2);
    plugins[0] = address(ownerPlugin);
    plugins[1] = exaPlugin;
    mockPlugins(plugins);
    assertTrue(previewer.isExaAccount(account));
  }

  function test_isExaAccount_true_whenOtherPluginReverts() external {
    address[] memory plugins = new address[](2);
    plugins[0] = address(0xbad);
    plugins[1] = exaPlugin;
    vm.etch(plugins[0], hex"00");
    mockPlugins(plugins);
    assertTrue(previewer.isExaAccount(account));
  }

  function test_isExaAccount_false_whenModularAccountWithoutExaPlugin() external {
    address[] memory plugins = new address[](1);
    plugins[0] = address(ownerPlugin);
    mockPlugins(plugins);
    assertFalse(previewer.isExaAccount(account));
  }

  function test_isExaAccount_false_whenEOA() external {
    assertFalse(previewer.isExaAccount(makeAddr("eoa")));
  }

  function test_isExaAccount_false_whenToken() external {
    assertFalse(previewer.isExaAccount(address(new MockERC20())));
  }

  function test_isExaAccount_false_whenMalformedAnswer() external {
    address fake = makeAddr("fake");
    vm.etch(fake, hex"00");
    assertFalse(previewer.isExaAccount(fake));
  }

  function test_isExaAccount_false_whenPluginNameIsNotExa() external {
    vm.mockCall(
      exaPlugin, abi.encodeCall(IPlugin.pluginMetadata, ()), abi.encode(IPlugin(address(ownerPlugin)).pluginMetadata())
    );
    assertFalse(previewer.isExaAccount(account));
  }

  function test_isExaAccount_false_whenAddressHasNoCode(address target) external view {
    vm.assume(target.code.length == 0);
    assertFalse(previewer.isExaAccount(target));
  }

  function test_isExaAccount_false_whenPluginsAreNotExa(address[4] calldata fuzzed) external {
    address[] memory plugins = new address[](fuzzed.length);
    for (uint256 i = 0; i < fuzzed.length; ++i) {
      vm.assume(uint160(fuzzed[i]) > 0xffff && fuzzed[i].code.length == 0);
      plugins[i] = fuzzed[i];
    }
    mockPlugins(plugins);
    assertFalse(previewer.isExaAccount(account));
  }

  function test_isExaAccount_false_whenPluginsAreMalformed(bytes calldata answer) external {
    vm.mockCall(account, abi.encodeCall(IAccountLoupe.getInstalledPlugins, ()), answer);
    assertFalse(previewer.isExaAccount(account));
  }

  function test_isExaAccount_false_whenPluginMetadataIsMalformed(bytes calldata answer) external {
    vm.mockCall(exaPlugin, abi.encodeCall(IPlugin.pluginMetadata, ()), answer);
    assertFalse(previewer.isExaAccount(account));
  }

  // solhint-enable func-name-mixedcase

  function mockPlugins(address[] memory plugins) internal {
    vm.mockCall(account, abi.encodeCall(IAccountLoupe.getInstalledPlugins, ()), abi.encode(plugins));
  }
}
