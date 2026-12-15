// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title SignalBoard
/// @notice A tiny on-chain message board used as the demo target for Turnstile.
///
/// @dev    The point isn't the board — it's the flow: a user activates once,
///         then posts gasless through a sponsor. Because this is a normal call,
///         msg.sender is still the real user (not the sponsor, not a relayer).
///         That's the Pharos 0x53 model in one sentence.
contract SignalBoard {
    struct Signal {
        address author;
        uint40 timestamp;
        string message;
    }

    Signal[] private _signals;

    event SignalPosted(address indexed author, uint256 indexed id, string message);

    error EmptyMessage();
    error MessageTooLong();

    /// @notice Post a short signal. Reverts on empty/too-long messages.
    /// @dev    Keep messages short — this is a demo, not a blog.
    function post(string calldata message) external returns (uint256 id) {
        bytes memory raw = bytes(message);
        if (raw.length == 0) revert EmptyMessage();
        if (raw.length > 280) revert MessageTooLong();

        id = _signals.length;
        _signals.push(Signal({
            author: msg.sender,
            // forge-lint: disable-next-line(unsafe-typecast)
            timestamp: uint40(block.timestamp),
            message: message
        }));
        emit SignalPosted(msg.sender, id, message);
    }

    function total() external view returns (uint256) {
        return _signals.length;
    }

    function get(uint256 id) external view returns (address author, uint40 timestamp, string memory message) {
        Signal storage s = _signals[id];
        return (s.author, s.timestamp, s.message);
    }
}
