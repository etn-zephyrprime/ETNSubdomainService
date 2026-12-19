// backend/services/flashArbStrategy.js
//
// Pure rules for the flash-arbitrage bot (utils/flashArbBot.js), which trades through the
// ZephyrosFlashArb contract (PlanetZephyros repo, contracts/arb/ZephyrosFlashArb.sol): atomic
// WETN -> ... -> WETN loops over ElectroSwap V3 pools and V2 pairs, the first hop borrowed (a flash
// swap), so no capital is needed and a loop that doesn't pay simply reverts.
//
// Why it exists (2026-12-19 research): a competitor bot (0x4230…7614) was taking ~7,750 ETN in 10 days
// off these same pools by trading the block straight after any big swap, first in the block (paying a
// priority fee of ~16% of the profit, capped at 5,000 gwei). Our triangle mode looked once a minute,
// through the router, with fixed sizes, and never saw the V2 pair. This file holds the parts that
// beat that: every route over all eight pools (V2 included), a cheap mid-price pre-screen so only
// routes with a real edge are priced, a size search instead of fixed sizes, and a priority-fee bid
// sized from the profit.
//
// Nothing here touches the network: it is all tested in tests/flashArbStrategy.test.js.

export const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77";
export const BOLT = "0x043fAa1b5C5FC9a7dc35171f290c29ECDE0cCff1";
export const DYNO = "0xEe432C220273e4F949007B4c1946562826Efa055";
export const CLUB = "0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131";
export const SYMBOLS = { [WETN.toLowerCase()]: "ETN", [BOLT.toLowerCase()]: "BOLT", [DYNO.toLowerCase()]: "DYNO", [CLUB.toLowerCase()]: "CLUB" };

export const KIND_V3 = 0;
export const KIND_V2 = 1;

// Every pool the competitor touched, read live 2026-12-19 (token0/token1 as the pools sort them).
// feeBps is the pool's swap fee; ElectroSwap V2 is 0.3% (997/1000 — checked against eight real swaps).
export const ARB_POOLS = [
  { name: "BOLT/WETN v3 0.3%", pool: "0x2Df6c494B5e96b781b5cB410C4889D4f079bad30", kind: KIND_V3, token0: BOLT, token1: WETN, feeBps: 30 },
  { name: "BOLT/WETN v3 0.05%", pool: "0x91b65E1bd9bc6a2A54c409282a38F34825aC0F37", kind: KIND_V3, token0: BOLT, token1: WETN, feeBps: 5 },
  { name: "BOLT/WETN v2", pool: "0x4D2b867FCa568B5DC6367646811FaA4ED3C0520F", kind: KIND_V2, token0: BOLT, token1: WETN, feeBps: 30 },
  { name: "WETN/DYNO v3", pool: "0x806559d60869359CD4Eb4FfD94Ad8F9b668D919C", kind: KIND_V3, token0: WETN, token1: DYNO, feeBps: 30 },
  { name: "WETN/DYNO v2", pool: "0xf24c6096E36EB242DdFc3B672Ed9d1f62aB33366", kind: KIND_V2, token0: WETN, token1: DYNO, feeBps: 30 },
  { name: "WETN/CLUB v3", pool: "0x86566c3c78424e3c3c2aDb274FAB551B7262E0ca", kind: KIND_V3, token0: WETN, token1: CLUB, feeBps: 30 },
  { name: "BOLT/DYNO v3", pool: "0x32ECfC060373e3379A86538A5017b4D89A5A75c1", kind: KIND_V3, token0: BOLT, token1: DYNO, feeBps: 30 },
  { name: "CLUB/DYNO v3", pool: "0x2132e7c909C4c3338Eda5F0e165A3A43AaDC3FBe", kind: KIND_V3, token0: CLUB, token1: DYNO, feeBps: 30 },
];

export const FLASH_DEFAULTS = {
  maxHops: 4,
  // Pre-screen: a route is only priced when its mid-price loop, after pool fees, is at least this far
  // above break-even (price impact only takes away from there, so below 0 can never pay).
  minEdgeBps: 2,
  // Size search: a log-spaced grid of loop sizes in ETN, then a finer pass around the best one.
  minSizeEtn: 50,
  maxSizeEtn: 400000,
  gridSteps: 14,
  refineSteps: 6,
  // At most this many routes priced per block (the best pre-screen edges first).
  maxRoutesPerBlock: 6,
  // Smallest profit worth sending, in ETN, AFTER our own gas.
  minProfitEtn: 1,
  // Priority fee bid: this share of the expected profit goes to gas, between minGwei and maxGasEtn in total.
  bidShare: 0.25,
  minGwei: 2,
  maxGasEtn: 100,
  // Gas the transaction needs on top of what the loop itself used in the quote: 21k base, calldata,
  // the guard checks, the WETN unwrap and the ETN transfer. Measured on a mainnet fork: the loop
  // quoted ~160k and the whole transaction used ~203k.
  txOverheadGas: 60000,
  gasLimitMargin: 1.3,
};

