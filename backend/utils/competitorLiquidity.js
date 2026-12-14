import { summarizeBook, BAND_PCT } from "./cexLiquidity.js";
import { parseMexcBook } from "./mexcPublicBook.js";
import { parseGateBook } from "./gatePublicBook.js";
import { parseBiconomyBook } from "./biconomyPublicBook.js";
import { setCompetitorLiquidityCache } from "../state/competitorLiquidityState.js";

// Competitor chains shown beside ETN on the CEX Balances tab. Each is read on the same five exchanges
// ETN is, and rated on the same ±BAND_PCT for-sale depth as a share of its total supply.
export const COMPETITORS = [
  { symbol: "BERA", name: "Berachain", coingeckoId: "berachain-bera" },
  { symbol: "SOMI", name: "Somnia", coingeckoId: "somnia" },
  { symbol: "S", name: "Sonic", coingeckoId: "sonic-3" },
];

const CACHE_INTERVAL_MS = 5 * 60 * 1000;
// CoinGecko's free tier is rate-limited, and total supply and market cap barely move, so they're refreshed daily.
const SUPPLY_TTL_MS = 24 * 60 * 60 * 1000;

let isRunning = false;
const supplyCache = new Map(); // coingeckoId -> { at, totalSupply, marketCapUsd }

const num = (rows) => rows.map(([p, s]) => [Number(p), Number(s)]);

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.json();
}

