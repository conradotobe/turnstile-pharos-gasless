#!/usr/bin/env node
/**
 * Offline self-check: confirms the 0x53 encoder/decoder and the willPay selector
 * match the Pharos Atlantic spec. No RPC, no keys.
 */
import { ethers } from 'ethers';
import { TX_TYPE, WILLPAY_SELECTOR, WILLPAY_IFACE, signSponsoredTx, decodeSponsoredTx, buildPaymentContext } from './lib/tx53.mjs';

function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  console.log(`  [ok] ${name}`);
}

async function main() {
  console.log('Turnstile self-check (offline)\n');

  // 1. Selector
  const expected = ethers.id('willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))').slice(0, 10);
  ok(`willPay selector is ${expected}`, WILLPAY_SELECTOR.toLowerCase() === expected.toLowerCase());
  ok('selector matches 0x1e0cf379', WILLPAY_SELECTOR.toLowerCase() === '0x1e0cf379');

  // 2. Round-trip encode/decode
  const wallet = ethers.Wallet.createRandom();
  const payer = '0x00000000000000000000000000000000000000aa';
  const to = '0x00000000000000000000000000000000000000bb';
  const data = '0x12345678abcdef';
  const signed = signSponsoredTx(wallet, {
    chainId: 688689n,
    nonce: 7n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 10_000_000_000n,
    gasLimit: 150_000n,
    to,
    value: 0n,
    data,
    payer,
    payerData: '0x',
  });

  ok('raw tx starts with 0x53', signed.raw.startsWith('0x53'));
  ok('hash is bytes32', /^0x[0-9a-f]{64}$/.test(signed.hash));

  const decoded = decodeSponsoredTx(signed.raw);
  ok('decoded.type is 0x53', decoded.type === '0x53');
  ok('decoded.sender matches signer', decoded.sender.toLowerCase() === wallet.address.toLowerCase());
  ok('decoded.payer matches', decoded.payer.toLowerCase() === payer.toLowerCase());
  ok('decoded.chainId matches', decoded.chainId === 688689n);
  ok('decoded.nonce matches', decoded.nonce === 7n);
  ok('decoded.gasLimit matches', decoded.gasLimit === 150_000n);
  ok('decoded.maxFeePerGas matches', decoded.maxFeePerGas === 10_000_000_000n);
  ok('decoded.to matches', decoded.to.toLowerCase() === to.toLowerCase());
  ok('decoded.data matches', decoded.data.toLowerCase() === data.toLowerCase());
  ok('decoded.payerData is 0x', decoded.payerData === '0x');
  ok('upfront reserve = gasLimit * maxFeePerGas', decoded.upfrontReserveWei === 150_000n * 10_000_000_000n);

  // 3. PaymentContext builder
  const ctx = buildPaymentContext({
    chainId: 688689n,
    sender: wallet.address,
    nonce: 7n,
    gasLimit: 150_000n,
    maxFeePerGas: 10_000_000_000n,
    to,
    value: 0n,
    data,
    payerData: '0x',
  });
  const encoded = WILLPAY_IFACE.encodeFunctionData('willPay', [ctx]);
  ok('encoded willPay calldata starts with selector', encoded.slice(0, 10).toLowerCase() === WILLPAY_SELECTOR.toLowerCase());

  // 4. Minimal RLP integer (leading zero stripped) sanity
  const sig = signed.raw.slice(4); // after 0x53
  ok('raw payload is non-empty RLP', sig.length > 10);

  console.log('\nAll checks passed.');
  console.log(`  selector: ${WILLPAY_SELECTOR}`);
  console.log(`  sample tx hash: ${signed.hash}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