const lc = (a) => a.toLowerCase();
const sym = (a) => SYMBOLS[lc(a)] || a.slice(0, 8);

/** Every loop that starts and ends in WETN, 2..maxHops hops, never uses a pool twice and never passes
 * through WETN (or any token) twice on the way. Each hop is what the contract takes. */
export function enumerateRoutes(pools = ARB_POOLS, { start = WETN, maxHops = FLASH_DEFAULTS.maxHops } = {}) {
  const routes = [];
  const walk = (token, hops, usedPools, seenTokens) => {
    for (const p of pools) {
      if (usedPools.has(lc(p.pool))) continue;
      let out;
      if (lc(p.token0) === lc(token)) out = p.token1;
      else if (lc(p.token1) === lc(token)) out = p.token0;
      else continue;
      const hop = { pool: p.pool, tokenIn: token, tokenOut: out, kind: p.kind, v2FeeBps: p.kind === KIND_V2 ? p.feeBps : 0, feeBps: p.feeBps, poolName: p.name };
      const next = [...hops, hop];
      if (lc(out) === lc(start)) {
        if (next.length >= 2) routes.push({ name: routeName(next), hops: next });
        continue;
      }
      if (seenTokens.has(lc(out)) || next.length >= maxHops) continue;
      walk(out, next, new Set([...usedPools, lc(p.pool)]), new Set([...seenTokens, lc(out)]));
    }
  };
  walk(start, [], new Set(), new Set([lc(start)]));
  return routes;
}

export function routeName(hops) {
  return [sym(hops[0].tokenIn), ...hops.map((h) => `${sym(h.tokenOut)}(${h.kind === KIND_V2 ? "v2" : `v3${h.feeBps === 5 ? " .05" : ""}`})`)].join(">");
}

/** A V2 pair's state word (reserve0 << 112 | reserve1) back into its two reserves. */
export function splitReserves(word) {
  const w = BigInt(word);
  const mask = (1n << 112n) - 1n;
  return { r0: w >> 112n, r1: w & mask };
}

/** Mid price of tokenOut per tokenIn in a pool, from its state word (V3 sqrtPriceX96 / V2 reserves).
 * All four tokens have 18 decimals. null when unreadable. */
export function midRate(pool, word, tokenIn) {
  if (word == null) return null;
  let p; // token1 per token0
  if (pool.kind === KIND_V3) {
    const s = Number(BigInt(word)) / 2 ** 96;
    p = s * s;
  } else {
    const { r0, r1 } = splitReserves(word);
    if (r0 === 0n || r1 === 0n) return null;
    p = Number(r1) / Number(r0);
  }
  if (!(p > 0) || !Number.isFinite(p)) return null;
  return lc(tokenIn) === lc(pool.token0) ? p : 1 / p;
}

/** The loop's mid-price edge AFTER pool fees, in basis points (0 = break-even before price impact).
 * states: { [poolAddressLowercase]: stateWord }. null if any pool is unreadable. */
export function routeEdgeBps(route, states, pools = ARB_POOLS) {
  let r = 1;
  for (const h of route.hops) {
    const pool = pools.find((p) => lc(p.pool) === lc(h.pool));
    const rate = midRate(pool, states[lc(h.pool)], h.tokenIn);
    if (rate == null) return null;
    r *= rate * (1 - h.feeBps / 10000);
  }
  return (r - 1) * 10000;
}

/** Pools whose state word changed between two reads (all of them on the first read). */
export function changedPools(prev, next) {
  if (!prev) return new Set(Object.keys(next));
  return new Set(Object.keys(next).filter((k) => String(prev[k]) !== String(next[k])));
}

/** Routes worth pricing this block: they touch a pool that just moved and clear the fee-adjusted pre-screen. Best edge first. */
export function screenRoutes(routes, states, changed, cfg = FLASH_DEFAULTS) {
  return routes
    .filter((r) => r.hops.some((h) => changed.has(lc(h.pool))))
    .map((r) => ({ route: r, edgeBps: routeEdgeBps(r, states) }))
    .filter((x) => x.edgeBps != null && x.edgeBps >= cfg.minEdgeBps)
    .sort((a, b) => b.edgeBps - a.edgeBps)
    .slice(0, cfg.maxRoutesPerBlock);
}

