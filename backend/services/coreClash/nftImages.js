// Core Clash — small, fast NFT thumbnails for the game site.
//
// The NFT art lives on IPFS as full-size images, which public gateways serve slowly (often seconds per
// image) and which the browser re-downloads on every visit. This fetches each image once, shrinks it to a
// thumbnail (JPEG, 256px at quality 0.75 — the roster cards are ~110-160px wide, so this stays sharp while each thumbnail is only ~10-25 KB), and
// keeps it in a small in-memory cache (capped by bytes). The route serves it with a one-year immutable
// Cache-Control: IPFS content never changes, so after the first visit the browser never asks again.

import { createCanvas, loadImage } from "canvas";
import { getMetadataFor, httpCandidates } from "./metadata.js";

export const THUMB_WIDTH = 256;
const FETCH_TIMEOUT_MS = 15_000;
const CACHE_MAX_BYTES = Math.max(1, Number(process.env.CORE_CLASH_THUMB_CACHE_MB) || 16) * 1024 * 1024;

const cache = new Map(); // key -> Buffer (insertion-ordered = LRU order)
let cacheBytes = 0;
const inflight = new Map(); // key -> Promise<Buffer|null>

function remember(key, buf) {
  if (cache.has(key)) {
    cacheBytes -= cache.get(key).length;
    cache.delete(key);
  }
  cache.set(key, buf);
  cacheBytes += buf.length;
  while (cacheBytes > CACHE_MAX_BYTES && cache.size > 1) {
    const [oldest, old] = cache.entries().next().value;
    cache.delete(oldest);
    cacheBytes -= old.length;
  }
}

/** Shrink an image (any format node-canvas reads) to `width` px wide JPEG. Never upscales. */
export async function makeThumbnail(bytes, width = THUMB_WIDTH) {
  const img = await loadImage(bytes);
  const w = Math.min(width, img.width || width);
  const h = Math.max(1, Math.round((img.height / img.width) * w)) || w;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f0f0f"; // transparent PNG art gets the site's panel colour, not black JPEG edges
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toBuffer("image/jpeg", { quality: 0.75 });
}

async function fetchBytes(uri) {
  for (const url of httpCandidates(uri)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
    } catch {
      /* next gateway */
    }
  }
  return null;
}

/** JPEG thumbnail for an NFT, or null if its image can't be found/decoded. */
export async function getNftThumbnail(collection, tokenId) {
  const key = `${String(collection).toLowerCase()}:${tokenId}`;
  const hit = cache.get(key);
  if (hit) {
    remember(key, hit); // bump to most-recent
    return hit;
  }
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const meta = (await getMetadataFor([{ collection, tokenId: String(tokenId) }])).get(key);
    if (!meta?.image) return null;
    const bytes = await fetchBytes(meta.image);
    if (!bytes) return null;
    const thumb = await makeThumbnail(bytes);
    remember(key, thumb);
    return thumb;
  })()
    .catch(() => null)
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export function thumbnailCacheStats() {
  return { entries: cache.size, bytes: cacheBytes, maxBytes: CACHE_MAX_BYTES };
}
