// backend/services/etnCatchupStrategy.js
//
// Pure decision logic for the ETN accumulator bot's fourth mode: KuCoin catch-up. ElectroSwap's pools
// only reprice when someone trades on them, so when ETN moves on the big exchanges they can sit well
// behind for minutes or hours (Oct 2026: +6.7% on KuCoin while ElectroSwap stayed flat for 8h+). When
// ElectroSwap's ETN price is at least `lagPct` BELOW KuCoin's, this buys ETN on ElectroSwap with a
// clip of the mode's own stablecoin pot, opening a lot { stable, usd, etn }. When ElectroSwap has
// caught up enough that selling back FEWER ETN restores the lot's dollars (by at least `minGainPct`),
// it sells just that much and keeps the rest — every closed lot ends with more ETN, never less.
//
// The SELL side (opt-in) is the mirror: when ElectroSwap is at least `lagPct` ABOVE KuCoin (ETN fell
// on the exchanges first), sell a clip's worth of ETN there, holding the dollars in a "sellFirst" lot,
// and buy back once those dollars get at least `minGainPct` MORE ETN. Its ETN out at once is capped by
// `maxSellEtn`. Split by market phase (Oct 2026), each side wins in its own trend: buy-first +41k ETN in
// the rally, -11.8k in the fall; sell-first -11k in the rally, +7.9k in the fall; both together
// +30.1k / -3.9k / +2.9k (rally / fall / flat) — steadier than either alone.
//
// Unlike the triangles this is NOT risk-free: it bets that ElectroSwap catches up. If KuCoin moves back
// instead, a lot just stays open until ElectroSwap moves enough — a buy-first lot holding ETN, a
// sell-first lot holding dollars — so the pot's cash (or the ETN allowance) can be tied up.
//
// Backtest (Sep–Oct 2026, 42.8 days of KuCoin 1-minute closes against both USD pools' swap history,
// no own price impact, open lots valued at the end): lag >= 4%, $50 clips, 15-minute re-entry, $143
// pot -> +53.5k ETN net (85 round trips); lag >= 3% (the default) -> +31.8k (59) — fewer ETN in the
// backtest, but it acts earlier in each lag, which counts once faster traders compete for it. ElectroSwap was >= 3% below KuCoin
// 9.1% of minutes.

export const CATCHUP_DEFAULTS = {
  potUsd: 100, // stablecoin the mode may use (claimed from new USDT/USDC sent to the wallet)
  lagPct: 3, // buy when ElectroSwap's mid is at least this far below KuCoin's (the owner's pick: faster traders
  // close bigger lags first, so act at 3% rather than wait for 4%)
  clipUsd: 50,
  minGainPct: 1, // close when the dollars come back for at least this much less ETN
  reentryMinutes: 15, // at most one new buy per this many minutes
  maxSpreadPct: 2, // ignore KuCoin's price when its bid/ask spread is wider than this (thin book)
  maxSellEtn: 40000, // sell side: the most ETN out in open sell-first lots at once
  staleDays: 3, // sell side: a lot open this long may close early...
  staleMaxLossEtn: 1000, // ...if buying back costs at most this many ETN (frees the sell cap)
  // Part of maxSellEtn kept for big gaps (ETN_BOT_CU_BIG_GAP_RESERVE_ETN / _PCT): a sale on a premium below
  // bigGapPct may only use maxSellEtn - bigGapReserveEtn; one at or above it may use the whole cap. 0 = off.
  bigGapReserveEtn: 0,
  bigGapPct: 5,
};

const isSellFirst = (lot) => lot.kind === "sellFirst";
/** ETN out in open sell-first lots (the bot's own ETN, sold, waiting to come back). */
export const openSellEtn = (book) => (book?.lots || []).filter(isSellFirst).reduce((s, l) => s + l.etn, 0);
/** Dollars held by open sell-first lots, per stablecoin (in the wallet, waiting to buy ETN back). */
export const openSellUsd = (book, stable) => (book?.lots || []).filter((l) => isSellFirst(l) && l.stable === stable).reduce((s, l) => s + l.usd, 0);

