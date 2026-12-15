import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

export function loadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

export function getConfig() {
  loadDotEnv();
  return {
    rpcUrl: process.env.PHAROS_RPC_URL || 'https://atlantic.dplabs-internal.com',
    chainId: 688689n,
    explorer: 'https://atlantic.pharosscan.xyz',
    deployerKey: process.env.DEPLOYER_PRIVATE_KEY || '',
    keys: {
      A: process.env.PRIVATE_KEY_A || '',
      B: process.env.PRIVATE_KEY_B || '',
      C: process.env.PRIVATE_KEY_C || '',
    },
    contracts: {
      turnstile: process.env.TURNSTILE_ADDRESS || '',
      challengeSponsor: process.env.CHALLENGE_SPONSOR || '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
      referenceApp: process.env.REFERENCE_APP || '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      sponsorRegistry: process.env.SPONSOR_REGISTRY || '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
      faucetSponsor: process.env.FAUCET_SPONSOR || '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
    },
  };
}

export function mustKey(name, value) {
  if (!value) {
    throw new Error(`Missing ${name}. Set it in .env (see .env.example).`);
  }
  // accept with or without 0x
  const k = value.startsWith('0x') ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) {
    throw new Error(`${name} doesn't look like a 32-byte hex private key.`);
  }
  return k;
}

export function addr(label, value) {
  try {
    return ethers.getAddress(value);
  } catch {
    throw new Error(`Bad address for ${label}: ${value}`);
  }
}

export function fmtWei(wei) {
  return `${ethers.formatEther(wei)} PROS`;
}

export function explorerTx(hash) {
  return `https://atlantic.pharosscan.xyz/tx/${hash}`;
}
