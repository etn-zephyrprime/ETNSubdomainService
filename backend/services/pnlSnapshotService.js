// backend/services/pnlSnapshotService.js
//
// Core tier's "ongoing dashboard PnL" feature — current holdings, running unrealized/realized P&L
// for one tracked wallet, computed live. Explicitly NOT the PnL Statement product: no CEX
// inclusion, no fixed reporting periods, no immutability, no per-disposal ledger — this is a
// lightweight "how am I doing right now" view, not a formal record (see the build brief). Reads
// the exact same FIFO ledger the Statement uses (fifoLotEngine.js via pnlEventBuilder.js) so this
// can never report a different realized/unrealized figure than the Statement would for the same
// wallet/token/timestamp — two independent implementations that could drift apart would undermine
// trust in both products.
//
// Recomputed fresh whenever the wallet's own data has actually changed since the last computation
// — see the short in-memory cache below computeLivePnlSnapshot's own imports for why: this always
// reads a wallet's ENTIRE transfer/swap/DeFi history out of Postgres for the FIFO replay, and
// "always sync on reconnect" (see pnlIngestion.js's checkAndStartIngestIfNeeded) means that read
// now happens on every single reconnect/page load, not just an occasional refresh. Confirmed live:
// this was a real, measurable driver of Supabase egress on a small project. The cache is purely a
// "don't redo identical work within a few seconds" guard, not a staleness compromise — it's
// invalidated the moment wallet_ingestion_state.updated_at actually moves, so a member never sees
// figures older than their own last real ingestion. Distinct from pnlSnapshotScheduler.js's daily
// pnl_snapshots rows, which are a SEPARATE, deliberately lightweight rollup purely for the chart.
import Decimal from "decimal.js";
import { ethers } from "ethers";
import { getAllTransfersBefore, getTransfersSince } from "../db/ingestedTransfers.js";
import { getAllSwapTradesBefore, getSwapTradesSince } from "../db/swapTrades.js";
import { getAllDefiActivityBefore, getDefiActivitySince } from "../db/defiActivity.js";
import { getIngestionState } from "../db/walletIngestionState.js";
import { upsertPnlSnapshot, getExistingSnapshotDates } from "../db/pnlSnapshots.js";
import { getPersistedPnlSnapshot, upsertPersistedPnlSnapshot } from "../db/pnlSnapshotCache.js";
import { ingestWalletHistory, backfillDeferredPrices, POSITION_MANAGER_ADDRESS } from "./pnlIngestion.js";
import { replayFifo, replayFifoCheckpoints, createFifoLedger, applyFifoEvent, cloneFifoLedger } from "./fifoLotEngine.js";
import { getLedgerCheckpoint, saveLedgerCheckpoint, CHECKPOINT_LAG_MS } from "../utils/ledgerCheckpointStore.js";
import { replayPooled, createPooledLedger, applyPooledEvent, clonePooledLedger } from "./pooledCostEngine.js";
import { getBatchPricesUsd } from "../utils/tokenChartRouter.js";
import { getEtnPriceCache } from "../state/etnPriceState.js";
import { computeLivePositionValuation, addLockedPositionsToValuation } from "./pnlPositionValuation.js";
import {
  assembleLedgerEvents,
  buildNftEvents,
  buildDefiFarmEvents,
  computeGasFeesUsd,
  computeCumulativeGasUsdAtCheckpoints,
  valueInventoryAtTimestamp,
  NATIVE_SENTINEL,
  groupNftHoldingsByCollection,
  groupNftRealizedByCollection,
  convertRealizedEventsToEtn,
} from "./pnlEventBuilder.js";
import { setBounded, registerCache } from "../utils/boundedMap.js";
import { runHeavy } from "../utils/heavyWork.js";

// Short-lived cache for computeLivePnlSnapshot's own result — see this file's own header comment
// for why. Keyed by (trackedWallet, selfOwnedAddresses) rather than trackedWallet alone: the same
// address can be actively tracked by more than one Core tier member independently (see
// pnl_snapshots.sql's own comment on this — the exact same reasoning applies here), each supplying
// a DIFFERENT selfOwnedAddresses list (their own other tracked wallets), which changes which
// transfers count as self-transfers and therefore the real computed figures. Cross-member cache
// hits would be a correctness bug, not just a missed optimization, so the key must capture both.
//
// In-memory, single-process — fine for this backend's current single-instance deployment (same
// scoping assumption pnlIngestion.js's own inFlightIngestions/inFlightDefiScans already make), and
// bounded by the number of distinct (wallet, self-owned-set) combinations ever queried, not by
// request volume — a cache entry is replaced in place on each fresh computation, never accumulated.
const snapshotCache = registerCache("pnlSnapshot", new Map()); // cacheKey -> { snapshot, computedAt: ms, ingestionUpdatedAt: ms|null }
// Cap for snapshotCache and persistedMemo below: a changed self-owned set is a new key, and the old
// entry (a full snapshot, tens of KB) was never dropped.
const SNAPSHOT_MEMO_MAX_ENTRIES = 48;
// How long a cached result stays eligible to be reused at all, as a hard ceiling — in practice the
// ingestionUpdatedAt check below invalidates far sooner than this whenever real new data lands;
// this just bounds how stale LIVE PRICING (fetched fresh each real computation) is allowed to get
// for a wallet that's genuinely had no new on-chain activity, since price staleness isn't otherwise
// guarded by anything ingestion-related.
const SNAPSHOT_CACHE_TTL_MS = process.env.PNL_SNAPSHOT_CACHE_TTL_MS
  ? parseInt(process.env.PNL_SNAPSHOT_CACHE_TTL_MS, 10)
  : 30000;

function snapshotCacheKey(trackedWallet, selfOwnedAddresses) {
  const selfOwnedKey = [...selfOwnedAddresses].map((a) => a.toLowerCase()).sort().join(",");
  return `${trackedWallet.toLowerCase()}|${selfOwnedKey}`;
}

// Live views can be costed FIFO (the default) or pooled average cost. FIFO keeps the original cache
// keys, so entries saved before the toggle existed stay valid; only the pooled variant gets a suffix.
export function normalizeCostModel(value) {
  return value === "pooled" ? "pooled" : "fifo";
}

function methodCacheKey(key, costModel) {
  return costModel === "pooled" ? `${key}|pooled` : key;
}

function copyClosing(closing) {
  return { lots: closing.lots.slice(), lockedLots: closing.lockedLots.slice(), realizedEvents: closing.realizedEvents.slice() };
}

