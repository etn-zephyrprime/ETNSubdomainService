// backend/services/etnBotBackfill.js
//
// Pure helpers for the one-off ETN bot balance backfill (scripts/backfillEtnBotHistory.js). Each account's
// balance is rebuilt by replaying its signed changes backward from today's known balance, so no starting
// balance from before the window is needed.
export const HOUR_MS = 60 * 60 * 1000;

/** Each whole hour from the first hour at/after startMs up to endMs, inclusive. */
export function hourlyTimes(startMs, endMs) {
  const out = [];
  for (let t = Math.ceil(startMs / HOUR_MS) * HOUR_MS; t <= endMs; t += HOUR_MS) out.push(t);
  return out;
}

/** The balance at each time, given today's balance and the signed changes ({ t, d }) up to now.
 * balance(time) = anchor minus every change after `time`. Times may be in any order; output matches input. */
export function balancesBackward(anchor, changes, times) {
  const desc = [...changes].sort((a, b) => b.t - a.t);
  const order = times.map((t, i) => [t, i]).sort((a, b) => b[0] - a[0]);
  const out = new Array(times.length);
  let acc = 0;
  let p = 0;
  for (const [t, i] of order) {
    while (p < desc.length && desc[p].t > t) acc += desc[p++].d;
    out[i] = anchor - acc;
  }
  return out;
}

/** The last candle close at or before each time. candles: [{ t, close }] in any order. */
export function pricesAt(candles, times) {
  const asc = [...candles].sort((a, b) => a.t - b.t);
  const out = [];
  let p = -1;
  for (const t of times) {
    while (p + 1 < asc.length && asc[p + 1].t <= t) p++;
    out.push(p >= 0 ? asc[p].close : null);
  }
  return out;
}

/** Snapshot rows in the same shape as the live recorder (services/etnBotHistory.js), one per time. Rows with
 * no price are dropped rather than filled, so a missing candle never shows as a false dip. */
export function buildRows({ times, etn, usdt, usdc, prices }) {
  const rows = [];
  times.forEach((t, i) => {
    if (!(prices[i] > 0)) return;
    rows.push({
      at: new Date(t).toISOString(),
      etn: etn[i],
      usdt: usdt[i],
      usdc: usdc[i],
      totalEtn: etn[i] + (usdt[i] + usdc[i]) / prices[i],
    });
  });
  return rows;
}

/** Existing live rows plus backfilled ones: one row per hour, the live row winning where both exist. */
export function mergeRows(backfilled, live) {
  const byAt = new Map();
  for (const r of backfilled) byAt.set(r.at, r);
  for (const r of live) byAt.set(r.at, r);
  return [...byAt.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
}