// Public top-20 books for a token on the same five exchanges ETN is read on. A venue that doesn't list
// the token (or has an empty book) throws and is simply left out of that token's figures.
const VENUE_BOOKS = [
  {
    id: "kucoin",
    name: "KuCoin",
    getBook: async (base) => {
      const j = await fetchJson(`https://api.kucoin.com/api/v1/market/orderbook/level2_20?symbol=${base}-USDT`);
      if (j.code !== "200000" || !j.data?.bids?.length) throw new Error("KuCoin book unavailable");
      return { bids: num(j.data.bids), asks: num(j.data.asks), ts: Number(j.data.time) };
    },
  },
  {
    id: "htx",
    name: "HTX",
    getBook: async (base) => {
      const j = await fetchJson(`https://api.huobi.pro/market/depth?symbol=${base.toLowerCase()}usdt&type=step0&depth=20`);
      if (j.status !== "ok" || !j.tick?.bids?.length) throw new Error("HTX book unavailable");
      return { bids: num(j.tick.bids), asks: num(j.tick.asks), ts: j.tick.ts };
    },
  },
  {
    id: "mexc",
    name: "MEXC",
    getBook: async (base) => parseMexcBook(await fetchJson(`https://api.mexc.com/api/v3/depth?symbol=${base}USDT&limit=20`)),
  },
  {
    id: "gate",
    name: "Gate.io",
    getBook: async (base) => parseGateBook(await fetchJson(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${base}_USDT&limit=20`)),
  },
  {
    id: "biconomy",
    name: "Biconomy",
    getBook: async (base) => parseBiconomyBook(await fetchJson(`https://api.biconomy.com/api/v3/depth?symbol=${base}_USDT&limit=20`)),
  },
  {
    id: "binance",
    name: "Binance",
    getBook: async (base) => {
      const j = await fetchJson(`https://api.binance.com/api/v3/depth?symbol=${base}USDT&limit=20`);
      if (!j.bids?.length) throw new Error("Binance book unavailable");
      return { bids: num(j.bids), asks: num(j.asks), ts: Date.now() };
    },
  },
  {
    id: "okx",
    name: "OKX",
    getBook: async (base) => {
      const j = await fetchJson(`https://www.okx.com/api/v5/market/books?instId=${base}-USDT&sz=20`);
      const d = j.data?.[0];
      if (j.code !== "0" || !d?.bids?.length) throw new Error("OKX book unavailable");
      return { bids: num(d.bids), asks: num(d.asks), ts: Number(d.ts) || Date.now() };
    },
  },
  {
    id: "bybit",
    name: "Bybit",
    getBook: async (base) => {
      const j = await fetchJson(`https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${base}USDT&limit=50`);
      if (j.retCode !== 0 || !j.result?.b?.length) throw new Error("Bybit book unavailable");
      return { bids: num(j.result.b), asks: num(j.result.a), ts: Number(j.result.ts) || Date.now() };
    },
  },
];

// The five exchanges ETN is read on. Competitors are also rated on these alone, so the rating compares like with like.
const FIVE_EXCHANGE_IDS = ["kucoin", "htx", "mexc", "gate", "biconomy"];

/**
 * One token's row. `venues` are the per-exchange results ({ id, name, askEtn, askUsdt, midPrice }) that
 * came back this cycle. `five` covers only the five exchanges ETN is read on (the like-for-like figures
 * the rating uses); `all` covers every exchange in VENUE_BOOKS that listed the token this cycle.
 */
export function buildCompetitorRow({ symbol, name, totalSupply, marketCapUsd }, venues) {
  const summarize = (list) => {
    const forSaleEtn = list.reduce((sum, v) => sum + v.askEtn, 0);
    const forSaleUsdt = list.reduce((sum, v) => sum + v.askUsdt, 0);
    return {
      venueCount: list.length,
      forSaleEtn: list.length ? forSaleEtn : null,
      forSaleUsdt: list.length ? forSaleUsdt : null,
      forSalePct: list.length && totalSupply > 0 ? (forSaleEtn / totalSupply) * 100 : null,
    };
  };
  return {
    symbol,
    name,
    totalSupply,
    marketCapUsd,
    venues,
    five: summarize(venues.filter((v) => FIVE_EXCHANGE_IDS.includes(v.id))),
    all: summarize(venues),
  };
}

async function supplyOf(coingeckoId) {
  const hit = supplyCache.get(coingeckoId);
  if (hit && Date.now() - hit.at < SUPPLY_TTL_MS) return hit;
  try {
    const j = await fetchJson(
      `https://api.coingecko.com/api/v3/coins/${coingeckoId}?localization=false&tickers=false&community_data=false&developer_data=false&sparkline=false`
    );
    const totalSupply = Number(j.market_data?.total_supply);
    const marketCapUsd = Number(j.market_data?.market_cap?.usd);
    if (!(totalSupply > 0)) throw new Error(`${coingeckoId} has no total supply`);
    const entry = { at: Date.now(), totalSupply, marketCapUsd: Number.isFinite(marketCapUsd) ? marketCapUsd : null };
    supplyCache.set(coingeckoId, entry);
    return entry;
  } catch (err) {
    if (hit) return hit; // keep the last good figures rather than dropping the token
    throw err;
  }
}

export async function refreshAndPublish() {
  if (isRunning) return;
  isRunning = true;
  try {
    const rows = [];
    for (const c of COMPETITORS) {
      try {
        const supply = await supplyOf(c.coingeckoId);
        const results = await Promise.all(
          VENUE_BOOKS.map(async (v) => {
            try {
              const summary = summarizeBook(await v.getBook(c.symbol), BAND_PCT);
              return summary ? { id: v.id, name: v.name, askEtn: summary.askEtn, askUsdt: summary.askUsdt, midPrice: summary.midPrice } : null;
            } catch {
              return null; // not listed on this exchange, or unavailable this cycle
            }
          })
        );
        rows.push(buildCompetitorRow({ symbol: c.symbol, name: c.name, ...supply }, results.filter(Boolean)));
      } catch (err) {
        console.warn(`⚠️  Competitor liquidity: ${c.symbol} skipped this cycle — ${err.message}`);
      }
    }
    if (rows.length === 0) {
      console.warn("⚠️  Competitor liquidity: nothing to publish this cycle — keeping previous published data");
      return;
    }
    await setCompetitorLiquidityCache({ bandPct: BAND_PCT, competitors: rows });
  } catch (err) {
    console.error("⚠️  Competitor liquidity refresh failed:", err.message);
  } finally {
    isRunning = false;
  }
}

/** Starts the background competitor depth publisher. No-op if R2 isn't configured. */
export function startCompetitorLiquidity() {
  if (!process.env.R2_ENDPOINT || !process.env.R2_BUCKET_NAME || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    console.log("ℹ️  R2 not configured — competitor liquidity disabled");
    return;
  }

  console.log(`💧 Competitor liquidity started (refreshing every ${CACHE_INTERVAL_MS / 1000}s, ±${BAND_PCT}% band)`);
  refreshAndPublish();
  setInterval(refreshAndPublish, CACHE_INTERVAL_MS);
}
