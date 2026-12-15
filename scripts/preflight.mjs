#!/usr/bin/env node
/**
 * Preflight: show chain + account + sponsor status. Read-only.
 */
import { ethers } from 'ethers';
import { getConfig, mustKey } from './lib/config.mjs';
import { makeRpc } from './lib/rpc.mjs';
import { readChallengeQuota, readVaultStatus, readTurnstilePass } from './lib/forensics.mjs';

const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

function line(k, v) { console.log(`  ${k.padEnd(22)} ${v}`); }

try {
  const chainId = await rpc.chainId();
  const block = await rpc.blockNumber();
  const gasPrice = await rpc.gasPrice();

  console.log('Turnstile preflight\n');
  line('rpc', config.rpcUrl);
  line('chainId', chainId.toString());
  line('block', block.toString());
  line('gasPrice', `${ethers.formatUnits(gasPrice, 'gwei')} gwei`);
  console.log('');

  console.log('Contracts:');
  line('ChallengeSponsor', config.contracts.challengeSponsor);
  line('ReferenceApp', config.contracts.referenceApp);
  line('SponsorRegistry', config.contracts.sponsorRegistry);
  line('Turnstile', config.contracts.turnstile || '(not set)');
  console.log('');

  // Vault status for ChallengeSponsor
  try {
    const v = await readVaultStatus(rpc, config.contracts.sponsorRegistry, config.contracts.challengeSponsor);
    console.log('ChallengeSponsor vault:');
    line('locked', `${v.lockedPros} PROS`);
    line('maxGasPrice', `${v.maxGasPriceGwei} gwei`);
    line('pendingExit', v.pendingExitWei.toString());
    console.log('');
  } catch (e) {
    console.log(`ChallengeSponsor vault: unavailable (${String(e.message||e).slice(0,120)})\n`);
  }

  // A/B/C if present
  const labels = ['A','B','C'];
  const hasAny = labels.some(l => config.keys[l]);
  if (hasAny) {
    console.log('Challenge accounts:');
    for (const l of labels) {
      if (!config.keys[l]) { line(l, '(no key)'); continue; }
      try {
        const wallet = new ethers.Wallet(mustKey(`PRIVATE_KEY_${l}`, config.keys[l]));
        const [bal, nonce] = await Promise.all([rpc.getBalance(wallet.address), rpc.getNonce(wallet.address)]);
        let budget = 'n/a';
        try {
          const q = await readChallengeQuota(rpc, config.contracts.challengeSponsor, wallet.address);
          budget = `${q.remainingPros} PROS`;
        } catch {}
        line(l, `${wallet.address}  balance=${ethers.formatEther(bal)} PROS  nonce=${nonce}  budget=${budget}`);
      } catch (e) {
        line(l, `error: ${String(e.message||e).slice(0,120)}`);
      }
    }
    console.log('');
  } else {
    console.log('Challenge accounts: (no A/B/C keys in .env)\n');
  }

  // Turnstile status if set
  if (config.contracts.turnstile) {
    console.log('Turnstile:');
    try {
      const v = await readVaultStatus(rpc, config.contracts.sponsorRegistry, config.contracts.turnstile);
      line('locked', `${v.lockedPros} PROS`);
      line('maxGasPrice', `${v.maxGasPriceGwei} gwei`);
    } catch (e) {
      line('vault', `unavailable (${String(e.message||e).slice(0,120)})`);
    }
    if (config.keys.A) {
      try {
        const A = new ethers.Wallet(mustKey('PRIVATE_KEY_A', config.keys.A));
        const p = await readTurnstilePass(rpc, config.contracts.turnstile, A.address);
        line('A pass', `granted=${p.isGranted} budget=${p.budgetPros} PROS used=${p.txUsed}/${p.txMax}`);
      } catch {}
    }
  }

  console.log('\nPreflight OK.');
} finally {
  rpc.destroy();
}
