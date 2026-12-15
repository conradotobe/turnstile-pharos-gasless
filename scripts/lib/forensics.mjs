import { ethers } from 'ethers';
import { buildPaymentContext } from './tx53.mjs';

export const CHALLENGE_SPONSOR_ABI = [
  'function remainingBudgetWei(address account) view returns (uint256)',
  'function granted(address account) view returns (bool)',
  'function checkPayment((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
  'event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)',
];

export const TURNSTILE_ABI = [
  'function remainingBudgetWei(address account) view returns (uint256)',
  'function usedTxCount(address account) view returns (uint32)',
  'function granted(address account) view returns (bool)',
  'function paused() view returns (bool)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function checkPayment((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
  'function passOf(address account) view returns (bool isGranted, uint256 budgetWei, uint32 txUsed, uint32 txMax)',
  'event PassUsed(address indexed sender, address indexed target, bytes4 indexed selector, uint64 nonce, uint256 reservedWei, uint256 remainingWei, uint32 usedTx)',
];

export const REGISTRY_ABI = [
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
  'function maxGasPriceOf(address sponsor) view returns (uint256)',
  'function withdrawalOf(address sponsor) view returns (uint256 amount, uint256 readyBlock)',
];

export const CHALLENGE_DECISIONS = [
  'Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'NotSingleCall',
  'WrongTarget', 'NonZeroValue', 'WrongSelector', 'GasLimitTooHigh', 'InsufficientBudget',
];

export const TURNSTILE_DECISIONS = [
  'Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'BadCallShape',
  'TargetNotAllowed', 'SelectorNotAllowed', 'ValueNotAllowed', 'GasLimitTooHigh',
  'FeeCapTooHigh', 'NoPass', 'TxCountExceeded', 'BudgetExceeded',
];

const challengeIface = new ethers.Interface(CHALLENGE_SPONSOR_ABI);
const turnstileIface = new ethers.Interface(TURNSTILE_ABI);
const registryIface = new ethers.Interface(REGISTRY_ABI);

export function sameAddr(a, b) {
  return a && b && a.toLowerCase() === b.toLowerCase();
}

export async function readChallengeQuota(rpc, sponsor, account, blockTag = 'latest') {
  const data = challengeIface.encodeFunctionData('remainingBudgetWei', [account]);
  const raw = await rpc.call('eth_call', [{ to: sponsor, data }, blockTag]);
  const [remainingWei] = challengeIface.decodeFunctionResult('remainingBudgetWei', raw);
  return { account: ethers.getAddress(account), remainingWei, remainingPros: ethers.formatEther(remainingWei) };
}

export async function readTurnstilePass(rpc, turnstile, account, blockTag = 'latest') {
  const data = turnstileIface.encodeFunctionData('passOf', [account]);
  const raw = await rpc.call('eth_call', [{ to: turnstile, data }, blockTag]);
  const [isGranted, budgetWei, txUsed, txMax] = turnstileIface.decodeFunctionResult('passOf', raw);
  return { account: ethers.getAddress(account), isGranted, budgetWei, budgetPros: ethers.formatEther(budgetWei), txUsed: Number(txUsed), txMax: Number(txMax) };
}

export async function readVaultStatus(rpc, registry, sponsor, blockTag = 'latest') {
  const balData = registryIface.encodeFunctionData('lockedBalanceOf', [sponsor]);
  const capData = registryIface.encodeFunctionData('maxGasPriceOf', [sponsor]);
  const wdData = registryIface.encodeFunctionData('withdrawalOf', [sponsor]);
  const [balRaw, capRaw, wdRaw] = await Promise.all([
    rpc.call('eth_call', [{ to: registry, data: balData }, blockTag]),
    rpc.call('eth_call', [{ to: registry, data: capData }, blockTag]),
    rpc.call('eth_call', [{ to: registry, data: wdData }, blockTag]),
  ]);
  const [lockedWei] = registryIface.decodeFunctionResult('lockedBalanceOf', balRaw);
  const [maxGasPriceWei] = registryIface.decodeFunctionResult('maxGasPriceOf', capRaw);
  const [pendingExitWei, exitReadyBlock] = registryIface.decodeFunctionResult('withdrawalOf', wdRaw);
  return { lockedWei, lockedPros: ethers.formatEther(lockedWei), maxGasPriceWei, maxGasPriceGwei: ethers.formatUnits(maxGasPriceWei, 'gwei'), pendingExitWei, exitReadyBlock: Number(exitReadyBlock) };
}

