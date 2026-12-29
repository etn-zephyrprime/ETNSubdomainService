// backend/services/coreClash/chain.js
//
// Provider / contract / signer plumbing for Core Clash V2. Uses the shared failover RPC provider, unless
// CORE_CLASH_RPC_URL is set (local Hardhat node for end-to-end tests, or a dedicated endpoint).
import { ethers } from "ethers";
import { createRpcProvider } from "../../utils/rpcProvider.js";
import GAME_ABI from "./CoreClashGameV2.abi.json" with { type: "json" };
import { GAME_ADDRESS, CHAIN_ID, RESOLVER_PRIVATE_KEY, PRICE_KEEPER_PRIVATE_KEY } from "./config.js";

export const gameInterface = new ethers.Interface(GAME_ABI);

// cacheTimeout -1: ethers otherwise answers an identical request from a 250ms cache, which can hand the
// resolver a stale pending nonce when it sends a reveal and then a settle back to back.
let provider = null;
export function getProvider() {
  if (provider) return provider;
  const options = { batchMaxCount: 1, cacheTimeout: -1 };
  if (process.env.CORE_CLASH_RPC_URL) {
    provider = new ethers.JsonRpcProvider(process.env.CORE_CLASH_RPC_URL, undefined, options);
  } else {
    provider = createRpcProvider(options);
  }
  return provider;
}

export function getGameContract(runner = getProvider()) {
  return new ethers.Contract(GAME_ADDRESS, GAME_ABI, runner);
}

let resolverWallet = null;
export function getResolverWallet() {
  if (!RESOLVER_PRIVATE_KEY) return null;
  if (!resolverWallet) resolverWallet = new ethers.Wallet(RESOLVER_PRIVATE_KEY, getProvider());
  return resolverWallet;
}

let keeperWallet = null;
export function getKeeperWallet() {
  if (!PRICE_KEEPER_PRIVATE_KEY) return null;
  if (!keeperWallet) keeperWallet = new ethers.Wallet(PRICE_KEEPER_PRIVATE_KEY, getProvider());
  return keeperWallet;
}

export const RESULT_TYPES = {
  Result: [
    { name: "gameId", type: "uint256" },
    { name: "winner", type: "address" },
    { name: "commit1", type: "bytes32" },
    { name: "team2Hash", type: "bytes32" },
  ],
};

export function resultDomain() {
  return { name: "CoreClash", version: "2", chainId: CHAIN_ID, verifyingContract: GAME_ADDRESS };
}

/** The contract's own on-chain view of a game, normalized. */
export async function readGame(gameId) {
  const g = await getGameContract().getGame(gameId);
  return {
    player1: g.player1,
    player2: g.player2,
    status: Number(g.status), // 0 None, 1 Open, 2 Joined, 3 Settled, 4 Cancelled
    team1Revealed: g.team1Revealed,
    revealDeadline: Number(g.revealDeadline),
    commit1: g.commit1,
    team2Hash: g.team2Hash,
    team2Contracts: [...g.team2Contracts],
    team2Ids: [...g.team2Ids],
    mode: Number(g.mode),
  };
}

export const ONCHAIN_STATUS = { None: 0, Open: 1, Joined: 2, Settled: 3, Cancelled: 4 };
export const RESULT_GRACE_SECONDS = 7 * 24 * 3600; // CoreClashGameV2.RESULT_GRACE

/** Latest block timestamp (seconds) — the contract's clock, which decides the league week. Cached 15s. */
let chainNow = { at: 0, ts: 0 };
export async function chainNowSeconds() {
  if (Date.now() - chainNow.at > 15_000) {
    chainNow = { at: Date.now(), ts: Number((await getProvider().getBlock("latest")).timestamp) };
  }
  return chainNow.ts + Math.floor((Date.now() - chainNow.at) / 1000);
}
