// SPDX-License-Identifier: GPL-2.0-or-later
// VENDORED from morpho-org/metamorpho @ 40b9141a3896d0acdb173d3b145b350b4c5f9312
// (src/v1.0/interfaces/IMetaMorpho.sol), trimmed to the reads the lenses make: `owner` from
// `IOwnable`, the allocator and withdraw-queue views from `IMetaMorphoBase`, and `config` from
// `IMetaMorphoStaticTyping`, which returns the flat tuple. `Id` is `bytes32`, as in
// ../interfaces/IMorpho.sol.
pragma solidity >=0.5.0;

interface IMetaMorpho {
    function owner() external view returns (address);
    function curator() external view returns (address);
    function isAllocator(address target) external view returns (bool);
    function withdrawQueue(uint256) external view returns (bytes32);
    function withdrawQueueLength() external view returns (uint256);
    function config(bytes32) external view returns (uint184 cap, bool enabled, uint64 removableAt);
}
