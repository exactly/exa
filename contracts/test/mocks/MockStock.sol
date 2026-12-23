// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.0;

import { ERC20 } from "solady/tokens/ERC20.sol";

contract MockStock is ERC20 {
  function mint(address to, uint256 value) external {
    _mint(to, value);
  }

  function multiplier() external pure returns (uint256) {
    return 1.5e18;
  }

  function name() public pure override returns (string memory) {
    return "Acme Inc.";
  }

  function symbol() public pure override returns (string memory) {
    return "ACMEc";
  }

  function decimals() public pure override returns (uint8) {
    return 8;
  }
}
