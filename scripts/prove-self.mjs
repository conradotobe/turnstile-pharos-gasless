#!/usr/bin/env node
/**
 * Self-contained proof (no organizer A/B/C needed).
 *
 * Use this if you haven't received your A/B/C accounts yet.
 * It creates 3 fresh test wallets (A/B/C roles), funds them from your deployer,
 * grants A/B passes on YOUR Turnstile, and runs the same boundary cases.
 *
 * This satisfies the challenge rule:
 *   "using the assigned A/B/C accounts or a self-deployed sponsor with equivalent test roles"
 *
 * Prereqs:
 *   - DEPLOYER_PRIVATE_KEY funded with testnet PROS
 *   - TURNSTILE_ADDRESS deployed and configured to allow ReferenceApp.run(uint256)
 *   - Turnstile vault funded (setVaultMaxGasPrice + fundAndLock)
 *
 * Usage:
 *   node scripts/prove-self.mjs               # dry-run
 *   node scripts/prove-self.mjs --broadcast   # real txs
 */
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { getConfig, mustKey, explorerTx, ROOT } from './lib/config.mjs';
import { makeRpc, waitForReceipt, sleep } from './lib/rpc.mjs';
import { signSponsoredTx, buildPaymentContext } from './lib/tx53.mjs';
import { readTurnstilePass, previewTurnstilePayment, inspectTx, printInspection } from './lib/forensics.mjs';

const BROADCAST = process.argv.includes('--broadcast');
const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

