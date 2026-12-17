// SPDX-License-Identifier: GPL-2.0-or-later
// VENDORED from morpho-org/vault-v2 @ 042c0a4a947e0549cf2d20234134e7bc10e6cfdd
// (src/interfaces/IERC20.sol), trimmed to the read the lenses make.
pragma solidity >=0.5.0;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}
