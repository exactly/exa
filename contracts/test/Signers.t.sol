// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import { ForkTest, stdJson } from "./Fork.t.sol";

import { IAccessControl } from "openzeppelin-contracts/contracts/access/IAccessControl.sol";
import { IERC721Receiver } from "openzeppelin-contracts/contracts/token/ERC721/IERC721Receiver.sol";

import { IssuerChecker } from "../src/IssuerChecker.sol";

import { VmSafe } from "forge-std/Vm.sol";

import {
  IMultiSendCallOnly,
  ISafe,
  NoOwner,
  NotSafe,
  PendingProposal,
  ProposalFailed,
  SafeScript,
  UnsupportedAccess,
  UnsupportedChain
} from "../script/Safe.s.sol";
import { InsufficientBalance, Signers } from "../script/Signers.s.sol";

contract SignersTest is ForkTest {
  using stdJson for string;

  bytes32 internal constant KEEPER_ROLE = keccak256("KEEPER_ROLE");

  SignersHarness internal signers;
  SafeHarness internal harness;
  ISafeOwners internal safe;
  IAccessControl internal plugin;
  IAccessControl internal refunder;
  IssuerChecker internal issuerChecker;
  address internal executor;
  address internal settler;
  address internal issuer;
  address internal owner;

  function setUp() external {
    vm.createSelectFork("optimism", 159_000_000);
    signers = new SignersHarness();
    harness = new SafeHarness();
    safe = ISafeOwners(acct("admin"));
    plugin = IAccessControl(broadcast("ExaPlugin"));
    refunder = IAccessControl(broadcast("Refunder"));
    issuerChecker = IssuerChecker(broadcast("IssuerChecker"));

    uint256 ownerKey;
    (owner, ownerKey) = makeAddrAndKey("owner");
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
    signers.expect(
      string.concat(
        "https://api.safe.global/tx-service/oeth/api/v2/safes/", vm.toString(address(safe)), "/multisig-transactions/"
      )
    );
  }

  // solhint-disable func-name-mixedcase
  function test_run_proposesOneMultiSendThatTheSafeExecutes() external {
    string memory body = proposal();

    assertEq(body.readAddress(".to"), 0x9641d764fc13c8B624c04430C7356C1C7C8102e2);
    assertEq(body.readUint(".operation"), 1);
    assertEq(body.readUint(".nonce"), safe.nonce());
    assertEq(body.readAddress(".sender"), owner);
    assertEq(
      body.readBytes(".data"),
      abi.encodeCall(
        IMultiSendCallOnly.multiSend,
        (abi.encodePacked(
            transaction(address(plugin), 0, abi.encodeCall(IAccessControl.grantRole, (KEEPER_ROLE, executor))),
            transaction(address(plugin), 0, abi.encodeCall(IAccessControl.grantRole, (KEEPER_ROLE, settler))),
            transaction(address(refunder), 0, abi.encodeCall(IAccessControl.grantRole, (KEEPER_ROLE, settler))),
            transaction(address(issuerChecker), 0, abi.encodeCall(IssuerChecker.setIssuer, (issuer))),
            transaction(executor, 1 ether, ""),
            transaction(settler, 0.7 ether, "")
          ))
      )
    );
    execute(body);
    assertAuthorizedAndFunded();
  }

  function test_run_proposesOnlyTopLevelCalls() external {
    Ping ping = new Ping();

    harness.ping(ping);

    assertEq(harness.body().readAddress(".to"), address(ping));
    assertEq(harness.body().readUint(".operation"), 0);
    assertEq(harness.body().readBytes(".data"), abi.encodeCall(Ping.ping, ()));
  }

  function test_run_skipsRevertedCallsAndResumes() external {
    Ping ping = new Ping();

    harness.attempt(ping);

    assertEq(harness.body().readAddress(".to"), address(ping));
    assertEq(harness.body().readUint(".operation"), 0);
    assertEq(harness.body().readBytes(".data"), abi.encodeCall(Ping.relay, ()));
  }

  function test_run_logsProposalWithoutSigningInDryRun() external {
    Ping ping = new Ping();
    harness.preview();

    harness.ping(ping);

    assertEq(harness.body(), "");
  }

  function test_run_reverts_whenBodyCreates() external {
    vm.expectRevert(abi.encodeWithSelector(UnsupportedAccess.selector, VmSafe.AccountAccessKind.Create));
    harness.deploy();
  }

  function test_run_reverts_whenProposalIsPending() external {
    signers.queue(safe.nonce() + 2);

    vm.expectRevert(abi.encodeWithSelector(PendingProposal.selector, safe.nonce() + 2));
    signers.run(1 ether, issuer);
  }

  function test_run_reverts_whenAdminCannotFund() external {
    vm.deal(address(safe), 0.5 ether);

    vm.expectRevert(abi.encodeWithSelector(InsufficientBalance.selector, address(safe), 1 ether));
    signers.run(1 ether, issuer);
  }

  function test_run_reverts_whenAdminIsNotSafe() external {
    set("admin", address(plugin));

    vm.expectRevert(abi.encodeWithSelector(NotSafe.selector, address(plugin)));
    signers.run(1 ether, issuer);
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
    signers.expect(
      string.concat(
        "https://api.safe.global/tx-service/base/api/v2/safes/", vm.toString(address(safe)), "/multisig-transactions/"
      )
    );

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
    address admin = makeAddr("account");
    assertEq(admin.code.length, 0);

    broadcastAs(admin);
  }

  function test_run_broadcastsWhenAdminIsDelegated() external {
    address admin = makeAddr("delegated");
    vm.etch(admin, abi.encodePacked(hex"ef0100", makeAddr("implementation")));

    broadcastAs(admin);
  }
  // solhint-enable func-name-mixedcase

  function broadcastAs(address admin) internal {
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

    Ping ping = new Ping();
    harness.record(ping);
    assertEq(ping.origin(), admin);
  }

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

  function transaction(address to, uint256 value, bytes memory data) internal pure returns (bytes memory) {
    return abi.encodePacked(uint8(0), to, value, data.length, data);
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
  string internal endpoint;
  uint256 internal queued;
  uint256 internal getStatus = 200;
  uint256 internal postStatus = 201;

  function queue(uint256 nonce) external {
    queued = nonce;
  }

  function expect(string calldata endpoint_) external {
    endpoint = endpoint_;
  }

  function respond(uint256 getStatus_, uint256 postStatus_) external {
    getStatus = getStatus_;
    postStatus = postStatus_;
  }

  function request(string memory url, string memory body_) internal override returns (uint256, bytes memory) {
    if (bytes(body_).length != 0) {
      vm.assertEq(url, endpoint);
      body = body_;
      return (postStatus, "");
    }
    vm.assertEq(
      url, string.concat(endpoint, "?executed=false&limit=1&nonce__gte=", vm.toString(ISafe(acct("admin")).nonce()))
    );
    if (queued == 0) return (getStatus, '{"count":0,"next":null,"previous":null,"results":[]}'); // solhint-disable-line quotes
    return (getStatus, bytes(string.concat('{"count":1,"results":[{"nonce":', vm.toString(queued), "}]}"))); // solhint-disable-line quotes
  }
}

contract SafeHarness is SafeScript {
  string public body;
  bool internal dryRun;

  function preview() external {
    dryRun = true;
  }

  function ping(Ping target) external through(acct("admin")) {
    target.ping();
  }

  function deploy() external through(acct("admin")) {
    new Ping();
  }

  function record(Ping target) external through(acct("admin")) {
    target.record();
  }

  function attempt(Ping target) external through(acct("admin")) {
    try target.fail() { } catch { } // solhint-disable-line no-empty-blocks
    target.relay();
  }

  function signs() internal view override returns (bool) {
    return !dryRun;
  }

  function request(string memory, string memory body_) internal override returns (uint256, bytes memory) {
    if (bytes(body_).length != 0) body = body_;
    return (bytes(body_).length == 0 ? 200 : 201, '{"results":[]}'); // solhint-disable-line quotes
  }
}

contract Ping {
  address public origin;

  function ping() external {
    IERC721Receiver(msg.sender).onERC721Received(address(0), address(0), 0, "");
  }

  function record() external {
    origin = tx.origin; // solhint-disable-line avoid-tx-origin
  }

  function relay() external {
    this.record();
    origin = msg.sender;
  }

  function fail() external {
    origin = msg.sender;
    revert Failure();
  }
}

error Failure();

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
