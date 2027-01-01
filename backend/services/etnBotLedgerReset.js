// backend/services/etnBotLedgerReset.js
//
// The pure part of scripts/resetOldEtnBotLedger.js: writing off old open SELL-side lots and trimming old
// history out of the ETN accumulator bot's books. No I/O; tested in tests/etnBotLedgerReset.test.js.
//
// WRITE-OFF. An open ladder lot or sell-first catch-up lot sold the bot's ETN for dollars that are still in
// the wallet, waiting to buy it back. Writing it off sends nothing:
//   - the lot leaves the books (state.lots / state.cu.lots);
//   - its dollars join the gap book (gap.stables), so the wallet's USDT/USDC still add up to the books
//     (reconcileGapStables compares the wallet with open lots + gap book + pot + sell-first dollars + hedge
//     dollars: the amount just moves from one term to another, no "found" or "missing" money);
//   - its FULL ETN is booked as a loss in the gain total it belongs to (ladder -> realizedGainEtn, sell-first
//     -> cu.gainEtn): that ETN is gone. botEtnInventory is therefore unchanged (the lot's ETN stops being
//     "out", and the gain total falls by the same amount);
//   - an audit entry goes to state.writeOffs (never trimmed).
// The dollars are NOT counted as a new deposit: applyGapDeposit is called with an ETN value of 0 (so the
// money put in, gap.depositEtn, is untouched) and its top-up counter (gap.depositsUsd) is put back, so the
// status script's "your top-ups" stays true. The mark-to-market figure doesn't move: the dollars were
// counted as the lot's buy-back value before and as gap-book stablecoin after. "ETN accumulated" and the
// profit floor's reading DO fall, by about what those dollars would buy back — they're the bot's working
// capital now, not ETN.
//
// TRIM. Closed ladder lots and every strategy's `recent` list lose entries older than the cutoff. Nothing
// adds them up for a total (each strategy keeps its own counters and gain totals), with two exceptions kept
// whole: the CEX arbitrage's last 10 trades (its recent-loss guard, cexArbStrategy.arbChecks) and the count of
// closed ladder lots (kept in state.closedLotsArchived, added back by summarize's cyclesClosed).
import { applyGapDeposit } from "./etnGapStrategy.js";
import { withRealGain } from "./etnBotHistory.js";

const DAY_MS = 86400000;
const ageMs = (iso, nowMs) => {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? nowMs - t : null;
};

/** Every open trade with its age: { kind: "ladder"|"sellFirst"|"buyFirst", id, stable, etn, usd, openedAt, ageDays }. */
export function openTrades(state, nowMs = Date.now()) {
  const out = [];
  for (const l of (state.lots || []).filter((x) => x.status === "open")) {
    const a = ageMs(l.openedAt, nowMs);
    out.push({ kind: "ladder", id: l.id, stable: l.stable, etn: l.etnSold, usd: l.stableAmount, openedAt: l.openedAt || null, ageDays: a == null ? null : a / DAY_MS });
  }
  for (const l of state.cu?.lots || []) {
    const a = ageMs(l.openedAt, nowMs);
    out.push({ kind: l.kind === "sellFirst" ? "sellFirst" : "buyFirst", id: l.id, stable: l.stable, etn: l.etn, usd: l.usd, openedAt: l.openedAt || null, ageDays: a == null ? null : a / DAY_MS });
  }
  return out;
}

/** What a reset would do: { writeOff: [trades], keptOldBuyFirst: [trades], unknownAge: [trades] }. A trade is
 * old when it's been open MORE than `days` (one just under is kept). */
export function planWriteOffs(state, { days, nowMs = Date.now() }) {
  const trades = openTrades(state, nowMs);
  const old = (t) => t.ageDays != null && t.ageDays > days;
  return {
    writeOff: trades.filter((t) => t.kind !== "buyFirst" && old(t)),
    keptOldBuyFirst: trades.filter((t) => t.kind === "buyFirst" && old(t)),
    unknownAge: trades.filter((t) => t.ageDays == null),
  };
}

/** Writes off the planned lots (mutates state). Throws, changing nothing, if there's no gap book to take the
 * dollars. `etnValueNow[kind:id]` (optional) = ETN the lot's dollars would buy now, kept in the audit entry. */
