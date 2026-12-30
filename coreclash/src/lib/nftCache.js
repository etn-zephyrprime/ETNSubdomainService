import { API_BASE } from "./config.js";

// Remembers each wallet's NFT list in this browser, so the roster shows instantly on the next visit while
// a fresh copy loads in the background. The backend re-checks ownership when a team is submitted, so a
// briefly-stale list can never put an NFT you no longer own into a game.

const PREFIX = "coreclash:nfts:v1:";
const MAX_AGE_MS = 30 * 24 * 3600_000; // drop lists not refreshed in a month

export function readCachedNfts(address) {
  try {
    const raw = localStorage.getItem(PREFIX + address.toLowerCase());
    if (!raw) return null;
    const { at, nfts } = JSON.parse(raw);
    if (!Array.isArray(nfts) || Date.now() - at > MAX_AGE_MS) return null;
    return nfts;
  } catch {
    return null;
  }
}

export function writeCachedNfts(address, nfts) {
  try {
    localStorage.setItem(PREFIX + address.toLowerCase(), JSON.stringify({ at: Date.now(), nfts }));
  } catch {
    /* storage full or blocked — the cache is only a speed-up */
  }
}

/** Thumbnail served (and cached for a year) by the backend; much smaller and faster than the IPFS original. */
export function nftImageUrl(collection, tokenId) {
  return `${API_BASE}/nft-image/${String(collection).toLowerCase()}/${tokenId}?v=1`;
}
