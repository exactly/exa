// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { Auditor, IPriceFeed } from "@exactly/protocol/Auditor.sol";
import { Market } from "@exactly/protocol/Market.sol";
import { Previewer } from "@exactly/protocol/periphery/Previewer.sol";
import { FixedLib } from "@exactly/protocol/utils/FixedLib.sol";

import { IEntryPoint } from "modular-account/src/interfaces/erc4337/IEntryPoint.sol";

import { Call, IStandardExecutor } from "modular-account-libs/interfaces/IStandardExecutor.sol";
import { UserOperation } from "modular-account-libs/interfaces/UserOperation.sol";

import { IERC20 } from "openzeppelin-contracts/contracts/interfaces/IERC20.sol";

import { LibString } from "solady/utils/LibString.sol";
import { SafeTransferLib } from "solady/utils/SafeTransferLib.sol";

import { MockERC20 } from "solmate/src/test/utils/mocks/MockERC20.sol";

import { PublicKey } from "webauthn-owner-plugin/IWebauthnOwnerPlugin.sol";
import { OwnersLib } from "webauthn-owner-plugin/OwnersLib.sol";

import { BaseScript } from "../../script/Base.s.sol";
import { ExaAccountFactory } from "../../src/ExaAccountFactory.sol";
import { ExaPlugin, Parameters } from "../../src/ExaPlugin.sol";
import {
  BorrowAtMaturityData,
  CrossRepayData,
  IExaAccount,
  IMarket,
  ProposalType,
  RepayData,
  RollDebtData,
  SwapData
} from "../../src/IExaAccount.sol";
import { IssuerChecker } from "../../src/IssuerChecker.sol";
import { ProposalManager } from "../../src/ProposalManager.sol";

import { LegacyExaAccountFactory } from "./LegacyExaAccountFactory.sol";
import { MockPriceFeed } from "./MockPriceFeed.sol";
import { BridgeData, MockSwapper } from "./MockSwapper.sol";

