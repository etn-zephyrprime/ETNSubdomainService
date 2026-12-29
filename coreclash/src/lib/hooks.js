import { useEffect, useState, useRef, useCallback } from "react";
import { api } from "./api.js";

// ---- .etn names: one batched request for everything on screen, cached for the session ---------------
const nameCache = new Map(); // lc address -> name | null
const pending = new Set();
const listeners = new Set();
let timer = null;

function flush() {
  timer = null;
  const batch = [...pending].slice(0, 50);
  batch.forEach((a) => pending.delete(a));
  if (!batch.length) return;
  api
    .names(batch)
    .then(({ names }) => {
      for (const a of batch) nameCache.set(a, names?.[a] ?? null);
    })
    .catch(() => batch.forEach((a) => nameCache.set(a, null)))
    .finally(() => {
      listeners.forEach((l) => l());
      if (pending.size) timer = setTimeout(flush, 50);
    });
}

function requestName(addr) {
  const a = addr.toLowerCase();
  if (nameCache.has(a) || pending.has(a)) return;
  pending.add(a);
  if (!timer) timer = setTimeout(flush, 80);
}

/** The .etn name for an address, or null (caller shows the short address). */
export function useName(address) {
  const [, force] = useState(0);
  useEffect(() => {
    if (!address) return undefined;
    const l = () => force((n) => n + 1);
    listeners.add(l);
    requestName(address);
    return () => listeners.delete(l);
  }, [address]);
  return address ? nameCache.get(address.toLowerCase()) ?? null : null;
}

// ---- NFT metadata for game cards (backend caches it; this caches it again per session) -------------
const metaCache = new Map();
export function useNftMeta(collection, tokenId) {
  const key = collection && tokenId != null ? `${collection.toLowerCase()}:${tokenId}` : null;
  const [meta, setMeta] = useState(() => (key ? metaCache.get(key) : null));
  useEffect(() => {
    if (!key) return undefined;
    let alive = true;
    const hit = metaCache.get(key);
    if (hit) {
      setMeta(hit);
      return undefined;
    }
    let p = metaCache.get(`p:${key}`);
    if (!p) {
      p = fetch(`/api/coreclash/metadata/${collection}/${tokenId}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      metaCache.set(`p:${key}`, p);
    }
    p.then((m) => {
      if (m) metaCache.set(key, m);
      else metaCache.delete(`p:${key}`);
      if (alive) setMeta(m);
    });
    return () => {
      alive = false;
    };
  }, [key, collection, tokenId]);
  return meta;
}

/** Re-runs `fn` every `ms` while the tab is visible; returns [data, error, reload]. */
export function usePolling(fn, ms, deps = []) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const load = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError(e.message || String(e));
    }
  }, []);
  useEffect(() => {
    setData(null);
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return [data, error, load];
}

/** Current time, ticking every `ms` — for countdowns. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