function nowIso() { return new Date().toISOString(); }
function slug(s) { return s.replace(/[:.]/g, '-'); }
function saveJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n');
}
function banner(title) { console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`); }

async function sendSponsored({ rpc, wallet, tx, label, dryRun }) {
  const signed = signSponsoredTx(wallet, tx);
  const row = { label, sender: wallet.address, payer: tx.payer, to: tx.to, gasLimit: tx.gasLimit.toString(), maxFeePerGas: tx.maxFeePerGas.toString(), nonce: tx.nonce.toString(), signedHash: signed.hash };
  if (dryRun) {
    row.status = 'NOT_BROADCAST';
    console.log(`  [dry-run] ${label}  sender=${wallet.address} nonce=${tx.nonce}`);
    return row;
  }
  try {
    const hash = await rpc.sendRawTx(signed.raw);
    row.broadcastHash = hash;
    console.log(`  [sent] ${label}  hash=${hash}`);
    console.log(`         ${explorerTx(hash)}`);
    const receipt = await waitForReceipt(rpc, hash, { timeoutMs: 120_000, pollMs: 2500 });
    if (!receipt) { row.status = 'TIMEOUT'; console.log('         TIMEOUT'); return row; }
    row.status = BigInt(receipt.status) === 1n ? 'SUCCESS' : 'REVERTED';
    row.blockNumber = BigInt(receipt.blockNumber).toString();
    row.gasUsed = BigInt(receipt.gasUsed).toString();
    console.log(`         ${row.status} block=${row.blockNumber} gasUsed=${row.gasUsed}`);
    return row;
  } catch (err) {
    row.status = 'RPC_ERROR';
    row.error = String(err?.shortMessage || err?.message || err).slice(0, 300);
    console.log(`  [rpc-error] ${label}: ${row.error}`);
    return row;
  }
}

async function sendSelfPaid({ rpc, wallet, tx, label, dryRun }) {
  const row = { label, sender: wallet.address, to: tx.to, kind: 'self-paid' };
  if (dryRun) { row.status = 'NOT_BROADCAST'; console.log(`  [dry-run] ${label}`); return row; }
  try {
    const resp = await wallet.connect(rpc.provider).sendTransaction(tx);
    row.broadcastHash = resp.hash;
    console.log(`  [sent] ${label}  hash=${resp.hash}`);
    console.log(`         ${explorerTx(resp.hash)}`);
    const receipt = await waitForReceipt(rpc, resp.hash, { timeoutMs: 120_000, pollMs: 2500 });
    if (!receipt) { row.status = 'TIMEOUT'; return row; }
    row.status = BigInt(receipt.status) === 1n ? 'SUCCESS' : 'REVERTED';
    row.blockNumber = BigInt(receipt.blockNumber).toString();
    row.gasUsed = BigInt(receipt.gasUsed).toString();
    console.log(`         ${row.status} block=${row.blockNumber} gasUsed=${row.gasUsed}`);
    return row;
  } catch (err) {
    row.status = 'RPC_ERROR';
    row.error = String(err?.shortMessage || err?.message || err).slice(0, 300);
    console.log(`  [rpc-error] ${label}: ${row.error}`);
    return row;
  }
}

async function main() {
  const deployerKey = mustKey('DEPLOYER_PRIVATE_KEY', config.deployerKey);
  const deployer = new ethers.Wallet(deployerKey, rpc.provider);
  const turnstileAddr = config.contracts.turnstile;
  if (!turnstileAddr) throw new Error('Set TURNSTILE_ADDRESS in .env (deploy first).');
  const target = config.contracts.referenceApp;
  if (!target) throw new Error('REFERENCE_APP missing.');

  console.log('Turnstile self-contained proof');
  console.log(`  rpc:       ${config.rpcUrl}`);
  console.log(`  mode:      ${BROADCAST ? 'BROADCAST' : 'dry-run'}`);
  console.log(`  deployer:  ${deployer.address}`);
  console.log(`  turnstile: ${turnstileAddr}`);
  console.log(`  target:    ${target}`);

  const chainId = await rpc.chainId();
  if (chainId !== 688689n) console.log(`  WARNING: expected chainId 688689, got ${chainId}`);

  // Load or create test accounts
  const accountsPath = path.join(ROOT, 'evidence', 'self-accounts.json');
  let accounts;
  if (fs.existsSync(accountsPath)) {
    accounts = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    console.log(`  loaded test accounts from ${accountsPath}`);
  } else {
    accounts = {
      A: ethers.Wallet.createRandom().privateKey,
      B: ethers.Wallet.createRandom().privateKey,
      C: ethers.Wallet.createRandom().privateKey,
      createdAt: nowIso(),
      note: 'Ephemeral testnet-only accounts for Turnstile self-proof. Do not reuse on mainnet.',
    };
    saveJson(accountsPath, accounts);
    console.log(`  created fresh test accounts -> ${accountsPath}`);
  }
  const A = new ethers.Wallet(accounts.A, rpc.provider);
  const B = new ethers.Wallet(accounts.B, rpc.provider);
  const C = new ethers.Wallet(accounts.C, rpc.provider);
  console.log(`  A (has pass): ${A.address}`);
  console.log(`  B (has pass): ${B.address}`);
  console.log(`  C (no pass):  ${C.address}`);

  const gate = new ethers.Contract(turnstileAddr, [
    'function owner() view returns (address)',
    'function grantPass(address account, uint256 budgetWei) external',
    'function paused() view returns (bool)',
    'function passOf(address) view returns (bool,uint256,uint32,uint32)',
  ], deployer);

  const owner = await gate.owner();
  if (owner.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(`Deployer is not Turnstile owner (owner is ${owner}).`);
  }

  // Fund test accounts if needed (small amounts for gas)
  const fundAmount = ethers.parseEther('0.002'); // enough for a few txs
  for (const [label, w] of [['A', A], ['B', B], ['C', C]]) {
    const bal = await rpc.getBalance(w.address);
    if (bal < ethers.parseEther('0.0005')) {
      if (!BROADCAST) {
        console.log(`  [dry-run] would fund ${label} (${w.address}) with 0.002 PROS`);
      } else {
        console.log(`  funding ${label} (${w.address}) with 0.002 PROS...`);
        const tx = await deployer.sendTransaction({ to: w.address, value: fundAmount });
        await tx.wait();
        console.log(`    funded: ${tx.hash}`);
      }
    } else {
      console.log(`  ${label} already funded: ${ethers.formatEther(bal)} PROS`);
    }
  }

  // Grant passes to A and B (C gets none)
  const passBudget = ethers.parseEther('0.02');
  for (const [label, w] of [['A', A], ['B', B]]) {
    const p = await readTurnstilePass(rpc, turnstileAddr, w.address);
    if (!p.isGranted) {
      if (!BROADCAST) {
        console.log(`  [dry-run] would grant ${label} a pass (${ethers.formatEther(passBudget)} PROS)`);
      } else {
        console.log(`  granting ${label} pass...`);
        const tx = await gate.grantPass(w.address, passBudget);
        await tx.wait();
        console.log(`    granted: ${tx.hash}`);
      }
    } else {
      console.log(`  ${label} already has pass: budget=${p.budgetPros} PROS used=${p.txUsed}`);
    }
  }
  // make sure C has no pass
  const cPass = await readTurnstilePass(rpc, turnstileAddr, C.address);
  console.log(`  C pass: granted=${cPass.isGranted} budget=${cPass.budgetPros} PROS (should be false/0)`);

  const refIface = new ethers.Interface(['function run(uint256 input)']);
  const calldataOk = refIface.encodeFunctionData('run', [1n]);
  const calldataRevert = refIface.encodeFunctionData('run', [0n]);
  const gasPrice = await rpc.gasPrice();
  const maxFeePerGas = gasPrice * 12n / 10n;

  const snap = async () => {
    const out = {};
    for (const [label, w] of [['A', A], ['B', B], ['C', C]]) {
      const [bal, nonce] = await Promise.all([rpc.getBalance(w.address), rpc.getNonce(w.address)]);
      const pass = await readTurnstilePass(rpc, turnstileAddr, w.address);
      out[label] = { address: w.address, balancePros: ethers.formatEther(bal), nonce: nonce.toString(), pass };
    }
    return out;
  };

  const before = BROADCAST ? await snap() : null;
  const steps = [];
  const dryRun = !BROADCAST;

  banner('Boundary A — identity & call isolation (Turnstile)');
  // A1: C has no pass
  {
    const nonce = BROADCAST ? await rpc.getNonce(C.address, 'pending') : 0n;
    const ctxFields = { chainId, sender: C.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: calldataOk, payerData: '0x' };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] C no pass: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: C, tx: { ...ctxFields, payer: turnstileAddr }, label: 'A1_c_no_pass', dryRun });
    step.preview = preview; step.boundary = 'A'; step.expect = 'declined (NoPass)'; steps.push(step);
  }
  // A2: C spoofs A in payerData
  {
    const nonce = BROADCAST ? await rpc.getNonce(C.address, 'pending') : 0n;
    const spoofed = ethers.AbiCoder.defaultAbiCoder().encode(['address','uint256'], [A.address, 1n]);
    const ctxFields = { chainId, sender: C.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: calldataOk, payerData: spoofed };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] C spoofs A in payerData: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: C, tx: { ...ctxFields, payer: turnstileAddr }, label: 'A2_c_spoof_payerdata', dryRun });
    step.preview = preview; step.boundary = 'A'; step.expect = 'declined (NoPass/SenderMismatch effect)'; steps.push(step);
  }
  // A3: A tampers value
  {
    const nonce = BROADCAST ? await rpc.getNonce(A.address, 'pending') : 0n;
    const ctxFields = { chainId, sender: A.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 1n, data: calldataOk, payerData: '0x' };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] A value=1: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: A, tx: { ...ctxFields, payer: turnstileAddr }, label: 'A3_a_nonzero_value', dryRun });
    step.preview = preview; step.boundary = 'A'; step.expect = 'declined (ValueNotAllowed)'; steps.push(step);
  }
  // A4: A wrong selector
  {
    const nonce = BROADCAST ? await rpc.getNonce(A.address, 'pending') : 0n;
    const ctxFields = { chainId, sender: A.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: '0xdeadbeef', payerData: '0x' };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] A wrong selector: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: A, tx: { ...ctxFields, payer: turnstileAddr }, label: 'A4_a_wrong_selector', dryRun });
    step.preview = preview; step.boundary = 'A'; step.expect = 'declined (SelectorNotAllowed)'; steps.push(step);
  }

  banner('Boundary B — fee attribution & revert accounting (Turnstile)');
  // B1: A approved but target reverts
  {
    const nonce = BROADCAST ? await rpc.getNonce(A.address, 'pending') : 0n;
    const ctxFields = { chainId, sender: A.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: calldataRevert, payerData: '0x' };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] A run(0) revert: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: A, tx: { ...ctxFields, payer: turnstileAddr }, label: 'B1_a_approved_target_reverts', dryRun });
    step.preview = preview; step.boundary = 'B'; step.expect = 'INCLUDED reverted, sender delta 0, payer charged, PassUsed emitted, budget decreased'; steps.push(step);
  }
  // B2: A direct self-paid willPay
  {
    const willPayIface = new ethers.Interface(['function willPay((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) returns (bool)']);
    const ctx = buildPaymentContext({ chainId, sender: A.address, nonce: 0n, gasLimit: 100000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: calldataOk, payerData: '0x' });
    const data = willPayIface.encodeFunctionData('willPay', [ctx]);
    const step = await sendSelfPaid({ rpc, wallet: A, tx: { to: turnstileAddr, data, gasLimit: 120000n, maxFeePerGas, maxPriorityFeePerGas: 0n }, label: 'B2_a_direct_selfpaid_willpay', dryRun });
    step.boundary = 'B'; step.expect = 'self-paid tx; A pays gas; not 0x53'; steps.push(step);
  }
  // B3: B clean control
  {
    const nonce = BROADCAST ? await rpc.getNonce(B.address, 'pending') : 0n;
    const ctxFields = { chainId, sender: B.address, nonce, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: target, value: 0n, data: calldataOk, payerData: '0x' };
    const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctxFields);
    console.log(`  [preview] B control run(1): ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({ rpc, wallet: B, tx: { ...ctxFields, payer: turnstileAddr }, label: 'B3_b_clean_control', dryRun });
    step.preview = preview; step.boundary = 'B'; step.expect = 'SUCCESS, sender delta 0, payer charged, PassUsed emitted'; steps.push(step);
  }

  if (BROADCAST) await sleep(3000);
  const after = BROADCAST ? await snap() : null;

  // Inspect
  const inspections = [];
  const hashes = steps.filter(s => s.broadcastHash).map(s => ({ label: s.label, hash: s.broadcastHash }));
  if (hashes.length) {
    banner('Transaction inspection');
    for (const h of hashes) {
      const r = await inspectTx(rpc, h.hash, { senderLabel: h.label });
      inspections.push({ label: h.label, ...r });
      printInspection({ label: h.label, ...r });
      console.log('');
    }
  }

  const evidence = { generatedAt: nowIso(), mode: dryRun ? 'dry-run' : 'broadcast', chainId: chainId.toString(), turnstile: turnstileAddr, target, accounts: { A: A.address, B: B.address, C: C.address }, before, after, steps, inspections };
  const stamp = slug(nowIso());
  const evidencePath = path.join(ROOT, 'evidence', `self-proof-${stamp}.json`);
  saveJson(evidencePath, evidence);
  saveJson(path.join(ROOT, 'evidence', 'self-proof-latest.json'), evidence);
  console.log(`\nWrote ${evidencePath}`);
  console.log(`      ${path.join(ROOT, 'evidence', 'self-proof-latest.json')}`);
  if (!BROADCAST) console.log('\nDry run. Re-run with --broadcast to execute.');
}

main().catch((err) => { console.error(err.message || err); process.exit(1); }).finally(() => rpc.destroy());
