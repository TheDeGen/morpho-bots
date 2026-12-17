// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.24;

import {CollateralParams, Market} from "@repo/contracts/solidity/interfaces/IMidnight.sol";

/// The five Midnight reads the liquidation lens makes, over state a test sets directly.
contract MockMidnight {
    error MarketNotCreated();

    mapping(bytes32 => bool) internal created;
    mapping(bytes32 => Market) internal markets;
    mapping(bytes32 => mapping(address => uint128)) public debt;
    mapping(bytes32 => mapping(address => bool)) public liquidationLocked;
    mapping(bytes32 => mapping(address => uint128)) public collateralBitmap;
    mapping(bytes32 => mapping(address => mapping(uint256 => uint128))) public collateral;

    function setMarket(bytes32 id, Market calldata market) external {
        created[id] = true;
        Market storage stored = markets[id];
        stored.chainId = market.chainId;
        stored.midnight = market.midnight;
        stored.loanToken = market.loanToken;
        for (uint256 i = 0; i < market.collateralParams.length; i++) {
            stored.collateralParams.push(market.collateralParams[i]);
        }
        stored.maturity = market.maturity;
        stored.rcfThreshold = market.rcfThreshold;
        stored.enterGate = market.enterGate;
        stored.liquidatorGate = market.liquidatorGate;
    }

    function setPosition(bytes32 id, address user, uint128 debt_, bool locked, uint128[] calldata amounts)
        external
    {
        debt[id][user] = debt_;
        liquidationLocked[id][user] = locked;
        uint128 bitmap;
        for (uint256 i = 0; i < amounts.length; i++) {
            collateral[id][user][i] = amounts[i];
            if (amounts[i] != 0) bitmap |= uint128(1) << i;
        }
        collateralBitmap[id][user] = bitmap;
    }

    /// Sets a bitmap the amounts don't imply, such as a bit past the market's collateral list.
    function setBitmap(bytes32 id, address user, uint128 bitmap) external {
        collateralBitmap[id][user] = bitmap;
    }

    function toMarket(bytes32 id) external view returns (Market memory) {
        if (!created[id]) revert MarketNotCreated();
        return markets[id];
    }
}

/// An oracle that answers `price_`, or burns every unit of gas it is given.
contract MockOracle {
    uint256 internal immutable price_;
    bool internal immutable burnsGas;

    constructor(uint256 price__, bool burnsGas_) {
        price_ = price__;
        burnsGas = burnsGas_;
    }

    function price() external view returns (uint256) {
        if (burnsGas) {
            while (gasleft() > 0) {}
        }
        return price_;
    }
}

/// A liquidator gate that is down.
contract RevertingGate {
    function canLiquidate(address) external pure returns (bool) {
        revert("gate down");
    }
}