contract BobScript is BaseScript {
  using SafeTransferLib for address;
  using OwnersLib for address[];
  using LibString for address;
  using LibString for uint256;

  Auditor public auditor;
  MockERC20 public exa;
  MockERC20 public usdc;
  IMarket public exaEXA;
  IMarket public exaUSDC;
  IMarket public exaWETH;
  Previewer public previewer;
  ExaPlugin public exaPlugin;
  ProposalManager public proposalManager;
  IssuerChecker internal issuerChecker;
  ExaAccountFactory public factory;

  address internal admin;
  address internal keeper;
  address public bob;
  uint256 public bobKey = 0xb0b;
  IExaAccount public bobAccount;
  bytes32 internal domainSeparator;

  uint256 internal constant MANTECA_OWNER = 0xabc;
  uint256 internal constant RAMP_OWNER = 0xdef;
  uint256 internal constant STRANGER = 0xa11;
  uint256 internal constant NO_LOCK = 0;
  uint256 internal constant LOCK = uint256(uint64(bytes8("exa"))) << 128 | 0x8d0f05d6fb174adc8003de9a0ec9c77a;
  mapping(address account => mapping(uint256 key => uint256 count)) internal nonces;

  function setUp() external {
    auditor = Auditor(protocol("Auditor"));
    exa = MockERC20(protocol("EXA"));
    usdc = MockERC20(protocol("USDC"));
    exaEXA = IMarket(protocol("MarketEXA"));
    exaUSDC = IMarket(protocol("MarketUSDC"));
    exaWETH = IMarket(protocol("MarketWETH"));
    previewer = Previewer(protocol("Previewer"));
    admin = acct("admin");
    keeper = acct("keeper");

    proposalManager = ProposalManager(broadcast("ProposalManager"));
    issuerChecker = IssuerChecker(broadcast("IssuerChecker"));
    exaPlugin = ExaPlugin(payable(broadcast("ExaPlugin")));
    factory = ExaAccountFactory(
      payable(create3Address(
          admin, keccak256(abi.encode(exaPlugin.pluginMetadata().name, exaPlugin.pluginMetadata().version))
        ))
    );
    vm.label(address(exaPlugin), "ExaPlugin");
    vm.label(address(factory), "ExaAccountFactory");
    vm.label(address(factory.ENTRYPOINT()), "EntryPoint");
    vm.label(factory.WEBAUTHN_OWNER_PLUGIN(), "WebauthnOwnerPlugin");
    vm.label(factory.IMPL(), "ModularAccount");

    bob = vm.addr(bobKey);
    vm.label(bob, "bob");

    domainSeparator = issuerChecker.DOMAIN_SEPARATOR();
  }

  function run() external returns (ExaPlugin release, ExaPlugin isolated) {
    address[] memory owners = new address[](1);
    owners[0] = bob;

    uint256 timestamp = block.timestamp + 1 hours;
    uint256 maturity = timestamp + FixedLib.INTERVAL - (timestamp % FixedLib.INTERVAL);

    uint256[] memory amounts = new uint256[](4);
    amounts[0] = 13e6;
    amounts[1] = 12e6;
    amounts[2] = 11e6;
    amounts[3] = 10e6;

    vm.startBroadcast(keeper);
    bobAccount = IExaAccount(factory.createAccount(0, owners.toPublicKeys()));
    vm.label(address(bobAccount), "bobAccount");
    address(bob).safeTransferETH(1 ether);
    address(bobAccount).safeTransferETH(1 ether);
    exa.mint(address(bobAccount), 666e18);
    usdc.mint(address(bobAccount), 69_420e6);
    bobAccount.poke(exaEXA);
    bobAccount.poke(exaUSDC);
    bobAccount.pokeETH();
    bobAccount.collectDebit(666e6, block.timestamp, _issuerOp(666e6, block.timestamp));
    bobAccount.collectCredit(maturity, 420e6, block.timestamp, _issuerOp(420e6, block.timestamp));
    bobAccount.collectCredit(maturity + FixedLib.INTERVAL, 69e6, block.timestamp, _issuerOp(69e6, block.timestamp));
    bobAccount.collectInstallments(
      maturity, amounts, type(uint256).max, block.timestamp, _issuerOp(46e6, block.timestamp)
    );
    exa.mint(address(bobAccount), 100e18);
    _liquidate(maturity);
    vm.stopBroadcast();

    _swapAndBridge();

    Call[] memory calls = new Call[](8);
    calls[0] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaUSDC,
          420e6,
          ProposalType.REPAY_AT_MATURITY,
          abi.encode(RepayData({ maturity: maturity, positionAssets: 420e6 }))
        )
      )
    );
    calls[1] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaEXA,
          100e18,
          ProposalType.CROSS_REPAY_AT_MATURITY,
          abi.encode(
            CrossRepayData({
              maturity: maturity + FixedLib.INTERVAL,
              positionAssets: 82e6,
              maxRepay: 82e6,
              marketOut: exaUSDC,
              route: abi.encodeCall(
                MockSwapper.swapExactAmountOut, (address(exa), 100e18, address(usdc), 82e6, address(bobAccount))
              )
            })
          )
        )
      )
    );
    calls[2] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(IExaAccount.propose, (exaUSDC, 69e6, ProposalType.WITHDRAW, abi.encode(address(0x69))))
    );
    calls[3] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(IExaAccount.propose, (exaWETH, 0.01 ether, ProposalType.WITHDRAW, abi.encode(address(0x69))))
    );
    calls[4] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaUSDC,
          25e6,
          ProposalType.ROLL_DEBT,
          abi.encode(
            RollDebtData({
              repayMaturity: maturity,
              borrowMaturity: maturity + 2 * FixedLib.INTERVAL,
              maxRepayAssets: 20e6,
              percentage: 0.5e18
            })
          )
        )
      )
    );
    calls[5] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaUSDC,
          25e6,
          ProposalType.ROLL_DEBT,
          abi.encode(
            RollDebtData({
              repayMaturity: maturity,
              borrowMaturity: maturity + 2 * FixedLib.INTERVAL,
              maxRepayAssets: 20e6,
              percentage: 1e18
            })
          )
        )
      )
    );
    calls[6] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaEXA,
          10e18,
          ProposalType.SWAP,
          abi.encode(
            SwapData({
              assetOut: IERC20(address(usdc)),
              minAmountOut: 0,
              route: abi.encodeCall(
                MockSwapper.swapExactAmountIn, (address(exa), 10e18, address(usdc), 0, address(bobAccount))
              )
            })
          )
        )
      )
    );
    calls[7] = Call(
      address(bobAccount),
      0,
      abi.encodeCall(
        IExaAccount.propose,
        (
          exaUSDC,
          50e6,
          ProposalType.BORROW_AT_MATURITY,
          abi.encode(
            BorrowAtMaturityData({ maturity: maturity + 2 * FixedLib.INTERVAL, maxAssets: 60e6, receiver: bob })
          )
        )
      )
    );
    vm.broadcast(bob);
    IStandardExecutor(address(bobAccount)).executeBatch(calls);

    vm.broadcast(acct("admin"));
    proposalManager.grantRole(keccak256("COLLECTOR_ROLE"), address(0x5e7));
    vm.broadcast(acct("admin"));
    proposalManager.grantRole(keccak256("COLLECTOR_ROLE"), address(0x5e8));

    ProposalManager releaseProposalManager;
    Parameters memory parameters = abi.decode(broadcastArguments("ExaPlugin"), (Parameters));
    {
      IssuerChecker checker = IssuerChecker(_deploy("IssuerChecker", broadcastArguments("IssuerChecker")));
      string[] memory targets =
        vm.split(vm.parseJsonString(deployment(_release("ProposalManager")), ".transactions[0].arguments[5]"), ",");
      releaseProposalManager =
        ProposalManager(_deploy("ProposalManager", 32 * (8 + targets.length), broadcastArguments("ProposalManager")));
      _deploy("Refunder", abi.encode(admin, exaUSDC, checker, keeper));
      _deploy("ExaPreviewer", abi.encode(protocol("Auditor"), exaUSDC, releaseProposalManager));
      parameters.issuerChecker = checker;
    }
    parameters.proposalManager = releaseProposalManager;
    release = ExaPlugin(payable(_deploy("ExaPlugin", abi.encode(parameters))));

    vm.startBroadcast(admin);
    ExaAccountFactory(
      payable(create3(
          admin,
          keccak256(abi.encode(release.pluginMetadata().name, release.pluginMetadata().version)),
          abi.encodePacked(
            type(ExaAccountFactory).creationCode,
            abi.encode(admin, factory.WEBAUTHN_OWNER_PLUGIN(), release, factory.IMPL(), factory.ENTRYPOINT())
          )
        ))
    )
    .addStake{ value: 0.1 ether }(
      1 days, 0.1 ether
    );
    releaseProposalManager.grantRole(keccak256("PROPOSER_ROLE"), address(release));
    release.allowPlugin(address(exaPlugin), true);
    create3(
      admin,
      keccak256(abi.encode(exaPlugin.pluginMetadata().name, "legacy")),
      abi.encodePacked(
        type(LegacyExaAccountFactory).creationCode,
        abi.encode(admin, factory.WEBAUTHN_OWNER_PLUGIN(), exaPlugin, factory.IMPL(), factory.ENTRYPOINT())
      )
    );
    vm.stopBroadcast();
    isolated = _isolated(releaseProposalManager, abi.encode(parameters));
  }

  function _isolated(ProposalManager releaseProposalManager, bytes memory parameters)
    internal
    returns (ExaPlugin isolated)
  {
    isolated = ExaPlugin(payable(_deploy("ExaPlugin", "isolated", parameters)));
    vm.startBroadcast(admin);
    ExaAccountFactory(
      payable(create3(
          admin,
          keccak256(abi.encode(isolated.pluginMetadata().name, "isolated")),
          abi.encodePacked(
            type(ExaAccountFactory).creationCode,
            abi.encode(admin, factory.WEBAUTHN_OWNER_PLUGIN(), isolated, factory.IMPL(), factory.ENTRYPOINT())
          )
        ))
    )
    .addStake{ value: 0.1 ether }(
      1 days, 0.1 ether
    );
    releaseProposalManager.grantRole(keccak256("PROPOSER_ROLE"), address(isolated));
    isolated.allowPlugin(address(exaPlugin), true);
    vm.stopBroadcast();

    _operations();
  }

  function _operations() internal {
    UserOperation[] memory ops = new UserOperation[](5);
    ops[0] = _operation(MANTECA_OWNER, NO_LOCK, new Call[](0));
    ops[1] = _operation(RAMP_OWNER, LOCK, new Call[](0));
    Call[] memory failing = new Call[](1);
    failing[0] = Call(address(usdc), 0, abi.encodeWithSignature("transfer(address,uint256)", acct("deployer"), 1));
    ops[2] = _operation(RAMP_OWNER, LOCK, failing);
    ops[3] = _operation(RAMP_OWNER, NO_LOCK, new Call[](0));
    ops[4] = _operation(STRANGER, LOCK, new Call[](0));
    IEntryPoint entryPoint = factory.ENTRYPOINT();
    address payable beneficiary = payable(acct("deployer"));
    vm.broadcast(beneficiary);
    entryPoint.handleOps(ops, beneficiary);
  }

  function _operation(uint256 ownerKey, uint256 nonceKey, Call[] memory calls)
    internal
    returns (UserOperation memory op)
  {
    PublicKey[] memory owners = new PublicKey[](1);
    owners[0] = PublicKey(uint256(uint160(vm.addr(ownerKey))), 0);
    address account = factory.getAddress(0, owners);
    if (account.code.length == 0) {
      vm.startBroadcast(acct("deployer"));
      factory.createAccount(0, owners);
      account.safeTransferETH(1 ether);
      vm.stopBroadcast();
    }
    op = UserOperation({
      sender: account,
      nonce: factory.ENTRYPOINT().getNonce(account, uint192(nonceKey)) + nonces[account][nonceKey],
      initCode: "",
      callData: abi.encodeCall(IStandardExecutor.executeBatch, (calls)),
      callGasLimit: 1_000_000,
      verificationGasLimit: 1_000_000,
      preVerificationGas: 100_000,
      maxFeePerGas: 1 gwei,
      maxPriorityFeePerGas: 1_000_000,
      paymasterAndData: "",
      signature: ""
    });
    ++nonces[account][nonceKey];
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(
      ownerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", factory.ENTRYPOINT().getUserOpHash(op)))
    );
    op.signature = abi.encodePacked(uint8(0), r, s, v);
  }

  function anvil2() external {
    address[] memory owners = new address[](1);
    owners[0] = bob;
    address swapper = acct("swapper");
    vm.startBroadcast(bob);
    usdc.mint(bob, 25e6);
    usdc.approve(swapper, 25e6);
    MockSwapper(payable(swapper))
      .startBridgeTokensViaMock(
        BridgeData({
          transactionId: keccak256("bob in"),
          bridge: "mock",
          integrator: "exa_app",
          referrer: address(0),
          sendingAssetId: address(usdc),
          receiver: factory.getAddress(0, owners.toPublicKeys()),
          minAmount: 25e6,
          destinationChainId: getChain("anvil").chainId,
          hasSourceSwaps: false,
          hasDestinationCall: false
        })
      );
    vm.stopBroadcast();
  }

  function _swapAndBridge() internal {
    address swapper = acct("swapper");
    vm.broadcast(bob);
    IStandardExecutor(address(bobAccount))
      .execute(
        address(bobAccount),
        0,
        abi.encodeCall(
          IExaAccount.swap,
          (
            IERC20(address(exa)),
            IERC20(address(usdc)),
            40e18,
            0,
            abi.encodeCall(MockSwapper.swapExactAmountIn, (address(exa), 40e18, address(usdc), 0, address(bobAccount)))
          )
        )
      );
    Call[] memory bridge = new Call[](2);
    bridge[0] = Call(address(exa), 0, abi.encodeCall(IERC20.approve, (swapper, 30e18)));
    bridge[1] = Call(
      swapper,
      0,
      abi.encodeCall(
        MockSwapper.startBridgeTokensViaMock,
        (BridgeData({
            transactionId: keccak256("bob"),
            bridge: "mock",
            integrator: "exa_app",
            referrer: address(0),
            sendingAssetId: address(exa),
            receiver: bob,
            minAmount: 30e18,
            destinationChainId: 1281,
            hasSourceSwaps: false,
            hasDestinationCall: false
          }))
      )
    );
    vm.broadcast(bob);
    IStandardExecutor(address(bobAccount)).executeBatch(bridge);
  }

  function _deploy(string memory name, bytes memory arguments) internal returns (address) {
    return _deploy(name, "1.0.0", arguments.length, arguments);
  }

  function _deploy(string memory name, uint256 length, bytes memory arguments) internal returns (address) {
    return _deploy(name, "1.0.0", length, arguments);
  }

  function _deploy(string memory name, string memory salt, bytes memory arguments) internal returns (address) {
    return _deploy(name, salt, arguments.length, arguments);
  }

  function _deploy(string memory name, string memory salt, uint256 length, bytes memory arguments)
    internal
    returns (address)
  {
    bytes memory code = bytes.concat(initCode(_release(name), length), arguments);
    vm.broadcast(acct("deployer"));
    return CREATE3_FACTORY.deploy(keccak256(abi.encode(name, salt)), code);
  }

  function _release(string memory name) internal pure returns (string memory) {
    return string.concat("@exactly/plugin@1.0.0:contracts/broadcast/", name, ".s.sol/10/run-latest.json");
  }

  function _liquidate(uint256 maturity) internal {
    address[] memory owners = new address[](1);
    owners[0] = vm.addr(0x11a);
    IExaAccount account = IExaAccount(factory.createAccount(0, owners.toPublicKeys()));
    vm.label(address(account), "liquidatedAccount");
    exa.mint(address(account), 100e18);
    account.poke(exaEXA);
    account.collectCredit(maturity, 300e6, block.timestamp, _issuerOp(account, 300e6, block.timestamp));
    (,,,, IPriceFeed priceFeed,) = auditor.markets(Market(address(exaEXA)));
    MockPriceFeed feed = MockPriceFeed(address(priceFeed));
    feed.push(1, block.timestamp, 2e18);
    usdc.mint(keeper, 1000e6);
    usdc.approve(address(exaUSDC), type(uint256).max);
    Market(address(exaUSDC)).liquidate(address(account), type(uint256).max, Market(address(exaEXA)));
    feed.push(1, block.timestamp, 5e18);
  }

  function _issuerOp(uint256 amount, uint256 timestamp) internal view returns (bytes memory signature) {
    return _issuerOp(bobAccount, amount, timestamp);
  }

  function _issuerOp(IExaAccount account, uint256 amount, uint256 timestamp)
    internal
    view
    returns (bytes memory signature)
  {
    return _sign(
      0x420,
      keccak256(
        abi.encodePacked(
          "\x19\x01",
          domainSeparator,
          keccak256(
            abi.encode(
              keccak256("Collection(address account,uint256 amount,uint40 timestamp)"), account, amount, timestamp
            )
          )
        )
      )
    );
  }

  function _sign(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
    return abi.encodePacked(r, s, v);
  }

  error DepositsNotEqual();
  error BelowMinimumK();
  error FactoryAlreadySet();
  error InsufficientLiquidity();
  error InsufficientLiquidityMinted();
  error InsufficientLiquidityBurned();
  error InsufficientOutputAmount();
  error InsufficientInputAmount();
  error IsPaused();
  error InvalidTo();
  error K();
  error NotEmergencyCouncil();
}
