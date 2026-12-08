// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import { ForkTest, stdJson } from "./Fork.t.sol";

import { IAccessControl } from "openzeppelin-contracts/contracts/access/IAccessControl.sol";

import { IssuerChecker } from "../src/IssuerChecker.sol";

import { ISafe, NoOwner, ProposalFailed, UnsupportedChain } from "../script/Safe.s.sol";
import { Signers } from "../script/Signers.s.sol";

contract SignersTest is ForkTest {
  using stdJson for string;

  bytes32 internal constant KEEPER_ROLE = keccak256("KEEPER_ROLE");

  SignersHarness internal signers;
  ISafeOwners internal safe;
  IAccessControl internal plugin;
  IAccessControl internal refunder;
  IssuerChecker internal issuerChecker;
  address internal executor;
  address internal settler;
  address internal issuer;

  function setUp() external {
    vm.createSelectFork("optimism", 159_000_000);
    signers = new SignersHarness();
    safe = ISafeOwners(acct("admin"));
    plugin = IAccessControl(broadcast("ExaPlugin"));
    refunder = IAccessControl(broadcast("Refunder"));
    issuerChecker = IssuerChecker(broadcast("IssuerChecker"));

    (address owner, uint256 ownerKey) = makeAddrAndKey("owner");
    vm.rememberKey(ownerKey);
    vm.prank(address(safe));
    safe.addOwnerWithThreshold(owner, 1);
    vm.deal(address(safe), 10 ether);

    executor = makeAddr("executor");
    settler = makeAddr("settler");
    issuer = makeAddr("issuer");
    set("executor", executor);
    set("settler", settler);
    vm.deal(settler, 0.3 ether);
  }

  // solhint-disable func-name-mixedcase
  function test_run_proposesOneMultiSendThatTheSafeExecutes() external {
    string memory body = proposal();

    assertEq(body.readAddress(".to"), 0x9641d764fc13c8B624c04430C7356C1C7C8102e2);
    assertEq(body.readUint(".operation"), 1);
    assertEq(body.readUint(".nonce"), safe.nonce());
    execute(body);
    assertAuthorizedAndFunded();
  }

  function test_run_proposesAfterQueuedTransactions() external {
    signers.queue(safe.nonce() + 2);
    string memory body = proposal();

    assertEq(body.readUint(".nonce"), safe.nonce() + 3);
    assertEq(
      body.readBytes32(".contractTransactionHash"),
      safe.getTransactionHash(
        body.readAddress(".to"),
        0,
        body.readBytes(".data"),
        1,
        0,
        0,
        0,
        address(0),
        payable(address(0)),
        safe.nonce() + 3
      )
    );
  }

  function test_run_proposesSingleCallWithoutMultiSend() external {
    vm.startPrank(address(safe));
    plugin.grantRole(KEEPER_ROLE, executor);
    plugin.grantRole(KEEPER_ROLE, settler);
    refunder.grantRole(KEEPER_ROLE, settler);
    issuerChecker.setIssuer(issuer);
    vm.stopPrank();
    vm.deal(executor, 1 ether);
    vm.deal(settler, 1 ether);
    string memory body = proposal(1 ether, makeAddr("next issuer"));

    assertEq(body.readAddress(".to"), address(issuerChecker));
    assertEq(body.readUint(".operation"), 0);
    assertEq(body.readBytes(".data"), abi.encodeCall(IssuerChecker.setIssuer, (makeAddr("next issuer"))));
    execute(body);
    assertEq(issuerChecker.issuer(), makeAddr("next issuer"));
  }

  function test_run_topsSignersUpToBalance(uint256 balance, uint256 executorBalance, uint256 settlerBalance) external {
    balance = bound(balance, 0, 5 ether);
    executorBalance = bound(executorBalance, 0, 10 ether);
    settlerBalance = bound(settlerBalance, 0, 10 ether);
    vm.deal(executor, executorBalance);
    vm.deal(settler, settlerBalance);

    execute(proposal(balance, issuer));

    assertEq(executor.balance, executorBalance < balance ? balance : executorBalance);
    assertEq(settler.balance, settlerBalance < balance ? balance : settlerBalance);
    assertEq(
      address(safe).balance, 10 ether - (executor.balance - executorBalance) - (settler.balance - settlerBalance)
    );
  }

  function test_run_keepsIssuerWithoutOverride() external {
    vm.startPrank(address(safe));
    plugin.grantRole(KEEPER_ROLE, executor);
    plugin.grantRole(KEEPER_ROLE, settler);
    refunder.grantRole(KEEPER_ROLE, settler);
    vm.stopPrank();
    vm.deal(executor, 1 ether);
    vm.deal(settler, 1 ether);
    address current = issuerChecker.issuer();

    signers.run(1 ether, address(0));

    assertEq(signers.body(), "");
    assertEq(issuerChecker.issuer(), current);
  }

  function test_run_skipsProposalWhenNothingChanges() external {
    execute(proposal());

    signers.run(1 ether, issuer);

    assertEq(signers.body(), "");
  }

  function test_run_proposesOnBase() external {
    vm.makePersistent(address(signers));
    vm.createSelectFork("base", 53_400_000);
    vm.prank(address(safe));
    safe.addOwnerWithThreshold(makeAddr("owner"), 1);
    vm.deal(address(safe), 10 ether);

    execute(proposal());

    assertTrue(IAccessControl(broadcast("ExaPlugin")).hasRole(KEEPER_ROLE, executor));
    assertTrue(IAccessControl(broadcast("ExaPlugin")).hasRole(KEEPER_ROLE, settler));
    assertTrue(IAccessControl(broadcast("Refunder")).hasRole(KEEPER_ROLE, settler));
    assertEq(IssuerChecker(broadcast("IssuerChecker")).issuer(), issuer);
    assertEq(executor.balance, 1 ether);
    assertEq(settler.balance, 1 ether);
  }

  function test_run_reverts_whenChainIsUnsupported() external {
    set("ExaPlugin", address(plugin));
    set("Refunder", address(refunder));
    set("IssuerChecker", address(issuerChecker));
    vm.chainId(1);

    vm.expectRevert(UnsupportedChain.selector);
    signers.run(1 ether, issuer);
  }

  function test_run_reverts_whenQueueRequestFails() external {
    signers.respond(500, 201);

    vm.expectRevert(
      abi.encodeWithSelector(ProposalFailed.selector, 500, '{"count":0,"next":null,"previous":null,"results":[]}') // solhint-disable-line quotes
    );
    signers.run(1 ether, issuer);
  }

  function test_run_reverts_whenProposalIsRejected() external {
    signers.respond(200, 422);

    vm.expectRevert(abi.encodeWithSelector(ProposalFailed.selector, 422, ""));
    signers.run(1 ether, issuer);
  }

  function test_run_reverts_whenNoWalletOwnsTheSafe() external {
    vm.prank(address(safe));
    safe.removeOwner(address(1), makeAddr("owner"), 1);

    vm.expectRevert(NoOwner.selector);
    signers.run(1 ether, issuer);
  }

  function test_run_broadcastsWhenAdminIsAnAccount() external {
    address admin = makeAddr("admin");
    vm.startPrank(address(safe));
    plugin.grantRole(bytes32(0), admin);
    refunder.grantRole(bytes32(0), admin);
    IAccessControl(address(issuerChecker)).grantRole(bytes32(0), admin);
    vm.stopPrank();
    vm.deal(admin, 10 ether);
    set("admin", admin);

    signers.run(1 ether, issuer);

    assertEq(signers.body(), "");
    assertAuthorizedAndFunded();
  }
  // solhint-enable func-name-mixedcase

  function proposal() internal returns (string memory) {
    return proposal(1 ether, issuer);
  }

  function proposal(uint256 balance, address issuer_) internal returns (string memory body) {
    uint256 snapshot = vm.snapshotState();
    signers.run(balance, issuer_);
    body = signers.body();
    vm.revertToState(snapshot);
  }

  function execute(string memory body) internal {
    assertTrue(
      safe.execTransaction(
        body.readAddress(".to"),
        body.readUint(".value"),
        body.readBytes(".data"),
        uint8(body.readUint(".operation")),
        0,
        0,
        0,
        address(0),
        payable(address(0)),
        body.readBytes(".signature")
      )
    );
  }

  function assertAuthorizedAndFunded() internal view {
    assertTrue(plugin.hasRole(KEEPER_ROLE, executor));
    assertTrue(plugin.hasRole(KEEPER_ROLE, settler));
    assertTrue(refunder.hasRole(KEEPER_ROLE, settler));
    assertEq(issuerChecker.issuer(), issuer);
    assertEq(executor.balance, 1 ether);
    assertEq(settler.balance, 1 ether);
  }
}

