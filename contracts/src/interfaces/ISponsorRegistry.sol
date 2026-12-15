// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal SponsorRegistry surface used by a sponsor contract on Pharos Atlantic.
interface ISponsorRegistry {
    function lock() external payable;
    function lockFor(address sponsor) external payable;
    function lockedBalanceOf(address sponsor) external view returns (uint256);
    function setMaxGasPrice(uint256 maxGasPrice) external;
    function maxGasPriceOf(address sponsor) external view returns (uint256);
    /// @dev Full exit only. Sponsorship stops while an exit is pending.
    function withdraw(uint256 amount) external;
    /// @dev Callable after getWithdrawDelayBlocks() blocks have passed since withdraw().
    function claim() external;
    function withdrawalOf(address sponsor) external view returns (uint256 amount, uint256 readyBlock);
    function getWithdrawDelayBlocks() external view returns (uint256);
}
