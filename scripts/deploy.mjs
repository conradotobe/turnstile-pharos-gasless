#!/usr/bin/env node
/**
 * Deploy Turnstile to Pharos Atlantic.
 *
 * Prereqs:
 *   - forge build (produces out/Turnstile.sol/Turnstile.json)
 *   - DEPLOYER_PRIVATE_KEY in .env
 *   - deployer funded with testnet PROS (faucet)
 *
 * Usage:
 *   npm run deploy
 *   npm run deploy -- --max-gas 300000 --max-fee-gwei 20 --max-tx 10
 */
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { getConfig, mustKey, ROOT } from './lib/config.mjs';
import { makeRpc, waitForReceipt } from './lib/rpc.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1] ?? fallback;
}

const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

try {
  const key = mustKey('DEPLOYER_PRIVATE_KEY', config.deployerKey);
  const wallet = new ethers.Wallet(key, rpc.provider);

  const artifactPath = path.join(ROOT, 'out', 'Turnstile.sol', 'Turnstile.json');
  if (!fs.existsSync(artifactPath)) {
    console.error(`Missing forge artifact: ${artifactPath}`);
    console.error('Run: forge build');
    process.exit(1);
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const bytecode = artifact.bytecode?.object || artifact.bytecode;
  if (!bytecode || bytecode === '0x') {
    console.error('Artifact has no bytecode. Run: forge build');
    process.exit(1);
  }

  const chainId = await rpc.chainId();
  const balance = await rpc.getBalance(wallet.address);
  console.log('Deploy Turnstile');
  console.log(`  chainId:  ${chainId}`);
  console.log(`  deployer: ${wallet.address}`);
  console.log(`  balance:  ${ethers.formatEther(balance)} PROS`);

  if (chainId !== 688689n) {
    console.log('  WARNING: expected chainId 688689 (Pharos Atlantic)');
  }
  if (balance === 0n) {
    console.error('  Deployer has no balance. Fund it from a faucet first.');
    process.exit(1);
  }

  const registry = config.contracts.sponsorRegistry;
  const operator = arg('operator', wallet.address);
  const maxGas = BigInt(arg('max-gas', '300000'));
  const maxFeeCap = ethers.parseUnits(String(arg('max-fee-gwei', '20')), 'gwei');
  const maxTx = Number(arg('max-tx', '10'));
  const allowValue = arg('allow-value', 'false') === 'true';

  console.log('\n  constructor args:');
  console.log(`    registry:        ${registry}`);
  console.log(`    operator:        ${operator}`);
  console.log(`    maxGasLimitPerTx: ${maxGas}`);
  console.log(`    maxFeePerGasCap:  ${maxFeeCap} (${ethers.formatUnits(maxFeeCap,'gwei')} gwei)`);
  console.log(`    maxTxPerSender:   ${maxTx}`);
  console.log(`    allowValue:       ${allowValue}`);

  const factory = new ethers.ContractFactory(artifact.abi, bytecode, wallet);
  const contract = await factory.deploy(registry, operator, maxGas, maxFeeCap, maxTx, allowValue);
  console.log(`\n  tx hash: ${contract.deploymentTransaction().hash}`);
  console.log('  waiting for confirmation...');
  await contract.waitForDeployment();
  const address = await contract.getAddress();

  console.log(`\n  ✅ Turnstile deployed: ${address}`);
  console.log(`  explorer: https://atlantic.pharosscan.xyz/address/${address}`);
  console.log(`\n  Next:`);
  console.log(`    1. Add TURNSTILE_ADDRESS=${address} to .env`);
  console.log(`    2. Run: npm run configure -- --turnstile ${address}`);

  // Save deployment record
  const deploymentsPath = path.join(ROOT, 'deployments', `${chainId}.json`);
  fs.mkdirSync(path.dirname(deploymentsPath), { recursive: true });
  let record = {};
  if (fs.existsSync(deploymentsPath)) {
    try { record = JSON.parse(fs.readFileSync(deploymentsPath, 'utf8')); } catch {}
  }
  record.turnstile = address;
  record.deployer = wallet.address;
  record.deployedAt = new Date().toISOString();
  record.txHash = contract.deploymentTransaction().hash;
  record.constructor = { registry, operator, maxGasLimitPerTx: maxGas.toString(), maxFeePerGasCap: maxFeeCap.toString(), maxTxPerSender: maxTx, allowValue };
  fs.writeFileSync(deploymentsPath, JSON.stringify(record, null, 2) + '\n');
  console.log(`  saved: ${deploymentsPath}`);
} finally {
  rpc.destroy();
}
