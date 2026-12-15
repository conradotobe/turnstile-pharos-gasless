import { ethers } from 'ethers';

export function makeRpc(rpcUrl) {
  // ethers v6 JsonRpcProvider handles batching/retries reasonably.
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  return {
    provider,
    url: rpcUrl,
    async call(method, params = []) {
      return provider.send(method, params);
    },
    async chainId() {
      const hex = await provider.send('eth_chainId', []);
      return BigInt(hex);
    },
    async blockNumber() {
      return BigInt(await provider.send('eth_blockNumber', []));
    },
    async getBalance(address, tag = 'latest') {
      return BigInt(await provider.send('eth_getBalance', [address, tag]));
    },
    async getNonce(address, tag = 'latest') {
      return BigInt(await provider.send('eth_getTransactionCount', [address, tag]));
    },
    async gasPrice() {
      return BigInt(await provider.send('eth_gasPrice', []));
    },
    async getCode(address) {
      return provider.send('eth_getCode', [address, 'latest']);
    },
    async sendRawTx(raw) {
      return provider.send('eth_sendRawTransaction', [raw]);
    },
    async getReceipt(hash) {
      return provider.send('eth_getTransactionReceipt', [hash]);
    },
    async getTx(hash) {
      return provider.send('eth_getTransactionByHash', [hash]);
    },
    destroy() {
      provider.destroy();
    },
  };
}

export async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

export async function waitForReceipt(rpc, hash, { timeoutMs = 90_000, pollMs = 2_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await rpc.getReceipt(hash);
    if (receipt) return receipt;
    await sleep(pollMs);
  }
  return null;
}
