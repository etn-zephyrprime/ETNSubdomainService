// Bot-level flows of the ETN accumulator bot (utils/etnAccumulatorBot.js), in PAPER mode: an in-memory
// store, a fake chain (pool prices, QuoterV2 quotes, wallet balance) and stubbed exchanges (VENUES). Paper
// fills settle at the quote, so no transaction is ever built or sent; the exchange "orders" are stubs.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { createEtnAccumulatorBot, readConfig, POOLS } from "../utils/etnAccumulatorBot.js";
import { VENUES } from "../services/cexVenues.js";
import { freshCatchupBook, applyCatchupSell } from "../services/etnCatchupStrategy.js";
import { freshLiveHedgeBook } from "../services/etnHedgeStrategy.js";
import { freshGapBook } from "../services/etnGapStrategy.js";

const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77".toLowerCase();
const iface = new ethers.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function balanceOf(address) view returns (uint256)",
]);

const K_MID = 0.00083; // KuCoin
let prices; // USD per ETN in each ElectroSwap pool
let walletEtn;
const scaled = (p) => BigInt(Math.round(p * 1e18));
const poolOf = (addr) => Object.entries(POOLS).find(([, p]) => p.pool.toLowerCase() === addr.toLowerCase() || p.token.toLowerCase() === addr.toLowerCase())?.[0];

// No price impact: selling x ETN pays x × price; spending $y buys y / price.
const provider = {
  async call(tx) {
    const f = iface.parseTransaction({ data: tx.data });
    switch (f.name) {
      case "slot0": {
        const sqrt = BigInt(Math.round(Math.sqrt(prices[poolOf(tx.to)] / 1e12) * 2 ** 96));
        return iface.encodeFunctionResult("slot0", [sqrt, 0, 0, 1, 1, 0, true]);
      }
      case "quoteExactInputSingle": {
        const q = f.args[0];
        const sellEtn = q.tokenIn.toLowerCase() === WETN;
        const p = scaled(prices[poolOf(sellEtn ? q.tokenOut : q.tokenIn)]);
        const out = sellEtn ? (q.amountIn * p) / 10n ** 30n : (q.amountIn * 10n ** 30n) / p;
        return iface.encodeFunctionResult(f.name, [out, 0, 0, 0]);
      }
      case "quoteExactOutputSingle": {
        const q = f.args[0];
        const p = scaled(prices[poolOf(q.tokenOut)]);
        return iface.encodeFunctionResult(f.name, [(q.amount * 10n ** 30n) / p, 0, 0, 0]);
      }
      case "balanceOf":
        return iface.encodeFunctionResult(f.name, [0n]);
      default:
        throw new Error(`unexpected call ${f.name}`);
    }
  },
  async getBalance() {
    return ethers.parseEther(String(walletEtn));
  },
};
const wallet = { address: "0x000000000000000000000000000000000000bEEF" };

// KuCoin's public book, as the bot's own fetch() reads it (the catch-up's KuCoin price).
const realFetch = globalThis.fetch;
function fakeFetch(url) {
  const bid = (K_MID * 0.999).toFixed(8), ask = (K_MID * 1.001).toFixed(8);
  const body = String(url).includes("level1") ? { data: { bestBid: bid, bestAsk: ask } } : { data: { bids: [[bid, "10000000"]], asks: [[ask, "10000000"]] } };
  return Promise.resolve({ ok: true, json: async () => body });
}

// Stubbed exchanges. `kucoin.fill` decides what an IOC fills.
const saved = {};
let ioc;
let balancesDelayMs;
function stubVenues() {
  for (const v of ["kucoin", "htx"]) saved[v] = { ...VENUES[v] };
  ioc = [];
  balancesDelayMs = 0;
  const book = () => ({ bids: [[K_MID * 0.999, 10000000]], asks: [[K_MID * 1.001, 10000000]], ts: Date.now() });
  Object.assign(VENUES.kucoin, {
    feePct: 0.1,
    configuredFeePct: 0.1,
    configured: () => true,
    readFeePct: async () => 0.1,
    book: async () => book(),
    balances: async () => {
      if (balancesDelayMs) await new Promise((r) => setTimeout(r, balancesDelayMs));
      return { ETN: 100000, USDT: 200 };
    },
    rules: async () => ({ sizeStep: 1, minSize: 100, priceStep: 1e-8, minFunds: 0.1 }),
    status: async () => ({ trading: true, etn: { deposit: true, withdraw: true }, usdt: { deposit: true, withdraw: true } }),
    byClientOid: async () => null,
    ioc: async (o) => {
      ioc.push(o);
      return VENUES.kucoin.fill(o);
    },
    fill: (o) => ({ dealSize: o.size, dealFunds: o.size * o.price, fee: 0, feeCurrency: "USDT", done: true }),
  });
  Object.assign(VENUES.htx, { configured: () => false, book: async () => { throw new Error("off"); } });
}