contract SignersHarness is Signers {
  string public body;
  uint256 internal queued;
  uint256 internal getStatus = 200;
  uint256 internal postStatus = 201;

  function queue(uint256 nonce) external {
    queued = nonce;
  }

  function respond(uint256 getStatus_, uint256 postStatus_) external {
    getStatus = getStatus_;
    postStatus = postStatus_;
  }

  function request(string memory, string memory body_) internal override returns (uint256, bytes memory) {
    if (bytes(body_).length != 0) {
      body = body_;
      return (postStatus, "");
    }
    if (queued == 0) return (getStatus, '{"count":0,"next":null,"previous":null,"results":[]}'); // solhint-disable-line quotes
    return (getStatus, bytes(string.concat('{"count":1,"results":[{"nonce":', vm.toString(queued), "}]}"))); // solhint-disable-line quotes
  }
}

interface ISafeOwners is ISafe {
  function addOwnerWithThreshold(address owner, uint256 threshold) external;
  function removeOwner(address prevOwner, address owner, uint256 threshold) external;
  function execTransaction(
    address to,
    uint256 value,
    bytes calldata data,
    uint8 operation,
    uint256 safeTxGas,
    uint256 baseGas,
    uint256 gasPrice,
    address gasToken,
    address payable refundReceiver,
    bytes memory signatures
  ) external payable returns (bool);
}
