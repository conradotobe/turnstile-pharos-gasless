#!/usr/bin/env node
/**
 * Demo: "Activate once, run gasless after" (agent-style loop).
 *
 * This is a small, readable demo that shows the full sponsored flow:
 *   1. check the sender is activated (has nonce or balance)
 *   2. preflight the call against the sponsor policy (read-only checkPayment)
 *   3. size gas, sign a 0x53 sponsored tx, broadcast it
 *   4. inspect the receipt and show who paid
 *
 * Defaults to dry-run. Pass --broadcast to send.
 *
 * Env: PRIVATE_KEY_A (or DEMO_PRIVATE_KEY), TURNSTILE_ADDRESS (or uses ChallengeSponsor)
 */
import { ethers } from 'ethers';
import { getConfig, mustKey, explorerTx } from './lib/config.mjs';
import { makeRpc, waitForReceipt } from './lib/rpc.mjs';
import { signSponsoredTx, buildPaymentContext } from './lib/tx53.mjs';
import { previewChallengePayment, previewTurnstilePayment, inspectTx, printInspection } from './lib/forensics.mjs';

const BROADCAST = process.argv.includes('--broadcast');
const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

try {
  const key = process.env.DEMO_PRIVATE_KEY || config.keys.A;
  if (!key) {
    console.log('Demo (dry-run friendly)');
    console.log('Set PRIVATE_KEY_A (or DEMO_PRIVATE_KEY) in .env to run the full demo.');
    console.log('\nWhat this demo does when keys are present:');
    console.log('  1. checks sender activation');
    console.log('  2. previews sponsor policy (checkPayment)');
    console.log('  3. signs a type-0x53 sponsored tx');
    console.log('  4. broadcasts it (only with --broadcast)');
    console.log('  5. inspects the receipt and shows who paid');
    process.exit(0);
  }

  const wallet = new ethers.Wallet(mustKey('DEMO_PRIVATE_KEY/PRIVATE_KEY_A', key));
  const useTurnstile = !!config.contracts.turnstile;
  const payer = useTurnstile ? config.contracts.turnstile : config.contracts.challengeSponsor;
  const target = config.contracts.referenceApp;
  const refIface = new ethers.Interface(['function run(uint256 input)']);
  const data = refIface.encodeFunctionData('run', [1n]);

  console.log('Turnstile demo — "activate once, run gasless after"');
  console.log(`  sender:  ${wallet.address}`);
  console.log(`  payer:   ${payer} (${useTurnstile ? 'Turnstile' : 'ChallengeSponsor'})`);
  console.log(`  target:  ${target} (ReferenceApp.run(1))`);
  console.log(`  mode:    ${BROADCAST ? 'BROADCAST' : 'dry-run'}\n`);

  // 1. Activation check
  const [balance, nonce, latestNonce] = await Promise.all([
    rpc.getBalance(wallet.address),
    rpc.getNonce(wallet.address, 'pending'),
    rpc.getNonce(wallet.address, 'latest'),
  ]);
  console.log('1) Activation check');
  console.log(`   balance: ${ethers.formatEther(balance)} PROS`);
  console.log(`   nonce (latest): ${latestNonce}  nonce (pending): ${nonce}`);
  if (latestNonce === 0n && balance === 0n) {
    console.log('   ⚠️  sender looks unactivated / unfunded. Fund from faucet first.');
    console.log('      (Activation on Atlantic: receiving funds creates the account.)');
    process.exit(1);
  }
  console.log('   ✅ sender is active\n');

  // 2. Policy preview
  const gasPrice = await rpc.gasPrice();
  const maxFeePerGas = gasPrice * 12n / 10n;
  const gasLimit = 150000n;
  const ctx = { chainId: config.chainId, sender: wallet.address, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data, payerData: '0x' };

  console.log('2) Policy preview (read-only)');
  const preview = useTurnstile
    ? await previewTurnstilePayment(rpc, payer, ctx)
    : await previewChallengePayment(rpc, payer, ctx);
  if (!preview.ok) {
    console.log(`   preview error: ${preview.error}`);
    process.exit(1);
  }
  console.log(`   decision: ${preview.decision}`);
  console.log(`   approved: ${preview.approved}`);
  console.log(`   reserve:  ${preview.reserveWei.toString()} wei`);
  console.log(`   remaining budget: ${preview.remainingWei.toString()} wei`);
  if (!preview.approved) {
    console.log('\n   ❌ sponsor would decline this call. Fix the reason above before broadcasting.');
    process.exit(1);
  }
  console.log('   ✅ sponsor would approve\n');

  // 3. Sign
  console.log('3) Sign type-0x53 sponsored tx');
  const signed = signSponsoredTx(wallet, {
    chainId: config.chainId, nonce, maxPriorityFeePerGas: 0n, maxFeePerGas, gasLimit,
    to: target, value: 0n, data, payer, payerData: '0x',
  });
  console.log(`   tx hash (pre-broadcast): ${signed.hash}`);
  console.log(`   raw bytes: ${signed.raw.length / 2 - 1} bytes\n`);

  if (!BROADCAST) {
    console.log('4) Dry run — not broadcast.');
    console.log('   Re-run with --broadcast to send it.');
    process.exit(0);
  }

  // 4. Broadcast
  console.log('4) Broadcast');
  const hash = await rpc.sendRawTx(signed.raw);
  console.log(`   hash: ${hash}`);
  console.log(`   explorer: ${explorerTx(hash)}`);
  const receipt = await waitForReceipt(rpc, hash, { timeoutMs: 120_000, pollMs: 2500 });
  if (!receipt) {
    console.log('   timeout waiting for receipt. Check explorer.');
    process.exit(1);
  }
  console.log(`   status: ${BigInt(receipt.status) === 1n ? 'SUCCESS' : 'REVERTED'}  block=${BigInt(receipt.blockNumber)}  gasUsed=${BigInt(receipt.gasUsed)}\n`);

  // 5. Inspect
  console.log('5) Fee attribution');
  const insp = await inspectTx(rpc, hash, { senderLabel: 'demo-sender' });
  printInspection(insp);

  console.log('\nDone. The sender\'s balance should be unchanged (gas paid by sponsor).');
} finally {
  rpc.destroy();
}
