// SPDX-License-Identifier: MIT
// VENDORED from morpho-org/morpho-blue @ 4b4fe79f8fe7d42fbd28df898ad28788aa51eaf3 (src/interfaces/IIrm.sol),
// verbatim apart from importing the structs from this package's ../interfaces/IMorpho.sol.
pragma solidity >=0.8.0;

import {MarketParams, Market} from "../interfaces/IMorpho.sol";

/// @title IIrm
/// @author Morpho Labs
/// @custom:contact security@morpho.org
/// @notice Interface that Interest Rate Models (IRMs) used by Morpho must implement.
interface IIrm {
    /// @notice Returns the borrow rate per second (scaled by WAD) of the market `marketParams`.
    /// @dev Assumes that `market` corresponds to `marketParams`.
    function borrowRate(MarketParams memory marketParams, Market memory market) external returns (uint256);

    /// @notice Returns the borrow rate per second (scaled by WAD) of the market `marketParams` without modifying any
    /// storage.
    /// @dev Assumes that `market` corresponds to `marketParams`.
    function borrowRateView(MarketParams memory marketParams, Market memory market) external view returns (uint256);
}
