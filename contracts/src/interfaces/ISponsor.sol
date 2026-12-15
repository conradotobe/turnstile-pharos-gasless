// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Pharos Atlantic native sponsorship interface (v0.19.0).
/// @dev Selector: 0x1e0cf379 for
///      willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))
///      The node builds the context from the signed 0x53 transaction and calls willPay as the sender.
interface ISponsor {
    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    struct PaymentContext {
        uint256 chainId;
        address sender;
        uint64 nonce;
        uint64 gasLimit;
        uint256 maxFeePerGas;
        uint256 effectivePriorityFeePerGas;
        Call[] calls;
        bytes payerData;
    }

    /// @notice Decide whether this sponsor will pay gas for `ctx`.
    /// @dev Return canonical true (32 bytes, last byte 0x01) to approve.
    ///      Any other return / revert / out-of-gas means decline.
    ///      State writes persist only on the true path; a declined frame rolls back.
    ///      Approved writes persist even if the target call later reverts.
    function willPay(PaymentContext calldata ctx) external returns (bool);
}