export function applyWriteOffs(state, trades, { at = new Date().toISOString(), etnValueNow = {} } = {}) {
  if (!trades.length) return [];
  if (!state.gap?.stables) {
    throw new Error(
      "there is no gap book (state.gap) to take the written-off lots' dollars. Without one, the dollars would sit in the wallet unbooked and the bot's next check would add them to the catch-up pot or the gap book as a NEW deposit. Turn the gap mode on (ETN_BOT_GAP_ENABLED=true) for a check first, or close these lots by buying them back."
    );
  }
  const entries = [];
  for (const t of trades) {
    const key = `${t.kind}:${t.id}`;
    if (t.kind === "ladder") {
      const i = state.lots.findIndex((l) => l.id === t.id && l.status === "open");
      if (i < 0) throw new Error(`ladder lot #${t.id} is no longer open`);
      state.lots.splice(i, 1);
      state.realizedGainEtn = (state.realizedGainEtn || 0) - t.etn;
    } else if (t.kind === "sellFirst") {
      const i = state.cu.lots.findIndex((l) => l.id === t.id && l.kind === "sellFirst");
      if (i < 0) throw new Error(`sell-first lot #${t.id} is no longer open`);
      state.cu.lots.splice(i, 1);
      state.cu.gainEtn = (state.cu.gainEtn || 0) - t.etn;
    } else {
      throw new Error(`a ${t.kind} lot is never written off`);
    }
    const topUpsBefore = state.gap.depositsUsd?.[t.stable] || 0;
    applyGapDeposit(state.gap, t.stable, t.usd, 0);
    state.gap.depositsUsd = { ...(state.gap.depositsUsd || {}), [t.stable]: topUpsBefore }; // not a top-up
    const entry = { at, kind: t.kind, id: t.id, stable: t.stable, usd: t.usd, etnLost: t.etn, openedAt: t.openedAt, ageDays: t.ageDays, etnValueNow: etnValueNow[key] ?? null, bookedTo: t.kind === "ladder" ? "realizedGainEtn" : "cu.gainEtn", dollarsTo: `gap.stables.${t.stable}` };
    entries.push(entry);
  }
  state.writeOffs = [...(state.writeOffs || []), ...entries];
  return entries;
}

// ---- trimming history ---------------------------------------------------------------------------------

const KEEP_LAST_ARB = 10; // cexArbStrategy.arbChecks sums the last 10 arbitrage trades for its loss guard

/** The `recent`-style lists in the books: [label, getter returning the array holder, key, date field]. */
const RECENT_LISTS = [
  ["gap trades", (s) => s.gap, "recent", "at"],
  ["gap rebalances", (s) => s.gap, "recentRebalances", "at"],
  ["catch-up closes", (s) => s.cu, "recent", "closedAt"],
  ["live hedges", (s) => s.hedgeLive, "recent", "at"],
  ["paper hedges", (s) => s.hedge, "recent", "at"],
  ["CEX arbitrage", (s) => s.cexArb, "recent", "at"],
  ["triangles", (s) => s.tri, "recent", "at"],
];

/** Drops closed ladder lots and `recent` entries older than cutoffMs (mutates). Entries without a date stay.
 * Returns [{ list, before, removed }]. */
export function trimBooks(state, cutoffMs) {
  const old = (iso) => {
    const t = Date.parse(iso || "");
    return Number.isFinite(t) && t < cutoffMs;
  };
  const report = [];
  const lots = state.lots || [];
  const closedOld = lots.filter((l) => l.status === "closed" && old(l.closedAt || l.boughtAt));
  if (closedOld.length) {
    state.lots = lots.filter((l) => !closedOld.includes(l));
    state.closedLotsArchived = (state.closedLotsArchived || 0) + closedOld.length;
  }
  report.push({ list: "closed ladder lots", before: lots.filter((l) => l.status === "closed").length, removed: closedOld.length });
  for (const [label, holder, key, field] of RECENT_LISTS) {
    const h = holder(state);
    const arr = h?.[key];
    if (!Array.isArray(arr)) continue;
    const protectedFrom = label === "CEX arbitrage" ? Math.max(0, arr.length - KEEP_LAST_ARB) : Infinity;
    const kept = arr.filter((e, i) => i >= protectedFrom || !old(e?.[field]));
    report.push({ list: label, before: arr.length, removed: arr.length - kept.length });
    h[key] = kept;
  }
  return report;
}