/** Log-spaced loop sizes in ETN, rounded to whole ETN. */
export function sizeGrid(minEtn = FLASH_DEFAULTS.minSizeEtn, maxEtn = FLASH_DEFAULTS.maxSizeEtn, steps = FLASH_DEFAULTS.gridSteps) {
  if (steps < 2) return [Math.round(minEtn)];
  const out = [];
  const k = Math.log(maxEtn / minEtn) / (steps - 1);
  for (let i = 0; i < steps; i++) out.push(Math.round(minEtn * Math.exp(k * i)));
  return [...new Set(out)];
}

/** A finer pass between the grid points either side of the best one (excluding sizes already priced). */
export function refineSizes(grid, bestIndex, steps = FLASH_DEFAULTS.refineSteps) {
  const lo = grid[Math.max(0, bestIndex - 1)];
  const hi = grid[Math.min(grid.length - 1, bestIndex + 1)];
  if (!(hi > lo) || steps < 1) return [];
  const out = [];
  for (let i = 1; i <= steps; i++) out.push(Math.round(lo + ((hi - lo) * i) / (steps + 1)));
  return [...new Set(out)].filter((s) => !grid.includes(s));
}

/** The priority-fee bid for a loop expected to make `profitEtn` and use `loopGas` gas in the quote.
 * Returns the gas limit to send with, the priority fee (gwei), and what gas should cost in ETN. */
export function gasBid(profitEtn, loopGas, cfg = FLASH_DEFAULTS) {
  const txGas = Number(loopGas) + cfg.txOverheadGas;
  const gasLimit = Math.ceil(txGas * cfg.gasLimitMargin);
  const budgetEtn = Math.min(cfg.maxGasEtn, Math.max(0, profitEtn) * cfg.bidShare);
  // gwei per gas = ETN / gas * 1e9
  const gwei = Math.max(cfg.minGwei, Math.floor((budgetEtn / txGas) * 1e9));
  return { gasLimit, priorityGwei: gwei, gasCostEtn: (gwei * txGas) / 1e9 };
}

/** The best thing to send from priced candidates [{ route, sizeEtn, profitEtn, gasUsed }], or null.
 * Ranked by profit after our own gas bid, which must clear minProfitEtn. */
export function decideFlashArb(candidates, cfg = FLASH_DEFAULTS) {
  let best = null;
  for (const c of candidates) {
    if (!(c.profitEtn > 0) || !(c.gasUsed > 0)) continue;
    const bid = gasBid(c.profitEtn, c.gasUsed, cfg);
    const netEtn = c.profitEtn - bid.gasCostEtn;
    if (netEtn < cfg.minProfitEtn) continue;
    if (!best || netEtn > best.netEtn) best = { ...c, ...bid, netEtn };
  }
  return best;
}

/** The hop tuples exactly as the contract's Hop struct takes them. */
export function contractHops(route) {
  return route.hops.map((h) => ({ pool: h.pool, tokenIn: h.tokenIn, tokenOut: h.tokenOut, kind: h.kind, v2FeeBps: h.v2FeeBps }));
}

/** The books: totals plus the last 100 trades. */
export function freshFlashBook() {
  return { startedAt: new Date().toISOString(), trades: [], totals: { sent: 0, won: 0, stale: 0, failed: 0, grossEtn: 0, gasEtn: 0, netEtn: 0, paperOpportunities: 0, paperEtn: 0 }, byDay: {} };
}

/** Records a settled send (outcome "won" | "stale" | "failed") or a paper opportunity ("paper"). */
export function applyFlashTrade(book, t) {
  const day = (t.at || new Date().toISOString()).slice(0, 10);
  const d = (book.byDay[day] = book.byDay[day] || { won: 0, lost: 0, netEtn: 0, gasEtn: 0, lossGasEtn: 0, paperEtn: 0, paperCount: 0 });
  const tot = book.totals;
  if (t.outcome === "paper") {
    tot.paperOpportunities++;
    tot.paperEtn += t.netEtn || 0;
    d.paperEtn += t.netEtn || 0;
    d.paperCount = (d.paperCount || 0) + 1;
  } else {
    tot.sent++;
    const gas = t.gasEtn || 0;
    const gross = t.outcome === "won" ? t.profitEtn || 0 : 0;
    if (t.outcome === "won") tot.won++;
    else if (t.outcome === "stale") tot.stale++;
    else tot.failed++;
    tot.grossEtn += gross;
    tot.gasEtn += gas;
    tot.netEtn += gross - gas;
    d.gasEtn += gas;
    d.netEtn += gross - gas;
    if (t.outcome === "won") d.won++;
    else {
      d.lost++;
      d.lossGasEtn = (d.lossGasEtn || 0) + gas; // gas burned on lost races: what the daily cap limits
    }
  }
  book.trades.unshift(t);
  book.trades.length = Math.min(book.trades.length, 100);
  return book;
}
