// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { Auditor, IPriceFeed } from "@exactly/protocol/Auditor.sol";
import { InterestRateModel, Parameters } from "@exactly/protocol/InterestRateModel.sol";
import { Market } from "@exactly/protocol/Market.sol";
import { MockBalancerVault } from "@exactly/protocol/mocks/MockBalancerVault.sol";
import { MockWETH } from "@exactly/protocol/mocks/MockWETH.sol";
import { DebtManager, IBalancerVault, IPermit2 } from "@exactly/protocol/periphery/DebtManager.sol";
import { InstallmentsRouter } from "@exactly/protocol/periphery/InstallmentsRouter.sol";
import { IntegrationPreviewer } from "@exactly/protocol/periphery/IntegrationPreviewer.sol";
import { Previewer } from "@exactly/protocol/periphery/Previewer.sol";
import { RatePreviewer } from "@exactly/protocol/periphery/RatePreviewer.sol";
import { Firewall } from "@exactly/protocol/verified/Firewall.sol";
import { VerifiedAuditor } from "@exactly/protocol/verified/VerifiedAuditor.sol";
import { VerifiedMarket } from "@exactly/protocol/verified/VerifiedMarket.sol";

import { ERC1967Proxy } from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import { FixedPointMathLib } from "solady/utils/FixedPointMathLib.sol";

import { MockERC20 } from "solmate/src/test/utils/mocks/MockERC20.sol";
import { ERC20 } from "solmate/src/tokens/ERC20.sol";

import { BaseScript } from "../../script/Base.s.sol";
import { IFlashLoaner } from "../../src/ExaPlugin.sol";
import { ProposalManager } from "../../src/ProposalManager.sol";
import { MockPriceFeed } from "./MockPriceFeed.sol";

