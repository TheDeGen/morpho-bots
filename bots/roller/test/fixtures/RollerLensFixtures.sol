// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.24;

import {CollateralParams, Market} from "@repo/contracts/solidity/interfaces/IMidnight.sol";
import {MarketParams} from "@repo/contracts/solidity/interfaces/IMorpho.sol";

/// A Midnight that knows one market and burns all gas for another.
contract MidnightFixture {
    bytes32 public constant CREATED = bytes32(uint256(1));
    bytes32 public constant GAS_BURNER = bytes32(uint256(2));

    mapping(address => uint128) public collateralBitmap_;

    function setCollateralBitmap(address user, uint128 bitmap) external {
        collateralBitmap_[user] = bitmap;
    }

    function toMarket(bytes32 id) external view returns (Market memory market) {
        if (id == GAS_BURNER) {
            uint256 spin;
            while (gasleft() > 0) {
                spin++;
            }
        }
        market.chainId = block.chainid;
        market.midnight = address(this);
        market.loanToken = address(0x1111);
        market.collateralParams = new CollateralParams[](2);
        market.collateralParams[0] = CollateralParams(address(0x2222), 1e18, 0, address(0x4444));
        market.collateralParams[1] = CollateralParams(address(0x3333), 86e16, 3, address(0x4444));
        market.maturity = 1_795_791_600;
        market.rcfThreshold = 1;
    }

    function liquidationLocked(bytes32, address) external pure returns (bool) {
        return false;
    }

    function debt(bytes32, address) external pure returns (uint128) {
        return 13_132_618;
    }

    function collateralBitmap(bytes32, address user) external view returns (uint128) {
        return collateralBitmap_[user];
    }

    function collateral(bytes32, address, uint256 index) external pure returns (uint128) {
        return uint128(21_000 + index);
    }

    function isAuthorized(address, address) external pure returns (bool) {
        return true;
    }
}

/// A Blue that lends 600 of its 1000 supplied assets in every market.
contract BlueFixture {
    function idToMarketParams(bytes32) external pure returns (MarketParams memory) {
        return MarketParams(address(0x1111), address(0x3333), address(0x4444), address(0x5555), 86e16);
    }

    function market(bytes32)
        external
        pure
        returns (uint128, uint128, uint128, uint128, uint128, uint128)
    {
        return (1_000, 1_000e6, 600, 600e6, 1, 0);
    }

    function isAuthorized(address, address) external pure returns (bool) {
        return true;
    }
}

contract RollingFixture {
    address public immutable MIDNIGHT;
    address public immutable BLUE;

    mapping(address => mapping(bytes32 => bool)) public isConfig;

    constructor(address midnight, address blue) {
        MIDNIGHT = midnight;
        BLUE = blue;
    }
}
