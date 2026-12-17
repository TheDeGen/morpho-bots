// SPDX-License-Identifier: GPL-2.0-or-later
// The first MorphoMarketV1Adapter, which vault-v2 later replaced by MorphoMarketV1AdapterV2 and
// whose interface no longer exists upstream. VENDORED from morpho-org/sdks @
// e9ae0c5c8501234fbb214f235c82358c5e36cf9f
// (packages/blue-sdk-viem/contracts/vault-v2/interfaces/IMorphoMarketV1Adapter.sol), trimmed to the
// reads the lenses make.
pragma solidity >=0.5.0;

import {MarketParams} from "../interfaces/IMorpho.sol";

interface IMorphoMarketV1Adapter {
    function marketParamsList(uint256 index) external view returns (MarketParams calldata);
    function marketParamsListLength() external view returns (uint256);
}
