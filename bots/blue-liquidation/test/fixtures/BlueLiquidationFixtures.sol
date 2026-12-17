// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.24;

import {MarketParams, Market, Position} from "@repo/contracts/solidity/interfaces/IMorpho.sol";

/// Blue's `market` and `position` reads over state a test writes directly.
contract MorphoFixture {
    mapping(bytes32 => Market) internal markets;
    mapping(bytes32 => mapping(address => Position)) internal positions;

    function setMarket(bytes32 id, Market calldata m) external {
        markets[id] = m;
    }

    function setPosition(bytes32 id, address user, Position calldata p) external {
        positions[id][user] = p;
    }

    function market(bytes32 id) external view returns (Market memory) {
        return markets[id];
    }

    function position(bytes32 id, address user) external view returns (Position memory) {
        return positions[id][user];
    }
}

/// An oracle and an IRM in one, answering `value` or burning all its gas as `mode` says.
contract DependencyFixture {
    uint256 public constant ANSWER = 0;
    uint256 public constant BURN_GAS = 1;

    uint256 internal mode;
    uint256 internal value;

    function set(uint256 mode_, uint256 value_) external {
        mode = mode_;
        value = value_;
    }

    function price() external view returns (uint256) {
        return answer();
    }

    function borrowRateView(MarketParams memory, Market memory) external view returns (uint256) {
        return answer();
    }

    function answer() internal view returns (uint256) {
        if (mode == BURN_GAS) {
            uint256 spins;
            while (gasleft() > 0) spins++;
        }
        return value;
    }
}