export function freshCatchupBook(potUsd = 0) {
  return { target: potUsd, cash: { USDT: 0, USDC: 0 }, lots: [], nextId: 1, gainEtn: 0, closed: 0, lastBuyAt: null, lastSellAt: null, recent: [] };
}

/** KuCoin's mid from its level-1 book, or null when it isn't usable (missing, crossed, or too wide). */
export function kucoinMid({ bestBid, bestAsk } = {}, maxSpreadPct = CATCHUP_DEFAULTS.maxSpreadPct) {
  const bid = Number(bestBid), ask = Number(bestAsk);
  if (!(bid > 0) || !(ask >= bid)) return null;
  const mid = (bid + ask) / 2;
  return ((ask - bid) / mid) * 100 > maxSpreadPct ? null : mid;
}

/** How far each pool's ETN price is from KuCoin's, in % (negative = ElectroSwap cheaper). */
export function lagsPct(mids, kMid) {
  return Object.fromEntries(Object.entries(mids).map(([k, m]) => [k, (m / kMid - 1) * 100]));
}

/**
 * A buy to open, or null. The cheapest pool whose stablecoin the pot has a full clip of, if its lag
 * is at least lagPct and the last buy was at least reentryMinutes ago.
 */
export function decideCatchupBuy(book, lags, cfg = CATCHUP_DEFAULTS, nowMs = Date.now()) {
  if (book.lastBuyAt && nowMs - Date.parse(book.lastBuyAt) < cfg.reentryMinutes * 60000) return null;
  const candidates = Object.entries(lags)
    .filter(([k, lag]) => lag <= -cfg.lagPct && (book.cash[k] || 0) >= cfg.clipUsd)
    .sort((a, b) => a[1] - b[1]);
  if (!candidates.length) return null;
  const [stable, lagPct] = candidates[0];
  return { stable, usd: cfg.clipUsd, lagPct };
}

// Sell side sized by the premium (backtest on 22 Oct–5 Nov swaps, bt2/sim*.mjs: other traders' swaps
// replayed by amount on a pool our own trades move, sell-first lots closed at +1%). Against one $45 clip
// per 15 minutes at a 75k cap: these tiers and waits +29% ETN; the cap is the bigger lever (100k: +78%).
// The absolute replay runs ~2x the live result (other bots race for the same premiums), so it's the
// ranking that counts. Each list is checked from the highest premium down.
export const SELL_SIZING_DEFAULTS = {
  sellTiers: [{ lag: 8, usd: 180 }, { lag: 5, usd: 90 }, { lag: 3, usd: 45 }], // clip by premium
  sellReentry: [{ lag: 5, min: 1 }, { lag: 3, min: 5 }], // wait since the last sell, by premium
  minSellEtn: 5000, // a clip trimmed to the cap's room below this isn't worth a lot
};

/** "3:45,5:90,8:180" -> [{ lag: 8, [key]: 180 }, ...] (highest premium first); "off"/"" -> null. */
export function parseLagTiers(text, key) {
  if (text == null) return undefined;
  if (!text.trim() || text.trim() === "off") return null;
  return text.split(",").map((pair) => {
    const [lag, v] = pair.split(":").map(Number);
    if (!(lag > 0) || !(v > 0)) throw new Error(`bad tier "${pair}" (want lag%:value)`);
    return { lag, [key]: v };
  }).sort((a, b) => b.lag - a.lag);
}

const pickTier = (tiers, lag) => (tiers || []).find((t) => lag >= t.lag);

/** The big-gap reserve actually held back (0 when off), never more than the cap itself. */
export const bigGapReserveOf = (cfg) => Math.min(Math.max(0, cfg.bigGapReserveEtn || 0), Math.max(0, cfg.maxSellEtn || 0));

/**
 * The part of the big-gap reserve not yet used by big-gap sales (ETN). Sell-first lots fill the ordinary
 * part of the cap (maxSellEtn - reserve) first; anything out beyond it has come from the reserve. Smaller
 * trades in every strategy leave at least this much ETN in the wallet, so a big gap can still be sold into.
 */
export function unusedBigGapReserveEtn(book, cfg) {
  const reserve = bigGapReserveOf(cfg);
  if (!(reserve > 0)) return 0;
  const used = Math.max(0, openSellEtn(book) - (cfg.maxSellEtn - reserve));
  return Math.max(0, reserve - used);
}