export async function previewChallengePayment(rpc, sponsor, ctxFields) {
  const ctx = buildPaymentContext(ctxFields);
  const data = challengeIface.encodeFunctionData('checkPayment', [ctx]);
  try {
    const raw = await rpc.call('eth_call', [{ to: sponsor, data }, 'latest']);
    const [decision, reserveWei, remainingWei] = challengeIface.decodeFunctionResult('checkPayment', raw);
    const idx = Number(decision);
    return { ok: true, decision: CHALLENGE_DECISIONS[idx] ?? `Unknown(${idx})`, decisionIndex: idx, approved: idx === 0, reserveWei, remainingWei };
  } catch (err) {
    return { ok: false, error: String(err?.shortMessage || err?.message || err).slice(0, 200) };
  }
}

export async function previewTurnstilePayment(rpc, turnstile, ctxFields) {
  const ctx = buildPaymentContext(ctxFields);
  const data = turnstileIface.encodeFunctionData('checkPayment', [ctx]);
  try {
    const raw = await rpc.call('eth_call', [{ to: turnstile, data }, 'latest']);
    const [decision, reserveWei, remainingWei] = turnstileIface.decodeFunctionResult('checkPayment', raw);
    const idx = Number(decision);
    return { ok: true, decision: TURNSTILE_DECISIONS[idx] ?? `Unknown(${idx})`, decisionIndex: idx, approved: idx === 0, reserveWei, remainingWei };
  } catch (err) {
    return { ok: false, error: String(err?.shortMessage || err?.message || err).slice(0, 200) };
  }
}

function decodeLogs(logs = []) {
  const out = [];
  for (const log of logs) {
    try {
      const parsed = challengeIface.parseLog({ topics: log.topics, data: log.data });
      if (parsed && parsed.name === 'QuotaReserved') {
        out.push({
          kind: 'QuotaReserved',
          payer: ethers.getAddress(log.address),
          sender: ethers.getAddress(parsed.args.sender),
          nonce: BigInt(parsed.args.nonce),
          reservedWei: BigInt(parsed.args.reservedWei),
          remainingWei: BigInt(parsed.args.remainingWei),
        });
        continue;
      }
    } catch {}
    try {
      const parsed = turnstileIface.parseLog({ topics: log.topics, data: log.data });
      if (parsed && parsed.name === 'PassUsed') {
        out.push({
          kind: 'PassUsed',
          payer: ethers.getAddress(log.address),
          sender: ethers.getAddress(parsed.args.sender),
          target: ethers.getAddress(parsed.args.target),
          selector: parsed.args.selector,
          nonce: BigInt(parsed.args.nonce),
          reservedWei: BigInt(parsed.args.reservedWei),
          remainingWei: BigInt(parsed.args.remainingWei),
          usedTx: Number(parsed.args.usedTx),
        });
      }
    } catch {}
  }
  return out;
}

