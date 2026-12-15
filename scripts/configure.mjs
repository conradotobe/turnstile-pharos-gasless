#!/usr/bin/env node
/**
 * Configure a deployed Turnstile: allowlist target+selector, grant passes, fund vault.
 *
 * Usage examples:
 *   npm run configure -- --turnstile 0x... --allow-reference-app --grant-a 0.02 --grant-b 0.01
 *   npm run configure -- --turnstile 0x... --allow-target 0x... --allow-selector 0x12345678
 *   npm run configure -- --turnstile 0x... --fund-pros 0.05 --max-fee-gwei 10
 *
 * Needs DEPLOYER_PRIVATE_KEY in .env (must be the Turnstile owner).
 */
import { ethers } from 'ethers';
import { getConfig, mustKey } from './lib/config.mjs';
import { makeRpc, waitForReceipt } from './lib/rpc.mjs';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1] ?? fallback;
}
function has(name) { return process.argv.includes(`--${name}`); }

const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

const TURNSTILE_ABI = [
  'function setTargetRule(address target, bool allowed, bool allowAnySelector) external',
  'function setSelectorAllowed(address target, bytes4 selector, bool allowed) external',
  'function grantPass(address account, uint256 budgetWei) external',
  'function grantPassBatch(address[] accounts, uint256 budgetWei) external',
  'function topUpPasses(bytes32 batchId, address[] accounts, uint256 addWei) external',
  'function setPaused(bool paused_) external',
  'function setVaultMaxGasPrice(uint256 priceWei) external',
  'function fundAndLock() external payable',
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
];

try {
  const key = mustKey('DEPLOYER_PRIVATE_KEY', config.deployerKey);
  const wallet = new ethers.Wallet(key, rpc.provider);
  const turnstileAddr = arg('turnstile', config.contracts.turnstile);
  if (!turnstileAddr) throw new Error('Provide --turnstile 0x... or set TURNSTILE_ADDRESS in .env');

  const gate = new ethers.Contract(turnstileAddr, TURNSTILE_ABI, wallet);
  const owner = await gate.owner();
  console.log(`Turnstile: ${turnstileAddr}`);
  console.log(`owner:     ${owner}`);
  console.log(`you:       ${wallet.address}`);
  if (owner.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('Deployer key is not the Turnstile owner.');
  }

  async function send(label, fn) {
    console.log(`\n> ${label}`);
    const tx = await fn();
    console.log(`  tx: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`  status: ${receipt.status === 1 ? 'ok' : 'reverted'}  block=${receipt.blockNumber}`);
    return receipt;
  }

  // Allow ReferenceApp.run(uint256)
  if (has('allow-reference-app')) {
    const target = config.contracts.referenceApp;
    const selector = new ethers.Interface(['function run(uint256 input)']).getFunction('run').selector;
    await send(`allow target ${target} selector ${selector} (ReferenceApp.run)`, () =>
      gate.setTargetRule(target, true, false)
    );
    await send(`set selector allowed`, () =>
      gate.setSelectorAllowed(target, selector, true)
    );
  }

  // Allow arbitrary target/selector
  const allowTarget = arg('allow-target');
  const allowSelector = arg('allow-selector');
  if (allowTarget) {
    const sel = allowSelector || '0x00000000';
    const any = has('allow-any-selector');
    await send(`allow target ${allowTarget} anySelector=${any}`, () =>
      gate.setTargetRule(allowTarget, true, any)
    );
    if (!any && allowSelector) {
      await send(`allow selector ${allowSelector} on ${allowTarget}`, () =>
        gate.setSelectorAllowed(allowTarget, allowSelector, true)
      );
    }
  }

  // Vault funding
  const maxFeeGwei = arg('max-fee-gwei');
  if (maxFeeGwei) {
    const wei = ethers.parseUnits(String(maxFeeGwei), 'gwei');
    await send(`set vault maxGasPrice = ${maxFeeGwei} gwei`, () => gate.setVaultMaxGasPrice(wei));
  }
  const fundPros = arg('fund-pros');
  if (fundPros) {
    const value = ethers.parseEther(String(fundPros));
    await send(`fundAndLock ${fundPros} PROS`, () => gate.fundAndLock({ value }));
  }

  // Grant passes
  const grantA = arg('grant-a');
  const grantB = arg('grant-b');
  const grantC = arg('grant-c');
  if (grantA && config.keys.A) {
    const a = new ethers.Wallet(mustKey('PRIVATE_KEY_A', config.keys.A)).address;
    await send(`grant A (${a}) budget=${grantA} PROS`, () => gate.grantPass(a, ethers.parseEther(String(grantA))));
  }
  if (grantB && config.keys.B) {
    const b = new ethers.Wallet(mustKey('PRIVATE_KEY_B', config.keys.B)).address;
    await send(`grant B (${b}) budget=${grantB} PROS`, () => gate.grantPass(b, ethers.parseEther(String(grantB))));
  }
  if (grantC && config.keys.C) {
    const c = new ethers.Wallet(mustKey('PRIVATE_KEY_C', config.keys.C)).address;
    await send(`grant C (${c}) budget=${grantC} PROS`, () => gate.grantPass(c, ethers.parseEther(String(grantC))));
  }

  // Generic grant
  const grantTo = arg('grant-to');
  const grantBudget = arg('grant-budget');
  if (grantTo && grantBudget) {
    await send(`grant ${grantTo} budget=${grantBudget} PROS`, () => gate.grantPass(grantTo, ethers.parseEther(String(grantBudget))));
  }

  // Unpause / pause
  if (has('unpause')) {
    await send('unpause', () => gate.setPaused(false));
  }
  if (has('pause')) {
    await send('pause', () => gate.setPaused(true));
  }

  const paused = await gate.paused();
  console.log(`\nDone. paused=${paused}`);
} finally {
  rpc.destroy();
}
