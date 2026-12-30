// Client for the backend's /api/coreclash routes.
import { API_BASE, AUTH_PURPOSE } from "./config.js";

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(API_BASE + path, options);
  } catch {
    throw new Error("Can't reach the Core Clash server — check your connection and try again");
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

const post = (path, data) =>
  request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

export const api = {
  config: () => request("/config"),
  games: (params = {}) => request(`/games?${new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ""))}`),
  game: (id) => request(`/games/${id}`),
  league: (week) => request(`/league${week != null ? `?week=${week}` : ""}`),
  leagueHistory: (limit = 52) => request(`/league/history?limit=${limit}`),
  prices: () => request("/prices"),
  burns: () => request("/burns"),
  nfts: (address) => request(`/players/${address}/nfts`),
  checkTeam: (nftContracts, nftIds) => post("/check-team", { nftContracts, nftIds }),
  names: (addresses) => request(`/names?addresses=${addresses.join(",")}`),
  commit: (auth, nftContracts, nftIds) => post("/commit", { ...auth, nftContracts, nftIds }),
};

// ---- wallet ownership signature (proves the commit request comes from the wallet itself) -------------
// Must match backend/utils/walletAuth.js buildWalletAuthMessage(). Reused for 25 minutes (the backend
// accepts 30), so a player creating several games signs once, not every time.
const AUTH_REUSE_MS = 25 * 60_000;
export function buildWalletAuthMessage(address, timestamp, purpose) {
  return `Verify wallet ownership for Planet Zephyros ${purpose}.\n\nWallet: ${address}\nTimestamp: ${timestamp}\n\nThis signature does not grant any transaction permissions.`;
}
export async function getAuth(signer) {
  const wallet = await signer.getAddress();
  const key = `coreclash:v2:auth:${wallet.toLowerCase()}`;
  try {
    const cached = JSON.parse(sessionStorage.getItem(key) || "null");
    if (cached && Date.now() - cached.timestamp < AUTH_REUSE_MS) return cached;
  } catch {
    /* ignore */
  }
  const timestamp = Date.now();
  const signature = await signer.signMessage(buildWalletAuthMessage(wallet, timestamp, AUTH_PURPOSE));
  const auth = { wallet, signature, timestamp };
  try {
    sessionStorage.setItem(key, JSON.stringify(auth));
  } catch {
    /* ignore */
  }
  return auth;
}

// ---- silent local backup of player 1's secret ------------------------------------------------------
// The backend reveals player 1's team automatically; this copy only matters if the backend were down
// near the reveal deadline (the game card then offers "Reveal now"). Never shown or downloaded.
const secretKey = (commit) => `coreclash:v2:secret:${commit.toLowerCase()}`;
export function saveSecret(commit, secret) {
  try {
    localStorage.setItem(secretKey(commit), JSON.stringify(secret));
  } catch {
    /* storage full / disabled: the backend copy is the primary one anyway */
  }
}
export function loadSecret(commit) {
  try {
    return JSON.parse(localStorage.getItem(secretKey(commit)) || "null");
  } catch {
    return null;
  }
}
