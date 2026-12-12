import { allBooks, VENUES } from "../services/cexVenues.js";
import { setCexLiquidityCache } from "../state/cexLiquidityState.js";

// Publishes how much ETN is actually for sale on each CEX order book near the market price — the
// "sellable" side of the CEX Balances tab's liquidity card. Balances on an exchange mostly sit as
// customer deposits, so the card compares this against the CEX balances to separate what can be
// bought from what's just stored there.
const CACHE_INTERVAL_MS = process.env.CEX_LIQUIDITY_INTERVAL_MS
  ? parseInt(process.env.CEX_LIQUIDITY_INTERVAL_MS, 10)
  : 5 * 60 * 1000;
// How far either side of each venue's mid price counts as "near market".
export const BAND_PCT = process.env.CEX_LIQUIDITY_BAND_PCT ? Number(process.env.CEX_LIQUIDITY_BAND_PCT) : 5;

let isRunning = false;

/**
 * Sums the ETN resting within ±bandPct of a venue's mid price. `book` is { bids, asks } of
 * [price, size] numbers, best first (see kucoinClient/htxClient getBook). The public book only returns
 * the top 20 levels per side, so depth past those isn't visible here.
 */
export function summarizeBook(book, bandPct = BAND_PCT) {
  const bestBid = book?.bids?.[0]?.[0];
  const bestAsk = book?.asks?.[0]?.[0];
  if (!(bestBid > 0) || !(bestAsk > 0)) return null;

  const mid = (bestBid + bestAsk) / 2;
  const lo = mid * (1 - bandPct / 100);
  const hi = mid * (1 + bandPct / 100);
  const sumWithin = (levels, inBand) =>
    levels.reduce(
      (acc, [price, size]) => (inBand(price) ? { etn: acc.etn + size, usdt: acc.usdt + price * size } : acc),
      { etn: 0, usdt: 0 }
    );

  const asks = sumWithin(book.asks, (p) => p <= hi);
  const bids = sumWithin(book.bids, (p) => p >= lo);
  return {
    midPrice: mid,
    bestBid,
    bestAsk,
    askEtn: asks.etn,
    askUsdt: asks.usdt,
    bidEtn: bids.etn,
    bidUsdt: bids.usdt,
    bookTs: book.ts ?? null,
  };
}

export async function refreshAndPublish() {
  if (isRunning) return;
  isRunning = true;
  try {
    const books = await allBooks();
    const venues = [];
    for (const [key, book] of Object.entries(books)) {
      const summary = summarizeBook(book);
      if (summary) venues.push({ id: key, name: VENUES[key]?.name || key, ...summary });
    }
    if (venues.length === 0) {
      console.warn("⚠️  CEX liquidity: no order book available this cycle — keeping previous published data");
      return;
    }
    await setCexLiquidityCache({ venues, bandPct: BAND_PCT });
  } catch (err) {
    console.error("⚠️  CEX liquidity refresh failed:", err.message);
  } finally {
    isRunning = false;
  }
}

/** Starts the background order book publisher. No-op if R2 isn't configured. */
export function startCexLiquidity() {
  if (!process.env.R2_ENDPOINT || !process.env.R2_BUCKET_NAME || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    console.log("ℹ️  R2 not configured — CEX liquidity disabled");
    return;
  }

  console.log(`💧 CEX liquidity started (refreshing every ${CACHE_INTERVAL_MS / 1000}s, ±${BAND_PCT}% band)`);
  refreshAndPublish();
  setInterval(refreshAndPublish, CACHE_INTERVAL_MS);
}
