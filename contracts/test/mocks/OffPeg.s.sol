// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { Auditor, IPriceFeed } from "@exactly/protocol/Auditor.sol";
import { InterestRateModel } from "@exactly/protocol/InterestRateModel.sol";
import { Market } from "@exactly/protocol/Market.sol";
import { DebtManager } from "@exactly/protocol/periphery/DebtManager.sol";

import { ERC1967Proxy } from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import { MockERC20 } from "solmate/src/test/utils/mocks/MockERC20.sol";

import { ProposalManager } from "../../src/ProposalManager.sol";
import { MockPriceFeed } from "./MockPriceFeed.sol";
import { DeployProtocol } from "./Protocol.s.sol";

contract DeployOffPeg is DeployProtocol {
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
}