function cfgFor(over = {}) {
  return {
    ...readConfig(),
    mode: "paper",
    budgetEtn: 500000,
    gasReserveEtn: 100,
    cuEnabled: true,
    cuSellEnabled: true,
    cuMaxSellEtn: 150000,
    cuMaxTradesPerDay: 48,
    gapEnabled: false,
    triEnabled: false,
    hedgePaper: false,
    hedgeLive: true,
    hedgeRebalance: false,
    arbPaper: false,
    arbLive: false,
    cexSweep: false,
    cexRefill: false,
    opportunityNotify: false,
    profitFloorEtn: 0,
    fastSellLagPct: 5,
    fastHedgeTimeoutMs: 1000,
    hedgeStuckAlertMs: 10 * 60000,
    cuBigGapReserveEtn: 0,
    cuBigGapPct: 5,
    maxTotalEtnOut: 0,
    ...over,
  };
}

function freshBooks(over = {}) {
  const now = new Date().toISOString();
  return { budgetEtn: 500000, realizedGainEtn: 0, lots: [], ema: K_MID, emaAt: now, samples: 1000, nextLotId: 1, pending: null, tradesByDay: {}, startedAt: now, cu: { ...freshCatchupBook(100), funded: 100 }, hedgeLive: freshLiveHedgeBook(), ...over };
}

function harness(state, cfgOver) {
  const store = { state, saves: 0, get: async () => structuredClone(store.state), set: async (_m, s) => { store.state = structuredClone(s); store.saves++; } };
  const sent = [];
  const bot = createEtnAccumulatorBot({ provider, wallet, cfg: cfgFor(cfgOver), store, owner: "test", alert: { wallets: () => [], chatIdFor: async () => null, send: async (id, t) => sent.push(t) } });
  return { bot, store };
}

let logs;
const realLog = console.log;
beforeEach(() => {
  prices = { USDT: K_MID * 1.06, USDC: K_MID * 1.02 }; // the USDT pool 6% above KuCoin
  walletEtn = 500000;
  globalThis.fetch = fakeFetch;
  stubVenues();
  logs = [];
  console.log = (...a) => logs.push(a.join(" "));
});
afterEach(() => {
  console.log = realLog;
  globalThis.fetch = realFetch;
  for (const v of ["kucoin", "htx"]) Object.assign(VENUES[v], saved[v]);
});

const sellFirstLots = (s) => s.cu.lots.filter((l) => l.kind === "sellFirst");

test("fast path: wallet 60,000 ETN, cap 150,000 — a 6% and an 11.7% gap sell a reduced size", async () => {
  for (const lag of [6, 11.7]) {
    prices = { USDT: K_MID * (1 + lag / 100), USDC: K_MID };
    walletEtn = 60000;
    const { bot, store } = harness(freshBooks(), { hedgeLive: false });
    assert.equal(await bot.fastSell(prices, K_MID), true);
    const lots = sellFirstLots(store.state);
    assert.equal(lots.length, 1);
    assert.ok(Math.abs(lots[0].etn - 59900) < 1e-6, `${lag}%: sold ${lots[0].etn}`);
  }
});

test("fast path: a ready, profitable hedge is sent instead of the plain sale — not both", async () => {
  const { bot, store } = harness(freshBooks());
  assert.equal(await bot.fastSell(prices, K_MID), true);
  const s = store.state;
  assert.equal(s.hedgeLive.trades, 1);
  assert.equal(s.hedgeLeg, null);
  assert.equal(sellFirstLots(s).length, 0);
  // sized to the hedge ETN limit (60,000 by default), not just the exchange's $200 USDT
  assert.ok(s.hedgeLive.recent[0].esEtn <= 60000 && s.hedgeLive.recent[0].esEtn > 59000, String(s.hedgeLive.recent[0].esEtn));
  assert.equal(ioc.length, 1);
  assert.equal(ioc[0].side, "buy");
});

test("fast path: a hedge not ready within the time limit means the plain sale, and the late hedge is dropped", async () => {
  balancesDelayMs = 300;
  const { bot, store } = harness(freshBooks(), { fastHedgeTimeoutMs: 50 });
  assert.equal(await bot.fastSell(prices, K_MID), true);
  await new Promise((r) => setTimeout(r, 400));
  const s = store.state;
  assert.equal(sellFirstLots(s).length, 1);
  assert.equal(s.hedgeLive.trades, 0);
  assert.equal(s.hedgeLeg ?? null, null);
  assert.equal(ioc.length, 0);
  assert.ok(logs.some((l) => /hedge not ready within 50 ms — selling unhedged/.test(l)));
});

test("fast path: an open hedge leg no longer stops it (and rules out a second hedge)", async () => {
  const leg = { dir: "sellOnEs", stable: "USDC", esEtn: 50000, esUsd: 43, lagPct: 3, venue: "kucoin", at: new Date().toISOString(), clientOid: "etnbot-t" };
  const { bot, store } = harness(freshBooks({ hedgeLeg: leg }));
  assert.equal(await bot.fastSell(prices, K_MID), true);
  assert.equal(sellFirstLots(store.state).length, 1);
  assert.deepEqual(store.state.hedgeLeg, leg);
  assert.equal(ioc.length, 0);
});

