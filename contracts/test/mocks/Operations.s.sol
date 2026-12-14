// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { IEntryPoint } from "modular-account/src/interfaces/erc4337/IEntryPoint.sol";

import { Call, IStandardExecutor } from "modular-account-libs/interfaces/IStandardExecutor.sol";
import { UserOperation } from "modular-account-libs/interfaces/UserOperation.sol";

import { SafeTransferLib } from "solady/utils/SafeTransferLib.sol";

import { PublicKey } from "webauthn-owner-plugin/IWebauthnOwnerPlugin.sol";

import { BaseScript } from "../../script/Base.s.sol";
import { ExaAccountFactory } from "../../src/ExaAccountFactory.sol";
import { ExaPlugin } from "../../src/ExaPlugin.sol";

contract OperationsScript is BaseScript {
  using SafeTransferLib for address;

  uint256 internal constant MANTECA_OWNER = 0xabc;
  uint256 internal constant RAMP_OWNER = 0xdef;
  uint256 internal constant STRANGER = 0xa11;
  uint256 internal constant NO_LOCK = 0;
  uint256 internal constant LOCK = uint256(uint64(bytes8("exa"))) << 128 | 0x8d0f05d6fb174adc8003de9a0ec9c77a;

  ExaAccountFactory internal factory;
  mapping(address account => mapping(uint256 key => uint256 count)) internal nonces;

  function run() external {
    ExaPlugin exaPlugin = ExaPlugin(payable(broadcast("ExaPlugin")));
    factory = ExaAccountFactory(
      payable(create3Address(
          acct("admin"), keccak256(abi.encode(exaPlugin.pluginMetadata().name, exaPlugin.pluginMetadata().version))
        ))
    );
    address usdc = protocol("USDC");

    UserOperation[] memory ops = new UserOperation[](5);
    ops[0] = operation(MANTECA_OWNER, NO_LOCK, new Call[](0));
    ops[1] = operation(RAMP_OWNER, LOCK, new Call[](0));
    Call[] memory failing = new Call[](1);
    failing[0] = Call(usdc, 0, abi.encodeWithSignature("transfer(address,uint256)", acct("deployer"), 1));
    ops[2] = operation(RAMP_OWNER, LOCK, failing);
    ops[3] = operation(RAMP_OWNER, NO_LOCK, new Call[](0));
    ops[4] = operation(STRANGER, LOCK, new Call[](0));
    IEntryPoint entryPoint = factory.ENTRYPOINT();
    address payable beneficiary = payable(acct("deployer"));
    vm.broadcast(beneficiary);
    entryPoint.handleOps(ops, beneficiary);
  }

  function operation(uint256 ownerKey, uint256 nonceKey, Call[] memory calls)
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
}
