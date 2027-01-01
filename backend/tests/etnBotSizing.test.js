// Sizing and priority rules for the ETN accumulator bot's sells (services/etnCatchupStrategy.js planCatchupSell,
// services/etnAccumulatorStrategy.js totalEtnOut, services/etnHedgeStrategy.js hedge sizing + stuck legs,
// services/etnFastTrigger.js chooseFastAction). Pure — the bot-level flows are in etnBotFlow.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CATCHUP_DEFAULTS, SELL_SIZING_DEFAULTS, freshCatchupBook, applyCatchupSell, planCatchupSell, decideCatchupSell, unusedBigGapReserveEtn, decideCatchupBuyBack } from "../services/etnCatchupStrategy.js";
import { totalEtnOut, totalEtnOutRoom, NEW_ETN_SALE_KINDS } from "../services/etnAccumulatorStrategy.js";
import { hedgeSellMaxUsd, affordableHedgeUsd, stuckLegAlertDue, reserveForHedgeLeg } from "../services/etnHedgeStrategy.js";
import { chooseFastAction } from "../services/etnFastTrigger.js";

const price = 0.00083;
const mids = { USDT: price, USDC: price };
// The live sell settings: tiers $45 / $90 / $180 at 3 / 5 / 8%, waits 5 / 1 min.
const sized = (over = {}) => ({ ...CATCHUP_DEFAULTS, lagPct: 3, clipUsd: 45, reentryMinutes: 15, minSellEtn: SELL_SIZING_DEFAULTS.minSellEtn, sellTiers: SELL_SIZING_DEFAULTS.sellTiers, sellReentry: SELL_SIZING_DEFAULTS.sellReentry, ...over });
const bookWithOut = (etnOut) => {
  const b = freshCatchupBook(100);
  if (etnOut > 0) applyCatchupSell(b, { stable: "USDT", etnSold: etnOut, usdReceived: etnOut * price, at: "2026-12-30T00:00:00Z" });
  b.lastSellAt = null;
  return b;
};
const t0 = Date.parse("2027-01-01T12:00:00Z");

test("sell what's available: wallet 60,000 ETN, cap 150,000 — 6% and 11.7% gaps sell a reduced size, not nothing", () => {
  const b = bookWithOut(0);
  const walletEtn = 60000 - 100; // after the gas reserve
  for (const lag of [6, 11.7]) {
    const { sell } = planCatchupSell(b, { USDT: 1, USDC: lag }, mids, sized({ maxSellEtn: 150000 }), t0, { walletEtn, inventory: 250000 });
    assert.ok(sell, `${lag}% should sell`);
    assert.equal(sell.stable, "USDC");
    assert.equal(sell.etn, walletEtn);
    assert.ok(sell.wantEtn > walletEtn); // $90 / $180 clips are ~108k / ~217k ETN
    assert.match(sell.limitedBy, /wallet/);
  }
  // the old rule (can the bot spend the whole clip?) said no to both
  assert.equal(decideCatchupSell(b, { USDT: 1, USDC: 6 }, mids, sized({ maxSellEtn: 150000 }), t0, (etn) => etn <= walletEtn), null);
});

test("sell what's available: shrinks to the inventory too, and skips only below the minimum sale", () => {
  const b = bookWithOut(0);
  const cfg = sized({ maxSellEtn: 150000 });
  assert.equal(planCatchupSell(b, { USDT: 6, USDC: 1 }, mids, cfg, t0, { walletEtn: 500000, inventory: 12000 }).sell.etn, 12000);
  const low = planCatchupSell(b, { USDT: 6, USDC: 1 }, mids, cfg, t0, { walletEtn: 4000, inventory: 500000 });
  assert.equal(low.sell, null);
  assert.match(low.reason, /under the 5000 ETN minimum/);
});

test("big-gap reserve: cap 75,000, reserve 30,000, 45,000 out — a 3.5% gap is refused, a 6% gap sells", () => {
  const b = bookWithOut(45000);
  const cfg = sized({ maxSellEtn: 75000, bigGapReserveEtn: 30000, bigGapPct: 5 });
  const lim = { walletEtn: 500000, inventory: 500000 };
  const small = planCatchupSell(b, { USDT: 3.5, USDC: 1 }, mids, cfg, t0, lim);
  assert.equal(small.sell, null);
  assert.match(small.reason, /big-gap reserve/);
  const big = planCatchupSell(b, { USDT: 6, USDC: 1 }, mids, cfg, t0, lim);
  assert.equal(big.sell.etn, 30000); // the reserve's 30k room (the $90 clip is ~108k)
  assert.equal(big.sell.bigGap, true);
  // the reserve is untouched until a big gap uses it
  assert.equal(unusedBigGapReserveEtn(b, cfg), 30000);
  applyCatchupSell(b, { stable: "USDT", etnSold: 30000, usdReceived: 25, at: "2027-01-01T12:00:00Z" });
  assert.equal(unusedBigGapReserveEtn(b, cfg), 0);
});