test("a stuck hedge leg: retried at break-even, other strategies carry on, its funds untouched, one alert", async () => {
  // KuCoin's asks are above the leg's break-even: nothing fills.
  VENUES.kucoin.fill = () => ({ dealSize: 0, dealFunds: 0, fee: 0, feeCurrency: "USDT", done: true });
  const at = new Date(Date.now() - 20 * 60000).toISOString();
  const leg = { dir: "sellOnEs", stable: "USDC", esEtn: 50000, esUsd: 40, lagPct: 4, venue: "kucoin", at, clientOid: "etnbot-stuck" };
  const { bot, store } = harness(freshBooks({ hedgeLeg: leg }), { hedgeLive: true });
  await bot.tick();
  const s = store.state;
  // the leg: still open, retried once, never below break-even
  assert.ok(s.hedgeLeg);
  assert.equal(s.hedgeLeg.cex.attempts, 1);
  assert.equal(ioc.length, 1);
  assert.ok(ioc[0].price <= 40 / (1.001 * 50000) + 1e-12);
  assert.ok(s.hedgeLeg.stuckAlertAt);
  assert.equal(logs.filter((l) => /Hedge leg open 20 min/.test(l)).length, 1);
  // the rest of the check ran: the 6% premium was sold into (catch-up sell), no second hedge
  assert.equal(sellFirstLots(s).length, 1);
  assert.equal(s.hedgeLive.trades, 0);
  // its ElectroSwap dollars were never put in the shared pool for other trades to spend
  assert.equal(s.hedgeLive.stables.USDC, 0);
  // the next check doesn't alert again
  logs = [];
  await bot.tick();
  assert.equal(logs.filter((l) => /Hedge leg open/.test(l)).length, 0);
});

test("total ETN-out limit: an open hedge leg counts, so a new sale shrinks to the room left", async () => {
  const leg = { dir: "sellOnEs", stable: "USDC", esEtn: 50000, esUsd: 40, lagPct: 4, venue: "kucoin", at: new Date().toISOString(), clientOid: "etnbot-t" };
  VENUES.kucoin.fill = () => ({ dealSize: 0, dealFunds: 0, fee: 0, feeCurrency: "USDT", done: true });
  const { bot, store } = harness(freshBooks({ hedgeLeg: leg }), { maxTotalEtnOut: 60000 });
  await bot.tick();
  const lots = sellFirstLots(store.state);
  assert.equal(lots.length, 1);
  assert.ok(Math.abs(lots[0].etn - 10000) < 1e-6, String(lots[0].etn));
});

test("total ETN-out limit: blocks new sales, still allows buy-backs and open legs to finish", async () => {
  // Over the limit already: one sell-first lot of 80,000 ETN sold at a price ETN has since fallen below.
  prices = { USDT: K_MID * 0.97, USDC: K_MID * 0.97 };
  const books = freshBooks();
  applyCatchupSell(books.cu, { stable: "USDT", etnSold: 80000, usdReceived: 80000 * K_MID, at: "2027-01-01T00:00:00Z" });
  const { bot, store } = harness(books, { maxTotalEtnOut: 50000, hedgeLive: false });
  await bot.tick();
  let s = store.state;
  assert.equal(sellFirstLots(s).length, 0); // bought back, though over the limit
  assert.equal(s.cu.closed, 1);

  // A gap trade's first leg: its buy leg finishes though the limit is full.
  const gap = { ...freshGapBook(), seeded: { USDT: true, USDC: true }, stables: { USDT: 50, USDC: 50 } };
  const legBooks = freshBooks({ gap, gapLeg: { dear: "USDT", cheap: "USDC", etnSold: 60000, stableReceived: 49, at: new Date().toISOString() } });
  legBooks.gap.stables.USDT += 49;
  const h2 = harness(legBooks, { maxTotalEtnOut: 10000, hedgeLive: false });
  await h2.bot.tick();
  s = h2.store.state;
  assert.equal(s.gapLeg, null);
  assert.equal(s.gap.trades, 1);

  // And a new sale is refused outright at a 6% premium.
  prices = { USDT: K_MID * 1.06, USDC: K_MID };
  const books3 = freshBooks();
  applyCatchupSell(books3.cu, { stable: "USDT", etnSold: 50000, usdReceived: 40, at: "2027-01-01T00:00:00Z" });
  books3.cu.lastSellAt = null;
  const h3 = harness(books3, { maxTotalEtnOut: 50000, hedgeLive: false });
  assert.equal(await h3.bot.fastSell(prices, K_MID), false);
  await h3.bot.tick();
  assert.equal(sellFirstLots(h3.store.state).length, 1);
});

test("with the new settings unset the fast path sells the same clip as before", async () => {
  prices = { USDT: K_MID * 1.06, USDC: K_MID };
  const { bot, store } = harness(freshBooks(), { hedgeLive: false });
  assert.equal(await bot.fastSell(prices, K_MID), true);
  // the 5% tier: $90 at the pool's mid, inside the 150k cap and the wallet
  assert.ok(Math.abs(sellFirstLots(store.state)[0].etn - 90 / (K_MID * 1.06)) < 1e-6);
});
