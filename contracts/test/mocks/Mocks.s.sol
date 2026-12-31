// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { Auditor, IPriceFeed } from "@exactly/protocol/Auditor.sol";
import { Market } from "@exactly/protocol/Market.sol";

import { ERC1967Proxy } from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import { WETH } from "solady/tokens/WETH.sol";
import { FixedPointMathLib } from "solady/utils/FixedPointMathLib.sol";
import { LibString } from "solady/utils/LibString.sol";

import { MockERC20 } from "solmate/src/test/utils/mocks/MockERC20.sol";

import { BaseScript } from "../../script/Base.s.sol";
import { MockPriceFeed } from "./MockPriceFeed.sol";
import { MockSwapper } from "./MockSwapper.sol";
import { MockUniversalResolver } from "./MockUniversalResolver.sol";
import { MockVelodromeFactory, MockVelodromePool } from "./MockVelodromeFactory.sol";

contract DeployMocks is BaseScript {
  using FixedPointMathLib for uint256;
  using LibString for address;
  using LibString for uint256;
  using LibString for string;
  using LibString for bytes;

  MockVelodromeFactory public velodromeFactory;
  MockSwapper public swapper;

  function run() external {
    Auditor auditor = Auditor(protocol("Auditor"));
    MockERC20 usdc = MockERC20(protocol("USDC"));

    vm.startBroadcast(acct("deployer"));

    velodromeFactory = new MockVelodromeFactory();
    vm.label(address(velodromeFactory), "VelodromeFactory");

    WETH weth;
    Market[] memory markets = auditor.allMarkets();
    for (uint256 i = 0; i < markets.length; ++i) {
      MockERC20 asset = MockERC20(address(markets[i].asset()));
      string memory marketSymbol = markets[i].symbol();
      string memory assetSymbol = marketSymbol.slice(3);
      vm.label(address(markets[i]), marketSymbol);
      vm.label(address(asset), assetSymbol);
      if (assetSymbol.eq("WETH")) weth = WETH(payable(address(asset)));
      if (address(asset) == address(usdc)) continue;
      MockVelodromePool pool = velodromeFactory.createPool(address(asset), address(usdc), false);
      vm.label(address(pool), string.concat(assetSymbol, "/USDC"));

      (,,,, IPriceFeed priceFeed,) = auditor.markets(markets[i]);
      asset.mint(address(pool), uint256(1_000_000e18).mulDiv(10 ** asset.decimals(), auditor.assetPrice(priceFeed)));
      usdc.mint(address(pool), 1_000_000e6);
      pool.poke();
    }

    MockERC20 usdt = MockERC20(
      CREATE3_FACTORY.deploy(
        keccak256(abi.encode("USDT")),
        abi.encodePacked(type(MockERC20).creationCode, abi.encode("Tether USD", "USDT", 6))
      )
    );
    vm.label(address(usdt), "USDT");
    MockVelodromePool usdtPool = velodromeFactory.createPool(address(usdt), address(usdc), false);
    vm.label(address(usdtPool), "USDT/USDC");
    usdt.mint(address(usdtPool), 1_000_000e6);
    usdc.mint(address(usdtPool), 1_000_000e6);
    usdtPool.poke();

    MockERC20 usdt0 = new MockERC20("USDT0", "USDT0", 6);
    vm.label(address(usdt0), "USDT0");
    Market exaUSDT0 = Market(
      address(
        new ERC1967Proxy(
          address(new Market(usdt0, auditor)),
          abi.encodeCall(
            Market.initialize,
            (
              "USDT0",
              7,
              type(uint256).max,
              1e6,
              markets[0].interestRateModel(),
              0.02e18 / uint256(1 days),
              1e17,
              0,
              1e18,
              1e18
            )
          )
        )
      )
    );
    vm.label(address(exaUSDT0), "exaUSDT0");
    MockPriceFeed usdt0Feed = new MockPriceFeed(18);
    usdt0Feed.push(1, block.timestamp, 0.98e18);
    auditor.enableMarket(exaUSDT0, IPriceFeed(address(usdt0Feed)), 0.9e18, false);
    usdt0.mint(acct("deployer"), 1e6);
    usdt0.approve(address(exaUSDT0), 1e6);
    exaUSDT0.deposit(1e6, acct("deployer"));

    swapper = new MockSwapper(velodromeFactory, address(usdc), weth, acct("deployer"));
    vm.label(address(swapper), "Swapper");
    vm.label(address(swapper.TOKEN_WRAPPER()), "TokenWrapper");

    usdc.mint(acct("swapper"), 1_000_000e6);

    vm.stopBroadcast();

    if (isAnvil()) {
      uint256 backing = weth.totalSupply();
      etch(acct("swapper"), address(swapper).code);
      etch(0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe, type(MockUniversalResolver).runtimeCode);
      vm.deal(address(weth), backing);
      try vm.activeFork() {
        vm.rpc(
          "anvil_setBalance",
          string.concat('["', address(weth).toHexString(), '","', backing.toMinimalHexString(), '"]') // solhint-disable-line quotes
        );
      } catch { } // solhint-disable-line no-empty-blocks
    }
  }

  function etch(address target, bytes memory code) internal {
    vm.etch(target, code);
    try vm.activeFork() {
      vm.rpc("anvil_setCode", string.concat('["', target.toHexString(), '","', code.toHexString(), '"]')); // solhint-disable-line quotes
    } catch { } // solhint-disable-line no-empty-blocks
  }
}