/** The dollar price a snapshot carries (as etnBotHistory's rowPrice). */
function rowPrice(r) {
  if (r.emaPrice > 0) return r.emaPrice;
  const stableEtn = r.totalEtn - r.etn;
  return stableEtn > 1e-9 && r.usdt + r.usdc > 0 ? (r.usdt + r.usdc) / stableEtn : null;
}

/** Index of the priced row nearest `atMs` (the one etnBotHistory.flowsInEtn would value a flow with). */
function nearestPricedRow(rows, atMs) {
  let best = -1;
  let bestDist = Infinity;
  rows.forEach((r, i) => {
    if (!rowPrice(r)) return;
    const d = Math.abs(Date.parse(r.at) - atMs);
    if (d < bestDist) {
      best = i;
      bestDist = d;
    }
  });
  return best;
}

/**
 * Closes off buy-first catch-up lots by hand (mutates; no transaction). A buy-first lot is pot dollars that
 * bought ETN, held back to be sold once that ETN restores the dollars. Closing it off accepts the purchase
 * as final: the lot's ETN becomes the bot's own (cu.convertedEtn, in the inventory), the dollars it owed
 * back are dropped. No gain total moves ("ETN accumulated" is unchanged), the pot stays as money put in,
 * and the mark-to-market is unchanged (it already counted the lot's ETN as held). `ids` must all be open
 * buy-first lots, else it throws and changes nothing. `needNow[id]` (optional): ETN it would have taken to
 * restore the dollars today, kept in the audit entry. Returns the closed lots.
 */
export function closeBuyFirstLots(state, ids, { at = new Date().toISOString(), needNow = {} } = {}) {
  const lots = state.cu?.lots || [];
  const picked = ids.map((id) => lots.find((l) => l.id === id && l.kind !== "sellFirst"));
  const missing = ids.filter((_, i) => !picked[i]);
  if (missing.length) throw new Error(`not open buy-first lots: #${missing.join(", #")} — nothing changed`);
  for (const lot of picked) {
    state.cu.lots.splice(state.cu.lots.indexOf(lot), 1);
    state.cu.convertedEtn = (state.cu.convertedEtn || 0) + lot.etn;
    state.writeOffs = [...(state.writeOffs || []), { at, kind: "buyFirst", id: lot.id, stable: lot.stable, usd: lot.usd, etnKept: lot.etn, openedAt: lot.openedAt || null, etnNeededNow: needNow[lot.id] ?? null, treatment: "closed off: ETN kept as the bot's own (cu.convertedEtn), dollars owed dropped" }].slice(-100);
  }
  return picked;
}

/**
 * Which balance-history rows can go. The chart only shows rows, but the real-gain line also READS them: it
 * values each stablecoin flow at the nearest snapshot's price, and falls back to the first row after
 * ETN_BOT_GAIN_SINCE when no start balance is saved. So every row at or after the cutoff is kept, plus the
 * anchor row and the row nearest each stablecoin flow. The result is then checked: every kept row's real
 * gain, and the money put in / taken out, must come out exactly as before — else nothing is trimmed.
 * Returns { keep, drop, identical, reason }.
 */
export function planHistoryTrim(rows, flows, anchor, cutoffMs) {
  if (!anchor) return { keep: rows, drop: [], identical: true, reason: "no saved real-gain start balance — history left alone" };
  const keepIdx = new Set();
  rows.forEach((r, i) => {
    if (Date.parse(r.at) >= cutoffMs || r.at === anchor.at) keepIdx.add(i);
  });
  for (const f of flows.filter((x) => x.asset !== "ETN")) {
    const i = nearestPricedRow(rows, Date.parse(f.at));
    if (i >= 0) keepIdx.add(i);
  }
  const keep = rows.filter((_, i) => keepIdx.has(i));
  const drop = rows.filter((_, i) => !keepIdx.has(i));
  const before = withRealGain(rows, flows, anchor);
  const after = withRealGain(keep, flows, anchor);
  const gainAt = new Map(before.rows.map((r) => [r.at, r.gainEtn]));
  const same = (a, b) => (a == null && b == null) || Math.abs(a - b) < 1e-6;
  const identical = after.rows.every((r) => same(r.gainEtn, gainAt.get(r.at))) && same(after.putInEtn, before.putInEtn) && same(after.takenOutEtn, before.takenOutEtn);
  return { keep, drop, identical, reason: identical ? null : "the real-gain line would change — history left alone" };
}
