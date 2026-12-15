// Pure decision tests for services/etnAccumulatorStrategy.js. Run from backend/: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, updateEma, decide, applySell, applyBuyback, summarize, botEtnInventory, totalAccruedEtn, profitNowEtn, profitFloorBlocks } from "../services/etnAccumulatorStrategy.js";

const cfg = { ...DEFAULT_CONFIG, clipEtn: 10000, warmupSamples: 1 };
const fresh = (over = {}) => ({ budgetEtn: 100000, realizedGainEtn: 0, lots: [], ema: 0.002, samples: 5, ...over });

test("EMA: half-life weighting and first sample", () => {
  assert.equal(updateEma(null, 5, 0, 1000), 5);
  assert.equal(updateEma(4, 6, 1000, 1000), 5); // one half-life moves halfway
  assert.equal(updateEma(4, 6, 0, 1000), 4);
});

test("sells only above the band, into the pool that pays most", () => {
  const below = decide(fresh(), { sell: [{ stable: "USDT", stableOut: 20.5 }] }, cfg); // 0.00205 < 0.00206
  assert.equal(below.action, "hold");
  const d = decide(fresh(), { sell: [{ stable: "USDT", stableOut: 20.7 }, { stable: "USDC", stableOut: 21 }] }, cfg);
  assert.equal(d.action, "sell");
  assert.equal(d.stable, "USDC");
  assert.equal(d.etnAmount, 10000);
});

test("warm-up blocks sales", () => {
  const d = decide(fresh({ samples: 0 }), { sell: [{ stable: "USDT", stableOut: 30 }] }, { ...cfg, warmupSamples: 10 });
  assert.equal(d.action, "hold");
});

test("ladder: a further sale needs a higher price than the highest open lot", () => {
  const s = fresh();
  applySell(s, { id: 1, stable: "USDT", etnSold: 10000, stableAmount: 21, txHash: null, at: "t" }); // 0.0021
  assert.equal(decide(s, { sell: [{ stable: "USDT", stableOut: 21.5 }] }, cfg).action, "hold"); // < 0.002163
  assert.equal(decide(s, { sell: [{ stable: "USDT", stableOut: 21.7 }] }, cfg).action, "sell");
});

test("stablecoin exposure cap", () => {
  const s = fresh();
  for (let i = 1; i <= 5; i++) applySell(s, { id: i, stable: "USDT", etnSold: 10000, stableAmount: 20 + i, txHash: null, at: "t" });
  const d = decide(s, { sell: [{ stable: "USDT", stableOut: 100 }] }, cfg);
  assert.equal(d.action, "hold");
  assert.match(d.reason, /exposure/);
});

test("buys a lot back only for at least minGain more ETN, best lot first, before any sale", () => {
  const s = fresh();
  applySell(s, { id: 1, stable: "USDT", etnSold: 10000, stableAmount: 22, txHash: null, at: "t" });
  applySell(s, { id: 2, stable: "USDC", etnSold: 10000, stableAmount: 23, txHash: null, at: "t" });
  assert.equal(decide(s, { buyback: { 1: 10250, 2: 10100 }, sell: [] }, cfg).action, "hold"); // +2.5%, +1% < 3%
  const d = decide(s, { buyback: { 1: 10350, 2: 10600 }, sell: [{ stable: "USDT", stableOut: 99 }] }, cfg);
  assert.equal(d.action, "buyback");
  assert.equal(d.lotId, 2);
  assert.equal(d.stable, "USDC");
});

test("books: inventory, realized gain and summary", () => {
  const s = fresh();
  applySell(s, { id: 1, stable: "USDT", etnSold: 10000, stableAmount: 22, txHash: "0xa", at: "t" });
  assert.equal(botEtnInventory(s), 90000);
  applyBuyback(s, 1, { etnBought: 10500, txHash: "0xb", at: "t" });
  assert.equal(s.realizedGainEtn, 500);
  assert.equal(botEtnInventory(s), 100500);
  applySell(s, { id: 2, stable: "USDC", etnSold: 10000, stableAmount: 23, txHash: "0xc", at: "t" });
  const sum = summarize(s, { 2: 9800 });
  assert.equal(sum.cyclesClosed, 1);
  assert.equal(sum.etnEquivalentNow, 90500 + 9800);
  assert.ok(Math.abs(sum.vsHoldPct - 0.3) < 1e-9);
});

test("profit taken out leaves the inventory but still counts as accumulated and in mark-to-market", () => {
  const s = fresh();
  applySell(s, { id: 1, stable: "USDT", etnSold: 10000, stableAmount: 22, txHash: "0xa", at: "t" });
  applyBuyback(s, 1, { etnBought: 10500, txHash: "0xb", at: "t" });
  const before = summarize(s);
  s.profitTakenEtn = 400;
  assert.equal(botEtnInventory(s), 100100);
  assert.equal(totalAccruedEtn(s), 500);
  const after = summarize(s);
  assert.equal(after.profitTakenEtn, 400);
  assert.equal(after.etnEquivalentNow, before.etnEquivalentNow);
  assert.equal(after.vsHoldPct, before.vsHoldPct);
});