test("big-gap reserve: smaller sales leave the reserve's unused part in the wallet; big ones may use it", () => {
  const b = bookWithOut(0);
  const cfg = sized({ maxSellEtn: 75000, bigGapReserveEtn: 30000 });
  const lim = { walletEtn: 40000, inventory: 500000 };
  assert.equal(planCatchupSell(b, { USDT: 3.5, USDC: 1 }, mids, cfg, t0, lim).sell.etn, 10000); // 40k wallet − 30k kept
  assert.equal(planCatchupSell(b, { USDT: 6, USDC: 1 }, mids, cfg, t0, lim).sell.etn, 40000); // the whole wallet
});

test("with the new settings unset, sizing is what it was", () => {
  const cfg = sized({ maxSellEtn: 75000 });
  for (const out of [0, 20000, 60000, 71000]) {
    const b = bookWithOut(out);
    for (const lag of [3.5, 6, 9]) {
      const lags = { USDT: lag, USDC: 1 };
      const old = decideCatchupSell(b, lags, mids, cfg, t0); // no limits, the old call
      const now = planCatchupSell(b, lags, mids, cfg, t0, { walletEtn: 10 ** 9, inventory: 10 ** 9 }).sell;
      assert.deepEqual(now && { stable: now.stable, etn: now.etn }, old && { stable: old.stable, etn: old.etn });
    }
  }
  assert.equal(unusedBigGapReserveEtn(bookWithOut(0), cfg), 0);
  // tiers off: still the whole fixed clip or nothing
  const fixed = { ...CATCHUP_DEFAULTS, clipUsd: 50, maxSellEtn: 40000, sellTiers: null, sellReentry: null };
  assert.equal(planCatchupSell(bookWithOut(0), { USDT: 4, USDC: 1 }, mids, fixed, t0, { walletEtn: 30000 }).sell, null); // 60k clip
});

test("total ETN out: every open sale counted once, across strategies", () => {
  const state = {
    lots: [{ status: "open", etnSold: 10000 }, { status: "closed", etnSold: 99999 }],
    cu: { lots: [{ kind: "sellFirst", etn: 20000 }, { etn: 55555 } /* buy-first: not ETN out */] },
    gapLeg: { etnSold: 5000 },
    hedgeLeg: { dir: "sellOnEs", esEtn: 7000 },
    pending: { kind: "cuSellFirst", amountIn: 3000 },
  };
  const out = totalEtnOut(state);
  assert.equal(out.totalEtn, 45000);
  assert.deepEqual(out.parts, { ladder: 10000, sellFirst: 20000, gapLeg: 5000, hedgeLeg: 7000, horkosLeg: 0, pending: 3000 });
  assert.equal(totalEtnOut({ ...state, horkosLeg: { etnOutstanding: 2500 } }).totalEtn, 47500); // a Horkos fill between its steps
  assert.equal(totalEtnOut({ ...state, hedgeLeg: { dir: "buyOnEs", esEtn: 7000 }, pending: { kind: "cuBuyBack", amountIn: 44 } }).totalEtn, 35000);
  assert.equal(totalEtnOutRoom(state, 50000), 5000);
  assert.equal(totalEtnOutRoom(state, 0), Infinity); // unset = off
  assert.equal(totalEtnOutRoom(state, 40000), 0);
  for (const k of ["cuBuyBack", "buyback", "gapBuy", "cuSell", "hedgeBuyEs", "triangle"]) assert.equal(NEW_ETN_SALE_KINDS.has(k), false, k);
});

test("total limit: blocks a new sale but never a buy-back", () => {
  const b = bookWithOut(0);
  applyCatchupSell(b, { stable: "USDT", etnSold: 20000, usdReceived: 16, at: "2027-01-01T00:00:00Z" });
  b.lastSellAt = null;
  const plan = planCatchupSell(b, { USDT: 6, USDC: 1 }, mids, sized({ maxSellEtn: 150000 }), t0, { walletEtn: 500000, inventory: 500000, totalRoomEtn: 0 });
  assert.equal(plan.sell, null);
  assert.match(plan.reason, /total ETN-out limit/);
  // the same lot's buy-back is decided without any limit
  assert.ok(decideCatchupBuyBack(b, { [b.lots[0].id]: 21000 }, { minGainPct: 1 }));
});

