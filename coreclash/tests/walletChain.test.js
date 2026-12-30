import test from "node:test";
import assert from "node:assert/strict";
import { walletChainId, switchWalletToElectroneum } from "../src/lib/walletChain.js";

const ETN = { id: 52014, name: "Electroneum Mainnet", nativeCurrency: { name: "Electroneum", symbol: "ETN", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.ankr.com/electroneum"] } }, blockExplorers: { default: { url: "https://blockexplorer.electroneum.com" } } };

function mockWallet(startChain, { knows = true } = {}) {
  const calls = [];
  let chain = startChain, known = knows;
  return {
    calls,
    async request({ method, params }) {
      calls.push(method);
      if (method === "eth_chainId") return "0x" + chain.toString(16);
      if (method === "wallet_switchEthereumChain") {
        if (!known) { const e = new Error("Unrecognized chain ID"); e.code = 4902; throw e; }
        chain = Number(BigInt(params[0].chainId)); return null;
      }
      if (method === "wallet_addEthereumChain") { known = true; chain = Number(BigInt(params[0].chainId)); return null; }
      throw new Error("unexpected " + method);
    },
  };
}

test("reads the wallet's own chain (BNB 56), not anything cached", async () => {
  assert.equal(await walletChainId(mockWallet(56)), 56);
});

test("switches a wallet on BNB to Electroneum (0xcb2e)", async () => {
  const w = mockWallet(56);
  await switchWalletToElectroneum(w, ETN);
  assert.equal(await walletChainId(w), 52014);
  assert.deepEqual(w.calls, ["wallet_switchEthereumChain", "eth_chainId"]);
});

test("adds Electroneum when the wallet doesn't know it (4902)", async () => {
  const w = mockWallet(56, { knows: false });
  await switchWalletToElectroneum(w, ETN);
  assert.equal(await walletChainId(w), 52014);
  assert.ok(w.calls.includes("wallet_addEthereumChain"));
});

test("a user rejection is passed through, not turned into an add", async () => {
  const w = { calls: [], async request({ method }) { this.calls.push(method); const e = new Error("User rejected"); e.code = 4001; throw e; } };
  await assert.rejects(switchWalletToElectroneum(w, ETN), (e) => e.code === 4001);
  assert.deepEqual(w.calls, ["wallet_switchEthereumChain"]);
});
