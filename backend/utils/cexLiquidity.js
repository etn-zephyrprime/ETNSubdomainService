import { allBooks, VENUES } from "../services/cexVenues.js";
import { getBook as getMexcBook } from "./mexcPublicBook.js";
import { getBook as getGateBook } from "./gatePublicBook.js";
import { getBook as getBiconomyBook } from "./biconomyPublicBook.js";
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
// The tighter band the card treats as "sellable now" — the common exchange depth benchmark.
export const SELLABLE_BAND_PCT = 2;

let isRunning = false;

// Venues read for the depth card only — they have no trading client in services/cexVenues.js.
const PUBLIC_BOOK_VENUES = [
  { id: "mexc", name: "MEXC", getBook: getMexcBook },
  { id: "gate", name: "Gate.io", getBook: getGateBook },
  { id: "biconomy", name: "Biconomy", getBook: getBiconomyBook },
];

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
    const books = {};
    for (const [key, book] of Object.entries(await allBooks())) {
      books[key] = { id: key, name: VENUES[key]?.name || key, book };
    }
    await Promise.all(
      PUBLIC_BOOK_VENUES.map(async ({ id, name, getBook }) => {
        try {
          books[id] = { id, name, book: await getBook() };
        } catch {
          // this venue's book is unavailable this cycle — left out
        }
      })
    );

    const venues = [];
    for (const { id, name, book } of Object.values(books)) {
      const summary = summarizeBook(book, BAND_PCT);
      if (!summary) continue;
      const sellable = summarizeBook(book, SELLABLE_BAND_PCT);
      venues.push({ id, name, ...summary, sellableEtn: sellable.askEtn, sellableUsdt: sellable.askUsdt });
    }
    if (venues.length === 0) {
      console.warn("⚠️  CEX liquidity: no order book available this cycle — keeping previous published data");
      return;
    }
    await setCexLiquidityCache({ venues, bandPct: BAND_PCT, sellableBandPct: SELLABLE_BAND_PCT });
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
