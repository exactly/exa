// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { IMarket, IssuerChecker, Refunder } from "../src/Refunder.sol";

import { BaseScript, stdJson } from "./Base.s.sol";

contract DeployPayRefunder is BaseScript {
  using stdJson for string;

  IssuerChecker public issuerChecker;
  Refunder public refunder;

  function run() external {
    string memory deploy = vm.readFile("deploy.json"); // forge-lint: disable-line(unsafe-cheatcode)
    address admin = acct("admin");
    vm.startBroadcast(acct("deployer"));
    issuerChecker = new IssuerChecker(
      admin,
      acct("payIssuer"), // TODO set payIssuer signer per chain in deploy.json
      deploy.readUint(".issuerChecker.operationExpiry"),
      deploy.readUint(".issuerChecker.prevIssuerWindow")
    );
    refunder = new Refunder(admin, IMarket(protocol("MarketUSDC")), issuerChecker, acct("keeper"));
    vm.stopBroadcast();
  }
}