test("total accrued gain combines realized strategies net of hedge and arbitrage fees", () => {
  assert.equal(totalAccruedEtn({
    realizedGainEtn: 10,
    gap: { gainEtn: 20 },
    tri: { gainEtn: 30 },
    cu: { gainEtn: 40 },
    hedgeLive: { gainEtn: 50, costsEtn: 5 },
    cexArb: { gainEtn: 60, costsEtn: 6, paper: { profitUsd: 9999 } },
    hedge: { profitUsd: 9999 },
  }), 199);
  assert.equal(totalAccruedEtn({}), 0);
});

test("inventory below a clip holds", () => {
  const s = fresh({ budgetEtn: 5000 });
  assert.equal(decide(s, { sell: [{ stable: "USDT", stableOut: 30 }] }, cfg).action, "hold");
  assert.equal(decide(fresh(), { sell: [{ stable: "USDT", stableOut: 30 }], walletEtn: 5000 }, cfg).action, "hold");
});

test("profit now: locked-in gains net of fees, plus open lots at today's quotes", () => {
  const state = {
    realizedGainEtn: 7347,
    gap: { gainEtn: 7671 },
    tri: { gainEtn: 0 },
    cu: { gainEtn: 17748, lots: [{ id: 22, stable: "USDT", usd: 45, etn: 23414 }, { id: 26, kind: "sellFirst", stable: "USDC", usd: 44.6, etn: 25000 }] },
    hedgeLive: { gainEtn: 161, costsEtn: 371 },
    cexArb: { gainEtn: 1940, costsEtn: 617 },
    lots: [{ id: 13, status: "open", etnSold: 10000 }, { id: 3, status: "closed", etnSold: 10000 }],
  };
  const p = profitNowEtn(state, { ladderBack: { 13: 9500 }, cuBack: { 26: 24000 }, cuNeed: { 22: 28700 } });
  assert.equal(p.lockedEtn, 7347 + 7671 + 17748 + 161 - 371 + 1940 - 617);
  assert.equal(p.openEtn, -500 - 1000 - 5286); // ladder lot, sell-first lot, buy-first lot #22
  assert.equal(p.profitEtn, p.lockedEtn + p.openEtn);
  assert.equal(p.allQuoted, true);
  // an unquotable lot is left out — and flagged
  const q = profitNowEtn(state, { ladderBack: { 13: 9500 }, cuBack: {}, cuNeed: { 22: 28700 } });
  assert.equal(q.openEtn, -500 - 5286);
  assert.equal(q.allQuoted, false);
});

test("profit floor: blocks only the losing side", () => {
  const floor = 25000;
  // above the floor: nothing blocked
  assert.deepEqual(profitFloorBlocks({ profitEtn: 30000, buyOpenEtn: -5000, sellOpenEtn: 0 }, floor), { below: false, buys: false, sells: false });
  // ETN fell: buy-first lots under water -> new buys blocked, sells (which a fall pays) still open
  assert.deepEqual(profitFloorBlocks({ profitEtn: 23911, buyOpenEtn: -13312, sellOpenEtn: 0 }, floor), { below: true, buys: true, sells: false });
  // ETN rallied: sell-side lots under water -> new sells blocked, buys still open
  assert.deepEqual(profitFloorBlocks({ profitEtn: 20000, buyOpenEtn: 800, sellOpenEtn: -9000 }, floor), { below: true, buys: false, sells: true });
  // both sides losing -> both blocked
  assert.deepEqual(profitFloorBlocks({ profitEtn: 20000, buyOpenEtn: -100, sellOpenEtn: -9000 }, floor), { below: true, buys: true, sells: true });
  // under the floor with nothing open losing (locked profit itself is under it) -> both blocked
  assert.deepEqual(profitFloorBlocks({ profitEtn: 24000, buyOpenEtn: 0, sellOpenEtn: 0 }, floor), { below: true, buys: true, sells: true });
  // floor off
  assert.deepEqual(profitFloorBlocks({ profitEtn: -1e6, buyOpenEtn: -1e6 }, 0), { below: false, buys: false, sells: false });
});

test("profit now: splits open lots into the sell side and the buy side", () => {
  const state = { lots: [{ id: 1, status: "open", etnSold: 10000 }], cu: { gainEtn: 0, lots: [{ id: 2, kind: "sellFirst", usd: 45, etn: 25000 }, { id: 3, usd: 45, etn: 23414 }] } };
  const p = profitNowEtn(state, { ladderBack: { 1: 10500 }, cuBack: { 2: 26000 }, cuNeed: { 3: 30000 } });
  assert.equal(p.sellOpenEtn, 500 + 1000);
  assert.equal(p.buyOpenEtn, 23414 - 30000);
  assert.equal(p.openEtn, p.sellOpenEtn + p.buyOpenEtn);
});