// V3 concentrated-liquidity positions use the exact same "address:tokenId" lot-key shape as an NFT
// (see pnlIngestion.js's own V3 header comment) — excluded from groupNftHoldingsByCollection below
// so a position isn't combined away like a real collectible would be.
const NFT_GROUPING_EXCLUSIONS = new Set([POSITION_MANAGER_ADDRESS]);

/** Fetches and assembles one wallet's full, chronologically-sorted event list — the shared first
 * half of both computeLivePnlSnapshot (below) and backfillPnlHistory: both need "every event this
 * wallet has ever had," they just replay it differently (one point-in-time closing snapshot vs. a
 * series of daily ones). Kept here rather than duplicated a third time alongside
 * pnlStatementGenerator.js's own (period-scoped) event assembly. */
// Exported so categoryPnlService.js can build the exact same event list this file replays for the
// whole-portfolio history, then filter it down to one category's own token keys — same "never a
// second, divergence-prone reimplementation" reasoning as pnlEventBuilder.js's own extraction.
/** buildEventsForWallet, through the heavy-work gate (utils/heavyWork.js): it holds a wallet's full history in memory. */
export function buildEventsForWallet(...args) {
  return runHeavy("buildEventsForWallet", () => buildEventsForWalletUnlimited(...args));
}

async function buildEventsForWalletUnlimited(trackedWallet, selfOwnedAddresses, priorityAssets, asOf, fromTs = null) {
  const since = fromTs == null ? null : new Date(fromTs);
  const [transfers, swaps, defiActivity] = await Promise.all(
    since == null
      ? [getAllTransfersBefore(trackedWallet, asOf), getAllSwapTradesBefore(trackedWallet, asOf), getAllDefiActivityBefore(trackedWallet, asOf)]
      : [getTransfersSince(trackedWallet, since, asOf), getSwapTradesSince(trackedWallet, since, asOf), getDefiActivitySince(trackedWallet, since, asOf)]
  );

  const { events: nftEvents, consumedRowIds: nftConsumedRowIds } = buildNftEvents(transfers);
  const { events: defiEvents, unresolvedCount, earliestUnpricedMs: defiUnpricedMs } = await buildDefiFarmEvents(defiActivity, priorityAssets);
  const events = assembleLedgerEvents({ transfers, swaps, nftEvents, nftConsumedRowIds, defiEvents, defiActivity });

  // defiActivity is returned too (not just folded into events) so a caller that also needs the RAW
  // rows -- categoryPnlService.js's own resolveCategoryTokenKeys, to tell which tokens are
  // farm/staking vs. liquidity -- doesn't have to re-fetch them separately. See backfillPnlHistory
  // and backfillCategoryPnlHistory's own `precomputed` parameter: for the SAME wallet, in the SAME
  // caller, these two used to each independently call this function (and categoryPnlService.js's
  // backfill separately re-fetched defiActivity on top of that) -- two, sometimes three, full
  // copies of one wallet's entire transfer/swap/DeFi history alive in memory at once for what's
  // ultimately the same data. Confirmed as a real contributor to an out-of-memory crash generating
  // the Core Tier demo snapshot (coreTierDemoRouter.js runs the backfill pair concurrently per
  // wallet), and the exact same duplication happens once a day, for every actively tracked wallet,
  // in pnlSnapshotScheduler.js's own backfill pair.
  // `incomplete`: some DeFi rows couldn't be resolved (their farm lock/unlock events are missing),
  // so the ledger built from this is wrong until a retry succeeds — never cache it.
  return {
    events,
    transfers,
    defiActivity,
    incomplete: unresolvedCount > 0,
    unresolvedCount,
    earliestUnpricedMs: earliestMs([
      ...transfers.filter((t) => (t.asset_type === "native" || t.asset_type === "erc20") && t.price_usd_at_time == null).map((t) => t.timestamp),
      ...swaps.filter((s) => s.price_usd_sold_leg == null || s.price_usd_bought_leg == null).map((s) => s.timestamp),
      ...(defiUnpricedMs == null ? [] : [defiUnpricedMs]),
    ]),
  };
}

/** Earliest of a list of timestamps (Date | string | number ms), as ms — or null for an empty list. */
function earliestMs(timestamps) {
  let min = null;
  for (const ts of timestamps) {
    const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
    if (min == null || ms < min) min = ms;
  }
  return min;
}

// ---- Shared ledger-state cache ------------------------------------------------------------------
// The FIFO ledger for a wallet (open lots, locked lots, realized disposals, total gas) is a pure
// function of its INGESTED data — it doesn't depend on prices or on when it's asked. Yet every
// consumer used to rebuild it from scratch on each call: three whole-history SELECTs (transfers, swaps,
// DeFi activity) plus a full replay. computeLivePnlSnapshot did that on every 30s-TTL miss (so any
// member who simply reloaded the page), NFT PnL did it on EVERY call with no cache at
// all. That is the dominant source of Supabase egress: 8GB used against a 5GB free-plan cap with only a
// handful of users. The ledger only changes when ingestion advances a cursor, and
// wallet_ingestion_state.updated_at moves exactly then (see upsertIngestionState), so it's cached
// keyed on that — no TTL: nothing about it goes stale with time. A restart/deploy empties it (one
// rebuild per wallet), which is fine.
//
// Stores only the compact result: `closing` (open + locked lots) and the realized disposals, plus the
// summed gas — NOT the raw events/transfers, which are the large part. Callers must treat it as
// READ-ONLY; getLedgerState hands out copies of the arrays for exactly that reason.
const ledgerCache = registerCache("pnlLedger", new Map()); // key -> { ingestionUpdatedAt, closing: { lots, lockedLots, realizedEvents }, gasTotalUsd: Decimal }
const LEDGER_CACHE_MAX_ENTRIES = 24; // ~ a handful of members x up to 4 wallets; each entry is a few hundred KB at most

function rememberLedger(key, entry) {
  ledgerCache.delete(key); // re-insert so Map order is recency order
  ledgerCache.set(key, entry);
  while (ledgerCache.size > LEDGER_CACHE_MAX_ENTRIES) ledgerCache.delete(ledgerCache.keys().next().value);
}