test("hedge sizing: shrinks to the wallet's ETN and the hedge ETN limit as well as exchange USDT", () => {
  const p = 0.00088;
  // exchange USDT alone allows $180 (the max)
  assert.equal(affordableHedgeUsd(hedgeSellMaxUsd({ exchangeUsdt: 500, priceUsd: p }), 180, 20), null); // = a fixed size, so not an "extra"
  assert.ok(Math.abs(hedgeSellMaxUsd({ exchangeUsdt: 500, priceUsd: p }) - (500 / 1.02 - 0.01)) < 1e-9);
  // the wallet has 40k spendable ETN -> ~$35
  const byWallet = hedgeSellMaxUsd({ exchangeUsdt: 500, spendableEtn: 40000, priceUsd: p });
  assert.ok(byWallet / p <= 40000 && byWallet / p > 39900);
  // the hedge limit's room (60k cap, 45k already on the exchange) -> 15k ETN
  const byLimit = hedgeSellMaxUsd({ exchangeUsdt: 500, spendableEtn: 40000, hedgeRoomEtn: 15000, priceUsd: p });
  assert.ok(byLimit / p <= 15000 && byLimit / p > 14900);
  // the minimum size still applies: 10k ETN is ~$8.80, under the $20 minimum
  assert.equal(affordableHedgeUsd(hedgeSellMaxUsd({ exchangeUsdt: 500, spendableEtn: 10000, priceUsd: p }), 180, 20), null);
  assert.equal(hedgeSellMaxUsd({ exchangeUsdt: 500, totalRoomEtn: 0, priceUsd: p }), 0);
});

test("stuck hedge leg: alert once after 10 minutes, then at most hourly", () => {
  const opened = Date.parse("2027-01-01T10:00:00Z");
  const leg = { at: new Date(opened).toISOString() };
  const cfg = { alertAfterMs: 10 * 60000, alertEveryMs: 3600000 };
  assert.equal(stuckLegAlertDue(leg, opened + 9 * 60000, cfg), false);
  assert.equal(stuckLegAlertDue(leg, opened + 10 * 60000, cfg), true);
  leg.stuckAlertAt = new Date(opened + 10 * 60000).toISOString();
  assert.equal(stuckLegAlertDue(leg, opened + 40 * 60000, cfg), false);
  assert.equal(stuckLegAlertDue(leg, opened + 70 * 60000, cfg), true);
});

test("stuck hedge leg: its exchange funds are held back from everything else", () => {
  const sellLeg = { dir: "sellOnEs", venue: "kucoin", esUsd: 44, cex: { venue: "kucoin", side: "buy", budgetUsd: 30 } };
  assert.deepEqual(reserveForHedgeLeg({ ETN: 1000, USDT: 100 }, "kucoin", sellLeg), { ETN: 1000, USDT: 70 });
  assert.deepEqual(reserveForHedgeLeg({ ETN: 1000, USDT: 100 }, "htx", sellLeg), { ETN: 1000, USDT: 100 }); // other venue
  assert.deepEqual(reserveForHedgeLeg({ ETN: 1000, USDT: 100 }, "kucoin", { dir: "sellOnEs", esUsd: 44 }), { ETN: 1000, USDT: 56 }); // before its first try
  const buyLeg = { dir: "buyOnEs", venue: "kucoin", esEtn: 600, cex: { venue: "kucoin", side: "sell", availableEtn: 400 } };
  assert.deepEqual(reserveForHedgeLeg({ ETN: 1000, USDT: 100 }, "kucoin", buyLeg), { ETN: 600, USDT: 100 });
  assert.deepEqual(reserveForHedgeLeg({ ETN: 1000, USDT: 100 }, "kucoin", null), { ETN: 1000, USDT: 100 });
});

test("fast path choice: the hedge when it's ready in time, the plain sale otherwise — one of them", async () => {
  const plan = { venue: "kucoin", etn: 1 };
  assert.deepEqual(await chooseFastAction({ prepare: async () => plan, timeoutMs: 200 }), { action: "hedge", plan });
  const slow = await chooseFastAction({ prepare: () => new Promise((r) => setTimeout(() => r(plan), 150)), timeoutMs: 20 });
  assert.equal(slow.action, "sale");
  assert.match(slow.reason, /not ready within 20 ms/);
  assert.equal((await chooseFastAction({ prepare: async () => null, timeoutMs: 200 })).action, "sale");
  assert.equal((await chooseFastAction({ prepare: async () => { throw new Error("book down"); }, timeoutMs: 200 })).action, "sale");
  assert.equal((await chooseFastAction({ prepare: null })).action, "sale");
  await new Promise((r) => setTimeout(r, 200)); // the late answer changes nothing
});
