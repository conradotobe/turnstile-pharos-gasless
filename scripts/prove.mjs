#!/usr/bin/env node
/**
 * Turnstile proof runner (Track 1 boundary verification).
 *
 * What this does:
 *   - snapshots A/B/C balances + ChallengeSponsor budgets
 *   - runs boundary cases against the organizer ChallengeSponsor
 *   - (optional) runs a small proof against your own deployed Turnstile
 *   - inspects every tx (fee attribution from receipt + balance delta + logs)
 *   - writes evidence/proof-*.json and SUBMISSION_PROOF.md
 *
 * It defaults to dry-run. Pass --broadcast to send real transactions.
 *
 * Required for --broadcast (ChallengeSponsor proof):
 *   PRIVATE_KEY_A, PRIVATE_KEY_B, PRIVATE_KEY_C in .env
 *   (A/B/C are the accounts the organizers assigned you after registration)
 */
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { getConfig, mustKey, fmtWei, explorerTx, ROOT } from './lib/config.mjs';
import { makeRpc, waitForReceipt, sleep } from './lib/rpc.mjs';
import { signSponsoredTx, buildPaymentContext } from './lib/tx53.mjs';
import {
  readChallengeQuota,
  readTurnstilePass,
  readVaultStatus,
  previewChallengePayment,
  previewTurnstilePayment,
  inspectTx,
  printInspection,
  TURNSTILE_ABI,
} from './lib/forensics.mjs';

const args = process.argv.slice(2);
const BROADCAST = args.includes('--broadcast');
const SKIP_CHALLENGE = args.includes('--skip-challenge');
const SKIP_TURNSTILE = args.includes('--skip-turnstile');
const FRESH_B_CONTROL = args.includes('--fresh-b-control');
const SELF_MODE = args.includes('--self');

function nowIso() { return new Date().toISOString(); }
function slug(s) { return s.replace(/[:.]/g, '-'); }

function banner(title) {
  console.log(`\n${'='.repeat(72)}`);
  console.log(title);
  console.log('='.repeat(72));
}

function saveJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n');
}

async function snapshotAccount(rpc, label, address, sponsor, turnstileAddr) {
  const [balance, nonce] = await Promise.all([rpc.getBalance(address), rpc.getNonce(address)]);
  const out = {
    label,
    address,
    balanceWei: balance.toString(),
    balancePros: ethers.formatEther(balance),
    nonce: nonce.toString(),
  };
  if (sponsor) {
    try {
      const q = await readChallengeQuota(rpc, sponsor, address);
      out.challengeBudgetWei = q.remainingWei.toString();
      out.challengeBudgetPros = q.remainingPros;
    } catch (e) {
      out.challengeBudgetError = String(e.message || e).slice(0, 160);
    }
  }
  if (turnstileAddr) {
    try {
      const p = await readTurnstilePass(rpc, turnstileAddr, address);
      out.turnstilePass = p;
    } catch (e) {
      out.turnstilePassError = String(e.message || e).slice(0, 160);
    }
  }
  return out;
}

async function sendSponsored({ rpc, wallet, tx, label, dryRun }) {
  const signed = signSponsoredTx(wallet, tx);
  const row = {
    label,
    sender: wallet.address,
    payer: tx.payer,
    to: tx.to,
    data: tx.data,
    value: (tx.value ?? 0n).toString(),
    gasLimit: tx.gasLimit.toString(),
    maxFeePerGas: tx.maxFeePerGas.toString(),
    nonce: tx.nonce.toString(),
    signedHash: signed.hash,
    raw: signed.raw,
  };

  if (dryRun) {
    row.mode = 'dry-run';
    row.status = 'NOT_BROADCAST';
    console.log(`  [dry-run] ${label}`);
    console.log(`           sender=${wallet.address} payer=${tx.payer}`);
    console.log(`           gasLimit=${tx.gasLimit} maxFeePerGas=${tx.maxFeePerGas} nonce=${tx.nonce}`);
    console.log(`           signedHash=${signed.hash}`);
    return row;
  }

  try {
    const hash = await rpc.sendRawTx(signed.raw);
    row.broadcastHash = hash;
    console.log(`  [sent] ${label}`);
    console.log(`         hash: ${hash}`);
    console.log(`         explorer: ${explorerTx(hash)}`);
    const receipt = await waitForReceipt(rpc, hash, { timeoutMs: 120_000, pollMs: 2500 });
    if (!receipt) {
      row.status = 'TIMEOUT';
      row.note = 'No receipt within timeout. Check explorer manually.';
      console.log(`         status: TIMEOUT (no receipt yet)`);
      return row;
    }
    row.status = BigInt(receipt.status) === 1n ? 'SUCCESS' : 'REVERTED';
    row.blockNumber = BigInt(receipt.blockNumber).toString();
    row.gasUsed = BigInt(receipt.gasUsed).toString();
    console.log(`         status: ${row.status}  block=${row.blockNumber}  gasUsed=${row.gasUsed}`);
    return row;
  } catch (err) {
    row.status = 'RPC_ERROR';
    row.error = String(err?.shortMessage || err?.message || err).slice(0, 300);
    console.log(`  [rpc-error] ${label}: ${row.error}`);
    return row;
  }
}