// One in-flight build per (wallet, self-owned set, ingestion version): concurrent callers share it.
// Confirmed live (2026-10-20): after a restart every ledger cache is empty, and the PnL page,
// avg cost, NFT PnL and their polls each started their OWN full rebuild of the same
// wallet. With the RPC stalling, dozens piled up — each holding the wallet's whole history — and the
// heap ran out ~90s after boot (exit 134, twice). Priority-scoped builds aren't shared (partial by design).
const inFlightLedgerBuilds = new Map(); // `${key}|${updatedAtMs}` -> Promise

/**
 * `{ closing, gasTotalUsd, asOf }` for one wallet — closing = { lots, lockedLots, realizedEvents }.
 * Call AFTER ingestion has run (every existing caller already does). Cache hit -> no database read at
 * all beyond the single ingestion-state row; miss -> replay from the wallet's ledger checkpoint (see
 * utils/ledgerCheckpointStore.js) over only the rows since its cutoff, or the full history if there's none.
 * Never cached for a cold-start wallet or a priority-scoped run (`priorityAssets`): that result is a
 * deliberately partial view (see computeLivePnlSnapshot's SAFETY BOUNDARY comment).
 */

export async function getLedgerState(trackedWallet, selfOwnedAddresses = [], priorityAssets = null, costModel = "fifo") {
  const model = normalizeCostModel(costModel);
  const now = new Date();
  const state = await getIngestionState(trackedWallet).catch(() => null);
  const cacheable = Boolean(state?.cold_start_completed_at) && !priorityAssets;
  const key = snapshotCacheKey(trackedWallet, selfOwnedAddresses);
  // Tagged with the timestamp read BEFORE the build, same philosophy as snapshotCache: if ingestion
  // lands new data while we build, the next call sees a newer updated_at and rebuilds once — never a
  // stale hit.
  const updatedAtMs = state?.updated_at ? new Date(state.updated_at).getTime() : null;

  if (cacheable) {
    const hit = ledgerCache.get(key);
    if (hit && hit.ingestionUpdatedAt === updatedAtMs) {
      rememberLedger(key, hit);
      return {
        closing: copyClosing(hit.closingByModel[model]),
        gasTotalUsd: hit.gasTotalUsd,
        gasTotalEtn: hit.gasTotalEtn,
        asOf: now,
      };
    }
  }

  if (!priorityAssets) {
    const flightKey = `${key}|${updatedAtMs}`;
    let flight = inFlightLedgerBuilds.get(flightKey);
    if (!flight) {
      flight = buildLedger(trackedWallet, selfOwnedAddresses, null, now, cacheable, key, updatedAtMs).finally(() => inFlightLedgerBuilds.delete(flightKey));
      inFlightLedgerBuilds.set(flightKey, flight);
    }
    const built = await flight;
    // Same copy-out as a cache hit: callers must never share (and so mutate) one result's arrays.
    return {
      closing: copyClosing(built.closingByModel[model]),
      gasTotalUsd: built.gasTotalUsd,
      gasTotalEtn: built.gasTotalEtn,
      asOf: now,
    };
  }
  const built = await buildLedger(trackedWallet, selfOwnedAddresses, priorityAssets, now, false, key, updatedAtMs);
  return { closing: copyClosing(built.closingByModel[model]), gasTotalUsd: built.gasTotalUsd, gasTotalEtn: built.gasTotalEtn, asOf: now };
}

/** buildLedger, through the heavy-work gate (utils/heavyWork.js): it holds a wallet's full history in memory. */
function buildLedger(...args) {
  return runHeavy("buildLedger", () => buildLedgerUnlimited(...args));
}

async function buildLedgerUnlimited(trackedWallet, selfOwnedAddresses, priorityAssets, now, cacheable, key, updatedAtMs) {
  const nowMs = now.getTime();
  // Checkpoints only for a complete, non-priority build (the same gate as the ledger cache): a priority-
  // scoped or cold-start result is partial, so it must neither read nor write one.
  const useCheckpoint = cacheable && !priorityAssets;
  const checkpoint = useCheckpoint ? getLedgerCheckpoint(trackedWallet, nowMs) : null;
  const { events, transfers, incomplete, unresolvedCount, earliestUnpricedMs } = await buildEventsForWallet(
    trackedWallet,
    selfOwnedAddresses,
    priorityAssets,
    now,
    checkpoint?.cutoffMs ?? null
  );
  if (incomplete) {
    console.warn(`⚠️  Ledger for ${trackedWallet}: ${unresolvedCount} DeFi event(s) couldn't be resolved (RPC?) — result used for this request but NOT cached, so the next one retries.`);
    cacheable = false;
  }
  // Both cost models replay the SAME event list (one ingest, one history read) — the pooled replay is
  // in-memory work only, so offering the toggle doesn't add Supabase reads.
  const ledgers = checkpoint
    ? { fifo: cloneFifoLedger(checkpoint.ledgers.fifo), pooled: clonePooledLedger(checkpoint.ledgers.pooled) }
    : { fifo: createFifoLedger(), pooled: createPooledLedger() };
  const priorGas = checkpoint ? checkpoint.gas : { wei: 0n, usd: new Decimal(0) };
  const tailGas = await computeGasFeesUsd(transfers); // only the rows after the checkpoint (the whole history when there isn't one)
  const gas = { totalGasUsd: priorGas.usd.plus(tailGas.totalGasUsd), totalGasEtn: ethers.formatEther(priorGas.wei + tailGas.totalGasWei) };
  const applyEvent = (event) => {
    applyFifoEvent(ledgers.fifo, event);
    applyPooledEvent(ledgers.pooled, event);
  };

  // Next checkpoint's cutoff: CHECKPOINT_LAG_MS behind `now`, and never past a row whose price is still
  // null (backfilled later, so it would change the replay). An incomplete build saves nothing.
  let pendingCheckpoint = null;
  let i = 0;
  if (useCheckpoint && !incomplete) {
    const cutoffMs = Math.min(nowMs - CHECKPOINT_LAG_MS, ...[earliestUnpricedMs, tailGas.earliestUnpricedGasMs].filter((v) => v != null));
    if (!checkpoint || cutoffMs > checkpoint.cutoffMs) {
      for (; i < events.length && new Date(events[i].timestamp).getTime() < cutoffMs; i++) applyEvent(events[i]);
      const preGas = await computeGasFeesUsd(transfers.filter((t) => new Date(t.timestamp).getTime() < cutoffMs));
      pendingCheckpoint = {
        cutoffMs,
        ledgers: { fifo: cloneFifoLedger(ledgers.fifo), pooled: clonePooledLedger(ledgers.pooled) },
        gas: { wei: priorGas.wei + preGas.totalGasWei, usd: priorGas.usd.plus(preGas.totalGasUsd) },
      };
    }
  }
  for (; i < events.length; i++) applyEvent(events[i]);
  if (pendingCheckpoint) saveLedgerCheckpoint(trackedWallet, pendingCheckpoint);

  const compactOf = (closing) => ({ lots: closing.lots, lockedLots: closing.lockedLots || [], realizedEvents: closing.realizedEvents });
  const closingByModel = { fifo: compactOf(ledgers.fifo.snapshot()), pooled: compactOf(ledgers.pooled.snapshot()) };

  // gas.totalGasEtn is the RAW ETN actually spent (gasFeeWei summed, no price conversion at all —
  // gas is paid in ETN directly, so this is exact, not an ETN-equivalent derived from a USD figure)
  // — threaded through alongside gasTotalUsd for computeLivePnlSnapshot's own ETN-denominated
  // realized P&L (see pnlEventBuilder.js's convertRealizedEventsToEtn), the same way gasTotalUsd
  // already nets against the USD figure there.
  if (cacheable) rememberLedger(key, { ingestionUpdatedAt: updatedAtMs, closingByModel, gasTotalUsd: gas.totalGasUsd, gasTotalEtn: gas.totalGasEtn });
  return { closingByModel, gasTotalUsd: gas.totalGasUsd, gasTotalEtn: gas.totalGasEtn, asOf: now };
}

