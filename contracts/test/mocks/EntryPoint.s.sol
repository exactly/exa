// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { EntryPoint } from "account-abstraction/core/EntryPoint.sol";

import { UpgradeableModularAccount } from "modular-account/src/account/UpgradeableModularAccount.sol";
import { IEntryPoint } from "modular-account/src/interfaces/erc4337/IEntryPoint.sol";

import { BaseScript } from "../../script/Base.s.sol";

contract EntryPointScript is BaseScript {
  function run() external returns (IEntryPoint entryPoint, UpgradeableModularAccount implementation) {
    vm.startBroadcast(acct("deployer"));
    entryPoint = IEntryPoint(address(new EntryPoint()));
    implementation = new UpgradeableModularAccount(entryPoint);
    vm.stopBroadcast();
  }
}
