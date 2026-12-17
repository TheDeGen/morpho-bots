// SPDX-License-Identifier: GPL-2.0-or-later
// VENDORED from morpho-org/morpho-blue @ 4b4fe79f8fe7d42fbd28df898ad28788aa51eaf3
// (src/interfaces/IMorpho.sol), trimmed to the reads the lenses make through Blue's static typing:
// `isAuthorized` from `IMorphoBase` and `market` from `IMorphoStaticTyping`, which returns the flat
// tuple and so declares no `Market` struct, for a lens that also names Midnight's `Market`. `Id` is
// `bytes32`, as in ../interfaces/IMorpho.sol.
pragma solidity >=0.5.0;

interface IMorphoStaticTyping {
    function isAuthorized(address authorizer, address authorized) external view returns (bool);

    function market(bytes32 id)
        external
        view
        returns (
            uint128 totalSupplyAssets,
            uint128 totalSupplyShares,
            uint128 totalBorrowAssets,
            uint128 totalBorrowShares,
            uint128 lastUpdate,
            uint128 fee
        );
}