/**
 * The sell to open (the opt-in sell side), with the reason when there's none: { sell, reason }.
 * sell = { stable, etn, lagPct, bigGap, wantEtn, limitedBy } — the dearest pool, if it's at least lagPct
 * ABOVE KuCoin, selling clipUsd's worth of ETN at its mid.
 *
 * With cfg.sellTiers the clip grows with the premium and is then SHRUNK to the smallest of: the clip, the
 * cap's room, the wallet's spendable ETN and the bot's inventory (and the total ETN-out limit's room) —
 * skipped only below minSellEtn. limitedBy names what shrank it (null = the full clip). With
 * cfg.sellReentry the wait since the last sell shrinks as the premium grows.
 *
 * Big-gap reserve (cfg.bigGapReserveEtn > 0): below cfg.bigGapPct the cap's room is maxSellEtn - reserve,
 * and the wallet must keep the reserve's unused part; at or above it the whole cap and wallet are usable.
 *
 * limits: { walletEtn, inventory, totalRoomEtn } (each optional: unset = no limit). walletEtn is the
 * wallet's ETN after the gas reserve. A function instead (the old form) is asked canSpend(etn) of the
 * final size, with no shrinking.
 */
export function planCatchupSell(book, lags, mids, cfg = CATCHUP_DEFAULTS, nowMs = Date.now(), limits = {}) {
  const candidates = Object.entries(lags).filter(([, lag]) => lag >= cfg.lagPct).sort((a, b) => b[1] - a[1]);
  if (!candidates.length) return { sell: null, reason: "no pool far enough above KuCoin" };
  const [stable, lagPct] = candidates[0];
  const bigGap = lagPct >= (cfg.bigGapPct ?? CATCHUP_DEFAULTS.bigGapPct);
  const waitMin = pickTier(cfg.sellReentry, lagPct)?.min ?? cfg.reentryMinutes;
  if (book.lastSellAt && nowMs - Date.parse(book.lastSellAt) < waitMin * 60000) return { sell: null, reason: `waiting ${waitMin} min since the last sell`, bigGap, lagPct, stable };
  const reserve = bigGapReserveOf(cfg);
  const capUsable = bigGap ? cfg.maxSellEtn : cfg.maxSellEtn - reserve;
  const capName = reserve > 0 && !bigGap ? `the sell cap less the ${Math.round(reserve)} ETN big-gap reserve` : "the sell cap";
  const room = capUsable - openSellEtn(book);
  const wantEtn = (pickTier(cfg.sellTiers, lagPct)?.usd ?? cfg.clipUsd) / mids[stable];
  const legacy = typeof limits === "function" ? limits : null;
  const lim = legacy ? {} : limits || {};
  const keepInWallet = bigGap ? 0 : unusedBigGapReserveEtn(book, cfg);
  const bounds = [
    [capName, room],
    [keepInWallet > 0 ? `the wallet's ETN less the unused big-gap reserve (${Math.round(keepInWallet)})` : "the wallet's spendable ETN", lim.walletEtn == null ? Infinity : lim.walletEtn - keepInWallet],
    ["the bot's ETN inventory", lim.inventory == null ? Infinity : lim.inventory],
    ["the total ETN-out limit", lim.totalRoomEtn == null ? Infinity : lim.totalRoomEtn],
  ];
  const at = { stable, lagPct, bigGap };
  if (!(wantEtn > 0)) return { sell: null, reason: "no price", ...at };
  if (cfg.sellTiers) {
    let etn = wantEtn;
    let limitedBy = null;
    for (const [name, v] of bounds) {
      if (v < etn) {
        etn = Math.max(0, v);
        limitedBy = name;
      }
    }
    const min = cfg.minSellEtn ?? 0;
    if (!(etn > 0) || etn < min) return { sell: null, reason: `${limitedBy || "the clip"} leaves ${Math.round(etn)} ETN, under the ${Math.round(min)} ETN minimum sale`, ...at, wantEtn };
    if (legacy && !legacy(etn)) return { sell: null, reason: "the bot can't spend that ETN", ...at, wantEtn };
    return { sell: { stable, etn, lagPct, bigGap, wantEtn, limitedBy }, reason: null };
  }
  // No tiers (ETN_BOT_CU_SELL_TIERS=off): the old fixed clip — all of it, or nothing.
  for (const [name, v] of bounds) if (wantEtn > v) return { sell: null, reason: `a ${Math.round(wantEtn)} ETN clip doesn't fit ${name} (${Math.round(Math.max(0, v))})`, ...at, wantEtn };
  if (legacy && !legacy(wantEtn)) return { sell: null, reason: "the bot can't spend that ETN", ...at, wantEtn };
  return { sell: { stable, etn: wantEtn, lagPct, bigGap, wantEtn, limitedBy: null }, reason: null };
}

