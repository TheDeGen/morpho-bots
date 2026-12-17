// SPDX-License-Identifier: GPL-2.0-or-later
// VENDORED from morpho-org/vault-v2 @ 042c0a4a947e0549cf2d20234134e7bc10e6cfdd
// (src/adapters/interfaces/IMorphoMarketV1AdapterV2.sol), trimmed to the reads the lenses make.
pragma solidity >=0.5.0;

interface IMorphoMarketV1AdapterV2 {
    function marketIds(uint256 index) external view returns (bytes32);
    function supplyShares(bytes32 marketId) external view returns (uint256);
    function marketIdsLength() external view returns (uint256);
}