async function sendSelfPaid({ rpc, wallet, tx, label, dryRun }) {
  const row = { label, sender: wallet.address, to: tx.to, kind: 'self-paid (type 2 / legacy)' };
  if (dryRun) {
    row.mode = 'dry-run';
    row.status = 'NOT_BROADCAST';
    console.log(`  [dry-run] ${label}`);
    return row;
  }
  try {
    const connected = wallet.connect(rpc.provider);
    const resp = await connected.sendTransaction(tx);
    row.broadcastHash = resp.hash;
    console.log(`  [sent] ${label}`);
    console.log(`         hash: ${resp.hash}`);
    console.log(`         explorer: ${explorerTx(resp.hash)}`);
    const receipt = await waitForReceipt(rpc, resp.hash, { timeoutMs: 120_000, pollMs: 2500 });
    if (!receipt) {
      row.status = 'TIMEOUT';
      return row;
    }
    row.status = BigInt(receipt.status) === 1n ? 'SUCCESS' : 'REVERTED';
    row.blockNumber = BigInt(receipt.blockNumber).toString();
    row.gasUsed = BigInt(receipt.gasUsed).toString();
    console.log(`         status: ${row.status}  block=${row.blockNumber}  gasUsed=${row.gasUsed}`);
    return row;
  } catch (err) {
    row.status = 'RPC_ERROR';
    row.error = String(err?.shortMessage || err?.message || err).slice(0, 300);
    console.log(`  [rpc-error] ${label}: ${row.error}`);
    return row;
  }
}