contract DeployProtocol is BaseScript {
  using FixedPointMathLib for uint256;

  Auditor public auditor;
  Market public exaEXA;
  Market public exaUSDC;
  Market public exaWETH;
  MockERC20 public exa;
  MockERC20 public usdc;
  MockWETH public weth;
  DebtManager public debtManager;
  Previewer public previewer;
  IntegrationPreviewer public integrationPreviewer;
  RatePreviewer public ratePreviewer;
  InstallmentsRouter public installmentsRouter;

  IFlashLoaner public balancer;

  function run() external {
    vm.startBroadcast(acct("deployer"));

    Auditor.LiquidationIncentive memory incentive = Auditor.LiquidationIncentive(0.09e18, 0.01e18);
    auditor = Auditor(
      address(
        verified()
          ? new ERC1967Proxy(
            address(new VerifiedAuditor(18)),
            abi.encodeCall(VerifiedAuditor.initializeVerified, (incentive, Firewall(address(0))))
          )
          : new ERC1967Proxy(address(new Auditor(18)), abi.encodeCall(Auditor.initialize, (incentive)))
      )
    );
    vm.label(address(auditor), "Auditor");

    Parameters memory irmParams = irmParameters();
    InterestRateModel irm = InterestRateModel(address(0));

    exa = new MockERC20("exactly", "EXA", 18);
    vm.label(address(exa), "EXA");
    exaEXA = Market(
      address(
        new ERC1967Proxy(
          market(exa),
          abi.encodeCall(
            Market.initialize, ("EXA", 7, type(uint256).max, 1e18, irm, 0.02e18 / uint256(1 days), 1e17, 0, 1e18, 1e18)
          )
        )
      )
    );
    exaEXA.setInterestRateModel(new InterestRateModel(irmParams, exaEXA));
    vm.label(address(exaEXA), "exaEXA");
    MockPriceFeed exaFeed = new MockPriceFeed(18);
    auditor.enableMarket(exaEXA, IPriceFeed(address(exaFeed)), 0.8e18, false);

    usdc = new MockERC20("USD Coin", "USDC", 6);
    vm.label(address(usdc), "USDC");
    exaUSDC = Market(
      address(
        new ERC1967Proxy(
          market(usdc),
          abi.encodeCall(
            Market.initialize, ("USDC", 7, type(uint256).max, 1e6, irm, 0.02e18 / uint256(1 days), 1e17, 0, 1e18, 1e18)
          )
        )
      )
    );
    exaUSDC.setInterestRateModel(new InterestRateModel(irmParams, exaUSDC));
    vm.label(address(exaUSDC), "exaUSDC");
    MockPriceFeed usdcFeed = new MockPriceFeed(18);
    auditor.enableMarket(exaUSDC, IPriceFeed(address(usdcFeed)), 0.9e18, false);

    weth = new MockWETH();
    vm.label(address(weth), "WETH");
    exaWETH = Market(
      address(
        new ERC1967Proxy(
          market(weth),
          abi.encodeCall(
            Market.initialize, ("WETH", 7, type(uint256).max, 1e6, irm, 0.02e18 / uint256(1 days), 1e17, 0, 1e18, 1e18)
          )
        )
      )
    );
    exaWETH.setInterestRateModel(new InterestRateModel(irmParams, exaWETH));
    vm.label(address(exaWETH), "exaWETH");
    MockPriceFeed wethFeed = new MockPriceFeed(18);
    auditor.enableMarket(exaWETH, IPriceFeed(address(wethFeed)), 0.86e18, false);

    balancer = IFlashLoaner(address(new MockBalancerVault()));
    debtManager = new DebtManager(auditor, IPermit2(address(0)), IBalancerVault(address(balancer)));
    debtManager.approve(exaUSDC);
    debtManager.approve(exaEXA);
    debtManager.approve(exaWETH);
    previewer = new Previewer(auditor, IPriceFeed(address(0)));
    integrationPreviewer = new IntegrationPreviewer(auditor);
    ratePreviewer = new RatePreviewer(auditor);

    installmentsRouter = new InstallmentsRouter(auditor, exaWETH);

    exa.mint(address(balancer), 1_000_000e18);
    usdc.mint(address(balancer), 1_000_000e6);
    vm.label(address(balancer), "Balancer2Vault");

    exaFeed.push(1, block.timestamp, 5e18);
    usdcFeed.push(1, block.timestamp, 1e18);
    wethFeed.push(1, block.timestamp.zeroFloorSub(20 days), 2300e18);
    wethFeed.push(1, block.timestamp.zeroFloorSub(14 days), 2450e18);
    wethFeed.push(1, block.timestamp.zeroFloorSub(7 days), 2350e18);
    wethFeed.push(1, block.timestamp.zeroFloorSub(2 days), 2400e18);
    wethFeed.push(2, block.timestamp.zeroFloorSub(12 hours), 2500e18);

    vm.stopBroadcast();
  }

  function anvil2() external returns (Market frozen) {
    VerifiedAuditor verifiedAuditor = VerifiedAuditor(protocol("Auditor"));

    vm.startBroadcast(acct("deployer"));

    Firewall firewall =
      Firewall(address(new ERC1967Proxy(address(new Firewall()), abi.encodeCall(Firewall.initialize, ()))));
    vm.label(address(firewall), "Firewall");
    verifiedAuditor.setFirewall(firewall);

    MockERC20 asset = MockERC20(
      CREATE3_FACTORY.deploy(
        keccak256(abi.encode("USDC.e")),
        abi.encodePacked(type(MockERC20).creationCode, abi.encode("Bridged USDC", "USDC.e", 6))
      )
    );
    frozen = Market(
      address(
        new ERC1967Proxy(
          address(new VerifiedMarket(asset, verifiedAuditor)),
          abi.encodeCall(
            Market.initialize,
            (
              "USDC.e",
              7,
              type(uint256).max,
              1e6,
              InterestRateModel(address(0)),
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
    frozen.setInterestRateModel(new InterestRateModel(irmParameters(), frozen));
    MockPriceFeed feed = new MockPriceFeed(18);
    feed.push(1, block.timestamp, 1e18);
    verifiedAuditor.enableMarket(frozen, IPriceFeed(address(feed)), 0.9e18, false);

    firewall.grantRole(firewall.ALLOWER_ROLE(), acct("deployer"));
    firewall.allow(acct("deployer"), true);
    Market[] memory markets = verifiedAuditor.allMarkets();
    for (uint256 i = 0; i < markets.length; ++i) {
      MockERC20 underlying = MockERC20(address(markets[i].asset()));
      uint256 amount = 10 ** underlying.decimals();
      underlying.mint(acct("deployer"), amount);
      underlying.approve(address(markets[i]), amount);
      markets[i].deposit(amount, acct("deployer"));
    }
    frozen.setFrozen(true);
    ProposalManager(broadcast("ProposalManager")).allowTarget(address(asset), true);
    firewall.allow(broadcast("ExaPlugin"), true);

    asset.mint(acct("swapper"), 1_000_000e6);

    vm.stopBroadcast();
  }

  function offPeg() external returns (Market exaUSDT) {
    auditor = Auditor(protocol("Auditor"));

    vm.startBroadcast(acct("deployer"));

    MockERC20 usdt = new MockERC20("Tether USD", "USDT", 6);
    vm.label(address(usdt), "USDT");
    exaUSDT = Market(
      address(
        new ERC1967Proxy(
          market(usdt),
          abi.encodeCall(
            Market.initialize,
            (
              "USDT",
              7,
              type(uint256).max,
              1e6,
              InterestRateModel(address(0)),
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
    exaUSDT.setInterestRateModel(new InterestRateModel(irmParameters(), exaUSDT));
    vm.label(address(exaUSDT), "exaUSDT");
    MockPriceFeed feed = new MockPriceFeed(18);
    feed.push(1, block.timestamp, 0.98e18);
    auditor.enableMarket(exaUSDT, IPriceFeed(address(feed)), 0.9e18, false);
    DebtManager(protocol("DebtManager")).approve(exaUSDT);
    usdt.mint(protocol("Balancer2Vault"), 1_000_000e6);
    ProposalManager(broadcast("ProposalManager")).allowTarget(address(usdt), true);

    vm.stopBroadcast();
  }

  function irmParameters() internal pure returns (Parameters memory) {
    return Parameters({
      minRate: 3.5e16,
      naturalRate: 8e16,
      maxUtilization: 1.3e18,
      naturalUtilization: 0.75e18,
      growthSpeed: 1.1e18,
      sigmoidSpeed: 2.5e18,
      spreadFactor: 0.2e18,
      maturitySpeed: 0.5e18,
      timePreference: 0.01e18,
      fixedAllocation: 0.6e18,
      maxRate: 15_000e16
    });
  }

  function market(ERC20 asset) internal returns (address) {
    return verified()
      ? address(new VerifiedMarket(asset, VerifiedAuditor(address(auditor))))
      : address(new Market(asset, auditor));
  }

  function verified() internal returns (bool) {
    return block.chainid == getChain("anvil2").chainId;
  }
}
