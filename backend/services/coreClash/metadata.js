// backend/services/coreClash/metadata.js
//
// NFT metadata for battles and team picking. Read from each token's own on-chain tokenURI (all four
// collections return ipfs://...json), fetched through public IPFS gateways, and cached in Postgres —
// IPFS metadata is immutable, so a cached copy never goes stale. This replaces the original game's
// mapping.csv/mapping.json + on-disk metadata cache (and the "Unknown background" bugs that came with it):
// e.g. VKIN token 1's metadata is 44.json, which tokenURI already knows.
import { ethers } from "ethers";
import { getProvider } from "./chain.js";
import { COLLECTION_BY_ADDRESS } from "./config.js";
import { getNftMetadataMany, putNftMetadata } from "../../db/coreClash.js";
import { extractBackground } from "./battle.js";
import { fetchBlockscoutJsonOrNull } from "../../utils/blockscoutClient.js";

const ERC721_ABI = ["function tokenURI(uint256) view returns (string)"];
const IPFS_GATEWAYS = (process.env.CORE_CLASH_IPFS_GATEWAYS || "https://gateway.pinata.cloud/ipfs/,https://ipfs.io/ipfs/,https://dweb.link/ipfs/")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const FETCH_TIMEOUT_MS = 20_000;

export function ipfsToHttp(uri, gateway = IPFS_GATEWAYS[0]) {
  if (!uri) return null;
  const s = String(uri);
  if (s.startsWith("ipfs://")) return gateway + s.slice("ipfs://".length).replace(/^ipfs\//, "");
  return s;
}

/** Every gateway URL to try for an ipfs:// URI (or just the URI itself for plain http). */
export function httpCandidates(uri) {
  if (!uri) return [];
  return String(uri).startsWith("ipfs://") ? IPFS_GATEWAYS.map((g) => ipfsToHttp(uri, g)) : [String(uri)];
}

async function fetchJsonFromIpfs(uri) {
  let lastErr = null;
  const candidates = String(uri).startsWith("ipfs://") ? IPFS_GATEWAYS.map((g) => ipfsToHttp(uri, g)) : [uri];
  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Couldn't fetch ${uri}: ${lastErr?.message || "no gateway answered"}`);
}

async function fetchAndStore(collection, tokenId) {
  const contract = new ethers.Contract(collection, ERC721_ABI, getProvider());
  const tokenUri = await contract.tokenURI(tokenId);
  const metadata = await fetchJsonFromIpfs(tokenUri);
  const row = {
    collection: collection.toLowerCase(),
    tokenId: String(tokenId),
    tokenUri,
    metadata,
    name: metadata?.name || null,
    background: extractBackground(metadata),
    image: metadata?.image || null,
  };
  await putNftMetadata(row);
  return { collection: row.collection, token_id: row.tokenId, token_uri: tokenUri, metadata, name: row.name, background: row.background, image: row.image };
}

/**
 * Metadata for a list of { collection, tokenId }, from cache or fetched. Returns a Map keyed
 * "collection:tokenId" (collection lowercased). Throws only if a token can't be fetched at all.
 */
export async function getMetadataFor(pairs) {
  const out = new Map();
  const key = (c, id) => `${String(c).toLowerCase()}:${String(id)}`;
  for (const row of await getNftMetadataMany(pairs)) out.set(key(row.collection, row.token_id), row);
  for (const p of pairs) {
    const k = key(p.collection, p.tokenId);
    if (out.has(k)) continue;
    out.set(k, await fetchAndStore(String(p.collection).toLowerCase(), p.tokenId));
  }
  return out;
}

/** [{ contract, tokenId, metadata }] x3 for the battle engine. */
export async function loadTeam(contracts, ids) {
  const pairs = contracts.map((c, i) => ({ collection: c, tokenId: ids[i] }));
  const meta = await getMetadataFor(pairs);
  return pairs.map((p) => ({
    contract: String(p.collection).toLowerCase(),
    tokenId: String(p.tokenId),
    metadata: meta.get(`${String(p.collection).toLowerCase()}:${String(p.tokenId)}`)?.metadata || null,
  }));
}

/** Every Core Clash NFT a wallet holds (via Blockscout), with metadata for team picking. */
export async function listOwnedNfts(wallet) {
  const owned = [];
  let params = "";
  for (let page = 0; page < 20; page++) {
    const data = await fetchBlockscoutJsonOrNull(`/addresses/${wallet}/nft?type=ERC-721${params}`);
    if (!data) break;
    for (const item of data.items || []) {
      const addr = String(item.token?.address || item.token?.address_hash || "").toLowerCase();
      if (COLLECTION_BY_ADDRESS[addr]) owned.push({ collection: addr, tokenId: String(item.id) });
    }
    if (!data.next_page_params) break;
    params = "&" + new URLSearchParams(data.next_page_params).toString();
  }
  const meta = await getMetadataFor(owned).catch(() => new Map());
  return owned.map((o) => {
    const m = meta.get(`${o.collection}:${o.tokenId}`);
    return {
      collection: o.collection,
      collectionKey: COLLECTION_BY_ADDRESS[o.collection].key,
      tokenId: o.tokenId,
      name: m?.name || null,
      background: m?.background || null,
      image: m?.image ? ipfsToHttp(m.image) : null,
      attributes: m?.metadata?.attributes || [],
    };
  });
}
