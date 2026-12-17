// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.19;

// Factory-verified adapter generations; anything else (e.g. a MorphoVaultV1Adapter) stays UNKNOWN
// and the fetcher fails the vault loud.
library AdapterKind {
    uint8 internal constant UNKNOWN = 0;
    uint8 internal constant MARKET_V1 = 1;
    uint8 internal constant MARKET_V1_V2 = 2;
}
