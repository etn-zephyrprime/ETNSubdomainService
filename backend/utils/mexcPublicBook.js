// Public, read-only ETN order book from MEXC (ETNUSDT). Kept out of services/cexVenues.js on purpose:
// VENUES drives the live hedge and CEX arb bots, and this venue has no trading client, fee or balance
// wired up. Used only for the liquidity card's depth figures.
export const MEXC_SYMBOL = "ETNUSDT";

export function parseMexcBook(json) {
  if (!Array.isArray(json?.bids) || !Array.isArray(json?.asks) || json.bids.length === 0) {
    throw new Error("MEXC book unavailable");
  }
  const num = (rows) => rows.map(([p, s]) => [Number(p), Number(s)]);
  return { bids: num(json.bids), asks: num(json.asks), ts: Date.now() };
}

/** ETNUSDT's top-20 order book on MEXC: { bids, asks, ts } with [price, size] numbers, best first. */
export async function getBook() {
  const res = await fetch(`https://api.mexc.com/api/v3/depth?symbol=${MEXC_SYMBOL}&limit=20`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`MEXC depth returned ${res.status}`);
  return parseMexcBook(await res.json());
}