/** The two parts Current Value is built from, before they're folded together: the open lots valued
 * at live prices (LP tokens / V3 positions at their live per-unit value), and the locked positions
 * (farm/stake principal, LP in the locker) valued live per token. computeLivePnlSnapshot folds them
 * with addLockedPositionsToValuation; the scenario stress test (scenarioStressTest.js) needs them
 * apart to revalue each kind correctly — one code path, so its baseline IS Current Value. */
export async function computeLiveValuationParts(trackedWallet, closing, now = new Date()) {
  const [tokenPrices, positions] = await Promise.all([
    fetchLivePricesUsd(closing.lots),
    computeLivePositionValuation(trackedWallet, closing.lots, closing.lockedLots || []),
  ]);
  const openValuation = await valueInventoryAtTimestamp(closing.lots, now, { ...tokenPrices, ...positions.livePricesUsd });
  return { openValuation, positions };
}

/**
 * Live PnL snapshot for `trackedWallet` as of right now: current holdings (per token, valued at
 * today's price via the same ElectroSwap-derived pipeline the Statement uses), unrealized P&L, and
 * a running realized P&L total since cold-start ingestion — NOT bound to any calendar period (no
 * "opening"/"closing" period concept at all here, unlike the Statement).
 *
 * Gas fees DO reduce the realized total (confirmed decision, for accuracy) even though — unlike
 * the Statement — they're not broken out as their own line item here; see `gasUsd` on the returned
 * object if a caller wants to show it separately anyway.
 *
 * `selfOwnedAddresses`: the member's OTHER actively-tracked wallets, passed through so a transfer
 * between a member's own tracked wallets is correctly excluded from realized P&L (a self-transfer,
 * never a disposal) — the exact same self_owned_addresses concept a Statement request lets a user
 * supply manually, just sourced here from Core tier's own tracked-wallet list instead of asking
 * the user to type addresses in twice.
 *
 * `replayFifo(events, now, now)` is deliberate: this feature has no period concept, so only the
 * `closing` snapshot (full history up to right now) is ever used — `opening` is discarded.
 *
 * `priorityTokens` (optional array of token addresses) — the cold-start speedup: ingestion prices
 * JUST these tokens (plus native ETN, always) in full; everything else gets recorded with a null
 * price for now (see pnlIngestion.js's priorityAssets) rather than paying for a full GeckoTerminal
 * bulk-price-backfill of every token the wallet has EVER touched before showing anything. A
 * background pass (backfillDeferredPrices, fired but not awaited below) fills the rest in
 * afterward, without re-walking Blockscout — a later call naturally sees more complete prices as
 * that finishes.
 *
 * SAFETY BOUNDARY: `priorityTokens` only ever takes effect while this wallet's cold-start
 * ingestion is still incomplete (wallet_ingestion_state.cold_start_completed_at is null) — checked
 * here, not left to the caller's discretion. Once cold-start is done (which it always is after
 * the FIRST successful ingestWalletHistory call, priority-scoped or not), every subsequent call
 * gets full, unscoped pricing regardless of what `priorityTokens` is passed — so a stale/narrow
 * selection can never quietly under-price a wallet's PnL forever; it only ever shortens the very
 * first computation.
 */
/** Current spot USD prices for every still-held asset in `lots` — the same two sources the
 * Portfolio panel prices with (native ETN from the published ETN/USD cache, tokens from the batched
 * ElectroSwap/GeckoTerminal price lookup), so the live PnL "Current Value" and the Portfolio total
 * can't disagree about what an asset is worth right now. Never throws: a failed lookup just returns
 * fewer prices, and valueInventoryAtTimestamp falls back to the day-bucketed historical price for
 * anything not covered. */
async function fetchLivePricesUsd(lots) {
  const addresses = [
    ...new Set(
      lots
        .filter((l) => l.quantityRemaining.gt(0) && l.tokenAddress !== NATIVE_SENTINEL && !l.tokenAddress.includes(":"))
        .map((l) => l.tokenAddress.toLowerCase())
    ),
  ];
  const [etnCache, tokenPrices] = await Promise.all([
    getEtnPriceCache().catch(() => null),
    addresses.length > 0 ? getBatchPricesUsd(addresses).catch(() => ({})) : {},
  ]);
  const prices = { ...tokenPrices };
  if (Number.isFinite(etnCache?.usd) && etnCache.usd > 0) prices[NATIVE_SENTINEL] = etnCache.usd;
  return prices;
}