/** A sell to open, or null — planCatchupSell without the reason. */
export function decideCatchupSell(book, lags, mids, cfg = CATCHUP_DEFAULTS, nowMs = Date.now(), limits = {}) {
  return planCatchupSell(book, lags, mids, cfg, nowMs, limits).sell;
}

/** The sell-first lot to buy back, or null: etnBack[lotId] = ETN its dollars would buy now. */
export function decideCatchupBuyBack(book, etnBack, cfg = CATCHUP_DEFAULTS) {
  let best = null;
  for (const lot of book.lots.filter(isSellFirst)) {
    const back = etnBack[lot.id];
    if (!(back > 0)) continue;
    const gain = back - lot.etn;
    if (gain >= (lot.etn * cfg.minGainPct) / 100 && (!best || gain > best.gainEtn)) best = { lotId: lot.id, stable: lot.stable, usd: lot.usd, etnBack: back, gainEtn: gain };
  }
  return best;
}

/**
 * A stale sell-first lot to close early, or null. A sell-first lot holds dollars and counts against
 * the sell cap (maxSellEtn) until it's bought back, so one stuck there blocks new sell-first lots. Once
 * a lot has been open at least staleDays and buying back now costs at most staleMaxLossEtn ETN (fewer
 * ETN back than were sold), close it to free the cap — the cheapest such lot first. Buy-first lots are
 * never closed this way (freeing their dollars would mean selling far more ETN than they bought).
 * etnBack[lotId] = ETN its dollars would buy now. staleDays <= 0 turns it off.
 */
export function decideCatchupStaleBuyBack(book, etnBack, { staleDays = 0, staleMaxLossEtn = 0 } = {}, now = Date.now()) {
  if (!(staleDays > 0)) return null;
  let best = null;
  for (const lot of book.lots.filter(isSellFirst)) {
    const back = etnBack[lot.id];
    const opened = Date.parse(lot.openedAt || "");
    if (!(back > 0) || !Number.isFinite(opened)) continue;
    const ageDays = (now - opened) / 86400000;
    const gain = back - lot.etn;
    if (ageDays >= staleDays && gain >= -staleMaxLossEtn && (!best || gain > best.gainEtn)) best = { lotId: lot.id, stable: lot.stable, usd: lot.usd, etnBack: back, gainEtn: gain, ageDays };
  }
  return best;
}

/** The open buy-first lot to close, or null: needEtn[lotId] = ETN it would take now to get the lot's dollars back. */
export function decideCatchupClose(book, needEtn, cfg = CATCHUP_DEFAULTS) {
  let best = null;
  for (const lot of book.lots.filter((l) => !isSellFirst(l))) {
    const need = needEtn[lot.id];
    if (!(need > 0)) continue;
    const keep = lot.etn - need;
    if (keep >= (lot.etn * cfg.minGainPct) / 100 && (!best || keep > best.keepEtn)) best = { lotId: lot.id, stable: lot.stable, usd: lot.usd, needEtn: need, keepEtn: keep };
  }
  return best;
}

/** A filled buy: the clip leaves the pot's cash, a lot opens. */
export function applyCatchupBuy(book, { stable, usdSpent, etnBought, at = null, txHash = null, lagPct = null }) {
  book.cash[stable] = (book.cash[stable] || 0) - usdSpent;
  book.lots.push({ id: book.nextId++, stable, usd: usdSpent, etn: etnBought, openedAt: at, txHash, lagPct });
  book.lastBuyAt = at;
  return book;
}

