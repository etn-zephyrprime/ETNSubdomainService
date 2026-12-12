// Public, read-only ETN order book from Biconomy (ETN_USDT). Kept out of services/cexVenues.js for the
// same reason as mexcPublicBook.js and gatePublicBook.js: it only feeds the liquidity card's depth figures.
export const BICONOMY_SYMBOL = "ETN_USDT";

export function parseBiconomyBook(json) {
  const data = json?.data;
  if (json?.code !== 0 || !Array.isArray(data?.bids) || !Array.isArray(data?.asks) || data.bids.length === 0) {
    throw new Error("Biconomy book unavailable");
  }
  const num = (rows) => rows.map(([p, s]) => [Number(p), Number(s)]);
  return { bids: num(data.bids), asks: num(data.asks), ts: Date.now() };
}

/** ETN_USDT's top-20 order book on Biconomy: { bids, asks, ts } with [price, size] numbers, best first. */
export async function getBook() {
  const res = await fetch(`https://api.biconomy.com/api/v3/depth?symbol=${BICONOMY_SYMBOL}&limit=20`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Biconomy depth returned ${res.status}`);
  return parseBiconomyBook(await res.json());
}
