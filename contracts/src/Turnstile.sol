// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISponsor} from "./interfaces/ISponsor.sol";
import {ISponsorRegistry} from "./interfaces/ISponsorRegistry.sol";

/// @title Turnstile
/// @notice A reusable sponsor-policy contract for Pharos Atlantic native sponsored
///         transactions (type 0x53). It answers one question: "should this sponsor
///         pay gas for this call?"
///
/// @dev    Design notes (the short version):
///         - Deterministic: no block.timestamp/number/hash, no external calls in willPay.
///         - Parallel-safe: willPay writes only the sender's own slots (budget + tx count).
///         - Declines return false (never revert) so eth_call previews can read the reason.
///         - Approved writes persist even if the target call later reverts — that is how
///           0x53 works, so the budget is reserved up front.
///         - msg.sender is the only identity that matters. A direct caller can only spend
///           their own pass.
///
///         Built for the Pharos "Build Gasless on Pharos" challenge (Track 1).
contract Turnstile is ISponsor {
    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    /// @notice Why a request was approved or refused. Index 0 is the only approval.
    enum Decision {
        Approved,           // 0
        Paused,             // 1
        WrongChain,         // 2
        SenderMismatch,     // 3  (ctx.sender != msg.sender)
        BadCallShape,       // 4  (not exactly one call, or calldata too short)
        TargetNotAllowed,   // 5
        SelectorNotAllowed, // 6
        ValueNotAllowed,    // 7
        GasLimitTooHigh,    // 8
        FeeCapTooHigh,      // 9
        NoPass,             // 10 (no budget / not granted)
        TxCountExceeded,    // 11
        BudgetExceeded      // 12
    }

    struct Rule {
        bool targetAllowed;
        bool allowAnySelector; // if true, any 4-byte selector on this target is allowed
    }

    // ---------------------------------------------------------------------
    // Immutable / config
    // ---------------------------------------------------------------------

    ISponsorRegistry public immutable registry;

    address public owner;
    address public operator;
    bool public paused;

    /// @notice Per-tx gas cap. 0 means "no cap" (not recommended).
    uint64 public maxGasLimitPerTx;
    /// @notice Per-tx maxFeePerGas cap. 0 means "no cap".
    uint256 public maxFeePerGasCap;
    /// @notice Max sponsored txs per sender. 0 means unlimited.
    uint32 public maxTxPerSender;
    /// @notice Whether sponsored calls may carry non-zero value.
    bool public allowValue;

    // target => rule
    mapping(address => Rule) public targetRule;
    // target => selector => allowed (used when allowAnySelector is false)
    mapping(address => mapping(bytes4 => bool)) public selectorAllowed;

    // ---------------------------------------------------------------------
    // Per-sender state (the only slots willPay writes)
    // ---------------------------------------------------------------------

    mapping(address => uint256) public remainingBudgetWei;
    mapping(address => uint32) public usedTxCount;
    mapping(address => bool) public granted;

    /// @notice Replay guard for batch top-ups.
    mapping(bytes32 => bool) public topUpApplied;

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------

    event PassGranted(address indexed account, uint256 budgetWei, uint32 maxTx);
    event GrantSkipped(address indexed account, uint256 existingBudgetWei);
    event PassToppedUp(bytes32 indexed batchId, address indexed account, uint256 addedWei, uint256 newBudgetWei);
    event TopUpBatchSkipped(bytes32 indexed batchId);
    event PassRevoked(address indexed account, uint256 forfeitedWei);
    event PassUsed(
        address indexed sender,
        address indexed target,
        bytes4 indexed selector,
        uint64 nonce,
        uint256 reservedWei,
        uint256 remainingWei,
        uint32 usedTx
    );

    event TargetRuleSet(address indexed target, bool allowed, bool allowAnySelector);
    event SelectorRuleSet(address indexed target, bytes4 indexed selector, bool allowed);
    event LimitsSet(uint64 maxGasLimitPerTx, uint256 maxFeePerGasCap, uint32 maxTxPerSender, bool allowValue);
    event PausedSet(bool paused);
    event OperatorSet(address indexed operator);
    event OwnerTransferred(address indexed previousOwner, address indexed newOwner);

    // ---------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------

    error NotOwner();
    error NotOperator();
    error ZeroAddress();
    error EmptyBatch();

    // ---------------------------------------------------------------------
    // Modifiers
    // ---------------------------------------------------------------------

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != owner && msg.sender != operator) revert NotOperator();
        _;
    }

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    /// @param registry_ SponsorRegistry address on Atlantic.
    /// @param operator_ Address allowed to manage passes/pausing (can be owner).
    /// @param maxGasLimitPerTx_ Per-tx gas limit cap (0 = no cap).
    /// @param maxFeePerGasCap_ Per-tx maxFeePerGas cap (0 = no cap).
    /// @param maxTxPerSender_ Max sponsored txs per sender (0 = unlimited).
    /// @param allowValue_ Whether to sponsor calls that carry native value.
    constructor(
        address registry_,
        address operator_,
        uint64 maxGasLimitPerTx_,
        uint256 maxFeePerGasCap_,
        uint32 maxTxPerSender_,
        bool allowValue_
    ) {
        if (registry_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        registry = ISponsorRegistry(registry_);
        owner = msg.sender;
        operator = operator_;
        maxGasLimitPerTx = maxGasLimitPerTx_;
        maxFeePerGasCap = maxFeePerGasCap_;
        maxTxPerSender = maxTxPerSender_;
        allowValue = allowValue_;
        paused = true; // deploy paused; fund the vault and set rules before opening
        emit OwnerTransferred(address(0), msg.sender);
        emit OperatorSet(operator_);
        emit LimitsSet(maxGasLimitPerTx_, maxFeePerGasCap_, maxTxPerSender_, allowValue_);
        emit PausedSet(true);
    }

    // ---------------------------------------------------------------------
    // Sponsorship (the hot path)
    // ---------------------------------------------------------------------

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external override returns (bool) {
        // The native frame calls willPay as the recovered sender.
        // A direct caller can only ever describe (and spend) itself.
        if (ctx.sender != msg.sender) return false;

        (Decision d, uint256 reserveWei, uint256 remainingWei) = _evaluate(ctx);
        if (d != Decision.Approved) return false;

        // Effects: only the sender's own slots. No shared writes.
        uint256 newRemaining = remainingWei - reserveWei;
        uint32 newCount = usedTxCount[msg.sender] + 1;
        remainingBudgetWei[msg.sender] = newRemaining;
        usedTxCount[msg.sender] = newCount;

        Call calldata c = ctx.calls[0];
        emit PassUsed(
            msg.sender,
            c.to,
            bytes4(c.data[:4]),
            ctx.nonce,
            reserveWei,
            newRemaining,
            newCount
        );
        return true;
    }

    /// @notice Read-only preview of the decision `willPay` would make for `ctx`.
    /// @dev    Tools use this to explain a decline before spending anyone's gas.
    ///         The result reflects current state; another tx in the same block can
    ///         change the outcome at execution time.
    function checkPayment(PaymentContext calldata ctx)
        external
        view
        returns (Decision decision, uint256 reserveWei, uint256 remainingWei)
    {
        return _evaluate(ctx);
    }

    function _evaluate(PaymentContext calldata ctx)
        internal
        view
        returns (Decision decision, uint256 reserveWei, uint256 remainingWei)
    {
        remainingWei = remainingBudgetWei[ctx.sender];

        if (paused) return (Decision.Paused, 0, remainingWei);
        if (ctx.chainId != block.chainid) return (Decision.WrongChain, 0, remainingWei);

        if (ctx.calls.length != 1) return (Decision.BadCallShape, 0, remainingWei);
        Call calldata c = ctx.calls[0];
        if (c.data.length < 4) return (Decision.BadCallShape, 0, remainingWei);

        Rule memory r = targetRule[c.to];
        if (!r.targetAllowed) return (Decision.TargetNotAllowed, 0, remainingWei);

        bytes4 sel = bytes4(c.data[:4]);
        if (!r.allowAnySelector && !selectorAllowed[c.to][sel]) {
            return (Decision.SelectorNotAllowed, 0, remainingWei);
        }

        if (!allowValue && c.value != 0) return (Decision.ValueNotAllowed, 0, remainingWei);
        if (maxGasLimitPerTx != 0 && ctx.gasLimit > maxGasLimitPerTx) {
            return (Decision.GasLimitTooHigh, 0, remainingWei);
        }
        if (maxFeePerGasCap != 0 && ctx.maxFeePerGas > maxFeePerGasCap) {
            return (Decision.FeeCapTooHigh, 0, remainingWei);
        }

        // No pass / no budget.
        if (!granted[ctx.sender] || remainingWei == 0) {
            return (Decision.NoPass, 0, remainingWei);
        }
        if (maxTxPerSender != 0 && usedTxCount[ctx.sender] >= maxTxPerSender) {
            return (Decision.TxCountExceeded, 0, remainingWei);
        }

        // Reserve the worst case up front. Actual settlement happens at block end
        // (gasUsed * effectiveGasPrice), but we can't know gasUsed here.
        reserveWei = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        if (reserveWei == 0 || reserveWei > remainingWei) {
            return (Decision.BudgetExceeded, reserveWei, remainingWei);
        }

        return (Decision.Approved, reserveWei, remainingWei);
    }

    // ---------------------------------------------------------------------
    // Pass management (operator)
    // ---------------------------------------------------------------------

    /// @notice Grant a pass once per account. Re-running a grant does NOT restore
    ///         a spent budget — that is intentional (prevents accidental resets).
    function grantPass(address account, uint256 budgetWei) external onlyOperator {
        if (account == address(0)) revert ZeroAddress();
        if (granted[account]) {
            emit GrantSkipped(account, remainingBudgetWei[account]);
            return;
        }
        granted[account] = true;
        remainingBudgetWei[account] = budgetWei;
        emit PassGranted(account, budgetWei, maxTxPerSender);
    }

    /// @notice Batch version of grantPass. Skips already-granted accounts.
    function grantPassBatch(address[] calldata accounts, uint256 budgetWei) external onlyOperator {
        if (accounts.length == 0) revert EmptyBatch();
        for (uint256 i = 0; i < accounts.length; i++) {
            address account = accounts[i];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (account == address(0)) revert ZeroAddress();
            if (granted[account]) {
                emit GrantSkipped(account, remainingBudgetWei[account]);
                continue;
            }
            granted[account] = true;
            remainingBudgetWei[account] = budgetWei;
            emit PassGranted(account, budgetWei, maxTxPerSender);
        }
    }

    /// @notice Add budget once per `batchId`. Replaying the same batch is a no-op.
    ///         Use this when you mean "top up", not "reset".
    function topUpPasses(bytes32 batchId, address[] calldata accounts, uint256 addWei) external onlyOperator {
        if (accounts.length == 0) revert EmptyBatch();
        if (topUpApplied[batchId]) {
            emit TopUpBatchSkipped(batchId);
            return;
        }
        topUpApplied[batchId] = true;
        for (uint256 i = 0; i < accounts.length; i++) {
            address account = accounts[i];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (account == address(0)) revert ZeroAddress();
            granted[account] = true;
            uint256 next = remainingBudgetWei[account] + addWei;
            remainingBudgetWei[account] = next;
            emit PassToppedUp(batchId, account, addWei, next);
        }
    }

    /// @notice Revoke a pass (sets budget to zero). Re-granting is blocked by grant-once;
    ///         use topUpPasses with a fresh batchId to restore.
    function revokePass(address account) external onlyOperator {
        uint256 forfeited = remainingBudgetWei[account];
        granted[account] = true; // block silent re-grant
        remainingBudgetWei[account] = 0;
        emit PassRevoked(account, forfeited);
    }

    function revokePassBatch(address[] calldata accounts) external onlyOperator {
        if (accounts.length == 0) revert EmptyBatch();
        for (uint256 i = 0; i < accounts.length; i++) {
            address account = accounts[i];
            uint256 forfeited = remainingBudgetWei[account];
            granted[account] = true;
            remainingBudgetWei[account] = 0;
            emit PassRevoked(account, forfeited);
        }
    }

    // ---------------------------------------------------------------------
    // Rules (owner)
    // ---------------------------------------------------------------------

    function setTargetRule(address target, bool allowed, bool allowAnySelector_) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        targetRule[target] = Rule({targetAllowed: allowed, allowAnySelector: allowAnySelector_});
        emit TargetRuleSet(target, allowed, allowAnySelector_);
    }

    function setSelectorAllowed(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        selectorAllowed[target][selector] = allowed;
        emit SelectorRuleSet(target, selector, allowed);
    }

    function setLimits(
        uint64 maxGasLimitPerTx_,
        uint256 maxFeePerGasCap_,
        uint32 maxTxPerSender_,
        bool allowValue_
    ) external onlyOwner {
        maxGasLimitPerTx = maxGasLimitPerTx_;
        maxFeePerGasCap = maxFeePerGasCap_;
        maxTxPerSender = maxTxPerSender_;
        allowValue = allowValue_;
        emit LimitsSet(maxGasLimitPerTx_, maxFeePerGasCap_, maxTxPerSender_, allowValue_);
    }

    /// @notice Operator can pause (emergency). Only owner can unpause.
    function setPaused(bool paused_) external {
        if (paused_) {
            if (msg.sender != owner && msg.sender != operator) revert NotOperator();
        } else {
            if (msg.sender != owner) revert NotOwner();
        }
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnerTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ---------------------------------------------------------------------
    // Vault (owner) — the sponsor's gas money lives in SponsorRegistry
    // ---------------------------------------------------------------------

    /// @notice Set the registry gas-price cap for this sponsor.
    /// @dev    Raising it also raises the registry water level.
    function setVaultMaxGasPrice(uint256 priceWei) external onlyOwner {
        registry.setMaxGasPrice(priceWei);
    }

    /// @notice Lock `msg.value` in the registry for this sponsor.
    /// @dev    Set the gas-price cap first.
    function fundAndLock() external payable onlyOwner {
        registry.lockFor{value: msg.value}(address(this));
    }

    /// @notice Start a full exit. Sponsorship stops while the exit is pending.
    function requestVaultExit() external onlyOwner {
        registry.withdraw(registry.lockedBalanceOf(address(this)));
    }

    /// @notice Claim the exit after the registry delay, forward to owner.
    function claimVaultExit() external onlyOwner {
        registry.claim();
        _sweep(payable(owner));
    }

    /// @notice Sweep any native balance held by this contract.
    function sweep(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _sweep(to);
    }

    function _sweep(address payable to) internal {
        uint256 amount = address(this).balance;
        if (amount == 0) return;
        // forge-lint: disable-next-line(arbitrary-send-eth)
        (bool ok,) = to.call{value: amount}("");
        require(ok, "sweep failed");
    }

    /// @dev Accept registry claims.
    receive() external payable {}

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function lockedBalance() external view returns (uint256) {
        return registry.lockedBalanceOf(address(this));
    }

    function vaultStatus()
        external
        view
        returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)
    {
        lockedWei = registry.lockedBalanceOf(address(this));
        maxGasPriceWei = registry.maxGasPriceOf(address(this));
        (pendingExitWei, exitReadyBlock) = registry.withdrawalOf(address(this));
    }

    function passOf(address account)
        external
        view
        returns (bool isGranted, uint256 budgetWei, uint32 txUsed, uint32 txMax)
    {
        return (granted[account], remainingBudgetWei[account], usedTxCount[account], maxTxPerSender);
    }

    // ---------------------------------------------------------------------
    // ERC-165
    // ---------------------------------------------------------------------

    /// @notice Reports support for ERC-165 and ISponsor (willPay selector 0x1e0cf379).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(ISponsor).interfaceId || interfaceId == 0x01ffc9a7;
    }
}
