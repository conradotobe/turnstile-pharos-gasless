// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Turnstile} from "../src/Turnstile.sol";
import {ISponsor} from "../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";

/// @dev Minimal registry mock. Just enough to test vault helpers.
contract MockRegistry is ISponsorRegistry {
    mapping(address => uint256) public locked;
    mapping(address => uint256) public maxGasPrice;
    mapping(address => uint256) public pendingAmount;
    mapping(address => uint256) public pendingReadyBlock;
    uint256 public delayBlocks = 256;

    function lock() external payable {
        locked[msg.sender] += msg.value;
    }

    function lockFor(address sponsor) external payable {
        locked[sponsor] += msg.value;
    }

    function lockedBalanceOf(address sponsor) external view returns (uint256) {
        return locked[sponsor];
    }

    function setMaxGasPrice(uint256 price) external {
        maxGasPrice[msg.sender] = price;
    }

    function maxGasPriceOf(address sponsor) external view returns (uint256) {
        return maxGasPrice[sponsor];
    }

    function withdraw(uint256 amount) external {
        require(locked[msg.sender] >= amount, "insufficient");
        locked[msg.sender] -= amount;
        pendingAmount[msg.sender] = amount;
        pendingReadyBlock[msg.sender] = block.number + delayBlocks;
    }

    function claim() external {
        uint256 amount = pendingAmount[msg.sender];
        require(amount > 0, "nothing");
        require(block.number >= pendingReadyBlock[msg.sender], "not ready");
        pendingAmount[msg.sender] = 0;
        pendingReadyBlock[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
    }

    function withdrawalOf(address sponsor) external view returns (uint256 amount, uint256 readyBlock) {
        return (pendingAmount[sponsor], pendingReadyBlock[sponsor]);
    }

    function getWithdrawDelayBlocks() external view returns (uint256) {
        return delayBlocks;
    }

    receive() external payable {}
}

/// @dev Tiny target app used in tests. `ping(uint256)` reverts on 0, like the challenge ReferenceApp.
contract PingTarget {
    uint256 public pings;
    event Pinged(address indexed caller, uint256 n);

    function ping(uint256 n) external returns (uint256) {
        require(n != 0, "ZeroInput()");
        pings += 1;
        emit Pinged(msg.sender, n);
        return n;
    }

    function other() external pure returns (uint256) {
        return 7;
    }
}

contract TurnstileTest is Test {
    Turnstile public gate;
    MockRegistry public registry;
    PingTarget public target;

    address public owner;
    address public operator = address(0xBEEF);
    address public alice = address(0xA11CE); // has a pass
    address public bob = address(0xB0B);     // has a pass
    address public carol = address(0xCA201);  // no pass

    // The test contract is the owner (deployer).
    receive() external payable {}

    uint64 constant GAS_CAP = 300_000;
    uint256 constant FEE_CAP = 20 gwei;
    uint32 constant MAX_TX = 5;
    uint256 constant PASS_BUDGET = 0.01 ether; // 0.01 PROS worth of reservation room

    function setUp() public {
        owner = address(this);
        registry = new MockRegistry();
        target = new PingTarget();
        gate = new Turnstile(address(registry), operator, GAS_CAP, FEE_CAP, MAX_TX, false);

        // Allow the demo target.ping(uint256)
        gate.setTargetRule(address(target), true, false);
        gate.setSelectorAllowed(address(target), PingTarget.ping.selector, true);

        // Grant Alice and Bob a pass. Carol gets nothing.
        gate.grantPass(alice, PASS_BUDGET);
        gate.grantPass(bob, PASS_BUDGET);

        gate.setPaused(false);
    }

    // -----------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------

    function _ctx(
        address sender,
        uint64 gasLimit,
        uint256 maxFee,
        address to,
        uint256 value,
        bytes memory data
    ) internal view returns (ISponsor.PaymentContext memory ctx) {
        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: to, value: value, data: data});
        ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: 0,
            gasLimit: gasLimit,
            maxFeePerGas: maxFee,
            effectivePriorityFeePerGas: 0,
            calls: calls,
            payerData: ""
        });
    }

    function _ctxFor(address sender, uint256 n) internal view returns (ISponsor.PaymentContext memory) {
        return _ctx(sender, 100_000, 10 gwei, address(target), 0, abi.encodeCall(PingTarget.ping, (n)));
    }

    /// @dev Call willPay as `sender` (prank) with a context that names `sender`.
    function _willPayAs(address sender, ISponsor.PaymentContext memory ctx) internal returns (bool) {
        vm.prank(sender);
        return gate.willPay(ctx);
    }

    // -----------------------------------------------------------------
    // Happy path
    // -----------------------------------------------------------------

    function test_approves_valid_call_and_reserves_budget() public {
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        uint256 reserve = uint256(ctx.gasLimit) * ctx.maxFeePerGas; // 100k * 10 gwei = 0.001 ether

        vm.prank(alice);
        bool ok = gate.willPay(ctx);

        assertTrue(ok);
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve);
        assertEq(gate.usedTxCount(alice), 1);
    }

    function test_approval_emits_pass_used() public {
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        uint256 reserve = uint256(ctx.gasLimit) * ctx.maxFeePerGas;

        vm.expectEmit(true, true, true, true);
        emit Turnstile.PassUsed(
            alice,
            address(target),
            PingTarget.ping.selector,
            0,
            reserve,
            PASS_BUDGET - reserve,
            1
        );
        vm.prank(alice);
        gate.willPay(ctx);
    }

    function test_multiple_calls_deplete_budget() public {
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        uint256 reserve = uint256(ctx.gasLimit) * ctx.maxFeePerGas;

        for (uint32 i = 1; i <= 3; i++) {
            ctx.nonce = uint64(i - 1);
            vm.prank(alice);
            assertTrue(gate.willPay(ctx));
            assertEq(gate.usedTxCount(alice), i);
            assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve * i);
        }
    }

    // -----------------------------------------------------------------
    // Identity / isolation
    // -----------------------------------------------------------------

    function test_denies_sender_mismatch() public {
        // Carol calls willPay but claims to be Alice. Must be refused.
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        uint256 aliceBudgetBefore = gate.remainingBudgetWei(alice);

        vm.prank(carol);
        bool ok = gate.willPay(ctx);

        assertFalse(ok);
        assertEq(gate.remainingBudgetWei(alice), aliceBudgetBefore, "alice budget must not move");
        assertEq(gate.usedTxCount(alice), 0);
    }

    function test_direct_call_cannot_spend_someone_elses_pass() public {
        // Even the owner can't spend Alice's pass by calling directly.
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        vm.prank(owner);
        bool ok = gate.willPay(ctx);
        assertFalse(ok);
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET);
    }

    function test_carol_has_no_pass() public {
        ISponsor.PaymentContext memory ctx = _ctxFor(carol, 1);
        vm.prank(carol);
        assertFalse(gate.willPay(ctx));
    }

    // -----------------------------------------------------------------
    // Call tampering / policy rules
    // -----------------------------------------------------------------

    function test_denies_wrong_target() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, 100_000, 10 gwei, address(0xDEAD), 0, abi.encodeCall(PingTarget.ping, (1)));
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_wrong_selector() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, 100_000, 10 gwei, address(target), 0, abi.encodeCall(PingTarget.other, ()));
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_nonzero_value() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, 100_000, 10 gwei, address(target), 1, abi.encodeCall(PingTarget.ping, (1)));
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_oversized_gas_limit() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, uint64(GAS_CAP) + 1, 10 gwei, address(target), 0, abi.encodeCall(PingTarget.ping, (1)));
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_fee_cap_too_high() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, 100_000, FEE_CAP + 1, address(target), 0, abi.encodeCall(PingTarget.ping, (1)));
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_bad_call_shape_zero_calls() public {
        ISponsor.Call[] memory calls = new ISponsor.Call[](0);
        ISponsor.PaymentContext memory ctx = ISponsor.PaymentContext({
            chainId: block.chainid, sender: alice, nonce: 0, gasLimit: 100_000,
            maxFeePerGas: 10 gwei, effectivePriorityFeePerGas: 0, calls: calls, payerData: ""
        });
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_bad_call_shape_two_calls() public {
        ISponsor.Call[] memory calls = new ISponsor.Call[](2);
        calls[0] = ISponsor.Call({to: address(target), value: 0, data: abi.encodeCall(PingTarget.ping, (1))});
        calls[1] = ISponsor.Call({to: address(target), value: 0, data: abi.encodeCall(PingTarget.ping, (2))});
        ISponsor.PaymentContext memory ctx = ISponsor.PaymentContext({
            chainId: block.chainid, sender: alice, nonce: 0, gasLimit: 100_000,
            maxFeePerGas: 10 gwei, effectivePriorityFeePerGas: 0, calls: calls, payerData: ""
        });
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_short_calldata() public {
        ISponsor.PaymentContext memory ctx = _ctx(alice, 100_000, 10 gwei, address(target), 0, hex"123456");
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_wrong_chain() public {
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        ctx.chainId = 1;
        assertFalse(_willPayAs(alice, ctx));
    }

    function test_denies_when_paused() public {
        gate.setPaused(true);
        assertFalse(_willPayAs(alice, _ctxFor(alice, 1)));
    }

    // -----------------------------------------------------------------
    // Budget / quota accounting
    // -----------------------------------------------------------------

    function test_denies_when_budget_exhausted() public {
        // Drain Alice's budget with max-sized reservations.
        ISponsor.PaymentContext memory ctx = _ctx(alice, GAS_CAP, FEE_CAP, address(target), 0, abi.encodeCall(PingTarget.ping, (1)));
        uint256 reserve = uint256(GAS_CAP) * FEE_CAP; // 0.006 ether per call
        // PASS_BUDGET is 0.01 ether, so 1 call fits (0.006), 2nd doesn't (0.012 > 0.01)
        vm.prank(alice);
        assertTrue(gate.willPay(ctx));
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve);

        ctx.nonce = 1;
        vm.prank(alice);
        assertFalse(gate.willPay(ctx));
        // budget unchanged by the failed attempt
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve);
    }

    function test_denies_when_tx_count_exceeded() public {
        // Give carol a huge budget but only 1 tx via a fresh gate.
        Turnstile g2 = new Turnstile(address(registry), operator, GAS_CAP, FEE_CAP, 1, false);
        g2.setTargetRule(address(target), true, false);
        g2.setSelectorAllowed(address(target), PingTarget.ping.selector, true);
        g2.grantPass(carol, 1 ether);
        g2.setPaused(false);

        ISponsor.PaymentContext memory ctx = _ctxFor(carol, 1);
        ctx.sender = carol;
        vm.prank(carol);
        assertTrue(g2.willPay(ctx));

        ctx.nonce = 1;
        vm.prank(carol);
        assertFalse(g2.willPay(ctx));
    }

    function test_grant_once_does_not_restore_spent_budget() public {
        // Spend some of Alice's budget.
        vm.prank(alice);
        assertTrue(gate.willPay(_ctxFor(alice, 1)));
        uint256 afterSpend = gate.remainingBudgetWei(alice);
        assertLt(afterSpend, PASS_BUDGET);

        // Re-granting (even with a bigger number) must not reset.
        gate.grantPass(alice, 999 ether);
        assertEq(gate.remainingBudgetWei(alice), afterSpend);
    }

    function test_batch_grant_skips_existing() public {
        address[] memory accounts = new address[](2);
        accounts[0] = alice; // already granted
        accounts[1] = carol; // new
        gate.grantPassBatch(accounts, 0.02 ether);

        // Alice unchanged.
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET);
        // Carol got the new pass.
        assertEq(gate.remainingBudgetWei(carol), 0.02 ether);
        assertTrue(gate.granted(carol));
    }

    function test_topup_adds_budget_and_is_replay_safe() public {
        address[] memory accounts = new address[](1);
        accounts[0] = alice;
        bytes32 batch = keccak256("topup-001");

        gate.topUpPasses(batch, accounts, 0.005 ether);
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET + 0.005 ether);

        // Replaying the same batch does nothing.
        gate.topUpPasses(batch, accounts, 0.005 ether);
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET + 0.005 ether);

        // A different batch id does apply.
        gate.topUpPasses(keccak256("topup-002"), accounts, 0.001 ether);
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET + 0.006 ether);
    }

    function test_revoke_blocks_regrant_but_topup_restores() public {
        gate.revokePass(alice);
        assertEq(gate.remainingBudgetWei(alice), 0);
        assertFalse(_willPayAs(alice, _ctxFor(alice, 1)));

        // grantPass won't restore (grant-once).
        gate.grantPass(alice, 1 ether);
        assertEq(gate.remainingBudgetWei(alice), 0);

        // Explicit top-up does.
        address[] memory accounts = new address[](1);
        accounts[0] = alice;
        gate.topUpPasses(keccak256("restore-alice"), accounts, 0.005 ether);
        assertEq(gate.remainingBudgetWei(alice), 0.005 ether);
        assertTrue(_willPayAs(alice, _ctxFor(alice, 1)));
    }

    // -----------------------------------------------------------------
    // The important 0x53 rule: approval reserves budget even if the
    // target call would revert. We can't simulate the full EVM tx here,
    // but we prove the contract's side: willPay commits the reservation
    // on approval. The target's revert happens AFTER willPay returns.
    // -----------------------------------------------------------------

    function test_approval_reserves_budget_regardless_of_target_outcome() public {
        // Alice is approved for a call to ping(0) — the target would revert on 0,
        // but the sponsor's decision is made before the target runs.
        // Our policy allows the selector (it can't know the arg is bad without
        // simulating), so it approves and reserves. This mirrors real 0x53 behavior.
        ISponsor.PaymentContext memory ctx = _ctx(
            alice, 100_000, 10 gwei, address(target), 0, abi.encodeCall(PingTarget.ping, (0))
        );
        uint256 reserve = uint256(ctx.gasLimit) * ctx.maxFeePerGas;

        vm.prank(alice);
        bool ok = gate.willPay(ctx);

        assertTrue(ok, "policy approves the call shape");
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve, "reservation is committed");
        assertEq(gate.usedTxCount(alice), 1);

        // The target itself would revert — confirming the scenario is realistic.
        vm.expectRevert();
        target.ping(0);
        // But the sponsor's reservation is already gone. That is the point.
        assertEq(gate.remainingBudgetWei(alice), PASS_BUDGET - reserve);
    }

    // -----------------------------------------------------------------
    // checkPayment mirrors willPay
    // -----------------------------------------------------------------

    function test_checkPayment_matches_willPay_approve() public view {
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        (Turnstile.Decision d, uint256 reserve, uint256 remaining) = gate.checkPayment(ctx);
        assertEq(uint8(d), uint8(Turnstile.Decision.Approved));
        assertEq(reserve, uint256(ctx.gasLimit) * ctx.maxFeePerGas);
        assertEq(remaining, PASS_BUDGET);
    }

    function test_checkPayment_reports_no_pass() public view {
        ISponsor.PaymentContext memory ctx = _ctxFor(carol, 1);
        (Turnstile.Decision d,,) = gate.checkPayment(ctx);
        assertEq(uint8(d), uint8(Turnstile.Decision.NoPass));
    }

    function test_checkPayment_reports_sender_mismatch() public {
        // checkPayment is a view; it evaluates the context as given. The mismatch
        // is still visible: ctx.sender must equal msg.sender at execution, but
        // checkPayment reports based on ctx fields. We check the explicit mismatch
        // path via willPay (stateful) and also via checkPayment by calling as someone else.
        ISponsor.PaymentContext memory ctx = _ctxFor(alice, 1);
        // checkPayment itself doesn't read msg.sender; it evaluates the policy.
        // The mismatch guard is in willPay. So checkPayment would say Approved
        // for a well-formed ctx — which is honest (the ctx is valid). The willPay
        // guard is the on-chain enforcement.
        (Turnstile.Decision d,,) = gate.checkPayment(ctx);
        assertEq(uint8(d), uint8(Turnstile.Decision.Approved));
        // but the actual willPay call from the wrong sender is denied
        vm.prank(carol);
        assertFalse(gate.willPay(ctx));
    }

    // -----------------------------------------------------------------
    // Admin / access control
    // -----------------------------------------------------------------

    function test_only_owner_can_set_rules() public {
        vm.prank(alice);
        vm.expectRevert(Turnstile.NotOwner.selector);
        gate.setTargetRule(address(target), false, false);

        vm.prank(operator);
        vm.expectRevert(Turnstile.NotOwner.selector);
        gate.setTargetRule(address(target), false, false);
    }

    function test_operator_can_grant_and_pause_owner_can_unpause() public {
        vm.prank(operator);
        gate.grantPass(carol, 1 ether);
        assertTrue(gate.granted(carol));

        vm.prank(operator);
        gate.setPaused(true);
        assertTrue(gate.paused());

        // operator cannot unpause
        vm.prank(operator);
        vm.expectRevert(Turnstile.NotOwner.selector);
        gate.setPaused(false);

        // owner can
        gate.setPaused(false);
        assertFalse(gate.paused());
    }

    function test_owner_can_transfer_ownership() public {
        gate.transferOwnership(alice);
        assertEq(gate.owner(), alice);

        vm.prank(alice);
        gate.setOperator(alice);
        assertEq(gate.operator(), alice);
    }

    // -----------------------------------------------------------------
    // Vault helpers
    // -----------------------------------------------------------------

    function test_fund_and_lock_and_status() public {
        gate.setVaultMaxGasPrice(10 gwei);
        gate.fundAndLock{value: 0.05 ether}();

        (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei,) = gate.vaultStatus();
        assertEq(lockedWei, 0.05 ether);
        assertEq(maxGasPriceWei, 10 gwei);
        assertEq(pendingExitWei, 0);
        assertEq(gate.lockedBalance(), 0.05 ether);
    }

    function test_exit_and_claim() public {
        gate.setVaultMaxGasPrice(10 gwei);
        gate.fundAndLock{value: 0.05 ether}();

        gate.requestVaultExit();
        (,, uint256 pendingExitWei, uint256 readyBlock) = gate.vaultStatus();
        assertEq(pendingExitWei, 0.05 ether);
        assertGt(readyBlock, block.number);

        vm.roll(readyBlock);
        uint256 ownerBefore = owner.balance;
        gate.claimVaultExit();
        assertEq(owner.balance, ownerBefore + 0.05 ether);
        assertEq(gate.lockedBalance(), 0);
    }

    // -----------------------------------------------------------------
    // ERC-165
    // -----------------------------------------------------------------

    function test_supports_interface() public view {
        assertTrue(gate.supportsInterface(type(ISponsor).interfaceId));
        assertTrue(gate.supportsInterface(0x01ffc9a7));
        assertFalse(gate.supportsInterface(0xdeadbeef));
    }
}
