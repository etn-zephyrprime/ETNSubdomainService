// Per-wallet FIFO ledger checkpoints for pnlSnapshotService.js's incremental rebuild. A checkpoint is the
// replayed ledger state as of `cutoffMs`, built only from rows strictly before that time, so a rebuild
// replays just the rows from `cutoffMs` on instead of the wallet's whole history.
//
// Process-local and bounded. Cutoffs trail the present by CHECKPOINT_LAG_MS, and any ingestion insert
// landing before a wallet's cutoff drops that checkpoint at once (see invalidateLedgerCheckpointsForRows).
// The max age forces a periodic full rebuild, which also picks up repairs made by out-of-process scripts.
import { registerCache } from "./boundedMap.js";

export const CHECKPOINT_LAG_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const CHECKPOINT_MAX_ENTRIES = 24;

const checkpoints = registerCache("ledgerCheckpoints", new Map()); // trackedWallet (lowercase) -> { cutoffMs, ledgers: { fifo, pooled }, gas: { wei, usd }, savedAtMs }

export function getLedgerCheckpoint(trackedWallet, nowMs) {
  const key = trackedWallet.toLowerCase();
  const entry = checkpoints.get(key);
  if (!entry) return null;
  if (nowMs - entry.savedAtMs >= CHECKPOINT_MAX_AGE_MS) {
    checkpoints.delete(key);
    return null;
  }
  return entry;
}

export function saveLedgerCheckpoint(trackedWallet, { cutoffMs, ledgers, gas }) {
  const key = trackedWallet.toLowerCase();
  checkpoints.delete(key); // re-insert so Map order is recency order
  checkpoints.set(key, { cutoffMs, ledgers, gas, savedAtMs: Date.now() });
  while (checkpoints.size > CHECKPOINT_MAX_ENTRIES) checkpoints.delete(checkpoints.keys().next().value);
}

/** Called after ingestion inserts: a row landing before a wallet's cutoff makes that checkpoint's prefix wrong. */
export function invalidateLedgerCheckpointsForRows(rows) {
  for (const row of rows) {
    const key = row.trackedWallet.toLowerCase();
    const entry = checkpoints.get(key);
    if (entry && new Date(row.timestamp).getTime() < entry.cutoffMs) checkpoints.delete(key);
  }
}
