// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.20;

contract MockUniversalResolver {
  address internal constant TARGET = address(0xdEaD);

  function resolveWithGateways(bytes calldata name, bytes calldata data, string[] calldata)
    external
    view
    returns (bytes memory result, address resolver)
  {
    if (keccak256(name) != keccak256("\x04dead\x04test\x00")) revert ResolverNotFound(name);
    return (bytes4(data) == IAddressResolver.addr.selector ? abi.encode(TARGET) : abi.encode(bytes("")), address(this));
  }

  function reverseWithGateways(bytes calldata account, uint256 coinType, string[] calldata)
    external
    view
    returns (string memory name, address resolver, address reverseResolver)
  {
    if (coinType != 60 || keccak256(account) != keccak256(abi.encodePacked(TARGET))) {
      return ("", address(0), address(this));
    }
    return ("dead.test", address(this), address(this));
  }
}

interface IAddressResolver {
  function addr(bytes32 node) external view returns (address);
}

error ResolverNotFound(bytes name);