export async function computeLivePnlSnapshot(trackedWallet, selfOwnedAddresses = [], priorityTokens = null, costModel = "fifo") {
  const model = normalizeCostModel(costModel);
  const now = new Date();

  const ingestionState = await getIngestionState(trackedWallet);
  const isColdStart = !ingestionState?.cold_start_completed_at;
  const priorityAssets =
    isColdStart && priorityTokens && priorityTokens.length > 0 ? new Set(priorityTokens.map((a) => a.toLowerCase())) : null;

  // Cache check — deliberately AFTER reading ingestionState above (cheap, a single indexed row)
  // rather than before, since ingestionState.updated_at is exactly the freshness signal that tells
  // us whether a cached result is still correct: unchanged since we cached it means no new ingested
  // data could possibly have altered the FIFO replay. Never served during cold start — a cold-start
  // computation's own priorityAssets scoping makes its result a deliberately partial view (see this
  // function's own SAFETY BOUNDARY comment above), which must never be handed back as if it were a
  // later, fully-scoped one.
  // Captured BEFORE ingestWalletHistory runs below, deliberately — the cache entry this run
  // eventually writes gets tagged with this PRE-ingestion timestamp even though the result it holds
  // actually reflects whatever ingestWalletHistory just found (buildEventsForWallet reads after it
  // completes). If ingestion found genuinely new data, the very next request's own fresh
  // getIngestionState read will see a newer updated_at than what's cached here, correctly missing
  // the cache and recomputing once more — one small redundant recompute in the (rare) "new data
  // just landed" case, in exchange for never risking a stale hit. A wallet with nothing new keeps
  // the exact same updated_at across requests, so the common case still hits the cache correctly.
  const cacheKey = methodCacheKey(snapshotCacheKey(trackedWallet, selfOwnedAddresses), model);
  const ingestionUpdatedAtMs = ingestionState?.updated_at ? new Date(ingestionState.updated_at).getTime() : null;
  if (!isColdStart) {
    const cached = snapshotCache.get(cacheKey);
    if (
      cached &&
      cached.ingestionUpdatedAt === ingestionUpdatedAtMs &&
      Date.now() - cached.computedAt < SNAPSHOT_CACHE_TTL_MS
    ) {
      return cached.snapshot;
    }
  }

  await ingestWalletHistory(trackedWallet, selfOwnedAddresses, priorityAssets);

  // The ledger (lots + realized disposals + gas) — cached keyed on ingestion progress, see
  // getLedgerState. Only the LIVE PRICING below is recomputed on every snapshot.
  const { closing, gasTotalUsd, gasTotalEtn } = await getLedgerState(trackedWallet, selfOwnedAddresses, priorityAssets, model);

  // Live-priced tokens + live-valued liquidity/farm/stake positions, each against the ledger's own
  // cost basis (see pnlPositionValuation.js) — so Current Value and Unrealized P&L include the
  // positions the Portfolio panel already counts.
  const { openValuation, positions } = await computeLiveValuationParts(trackedWallet, closing, now);
  const valuation = addLockedPositionsToValuation(openValuation, positions.lockedByToken);

  const realizedPnlUsdGross = closing.realizedEvents.reduce((sum, e) => sum.plus(e.realizedPnlUsd), new Decimal(0));
  const realizedPnlUsd = realizedPnlUsdGross.minus(gasTotalUsd);

  // Per-token realized P&L, for the dashboard's token filter (CoreTierPnl.jsx) — GROSS of gas,
  // unlike the aggregate realizedPnlUsd above: gas is paid in ETN regardless of which token a
  // transaction touched, so there's no honest way to attribute a slice of it to one specific
  // token's own figure. Deliberately a separate field rather than folding gas in per-token anyway
  // (which would either double-count it across every token or require an arbitrary allocation
  // rule) — the frontend labels a single-token view accordingly rather than implying it nets to
  // the same total as the all-tokens aggregate.
  const realizedByTokenMap = new Map(); // tokenAddress -> Decimal
  for (const e of closing.realizedEvents) {
    const running = realizedByTokenMap.get(e.tokenAddress) || new Decimal(0);
    realizedByTokenMap.set(e.tokenAddress, running.plus(e.realizedPnlUsd));
  }

  // ETN-denominated realized P&L — ADDITIONAL to the USD figures above, never a replacement (a
  // real member request: "is my trading actually increasing the ETN I hold, not just its USD
  // value" — USD alone can't answer that, since ETN's own price moving between a lot's acquisition
  // and its disposal changes the USD figure independently of whether the trade itself was
  // ETN-accretive). Same gross/net-of-gas and per-token split as the USD figures directly above,
  // for the exact same reasons — gasTotalEtn is the RAW ETN actually spent on gas (no price
  // conversion needed at all, see getLedgerState's own comment), not a USD-converted-back figure.
  // ETN-denominated figures need each lot's own acquisition-day ETN price, which only FIFO lots carry
  // today. A pooled view has no per-lot ETN basis, so those figures are reported as null (not zero).
  const realizedEventsEtn = model === "fifo" ? await convertRealizedEventsToEtn(closing.realizedEvents) : [];
  const realizedPnlEtnGross = realizedEventsEtn.reduce((sum, e) => sum.plus(e.realizedPnlEtn), new Decimal(0));
  const realizedPnlEtn = realizedPnlEtnGross.minus(gasTotalEtn);
  const realizedByTokenEtnMap = new Map(); // tokenAddress -> Decimal
  for (const e of realizedEventsEtn) {
    const running = realizedByTokenEtnMap.get(e.tokenAddress) || new Decimal(0);
    realizedByTokenEtnMap.set(e.tokenAddress, running.plus(e.realizedPnlEtn));
  }

  if (priorityAssets) {
    // Fire-and-forget — the caller already has a usable (partial) result; this fills in the rest
    // without making them wait for it. Errors are logged inside backfillDeferredPrices itself, per
    // row, never thrown out to here.
    backfillDeferredPrices(trackedWallet).catch((err) =>
      console.error(`⚠️  Background deferred-price backfill failed for ${trackedWallet}:`, err)
    );
  }

  const result = {
    asOf: now,
    // [{ tokenAddress, quantity, costBasisUsd, marketValueUsd }] — marketValueUsd null for a token
    // whose price didn't resolve (same "omit rather than fake" convention valueInventoryAtTimestamp
    // itself already documents). NFT lots combined to one row per collection here (see
    // groupNftHoldingsByCollection's own comment) — done once, this early, so every downstream
    // consumer (combineLivePnlSnapshots' own per-tokenAddress merge, the dashboard's token filter)
    // just sees a collection address like any other regular holdings row, no special-casing needed.
    costModel: model,
    holdings: groupNftHoldingsByCollection(valuation.perToken, NFT_GROUPING_EXCLUSIONS),
    currentValueUsd: valuation.totalMarketValueUsd.toString(),
    unrealizedPnlUsd: valuation.totalUnrealizedUsd.toString(),
    realizedPnlUsd: realizedPnlUsd.toString(),
    // [{ tokenAddress, realizedPnlUsd }] — gross of gas, see the comment above realizedByTokenMap.
    // A token with holdings but no realized events (never sold) simply doesn't appear here, not a
    // fabricated 0 — same "omit rather than fake" convention as holdings' own marketValueUsd null.
    // Grouped the same way as `holdings` above (same exclusions) — the dashboard's token filter is
    // built from `holdings`, so this must key off the exact same collection addresses or a
    // collection's realized P&L would silently look like zero once selected.
    realizedByToken: groupNftRealizedByCollection(
      [...realizedByTokenMap.entries()].map(([tokenAddress, usd]) => ({ tokenAddress, realizedPnlUsd: usd.toString() })),
      NFT_GROUPING_EXCLUSIONS
    ),
    gasUsd: gasTotalUsd.toString(),
    // ETN-denominated realized P&L — see the comment above realizedPnlEtnGross for why this
    // exists ADDITIONALLY to every USD figure above, not instead of it. Same gross/net-of-gas and
    // per-token-grouped shape as their USD counterparts, for a consistent frontend.
    realizedPnlEtn: model === "fifo" ? realizedPnlEtn.toString() : null,
    realizedByTokenEtn: model !== "fifo" ? null : groupNftRealizedByCollection(
      [...realizedByTokenEtnMap.entries()].map(([tokenAddress, etn]) => ({ tokenAddress, realizedPnlEtn: etn.toString() })),
      NFT_GROUPING_EXCLUSIONS,
      "realizedPnlEtn"
    ),
    gasEtn: gasTotalEtn,
    // True only when THIS computation used priority scoping — the figures above are a lower
    // bound (same spirit as the rest of this app's "≈" convention) until the background backfill
    // (already kicked off) finishes filling in the deferred prices.
    pricingIncomplete: Boolean(priorityAssets),
  };

  // Not cached during cold start — see the cache-read guard above for why (a priority-scoped
  // result must never be handed back later as if it were a complete one).
  if (!isColdStart) {
    setBounded(snapshotCache, cacheKey, { snapshot: result, computedAt: Date.now(), ingestionUpdatedAt: ingestionUpdatedAtMs }, SNAPSHOT_MEMO_MAX_ENTRIES);
    // Persisted too (see getSnapshotFast) — fire-and-forget, a failed write must never fail a
    // snapshot that was just computed successfully.
    setBounded(persistedMemo, cacheKey, { payload: result, computedAt: new Date().toISOString() }, SNAPSHOT_MEMO_MAX_ENTRIES);
    upsertPersistedPnlSnapshot(cacheKey, result).catch((err) =>
      console.warn(`⚠️  PnL snapshot: couldn't persist snapshot for ${trackedWallet}:`, err.message)
    );
  }

  return result;
}