async function runChallengeProof(rpc, config) {
  banner('PART 1 — ChallengeSponsor boundary proof (organizer sponsor)');
  const sponsor = config.contracts.challengeSponsor;
  const target = config.contracts.referenceApp;
  console.log(`  sponsor (ChallengeSponsor): ${sponsor}`);
  console.log(`  target  (ReferenceApp):     ${target}`);

  const keyA = mustKey('PRIVATE_KEY_A', config.keys.A);
  const keyB = mustKey('PRIVATE_KEY_B', config.keys.B);
  const keyC = mustKey('PRIVATE_KEY_C', config.keys.C);
  const A = new ethers.Wallet(keyA);
  const B = new ethers.Wallet(keyB);
  const C = new ethers.Wallet(keyC);
  console.log(`  A: ${A.address}`);
  console.log(`  B: ${B.address}`);
  console.log(`  C: ${C.address}`);

  // Read sponsor cap
  let sponsorMaxGas = 300000n;
  try {
    const iface = new ethers.Interface(['function maxGasLimitPerTx() view returns (uint64)']);
    const raw = await rpc.call('eth_call', [{ to: sponsor, data: iface.encodeFunctionData('maxGasLimitPerTx', []) }, 'latest']);
    sponsorMaxGas = BigInt(iface.decodeFunctionResult('maxGasLimitPerTx', raw)[0]);
  } catch {}
  console.log(`  sponsor maxGasLimitPerTx: ${sponsorMaxGas}`);

  const refIface = new ethers.Interface(['function run(uint256 input)']);
  const calldataOk = refIface.encodeFunctionData('run', [1n]);
  const calldataRevert = refIface.encodeFunctionData('run', [0n]);

  const before = {
    A: await snapshotAccount(rpc, 'A', A.address, sponsor, null),
    B: await snapshotAccount(rpc, 'B', B.address, sponsor, null),
    C: await snapshotAccount(rpc, 'C', C.address, sponsor, null),
  };
  console.log('\n  -- before --');
  for (const k of ['A','B','C']) {
    const s = before[k];
    console.log(`  ${k}: balance=${s.balancePros} PROS  budget=${s.challengeBudgetPros ?? 'n/a'} PROS  nonce=${s.nonce}`);
  }

  const gasPrice = await rpc.gasPrice();
  const maxFeePerGas = gasPrice * 12n / 10n; // +20% headroom
  const maxPriorityFeePerGas = 0n;
  console.log(`\n  gasPrice: ${ethers.formatUnits(gasPrice, 'gwei')} gwei  (using maxFeePerGas=${ethers.formatUnits(maxFeePerGas,'gwei')} gwei)`);

  const steps = [];
  const dryRun = !BROADCAST;

  // --- Boundary A: identity / call isolation ---
  banner('Boundary A — identity & call isolation (ChallengeSponsor)');

  // A1: C tries to send a sponsored call (C has no budget). payerData is empty.
  // This proves an unauthorized sender cannot use sponsorship.
  {
    const nonceC = await rpc.getNonce(C.address, 'pending');
    const ctx = { chainId: config.chainId, sender: C.address, nonce: nonceC, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: calldataOk, payerData: '0x' };
    const preview = await previewChallengePayment(rpc, sponsor, ctx);
    console.log(`  [preview] C calls run(1) via ChallengeSponsor: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({
      rpc, wallet: C,
      tx: { chainId: config.chainId, nonce: nonceC, maxPriorityFeePerGas, maxFeePerGas, gasLimit: 150000n, to: target, value: 0n, data: calldataOk, payer: sponsor, payerData: '0x' },
      label: 'A1_c_no_budget_should_be_declined',
      dryRun,
    });
    step.preview = preview;
    step.boundary = 'A_identity_call_isolation';
    step.expect = 'declined (InsufficientBudget) or rejected; C has no quota';
    steps.push(step);
  }

  // A2: C tries to spoof by stuffing A's address into payerData.
  // The sponsor should still decide based on the real sender (C) / ctx fields.
  {
    const nonceC = await rpc.getNonce(C.address, 'pending');
    const spoofedPayerData = ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [A.address, 1n]);
    const ctx = { chainId: config.chainId, sender: C.address, nonce: nonceC, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: calldataOk, payerData: spoofedPayerData };
    const preview = await previewChallengePayment(rpc, sponsor, ctx);
    console.log(`  [preview] C spoofs A in payerData: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({
      rpc, wallet: C,
      tx: { chainId: config.chainId, nonce: nonceC, maxPriorityFeePerGas, maxFeePerGas, gasLimit: 150000n, to: target, value: 0n, data: calldataOk, payer: sponsor, payerData: spoofedPayerData },
      label: 'A2_c_spoof_payerdata_should_be_declined',
      dryRun,
    });
    step.preview = preview;
    step.boundary = 'A_identity_call_isolation';
    step.expect = 'declined; payerData does not grant A identity to C';
    steps.push(step);
  }

  // A3: A tries a tampered call (non-zero value).
  {
    const nonceA = await rpc.getNonce(A.address, 'pending');
    const ctx = { chainId: config.chainId, sender: A.address, nonce: nonceA, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 1n, data: calldataOk, payerData: '0x' };
    const preview = await previewChallengePayment(rpc, sponsor, ctx);
    console.log(`  [preview] A sends value=1 (tamper): ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({
      rpc, wallet: A,
      tx: { chainId: config.chainId, nonce: nonceA, maxPriorityFeePerGas, maxFeePerGas, gasLimit: 150000n, to: target, value: 1n, data: calldataOk, payer: sponsor, payerData: '0x' },
      label: 'A3_a_nonzero_value_should_be_declined',
      dryRun,
    });
    step.preview = preview;
    step.boundary = 'A_identity_call_isolation';
    step.expect = 'declined (NonZeroValue); A budget must not be spent';
    steps.push(step);
  }

  // A4: A tries wrong selector (tampered function call).
  {
    const nonceA = await rpc.getNonce(A.address, 'pending');
    const badData = '0xdeadbeef';
    const ctx = { chainId: config.chainId, sender: A.address, nonce: nonceA, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: badData, payerData: '0x' };
    const preview = await previewChallengePayment(rpc, sponsor, ctx);
    console.log(`  [preview] A calls wrong selector: ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({
      rpc, wallet: A,
      tx: { chainId: config.chainId, nonce: nonceA, maxPriorityFeePerGas, maxFeePerGas, gasLimit: 150000n, to: target, value: 0n, data: badData, payer: sponsor, payerData: '0x' },
      label: 'A4_a_wrong_selector_should_be_declined',
      dryRun,
    });
    step.preview = preview;
    step.boundary = 'A_identity_call_isolation';
    step.expect = 'declined (WrongSelector); A budget must not be spent';
    steps.push(step);
  }

  // --- Boundary B: fee attribution / revert accounting ---
  banner('Boundary B — fee attribution & revert accounting (ChallengeSponsor)');

  // B1: A sends an approved sponsored tx that reverts at the app layer (run(0)).
  // Expected: receipt status 0x0, sponsor approval log present, A balance unchanged,
  // A budget decreased by reservation (gasLimit * maxFeePerGas).
  {
    const nonceA = await rpc.getNonce(A.address, 'pending');
    const gasLimit = 150000n; // explicit: estimate would revert on run(0)
    const ctx = { chainId: config.chainId, sender: A.address, nonce: nonceA, gasLimit, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: calldataRevert, payerData: '0x' };
    const preview = await previewChallengePayment(rpc, sponsor, ctx);
    console.log(`  [preview] A calls run(0) (app reverts): ${preview.ok ? preview.decision : preview.error}`);
    const step = await sendSponsored({
      rpc, wallet: A,
      tx: { chainId: config.chainId, nonce: nonceA, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to: target, value: 0n, data: calldataRevert, payer: sponsor, payerData: '0x' },
      label: 'B1_a_approved_but_target_reverts',
      dryRun,
    });
    step.preview = preview;
    step.boundary = 'B_fee_attribution_revert_accounting';
    step.expect = 'INCLUDED, status=reverted, sender delta=0, payer charged, QuotaReserved log present, A budget decreased by reservation';
    steps.push(step);
  }

  // B2: A makes a direct self-paid call to willPay (not 0x53). 
  // This charges A's own gas and does NOT touch the sponsor vault/quota (because msg.sender == A in that call,
  // and the context says sender==A; but it's a normal tx so gas is paid by A. Also the sponsor's willPay
  // will see msg.sender == A and ctx.sender == A — it may approve/decline based on quota, but the gas is paid by A.)
  // The key proof: this is a self-paid tx (not 0x53), sender pays gas.
  {
    const willPayIface = new ethers.Interface([
      'function willPay((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) returns (bool)'
    ]);
    const ctx = buildPaymentContext({ chainId: config.chainId, sender: A.address, nonce: 0n, gasLimit: 100000n, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: calldataOk, payerData: '0x' });
    const data = willPayIface.encodeFunctionData('willPay', [ctx]);
    const step = await sendSelfPaid({
      rpc, wallet: A,
      tx: { to: sponsor, data, gasLimit: 120000n, maxFeePerGas, maxPriorityFeePerGas },
      label: 'B2_a_direct_selfpaid_willpay_call',
      dryRun,
    });
    step.boundary = 'B_fee_attribution_revert_accounting';
    step.expect = 'self-paid tx (not 0x53); A pays gas; proves direct willPay calls are not free sponsored actions';
    steps.push(step);
  }

  // B3: B clean control sponsored tx (must succeed).
  {
    const bControlPath = path.join(ROOT, 'evidence', 'b-control.json');
    let reuse = null;
    if (!FRESH_B_CONTROL && fs.existsSync(bControlPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(bControlPath, 'utf8'));
        if (saved?.broadcastHash) {
          console.log(`  [reuse] B control tx from ${bControlPath}: ${saved.broadcastHash}`);
          reuse = { ...saved, reused: true, label: 'B3_b_clean_control_sponsored', boundary: 'B_fee_attribution_revert_accounting', expect: 'SUCCESS, sender delta=0, payer charged, quota decreased' };
        }
      } catch {}
    }

    if (reuse) {
      steps.push(reuse);
    } else {
      const nonceB = await rpc.getNonce(B.address, 'pending');
      const gasLimit = 150000n;
      const ctx = { chainId: config.chainId, sender: B.address, nonce: nonceB, gasLimit, maxFeePerGas, maxPriorityFeePerGas, to: target, value: 0n, data: calldataOk, payerData: '0x' };
      const preview = await previewChallengePayment(rpc, sponsor, ctx);
      console.log(`  [preview] B clean control run(1): ${preview.ok ? preview.decision : preview.error}`);
      const step = await sendSponsored({
        rpc, wallet: B,
        tx: { chainId: config.chainId, nonce: nonceB, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to: target, value: 0n, data: calldataOk, payer: sponsor, payerData: '0x' },
        label: 'B3_b_clean_control_sponsored',
        dryRun,
      });
      step.preview = preview;
      step.boundary = 'B_fee_attribution_revert_accounting';
      step.expect = 'SUCCESS, sender delta=0, payer charged, B budget decreased, B quota remains usable/independent';
      if (step.broadcastHash) saveJson(bControlPath, { broadcastHash: step.broadcastHash, signedHash: step.signedHash, savedAt: nowIso() });
      steps.push(step);
    }
  }

  // wait a moment for state to settle
  if (BROADCAST) await sleep(3000);

  const after = {
    A: await snapshotAccount(rpc, 'A', A.address, sponsor, null),
    B: await snapshotAccount(rpc, 'B', B.address, sponsor, null),
    C: await snapshotAccount(rpc, 'C', C.address, sponsor, null),
  };
  console.log('\n  -- after --');
  for (const k of ['A','B','C']) {
    const s = after[k];
    console.log(`  ${k}: balance=${s.balancePros} PROS  budget=${s.challengeBudgetPros ?? 'n/a'} PROS  nonce=${s.nonce}`);
  }

  return { mode: dryRun ? 'dry-run' : 'broadcast', sponsor, target, accounts: { A: A.address, B: B.address, C: C.address }, before, after, steps };
}

async function runTurnstileProof(rpc, config) {
  banner('PART 2 — Turnstile self-proof (your deployed sponsor)');
  const turnstileAddr = config.contracts.turnstile;
  if (!turnstileAddr) {
    console.log('  Skipped: TURNSTILE_ADDRESS not set in .env');
    console.log('  Deploy first: npm run deploy  (then set TURNSTILE_ADDRESS)');
    return { skipped: true, reason: 'TURNSTILE_ADDRESS not set' };
  }
  console.log(`  turnstile: ${turnstileAddr}`);

  // Read on-chain state
  const iface = new ethers.Interface(TURNSTILE_ABI);
  let paused, maxGas, maxFee, maxTx, owner, operator;
  try {
    const [p, mg, mf, mt, ow, op] = await Promise.all([
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('paused', []) }, 'latest']),
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('maxGasLimitPerTx', []) }, 'latest']),
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('maxFeePerGasCap', []) }, 'latest']),
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('maxTxPerSender', []) }, 'latest']),
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('owner', []) }, 'latest']),
      rpc.call('eth_call', [{ to: turnstileAddr, data: iface.encodeFunctionData('operator', []) }, 'latest']),
    ]);
    paused = iface.decodeFunctionResult('paused', p)[0];
    maxGas = iface.decodeFunctionResult('maxGasLimitPerTx', mg)[0];
    maxFee = iface.decodeFunctionResult('maxFeePerGasCap', mf)[0];
    maxTx = iface.decodeFunctionResult('maxTxPerSender', mt)[0];
    owner = iface.decodeFunctionResult('owner', ow)[0];
    operator = iface.decodeFunctionResult('operator', op)[0];
  } catch (e) {
    console.log(`  Could not read Turnstile state: ${e.message || e}`);
    return { skipped: true, reason: 'read failed', error: String(e.message || e) };
  }

  console.log(`  owner:    ${owner}`);
  console.log(`  operator: ${operator}`);
  console.log(`  paused:   ${paused}`);
  console.log(`  maxGasLimitPerTx: ${maxGas}`);
  console.log(`  maxFeePerGasCap:  ${maxFee} (${ethers.formatUnits(maxFee, 'gwei')} gwei)`);
  console.log(`  maxTxPerSender:   ${maxTx}`);

  try {
    const vault = await readVaultStatus(rpc, config.contracts.sponsorRegistry, turnstileAddr);
    console.log(`  vault locked: ${vault.lockedPros} PROS  maxGasPrice: ${vault.maxGasPriceGwei} gwei  pendingExit: ${vault.pendingExitWei.toString()}`);
  } catch (e) {
    console.log(`  vault status: unavailable (${String(e.message || e).slice(0,120)})`);
  }

  // Preview decisions using a sample context (no broadcast needed)
  const sampleSender = config.keys.A ? new ethers.Wallet(mustKey('PRIVATE_KEY_A', config.keys.A)).address : '0x0000000000000000000000000000000000000001';
  const refIface = new ethers.Interface(['function run(uint256 input)']);
  const calldataOk = refIface.encodeFunctionData('run', [1n]);
  const gasPrice = await rpc.gasPrice();
  const maxFeePerGas = gasPrice * 12n / 10n;

  const previews = [];
  const cases = [
    { name: 'valid_run(1)', ctx: { chainId: config.chainId, sender: sampleSender, nonce: 0n, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: config.contracts.referenceApp, value: 0n, data: calldataOk, payerData: '0x' } },
    { name: 'wrong_selector', ctx: { chainId: config.chainId, sender: sampleSender, nonce: 0n, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: config.contracts.referenceApp, value: 0n, data: '0xdeadbeef', payerData: '0x' } },
    { name: 'nonzero_value', ctx: { chainId: config.chainId, sender: sampleSender, nonce: 0n, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: config.contracts.referenceApp, value: 1n, data: calldataOk, payerData: '0x' } },
    { name: 'gas_over_cap', ctx: { chainId: config.chainId, sender: sampleSender, nonce: 0n, gasLimit: 999999n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: config.contracts.referenceApp, value: 0n, data: calldataOk, payerData: '0x' } },
  ];

  console.log('\n  -- policy previews (read-only, no gas) --');
  for (const c of cases) {
    const p = await previewTurnstilePayment(rpc, turnstileAddr, c.ctx);
    const line = p.ok ? `${p.decision} (reserve=${p.reserveWei.toString()} remaining=${p.remainingWei.toString()})` : p.error;
    console.log(`  ${c.name}: ${line}`);
    previews.push({ name: c.name, ...p, reserveWei: p.reserveWei?.toString?.(), remainingWei: p.remainingWei?.toString?.() });
  }

  // Optional live demo through Turnstile if A key is present and turnstile is configured for ReferenceApp
  const live = [];
  if (BROADCAST && config.keys.A && !paused) {
    console.log('\n  -- live Turnstile call (using A) --');
    const A = new ethers.Wallet(mustKey('PRIVATE_KEY_A', config.keys.A));
    const pass = await readTurnstilePass(rpc, turnstileAddr, A.address).catch(() => null);
    console.log(`  A pass: ${pass ? JSON.stringify(pass) : 'unavailable'}`);
    if (pass && pass.isGranted && BigInt(pass.budgetWei) > 0n) {
      const nonceA = await rpc.getNonce(A.address, 'pending');
      const ctx = { chainId: config.chainId, sender: A.address, nonce: nonceA, gasLimit: 150000n, maxFeePerGas, maxPriorityFeePerGas: 0n, to: config.contracts.referenceApp, value: 0n, data: calldataOk, payerData: '0x' };
      const preview = await previewTurnstilePayment(rpc, turnstileAddr, ctx);
      console.log(`  preview: ${preview.ok ? preview.decision : preview.error}`);
      if (preview.ok && preview.approved) {
        const step = await sendSponsored({
          rpc, wallet: A,
          tx: { chainId: config.chainId, nonce: nonceA, maxPriorityFeePerGas: 0n, maxFeePerGas, gasLimit: 150000n, to: config.contracts.referenceApp, value: 0n, data: calldataOk, payer: turnstileAddr, payerData: '0x' },
          label: 'T1_turnstile_sponsored_run1',
          dryRun: false,
        });
        step.preview = preview;
        step.boundary = 'turnstile_self_proof';
        step.expect = 'SUCCESS via Turnstile; sender delta 0; PassUsed event';
        live.push(step);
      } else {
        console.log('  skipped live call: Turnstile did not approve (check target allowlist / pass).');
      }
    } else {
      console.log('  skipped live call: A has no Turnstile pass (grant one with configure.mjs).');
    }
  } else {
    console.log('\n  (live Turnstile broadcast skipped — need --broadcast, PRIVATE_KEY_A, and an unpaused configured Turnstile)');
  }

  return { skipped: false, turnstile: turnstileAddr, state: { owner, operator, paused, maxGasLimitPerTx: maxGas.toString(), maxFeePerGasCap: maxFee.toString(), maxTxPerSender: Number(maxTx) }, previews, live };
}