/** A filled close: the ETN sold restores (about) the lot's dollars; whatever ETN is left is the gain. */
export function applyCatchupClose(book, lotId, { etnSold, usdReceived, at = null, txHash = null }) {
  const i = book.lots.findIndex((l) => l.id === lotId);
  if (i < 0) throw new Error(`Unknown catch-up lot ${lotId}`);
  const [lot] = book.lots.splice(i, 1);
  book.cash[lot.stable] = (book.cash[lot.stable] || 0) + usdReceived;
  book.gainEtn += lot.etn - etnSold;
  book.closed += 1;
  book.recent.push({ id: lot.id, stable: lot.stable, usd: lot.usd, etnBought: lot.etn, etnSold, usdReceived, gainEtn: lot.etn - etnSold, openedAt: lot.openedAt, closedAt: at });
  if (book.recent.length > 50) book.recent.shift();
  return book;
}

/** A filled sell-first sale: the ETN leaves the bot, the dollars are held by the lot (not the pot). */
export function applyCatchupSell(book, { stable, etnSold, usdReceived, at = null, txHash = null, lagPct = null }) {
  book.lots.push({ id: book.nextId++, kind: "sellFirst", stable, usd: usdReceived, etn: etnSold, openedAt: at, txHash, lagPct });
  book.lastSellAt = at;
  return book;
}

/** A filled buy-back: the lot's dollars bought ETN back; anything over the ETN sold is the gain. */
export function applyCatchupBuyBack(book, lotId, { usdSpent, etnBought, at = null, txHash = null }) {
  const i = book.lots.findIndex((l) => l.id === lotId && isSellFirst(l));
  if (i < 0) throw new Error(`Unknown sell-first catch-up lot ${lotId}`);
  const [lot] = book.lots.splice(i, 1);
  book.cash[lot.stable] = (book.cash[lot.stable] || 0) + Math.max(0, lot.usd - usdSpent); // rounding dust, if any
  book.gainEtn += etnBought - lot.etn;
  book.closed += 1;
  book.recent.push({ id: lot.id, kind: "sellFirst", stable: lot.stable, usd: lot.usd, etnSold: lot.etn, etnBought, gainEtn: etnBought - lot.etn, openedAt: lot.openedAt, closedAt: at });
  if (book.recent.length > 50) book.recent.shift();
  return book;
}

/** Adds stablecoin to the pot (a deposit claimed by splitDeposit, or the virtual pot in paper mode).
 * `etnValue` (optional): what it was worth in ETN when it arrived — kept so the status script can
 * count the pot as money put in, like the gap book's deposits. Pots funded before this existed have
 * no figure for those dollars (fundedEtnUsd says how many dollars are covered). */
export function applyCatchupFunding(book, stable, usd, etnValue = null) {
  book.cash[stable] = (book.cash[stable] || 0) + usd;
  book.funded = (book.funded || 0) + usd;
  if (etnValue != null) {
    book.fundedEtn = (book.fundedEtn || 0) + etnValue;
    book.fundedEtnUsd = (book.fundedEtnUsd || 0) + usd;
  }
  return book;
}

/** The pot as money put in, in ETN: the recorded ETN value of its deposits, plus any dollars funded
 * before values were recorded, at `etnPerUsd` (an estimate — today's price). */
export function catchupContributedEtn(book, etnPerUsd) {
  if (!book) return 0;
  const unvalued = Math.max(0, (book.funded || 0) - (book.fundedEtnUsd || 0));
  return (book.fundedEtn || 0) + unvalued * etnPerUsd;
}

/** Splits a stablecoin surplus found in the wallet: the catch-up pot is filled up to its target
 * first (it's funded from new deposits), the rest is returned for the gap book. */
export function splitDeposit(book, stable, usd) {
  if (!(usd > 0) || !book) return { toCatchup: 0, rest: usd };
  const fundedSoFar = (book.funded || 0);
  const room = Math.max(0, (book.target || 0) - fundedSoFar);
  const toCatchup = Math.min(room, usd);
  return { toCatchup, rest: usd - toCatchup };
}