const inFlightSnapshotRefresh = new Map(); // cacheKey -> Promise, so a burst of polls starts ONE recompute
// After a background recompute lands, its result counts as current for this long (see getSnapshotFast).
const SNAPSHOT_REFRESH_SETTLE_MS = Number(process.env.POSITIONS_REFRESH_SETTLE_MS) || 5 * 60 * 1000;
const lastSnapshotRefreshDoneAt = new Map(); // cacheKey -> ms the last background recompute finished
// In-memory copy of the saved (Supabase) snapshot, so the frontend's 3s poll while `refreshing` doesn't
// re-read a tens-of-KB JSONB row from Postgres on every tick (Supabase egress has been a real concern
// here — see the snapshot cache header above). Filled on the first DB read and on every fresh
// computation (see computeLivePnlSnapshot), so it never lags the row it mirrors.
const persistedMemo = registerCache("pnlPersistedMemo", new Map()); // cacheKey -> { payload, computedAt: ISO string }

/**
 * The fast path for the PnL tab: returns a snapshot WITHOUT waiting for a full computation whenever
 * one exists, or null when the caller has to compute normally (cold start, or nothing saved yet).
 *   - fresh in-memory hit  -> { snapshot, refreshing: false }
 *   - otherwise a snapshot saved in Supabase from an earlier computation -> served immediately as
 *     { snapshot, refreshing: true, computedAt }, while exactly one background recompute (deduped per
 *     key) brings it current. The frontend keeps polling while `refreshing` and swaps the fresh
 *     figures in when the recompute has landed (it then hits the in-memory cache).
 * Before this, every deploy/restart emptied the only cache (in-memory), so the first PnL load after
 * one paid the full FIFO-replay + live-pricing cost — a couple of minutes on screen — even though the
 * result had been computed and thrown away moments (or a day) earlier.
 */
export async function getSnapshotFast(trackedWallet, selfOwnedAddresses = [], costModel = "fifo") {
  const model = normalizeCostModel(costModel);
  const ingestionState = await getIngestionState(trackedWallet).catch(() => null);
  // Cold start: computeLivePnlSnapshot deliberately does its own priority-scoped, never-cached thing.
  if (!ingestionState?.cold_start_completed_at) return null;

  const cacheKey = methodCacheKey(snapshotCacheKey(trackedWallet, selfOwnedAddresses), model);
  const ingestionUpdatedAtMs = ingestionState.updated_at ? new Date(ingestionState.updated_at).getTime() : null;
  const cached = snapshotCache.get(cacheKey);
  if (cached && cached.ingestionUpdatedAt === ingestionUpdatedAtMs && Date.now() - cached.computedAt < SNAPSHOT_CACHE_TTL_MS) {
    return { snapshot: cached.snapshot, refreshing: false };
  }

  let persisted = persistedMemo.get(cacheKey) || null;
  if (!persisted) {
    persisted = await getPersistedPnlSnapshot(cacheKey).catch(() => null);
    if (persisted) setBounded(persistedMemo, cacheKey, { payload: persisted.payload, computedAt: new Date(persisted.computedAt).toISOString() }, SNAPSHOT_MEMO_MAX_ENTRIES);
  }
  if (!persisted) return null;

  // Settled: a recompute (a full ledger replay — the biggest Postgres read there is) finished moments
  // ago and its result is in the in-memory cache. A busy wallet (e.g. a trading bot's) has new ingested
  // data before every recompute lands, so without this every poll kicked another replay and stayed
  // `refreshing` — an open PnL tab re-read whole ledgers non-stop (Nov 2026 egress).
  if (!inFlightSnapshotRefresh.has(cacheKey) && cached && Date.now() - (lastSnapshotRefreshDoneAt.get(cacheKey) || 0) < SNAPSHOT_REFRESH_SETTLE_MS) {
    return { snapshot: cached.snapshot, refreshing: false };
  }
  if (!inFlightSnapshotRefresh.has(cacheKey)) {
    const promise = computeLivePnlSnapshot(trackedWallet, selfOwnedAddresses, null, model)
      .catch((err) => console.error(`⚠️  PnL snapshot: background refresh failed for ${trackedWallet}:`, err.message))
      .finally(() => {
        inFlightSnapshotRefresh.delete(cacheKey);
        lastSnapshotRefreshDoneAt.set(cacheKey, Date.now());
      });
    inFlightSnapshotRefresh.set(cacheKey, promise);
  }
  return { snapshot: persisted.payload, refreshing: true, computedAt: persisted.computedAt };
}

