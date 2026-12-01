// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import { DeployPayRefunder } from "../script/PayRefunder.s.sol";
import { IssuerChecker } from "../src/IssuerChecker.sol";
import { Refunder } from "../src/Refunder.sol";
import { ForkTest } from "./Fork.t.sol";
import { DeployProtocol } from "./mocks/Protocol.s.sol";

contract PayRefunderTest is ForkTest {
  address internal admin;
  address internal keeper;
  address internal payIssuer;
  address internal exaUSDC;
  IssuerChecker internal issuerChecker;
  Refunder internal refunder;

  function setUp() external {
    DeployProtocol p = new DeployProtocol();
    p.run();
    exaUSDC = address(p.exaUSDC());

    admin = makeAddr("admin");
    keeper = makeAddr("keeper");
    payIssuer = makeAddr("payIssuer");

    DeployPayRefunder s = new DeployPayRefunder();
    set("admin", admin);
    set("keeper", keeper);
    set("payIssuer", payIssuer);
    set("MarketUSDC", exaUSDC);
    s.run();
    unset("admin");
    unset("keeper");
    unset("payIssuer");
    unset("MarketUSDC");
    issuerChecker = s.issuerChecker();
    refunder = s.refunder();
  }

  // solhint-disable func-name-mixedcase

  function test_run_wiresRefunderToPayIssuerChecker() external view {
    assertEq(address(refunder.ISSUER_CHECKER()), address(issuerChecker));
    assertEq(address(refunder.EXA_USDC()), exaUSDC);
    assertEq(issuerChecker.issuer(), payIssuer);
  }

  function test_run_grantsRoles() external view {
    assertTrue(refunder.hasRole(refunder.KEEPER_ROLE(), keeper));
    assertTrue(refunder.hasRole(refunder.DEFAULT_ADMIN_ROLE(), admin));
    assertTrue(issuerChecker.hasRole(issuerChecker.DEFAULT_ADMIN_ROLE(), admin));
  }

  // solhint-enable func-name-mixedcase
}
