// Public, read-only ETN order book from Gate.io. Gate lists ETN as "ETNM" (name: Electroneum, chain ETN),
// so the pair is ETNM_USDT. Kept out of services/cexVenues.js for the same reason as mexcPublicBook.js:
// it only feeds the liquidity card's depth figures, never the trading bots.
export const GATE_PAIR = "ETNM_USDT";

export function parseGateBook(json) {
  if (!Array.isArray(json?.bids) || !Array.isArray(json?.asks) || json.bids.length === 0) {
    throw new Error("Gate.io book unavailable");
  }
  const num = (rows) => rows.map(([p, s]) => [Number(p), Number(s)]);
  return { bids: num(json.bids), asks: num(json.asks), ts: Number(json.update) || Date.now() };
}

/** ETNM_USDT's top-20 order book on Gate.io: { bids, asks, ts } with [price, size] numbers, best first. */
export async function getBook() {
  const res = await fetch(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${GATE_PAIR}&limit=20`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Gate.io order book returned ${res.status}`);
  return parseGateBook(await res.json());
}