/** Combines several wallets' own live snapshots (from computeLivePnlSnapshot) into one — holdings
 * merged by token address, everything else summed. Each wallet's own snapshot is still fully
 * available to the caller unmerged; this is purely for the "combined across all of them" figure
 * the build brief also asks for, same "own data + a merged view" shape
 * useCombinedPortfolio.js/CoreTierPortfolio.jsx already use for the live balance/holdings view. */
export function combineLivePnlSnapshots(snapshots) {
  const holdingsByToken = new Map(); // tokenAddress -> { tokenAddress, quantity: Decimal, costBasisUsd: Decimal, marketValueUsd: Decimal|null }
  const realizedByTokenMap = new Map(); // tokenAddress -> Decimal
  let currentValueUsd = new Decimal(0);
  let unrealizedPnlUsd = new Decimal(0);
  let realizedPnlUsd = new Decimal(0);
  let realizedPnlEtn = new Decimal(0);
  let gasUsd = new Decimal(0);
  let gasEtn = new Decimal(0);
  let pricingIncomplete = false;
  // A combined ETN figure is only honest when every wallet has one — a pooled wallet has none, so mixing
  // would silently read as zero. Null then, same as the individual snapshots.
  const etnAvailable = snapshots.every((s) => s.realizedPnlEtn != null);
  const realizedByTokenEtnMap = new Map();

  for (const snap of snapshots) {
    currentValueUsd = currentValueUsd.plus(snap.currentValueUsd);
    unrealizedPnlUsd = unrealizedPnlUsd.plus(snap.unrealizedPnlUsd);
    realizedPnlUsd = realizedPnlUsd.plus(snap.realizedPnlUsd);
    gasUsd = gasUsd.plus(snap.gasUsd);
    // ETN-denominated fields default to 0/[] for a snapshot computed before they existed (a stale
    // cached response shape, in principle — never persisted, so in practice only matters for the
    // instant this deploys) — same defensive convention realizedByToken's own [] default already
    // uses below, extended to these new fields.
    realizedPnlEtn = realizedPnlEtn.plus(snap.realizedPnlEtn || 0);
    gasEtn = gasEtn.plus(snap.gasEtn || 0);
    if (snap.pricingIncomplete) pricingIncomplete = true;

    for (const r of snap.realizedByToken || []) {
      const running = realizedByTokenMap.get(r.tokenAddress) || new Decimal(0);
      realizedByTokenMap.set(r.tokenAddress, running.plus(r.realizedPnlUsd));
    }
    for (const r of snap.realizedByTokenEtn || []) {
      const running = realizedByTokenEtnMap.get(r.tokenAddress) || new Decimal(0);
      realizedByTokenEtnMap.set(r.tokenAddress, running.plus(r.realizedPnlEtn));
    }

    for (const h of snap.holdings) {
      const existing = holdingsByToken.get(h.tokenAddress);
      const quantity = new Decimal(h.quantity);
      const costBasisUsd = new Decimal(h.costBasisUsd);
      const marketValueUsd = h.marketValueUsd != null ? new Decimal(h.marketValueUsd) : null;
      if (!existing) {
        holdingsByToken.set(h.tokenAddress, { tokenAddress: h.tokenAddress, quantity, costBasisUsd, marketValueUsd });
      } else {
        existing.quantity = existing.quantity.plus(quantity);
        existing.costBasisUsd = existing.costBasisUsd.plus(costBasisUsd);
        // Same "unresolved price contributes to neither side" convention as valueInventoryAtTimestamp —
        // if EITHER wallet's holding of this token has an unresolved price, the combined figure can't
        // honestly claim a total either.
        existing.marketValueUsd = existing.marketValueUsd != null && marketValueUsd != null ? existing.marketValueUsd.plus(marketValueUsd) : null;
      }
    }
  }

  return {
    asOf: new Date(),
    holdings: [...holdingsByToken.values()].map((h) => ({
      tokenAddress: h.tokenAddress,
      quantity: h.quantity.toString(),
      costBasisUsd: h.costBasisUsd.toString(),
      marketValueUsd: h.marketValueUsd?.toString() ?? null,
    })),
    realizedByToken: [...realizedByTokenMap.entries()].map(([tokenAddress, usd]) => ({ tokenAddress, realizedPnlUsd: usd.toString() })),
    realizedByTokenEtn: etnAvailable ? [...realizedByTokenEtnMap.entries()].map(([tokenAddress, etn]) => ({ tokenAddress, realizedPnlEtn: etn.toString() })) : null,
    currentValueUsd: currentValueUsd.toString(),
    unrealizedPnlUsd: unrealizedPnlUsd.toString(),
    realizedPnlUsd: realizedPnlUsd.toString(),
    realizedPnlEtn: etnAvailable ? realizedPnlEtn.toString() : null,
    gasUsd: gasUsd.toString(),
    gasEtn: gasEtn.toString(),
    costModel: snapshots[0]?.costModel ?? "fifo",
    pricingIncomplete,
  };
}

