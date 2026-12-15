import { ethers } from 'ethers';

export const TX_TYPE = 0x53;

export const WILLPAY_ABI = [
  'function willPay((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) returns (bool)',
];

export const WILLPAY_IFACE = new ethers.Interface(WILLPAY_ABI);
export const WILLPAY_SELECTOR = WILLPAY_IFACE.getFunction('willPay').selector; // 0x1e0cf379

// --- RLP helpers ---

function rlpUint(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error(`RLP uint cannot be negative: ${value}`);
  if (n === 0n) return '0x';
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) hex = '0' + hex;
  return '0x' + hex;
}

function rlpAddr(address) {
  if (!address) return '0x';
  return ethers.getAddress(address).toLowerCase();
}

function rlpAccessList(accessList) {
  return (accessList || []).map(({ address, storageKeys }) => [
    rlpAddr(address),
    (storageKeys || []).map((k) => ethers.zeroPadValue(k, 32)),
  ]);
}

function rlpSigScalar(hex32) {
  // envelope r/s must be minimal RLP integers (no leading zero bytes)
  return rlpUint(BigInt(hex32));
}

export function senderDigest(tx, payerDataBytes) {
  const payload = ethers.encodeRlp([
    rlpUint(tx.chainId),
    rlpUint(tx.nonce),
    rlpUint(tx.maxPriorityFeePerGas),
    rlpUint(tx.maxFeePerGas),
    rlpUint(tx.gasLimit),
    rlpAddr(tx.to),
    rlpUint(tx.value ?? 0n),
    ethers.hexlify(tx.data || '0x'),
    rlpAccessList(tx.accessList),
    rlpAddr(tx.payer),
    ethers.hexlify(payerDataBytes),
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE]), payload]));
}

function signDigest(wallet, digest) {
  const sig = ethers.Signature.from(wallet.signingKey.sign(digest));
  return { r: sig.r, s: sig.s, yParity: sig.yParity };
}

/**
 * Sign a Pharos type 0x53 sponsored transaction (contract payer).
 * tx: { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, accessList?, payer, payerData? }
 */
export function signSponsoredTx(senderWallet, tx) {
  if (!tx.payer) throw new Error('payer is required');
  const payer = ethers.getAddress(tx.payer);
  if (payer === ethers.ZeroAddress) throw new Error('payer must not be zero address');

  const filled = {
    chainId: BigInt(tx.chainId),
    nonce: BigInt(tx.nonce),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(tx.maxFeePerGas),
    gasLimit: BigInt(tx.gasLimit),
    to: tx.to ?? null,
    value: BigInt(tx.value ?? 0n),
    data: tx.data ?? '0x',
    accessList: tx.accessList ?? [],
    payer,
    payerData: tx.payerData ?? '0x',
  };

  const payerData = ethers.getBytes(filled.payerData);
  const digest = senderDigest(filled, payerData);
  const { r, s, yParity } = signDigest(senderWallet, digest);

  const raw = ethers.concat([
    new Uint8Array([TX_TYPE]),
    ethers.encodeRlp([
      rlpUint(filled.chainId),
      rlpUint(filled.nonce),
      rlpUint(filled.maxPriorityFeePerGas),
      rlpUint(filled.maxFeePerGas),
      rlpUint(filled.gasLimit),
      rlpAddr(filled.to),
      rlpUint(filled.value),
      ethers.hexlify(filled.data),
      rlpAccessList(filled.accessList),
      rlpAddr(payer),
      ethers.hexlify(payerData),
      rlpUint(yParity),
      rlpSigScalar(r),
      rlpSigScalar(s),
    ]),
  ]);

  return {
    raw: ethers.hexlify(raw),
    hash: ethers.keccak256(raw),
    sender: senderWallet.address,
    payer,
    payerData: ethers.hexlify(payerData),
  };
}

export function decodeSponsoredTx(rawHex) {
  const bytes = ethers.getBytes(rawHex);
  if (bytes.length < 2 || bytes[0] !== TX_TYPE) {
    throw new Error(`Expected 0x53 prefix, got 0x${(bytes[0] ?? 0).toString(16)}`);
  }
  const fields = ethers.decodeRlp(ethers.hexlify(bytes.slice(1)));
  if (!Array.isArray(fields) || fields.length !== 14) {
    throw new Error(`Expected 14 RLP fields, got ${fields?.length}`);
  }
  const toBig = (h) => (h === '0x' ? 0n : BigInt(h));
  const digest = ethers.keccak256(
    ethers.concat([new Uint8Array([TX_TYPE]), ethers.encodeRlp(fields.slice(0, 11))])
  );
  const yParity = Number(toBig(fields[11]));
  const r = ethers.zeroPadValue(fields[12] === '0x' ? '0x00' : fields[12], 32);
  const s = ethers.zeroPadValue(fields[13] === '0x' ? '0x00' : fields[13], 32);
  const sender = ethers.recoverAddress(digest, { r, s, yParity });
  return {
    type: '0x53',
    hash: ethers.keccak256(bytes),
    chainId: toBig(fields[0]),
    nonce: toBig(fields[1]),
    maxPriorityFeePerGas: toBig(fields[2]),
    maxFeePerGas: toBig(fields[3]),
    gasLimit: toBig(fields[4]),
    to: fields[5] === '0x' ? null : ethers.getAddress(fields[5]),
    value: toBig(fields[6]),
    data: fields[7],
    accessList: fields[8],
    payer: ethers.getAddress(fields[9]),
    payerData: fields[10],
    sender,
    upfrontReserveWei: toBig(fields[4]) * toBig(fields[3]),
  };
}

/**
 * Build the PaymentContext struct as ethers expects it for willPay/checkPayment calls.
 */
export function buildPaymentContext({ chainId, sender, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas = 0n, to, value = 0n, data = '0x', payerData = '0x' }) {
  return {
    chainId: BigInt(chainId),
    sender: ethers.getAddress(sender),
    nonce: BigInt(nonce),
    gasLimit: BigInt(gasLimit),
    maxFeePerGas: BigInt(maxFeePerGas),
    effectivePriorityFeePerGas: BigInt(maxPriorityFeePerGas),
    calls: [{ to: ethers.getAddress(to), value: BigInt(value), data: ethers.hexlify(data) }],
    payerData: ethers.hexlify(payerData),
  };
}
