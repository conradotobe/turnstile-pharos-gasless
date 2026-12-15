#!/usr/bin/env node
/**
 * Inspect a transaction hash and print fee attribution.
 * Usage: npm run inspect -- 0x<txhash>
 */
import { getConfig } from './lib/config.mjs';
import { makeRpc } from './lib/rpc.mjs';
import { inspectTx, printInspection } from './lib/forensics.mjs';

const hash = process.argv[2];
if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
  console.error('Usage: npm run inspect -- 0x<txhash>');
  process.exit(1);
}

const config = getConfig();
const rpc = makeRpc(config.rpcUrl);

try {
  console.log(`Inspecting ${hash}`);
  console.log(`rpc: ${config.rpcUrl}\n`);
  const r = await inspectTx(rpc, hash);
  printInspection(r);
} finally {
  rpc.destroy();
}