export async function inspectTx(rpc, hash, { senderLabel = null } = {}) {
  const [tx, receipt] = await Promise.all([rpc.getTx(hash), rpc.getReceipt(hash)]);
  if (!receipt) return { found: false, hash, note: 'Receipt not found (pending or unknown).' };

  const txType = (receipt.type || tx?.type || '0x0').toLowerCase();
  const status = BigInt(receipt.status) === 1n ? 'success' : 'reverted';
  const gasUsed = BigInt(receipt.gasUsed);
  const effectiveGasPrice = BigInt(receipt.effectiveGasPrice || tx?.gasPrice || 0);
  const gasFeeWei = gasUsed * effectiveGasPrice;
  const sender = ethers.getAddress(receipt.from);
  const payer = receipt.payer || tx?.payer || null;
  const to = receipt.to ? ethers.getAddress(receipt.to) : null;
  const blockNumber = BigInt(receipt.blockNumber);

  // Sender balance delta across the block (best-effort).
  let senderBalanceBefore = null;
  let senderBalanceAfter = null;
  let senderDeltaWei = null;
  let deltaSource = 'unavailable';
  if (blockNumber > 0n) {
    try {
      const [b0, b1] = await Promise.all([
        rpc.getBalance(sender, ethers.toQuantity(blockNumber - 1n)),
        rpc.getBalance(sender, ethers.toQuantity(blockNumber)),
      ]);
      senderBalanceBefore = b0;
      senderBalanceAfter = b1;
      senderDeltaWei = b1 - b0;
      deltaSource = 'adjacent_block_balance';
    } catch {
      deltaSource = 'historical_state_unavailable';
    }
  }

  const decodedLogs = decodeLogs(receipt.logs || []);
  const hasApprovalLog = decodedLogs.some((l) => sameAddr(l.sender, sender));

  // Fee attribution.
  let feeBearer = 'unknown';
  let classification = 'unknown';
  if (txType !== '0x53') {
    feeBearer = `sender (${sender})`;
    classification = status === 'success' ? 'SELF_PAID_SUCCESS' : 'SELF_PAID_REVERTED';
  } else if (senderDeltaWei === 0n) {
    feeBearer = `sponsor/payer (${payer ? ethers.getAddress(payer) : 'unknown'})`;
    classification = status === 'success' ? 'SPONSORED_SUCCESS' : 'SPONSORED_TARGET_REVERTED_PAYER_CHARGED';
  } else if (senderDeltaWei !== null && senderDeltaWei === -gasFeeWei) {
    feeBearer = `sender (${sender}) [sponsor declined / not applied]`;
    classification = 'SPONSORED_DECLINED_SENDER_CHARGED';
  } else if (senderDeltaWei !== null) {
    feeBearer = `mixed/unexpected (delta ${ethers.formatEther(senderDeltaWei)} PROS)`;
    classification = 'MIXED_OR_UNEXPECTED';
  } else {
    // can't read balances; fall back to logs
    if (hasApprovalLog && status === 'reverted') {
      feeBearer = `likely sponsor/payer (${payer || 'unknown'}) — approval log present, target reverted`;
      classification = 'SPONSORED_TARGET_REVERTED_PAYER_CHARGED';
    } else if (hasApprovalLog) {
      feeBearer = `likely sponsor/payer (${payer || 'unknown'}) — approval log present`;
      classification = 'SPONSORED_SUCCESS';
    } else {
      feeBearer = 'unknown (no historical balance, no approval log)';
      classification = 'UNRESOLVED';
    }
  }

  return {
    found: true,
    hash,
    senderLabel,
    type: txType,
    status,
    blockNumber: blockNumber.toString(),
    from: sender,
    to,
    payer: payer ? ethers.getAddress(payer) : null,
    gasUsed: gasUsed.toString(),
    effectiveGasPriceGwei: ethers.formatUnits(effectiveGasPrice, 'gwei'),
    gasFeeWei: gasFeeWei.toString(),
    gasFeePros: ethers.formatEther(gasFeeWei),
    senderBalanceBeforeWei: senderBalanceBefore?.toString() ?? null,
    senderBalanceAfterWei: senderBalanceAfter?.toString() ?? null,
    senderDeltaWei: senderDeltaWei?.toString() ?? null,
    senderDeltaPros: senderDeltaWei !== null ? ethers.formatEther(senderDeltaWei) : null,
    deltaSource,
    feeBearer,
    classification,
    hasApprovalLog,
    decodedLogs: decodedLogs.map((l) => ({
      ...l,
      nonce: l.nonce?.toString?.() ?? l.nonce,
      reservedWei: l.reservedWei?.toString?.() ?? l.reservedWei,
      remainingWei: l.remainingWei?.toString?.() ?? l.remainingWei,
      reservedPros: l.reservedWei !== undefined ? ethers.formatEther(l.reservedWei) : undefined,
      remainingPros: l.remainingWei !== undefined ? ethers.formatEther(l.remainingWei) : undefined,
    })),
  };
}

export function printInspection(r) {
  if (!r.found) {
    console.log(`  tx: ${r.hash}`);
    console.log(`  ${r.note}`);
    return;
  }
  console.log(`  tx:      ${r.hash}`);
  console.log(`  type:    ${r.type}    status: ${r.status}    block: ${r.blockNumber}`);
  console.log(`  from:    ${r.from}${r.senderLabel ? ` (${r.senderLabel})` : ''}`);
  console.log(`  to:      ${r.to ?? '(create)'}`);
  console.log(`  payer:   ${r.payer ?? '(none / self-paid)'}`);
  console.log(`  gas:     used=${r.gasUsed}  price=${r.effectiveGasPriceGwei} gwei  fee=${r.gasFeePros} PROS`);
  if (r.senderDeltaPros !== null) {
    console.log(`  sender Δ: ${r.senderDeltaPros} PROS  (${r.deltaSource})`);
  } else {
    console.log(`  sender Δ: unavailable (${r.deltaSource})`);
  }
  console.log(`  paid by: ${r.feeBearer}`);
  console.log(`  class:   ${r.classification}`);
  if (r.decodedLogs.length) {
    for (const l of r.decodedLogs) {
      if (l.kind === 'QuotaReserved') {
        console.log(`  log:     QuotaReserved sender=${l.sender} nonce=${l.nonce} reserved=${l.reservedPros} remaining=${l.remainingPros}`);
      } else if (l.kind === 'PassUsed') {
        console.log(`  log:     PassUsed sender=${l.sender} target=${l.target} selector=${l.selector} reserved=${l.reservedPros} remaining=${l.remainingPros} txCount=${l.usedTx}`);
      }
    }
  } else {
    console.log(`  log:     (no sponsor approval log decoded)`);
  }
}
