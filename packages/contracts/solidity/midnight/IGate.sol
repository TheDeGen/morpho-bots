// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Morpho Association
//
// VENDORED from morpho-org/midnight @ 804b2a44702a29cb14883b93d6a1d6a70d81458e (src/interfaces/IGate.sol),
// verbatim.
pragma solidity >=0.8.0;

interface IEnterGate {
    function canIncreaseCredit(address account) external view returns (bool);
    function canIncreaseDebt(address account) external view returns (bool);
}

interface ILiquidatorGate {
    function canLiquidate(address account) external view returns (bool);
}