/**
 * One-time-per-wallet retroactive fill for the value-over-time chart: pnl_snapshots only got a
 * ROW GOING FORWARD from whenever pnlSnapshotScheduler.js first started ticking for a given wallet
 * (that table's own header comment is explicit about this — it's a lightweight daily rollup, never
 * a backfill mechanism) — so until this runs, the chart only ever has however many days have
 * elapsed since the scheduler was deployed, which for a brand-new wallet (or a brand-new feature)
 * can be as little as "today." This reconstructs the missing days retroactively, using the exact
 * same FIFO ledger / pricing pipeline as the live "right now" figures, so a backfilled day is never
 * a different kind of number than a scheduler-written one.
 *
 * Cost shape, and why this is safe to run inline rather than treat as some rare heavy job: the
 * expensive part of a FIFO replay is walking the event list, and replayFifoCheckpoints (see
 * fifoLotEngine.js) does that ONCE for all `windowDays` days combined, not once per day — what's
 * left scaling with `windowDays` is a cheap in-memory snapshot copy per day plus that day's pricing
 * lookups, and those lookups hit getHistoricalPriceUsd's day-bucketed cache (see pnlPricing.js) for
 * any token this wallet has already caused to be bulk-backfilled, which by the time this runs is
 * normally every token it holds — a historical price lookup here is a cache read, not a fresh
 * GeckoTerminal crawl, for the common case.
 *
 * Idempotent and resumable: only computes days that don't already have a pnl_snapshots row (a
 * cheap existence check against the whole window, done BEFORE building the event list at all — a
 * wallet whose backfill already completed costs one indexed query and nothing more on every later
 * call), so an interrupted run, a redeploy mid-backfill, or calling this again after the daily
 * scheduler has since filled in more days all just pick up whatever's still missing.
 *
 * `ownerWallet` is needed here (unlike computeLivePnlSnapshot) purely because pnl_snapshots rows
 * are keyed by (owner_wallet, wallet_address, date) — see that table's own schema comment.
 *
 * `precomputed` (optional { events, transfers, defiActivity }, from a prior buildEventsForWallet
 * call for this SAME wallet) — every caller of this function immediately also calls
 * backfillCategoryPnlHistory for the same wallet, which needs the exact same event list. Passing
 * it in here skips this function's own buildEventsForWallet call entirely; this function then
 * returns whatever it used (freshly fetched or passed through) so the caller can hand it to
 * backfillCategoryPnlHistory next instead of that function fetching its own separate copy. Without
 * this, two (sometimes three, counting a category backfill's own extra defiActivity re-fetch)
 * independent full copies of one wallet's entire transfer/swap/DeFi history end up alive in memory
 * for what's ultimately identical data — confirmed as a real contributor to an out-of-memory crash
 * generating the Core Tier demo snapshot, and the same duplication happens daily, for every
 * actively tracked wallet, via pnlSnapshotScheduler.js's own backfill pair.
 *
 * Returns the { events, transfers, defiActivity } it used, or null if there was nothing to
 * backfill (so a caller chaining into backfillCategoryPnlHistory knows there's nothing to pass
 * through, not that it should skip calling it — that function's own missing-days window can still
 * differ, e.g. it also covers "today").
 */
/** backfillPnlHistory, through the heavy-work gate (utils/heavyWork.js): it holds a wallet's full history in memory. */
export function backfillPnlHistory(...args) {
  return runHeavy("backfillPnlHistory", () => backfillPnlHistoryUnlimited(...args));
}

async function backfillPnlHistoryUnlimited(ownerWallet, trackedWallet, selfOwnedAddresses = [], windowDays = 365, precomputed = null) {
  const todayUtc = new Date();
  todayUtc.setUTCHours(0, 0, 0, 0);

  const days = [];
  for (let i = windowDays; i >= 1; i--) {
    // oldest first; i=0 (today) is deliberately excluded — the daily scheduler already writes
    // today's row itself, right before it calls this.
    const d = new Date(todayUtc);
    d.setUTCDate(d.getUTCDate() - i);
    days.push(d);
  }

  const fromDateStr = days[0].toISOString().slice(0, 10);
  const toDateStr = days[days.length - 1].toISOString().slice(0, 10);
  const existingDates = new Set(await getExistingSnapshotDates(ownerWallet, trackedWallet, fromDateStr, toDateStr));
  const missingDays = days.filter((d) => !existingDates.has(d.toISOString().slice(0, 10)));
  if (missingDays.length === 0) return null; // fully backfilled already — nothing to do, and no need to touch ingestion/events at all

  // No priorityAssets here — a backfill only ever runs after this wallet already has at least one
  // successful live snapshot (see the trigger in pnlSnapshotScheduler.js), so cold-start priority
  // scoping never applies by this point; full pricing throughout.
  const built = precomputed || (await buildEventsForWallet(trackedWallet, selfOwnedAddresses, null, new Date()));
  // Persisted days are never rewritten, so writing them from a ledger missing DeFi events (RPC down)
  // would freeze wrong figures in — skip this run; the missing days are still missing next time.
  if (built.incomplete) {
    console.warn(`⚠️  PnL history backfill for ${trackedWallet} skipped: ${built.unresolvedCount} DeFi event(s) unresolved — will retry on the next run.`);
    return built; // handed on so the category backfill sees it's incomplete too, instead of rebuilding
  }
  const { events, transfers } = built;

  // Each checkpoint is the EXCLUSIVE end of its calendar day (start of the next day) — matches
  // replayFifo's own "closing = snapshot as of periodEnd, events at/after periodEnd excluded"
  // convention, so a backfilled day's figures mean exactly what a scheduler-written day's do.
  const checkpoints = missingDays.map((d) => new Date(d.getTime() + 24 * 60 * 60 * 1000).getTime());
  const snapshots = replayFifoCheckpoints(events, checkpoints);
  // Gas paid up to each day, priced once across the whole run (see computeCumulativeGasUsdAtCheckpoints).
  const gasUsdByCheckpoint = await computeCumulativeGasUsdAtCheckpoints(transfers, checkpoints);

  for (let i = 0; i < missingDays.length; i++) {
    const day = missingDays[i];
    const dateStr = day.toISOString().slice(0, 10);
    const dayEndExclusive = new Date(checkpoints[i]);
    const { lots, realizedPnlUsdCumulative } = snapshots[i];

    try {
      const valuation = await valueInventoryAtTimestamp(lots, dayEndExclusive);
      const realizedPnlUsd = realizedPnlUsdCumulative.minus(gasUsdByCheckpoint[i]);

      await upsertPnlSnapshot(ownerWallet, trackedWallet, dateStr, {
        totalValueUsd: valuation.totalMarketValueUsd.toString(),
        realizedPnlUsd: realizedPnlUsd.toString(),
        unrealizedPnlUsd: valuation.totalUnrealizedUsd.toString(),
      });
    } catch (err) {
      // One bad day (a pricing hiccup, an RPC blip) shouldn't abort the rest of the backfill —
      // it's naturally retried on the next scheduler tick since this day is still missing then.
      console.warn(`⚠️  PnL history backfill: failed for ${trackedWallet} on ${dateStr}:`, err.message);
    }
  }

  return built;
}
