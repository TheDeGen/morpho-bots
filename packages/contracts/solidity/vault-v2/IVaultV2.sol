// SPDX-License-Identifier: GPL-2.0-or-later
// VENDORED from morpho-org/vault-v2 @ 042c0a4a947e0549cf2d20234134e7bc10e6cfdd
// (src/interfaces/IVaultV2.sol and the `IERC4626` it extends), trimmed to the reads the lenses make.
pragma solidity >=0.5.0;

interface IVaultV2 {
    function asset() external view returns (address);
    function totalAssets() external view returns (uint256);
    function isAllocator(address account) external view returns (bool);
    function adapters(uint256 index) external view returns (address);
    function adaptersLength() external view returns (uint256);
    function allocation(bytes32 id) external view returns (uint256);
    function absoluteCap(bytes32 id) external view returns (uint256);
    function relativeCap(bytes32 id) external view returns (uint256);
}