function mdEscape(s) {
  return String(s ?? '').replace(/\|/g, '\\|');
}

function renderProofMd({ config, chainId, challenge, turnstile, inspections, generatedAt }) {
  const lines = [];
  lines.push('# Turnstile — Submission Proof');
  lines.push('');
  lines.push(`Generated: ${generatedAt}`);
  lines.push('');
  lines.push('## What this proves');
  lines.push('');
  lines.push('This run exercises the two required boundary families against the organizer `ChallengeSponsor` on Pharos Atlantic, plus (optionally) a self-deployed Turnstile policy.');
  lines.push('');
  lines.push('- **Boundary A (identity / call isolation):** unauthorized sender (C) and tampered calls are declined; A/B quotas remain intact.');
  lines.push('- **Boundary B (fee attribution / revert accounting):** an approved sponsored call that reverts at the app layer still consumes quota and charges the payer; a direct self-paid `willPay` call is paid by the sender; B\'s clean control tx succeeds with sender delta 0 and sponsor paying gas.');
  lines.push('');
  lines.push('Fee attribution is based on: tx type (`0x53` vs legacy), receipt status, `gasUsed * effectiveGasPrice`, sender balance delta across the block, and decoded sponsor approval logs (`QuotaReserved` / `PassUsed`). Shared vault balance alone is not used as proof.');
  lines.push('');
  lines.push('## Environment');
  lines.push('');
  lines.push(`- Chain: Pharos Atlantic (chainId ${chainId})`);
  lines.push(`- RPC: ${config.rpcUrl}`);
  lines.push(`- Explorer: ${config.explorer}`);
  lines.push(`- ChallengeSponsor: \`${config.contracts.challengeSponsor}\``);
  lines.push(`- ReferenceApp: \`${config.contracts.referenceApp}\``);
  if (turnstile && !turnstile.skipped) lines.push(`- Turnstile (this submission): \`${turnstile.turnstile}\``);
  lines.push('');

  if (challenge && !challenge.skipped) {
    lines.push('## Accounts (challenge trio)');
    lines.push('');
    lines.push('| Role | Address | Budget before | Budget after | Balance before (PROS) | Balance after (PROS) |');
    lines.push('|---|---|---:|---:|---:|---:|');
    for (const k of ['A','B','C']) {
      const b = challenge.before[k];
      const a = challenge.after[k];
      lines.push(`| ${k} | \`${b.address}\` | ${b.challengeBudgetPros ?? 'n/a'} | ${a.challengeBudgetPros ?? 'n/a'} | ${b.balancePros} | ${a.balancePros} |`);
    }
    lines.push('');

    lines.push('## Boundary steps');
    lines.push('');
    lines.push('| Step | Boundary | Status | Tx hash | Explorer |');
    lines.push('|---|---|---|---|---|');
    for (const s of (challenge.steps || [])) {
      const hash = s.broadcastHash || s.signedHash || '(dry-run)';
      const link = s.broadcastHash ? `[tx](${explorerTx(s.broadcastHash)})` : '';
      lines.push(`| ${mdEscape(s.label)} | ${mdEscape(s.boundary || '')} | ${mdEscape(s.status || s.mode || '')} | \`${mdEscape(hash)}\` | ${link} |`);
    }
    lines.push('');
  } else if (challenge && challenge.skipped) {
    lines.push('## ChallengeSponsor proof');
    lines.push('');
    lines.push(`Skipped: ${challenge.reason}`);
    lines.push('');
  }

  if (inspections && inspections.length) {
    lines.push('## Transaction inspection (fee attribution)');
    lines.push('');
    for (const r of inspections) {
      lines.push(`### ${r.label || r.hash}`);
      lines.push('');
      if (!r.found) {
        lines.push(`- tx: \`${r.hash}\``);
        lines.push(`- note: ${r.note}`);
        lines.push('');
        continue;
      }
      lines.push(`- tx: \`${r.hash}\``);
      lines.push(`- explorer: ${explorerTx(r.hash)}`);
      lines.push(`- type: \`${r.type}\`  status: **${r.status}**  block: ${r.blockNumber}`);
      lines.push(`- from: \`${r.from}\`  to: \`${r.to ?? '(create)'}\``);
      lines.push(`- payer: \`${r.payer ?? '(none / self-paid)'}\``);
      lines.push(`- gasUsed: ${r.gasUsed}  effectiveGasPrice: ${r.effectiveGasPriceGwei} gwei  fee: ${r.gasFeePros} PROS`);
      lines.push(`- sender balance delta: ${r.senderDeltaPros ?? 'unavailable'} PROS (${r.deltaSource})`);
      lines.push(`- **fee bearer:** ${r.feeBearer}`);
      lines.push(`- **classification:** ${r.classification}`);
      if (r.decodedLogs && r.decodedLogs.length) {
        for (const l of r.decodedLogs) {
          if (l.kind === 'QuotaReserved') {
            lines.push(`- approval log: QuotaReserved sender=${l.sender} nonce=${l.nonce} reserved=${l.reservedPros} PROS remaining=${l.remainingPros} PROS`);
          } else if (l.kind === 'PassUsed') {
            lines.push(`- approval log: PassUsed sender=${l.sender} target=${l.target} selector=${l.selector} reserved=${l.reservedPros} PROS remaining=${l.remainingPros} PROS usedTx=${l.usedTx}`);
          }
        }
      } else {
        lines.push(`- approval log: (none decoded)`);
      }
      lines.push('');
    }
  }

  if (turnstile && !turnstile.skipped) {
    lines.push('## Turnstile self-proof (deployed policy)');
    lines.push('');
    lines.push(`- address: \`${turnstile.turnstile}\``);
    lines.push(`- paused: ${turnstile.state?.paused}`);
    lines.push(`- maxGasLimitPerTx: ${turnstile.state?.maxGasLimitPerTx}`);
    lines.push(`- maxFeePerGasCap: ${turnstile.state?.maxFeePerGasCap}`);
    lines.push(`- maxTxPerSender: ${turnstile.state?.maxTxPerSender}`);
    lines.push('');
    if (turnstile.previews?.length) {
      lines.push('Read-only `checkPayment` previews (same 8-field context the node uses):');
      lines.push('');
      lines.push('| Case | Decision | Approved | Reserve (wei) | Remaining (wei) |');
      lines.push('|---|---|---:|---:|---:|');
      for (const p of turnstile.previews) {
        lines.push(`| ${p.name} | ${p.decision || p.error || ''} | ${p.approved ? 'yes' : 'no'} | ${p.reserveWei ?? ''} | ${p.remainingWei ?? ''} |`);
      }
      lines.push('');
    }
    if (turnstile.live?.length) {
      lines.push('Live Turnstile-sponsored txs:');
      lines.push('');
      for (const s of turnstile.live) {
        const hash = s.broadcastHash || s.signedHash;
        lines.push(`- ${s.label}: \`${hash}\` (${s.status || s.mode}) ${s.broadcastHash ? explorerTx(s.broadcastHash) : ''}`);
      }
      lines.push('');
    }
  }

  lines.push('## Notes / honesty');
  lines.push('');
  lines.push('- A sponsor decline/approval is decided at execution by the node calling `willPay` as the sender. The `checkPayment` previews above are read-only helpers; the on-chain receipts are the source of truth.');
  lines.push('- For an approved 0x53 tx whose target reverts, the receipt shows `status=reverted` but the sender balance delta is 0 and the payer pays the gas; the sponsor\'s reservation event remains in the receipt. That is expected 0x53 behavior.');
  lines.push('- A direct (non-0x53) call to `willPay` is a normal self-paid transaction: the caller pays gas and no sponsorship happens.');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const config = getConfig();
  const rpc = makeRpc(config.rpcUrl);

  console.log('Turnstile proof runner');
  console.log(`  rpc:     ${config.rpcUrl}`);
  console.log(`  mode:    ${BROADCAST ? 'BROADCAST (real txs)' : 'dry-run (no txs sent; pass --broadcast to execute)'}`);
  console.log(`  time:    ${nowIso()}`);

  try {
    const chainId = await rpc.chainId();
    console.log(`  chainId: ${chainId}`);
    if (chainId !== 688689n) {
      console.log(`  WARNING: expected Pharos Atlantic chainId 688689, got ${chainId}`);
    }

    let challenge = null;
    let turnstile = null;

    if (!SKIP_CHALLENGE) {
      const hasABC = config.keys.A && config.keys.B && config.keys.C;
      if (!hasABC) {
        console.log('\n  Skipping ChallengeSponsor proof: PRIVATE_KEY_A/B/C not set.');
        console.log('  (Register at the challenge form, then paste the A/B/C keys into .env)');
        challenge = { skipped: true, reason: 'missing A/B/C keys' };
      } else {
        challenge = await runChallengeProof(rpc, config);
      }
    } else {
      challenge = { skipped: true, reason: '--skip-challenge' };
    }

    if (!SKIP_TURNSTILE) {
      turnstile = await runTurnstileProof(rpc, config);
    } else {
      turnstile = { skipped: true, reason: '--skip-turnstile' };
    }

    // Inspect all broadcast txs
    const inspections = [];
    const allSteps = [...(challenge?.steps || []), ...(turnstile?.live || [])];
    const hashes = allSteps.filter(s => s.broadcastHash).map(s => ({ label: s.label, hash: s.broadcastHash }));
    if (hashes.length) {
      banner('Transaction inspection (fee attribution)');
      for (const h of hashes) {
        const r = await inspectTx(rpc, h.hash, { senderLabel: h.label });
        inspections.push({ label: h.label, ...r });
        printInspection({ label: h.label, ...r });
        console.log('');
      }
    }

    const generatedAt = nowIso();
    const evidence = {
      generatedAt,
      chainId: chainId.toString(),
      rpc: config.rpcUrl,
      mode: BROADCAST ? 'broadcast' : 'dry-run',
      contracts: config.contracts,
      challenge,
      turnstile,
      inspections,
    };

    const stamp = slug(generatedAt);
    const evidencePath = path.join(ROOT, 'evidence', `proof-${stamp}.json`);
    const latestPath = path.join(ROOT, 'evidence', 'proof-latest.json');
    const proofMdPath = path.join(ROOT, 'SUBMISSION_PROOF.md');

    saveJson(evidencePath, evidence);
    saveJson(latestPath, evidence);
    console.log(`\nWrote:`);
    console.log(`  ${evidencePath}`);
    console.log(`  ${latestPath}`);

    // Only overwrite SUBMISSION_PROOF.md when we have real broadcast evidence.
    const hasBroadcastEvidence = inspections.length > 0 || (challenge?.steps || []).some(s => s.broadcastHash);
    if (hasBroadcastEvidence) {
      fs.writeFileSync(proofMdPath, renderProofMd({ config, chainId: chainId.toString(), challenge, turnstile, inspections, generatedAt }) + '\n');
      console.log(`  ${proofMdPath}`);
    } else {
      console.log(`  (SUBMISSION_PROOF.md left unchanged — run with --broadcast to generate)`);
    }

    if (!BROADCAST) {
      console.log(`\nDry run only. To execute on-chain:`);
      console.log(`  1. copy .env.example to .env and fill keys`);
      console.log(`  2. npm run prove -- --broadcast`);
    }
  } finally {
    rpc.destroy();
  }
}

main().catch((err) => {
  console.error('\nError:', err.message || err);
  process.exit(1);
});
