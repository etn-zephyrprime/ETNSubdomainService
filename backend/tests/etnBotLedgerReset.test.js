import { test } from "node:test";
import assert from "node:assert/strict";
import { openTrades, planWriteOffs, applyWriteOffs, trimBooks, planHistoryTrim } from "../services/etnBotLedgerReset.js";
import { botEtnInventory, summarize } from "../services/etnAccumulatorStrategy.js";
import { withRealGain } from "../services/etnBotHistory.js";

const DAY = 86400000;
const NOW = Date.parse("2027-01-01T12:00:00Z");
const ago = (d) => new Date(NOW - d * DAY).toISOString();

function books() {
  return {
    budgetEtn: 1000000,
    realizedGainEtn: 20000,
    profitTakenEtn: 90000,
    startedAt: ago(70),
    nextId: 90,
    lots: [
      { id: 74, status: "open", stable: "USDC", stableAmount: 40, etnSold: 45000, openedAt: ago(5) },
      { id: 77, status: "open", stable: "USDT", stableAmount: 30, etnSold: 33000, openedAt: ago(2.99) },
      { id: 60, status: "closed", stable: "USDT", stableAmount: 10, etnSold: 10000, etnBought: 10500, openedAt: ago(20), closedAt: ago(19) },
      { id: 80, status: "closed", stable: "USDT", stableAmount: 10, etnSold: 10000, etnBought: 10400, openedAt: ago(1.5), closedAt: ago(1) },
    ],
    gap: { stables: { USDT: 100, USDC: 200 }, depositsUsd: { USDT: 100, USDC: 200 }, depositEtn: 300000, gainEtn: 5000, seedEtn: 0, recent: [{ at: ago(9) }, { at: ago(1) }] },
    cu: {
      nextLotId: 30,
      gainEtn: 60000,
      cash: { USDT: 10, USDC: 0 },
      lots: [
        { id: 22, kind: "buyFirst", stable: "USDT", usd: 50, etn: 40000, openedAt: ago(12) },
        { id: 25, kind: "sellFirst", stable: "USDC", usd: 60, etn: 64000, openedAt: ago(4) },
        { id: 27, kind: "sellFirst", stable: "USDT", usd: 20, etn: 21000, openedAt: ago(1) },
      ],
      recent: [{ closedAt: ago(8) }, { closedAt: ago(0.5) }],
    },
    cexArb: { gainEtn: 100, recent: Array.from({ length: 14 }, (_, i) => ({ at: ago(30 - i), gainEtn: -1 })) },
    hedgeLive: { stables: { USDT: 5, USDC: 5 }, recent: [{ at: ago(10) }] },
  };
}

// what reconcileGapStables compares per stablecoin: the books that claim wallet dollars
const booked = (s, k) =>
  s.lots.filter((l) => l.status === "open" && l.stable === k).reduce((a, l) => a + l.stableAmount, 0) +
  s.gap.stables[k] + (s.cu.cash[k] || 0) + s.cu.lots.filter((l) => l.kind === "sellFirst" && l.stable === k).reduce((a, l) => a + l.usd, 0) + s.hedgeLive.stables[k];

test("lists every open trade with its age", () => {
  const t = openTrades(books(), NOW);
  assert.deepEqual(t.map((x) => `${x.kind}:${x.id}`), ["ladder:74", "ladder:77", "buyFirst:22", "sellFirst:25", "sellFirst:27"]);
  assert.ok(Math.abs(t[0].ageDays - 5) < 1e-9);
});

test("old ladder and sell-first lots are written off; lots just under 3 days are kept; old buy-first only listed", () => {
  const p = planWriteOffs(books(), { days: 3, nowMs: NOW });
  assert.deepEqual(p.writeOff.map((x) => x.id), [74, 25]);
  assert.deepEqual(p.keptOldBuyFirst.map((x) => x.id), [22]);
});

test("a write-off leaves the ETN inventory and the wallet reconcile unchanged, and books the ETN as lost", () => {
  const s = books();
  const inv = botEtnInventory(s);
  const before = { USDT: booked(s, "USDT"), USDC: booked(s, "USDC") };
  const depositEtn = s.gap.depositEtn;
  applyWriteOffs(s, planWriteOffs(s, { days: 3, nowMs: NOW }).writeOff, { at: ago(0) });
  assert.equal(botEtnInventory(s), inv);
  assert.deepEqual({ USDT: booked(s, "USDT"), USDC: booked(s, "USDC") }, before);
  assert.equal(s.realizedGainEtn, 20000 - 45000);
  assert.equal(s.cu.gainEtn, 60000 - 64000);
  assert.equal(s.gap.stables.USDC, 200 + 40 + 60);
  assert.equal(s.gap.depositsUsd.USDC, 200, "not shown as a top-up");
  assert.equal(s.gap.depositEtn, depositEtn, "not money put in");
  assert.equal(s.writeOffs.length, 2);
  assert.ok(s.lots.some((l) => l.id === 77) && s.cu.lots.some((l) => l.id === 22) && s.cu.lots.some((l) => l.id === 27));
  assert.equal(s.nextId, 90);
  assert.equal(s.cu.nextLotId, 30);
  assert.equal(s.budgetEtn, 1000000);
});

test("no gap book: stops and explains, changing nothing", () => {
  const s = books();
  delete s.gap;
  const copy = structuredClone(s);
  assert.throws(() => applyWriteOffs(s, planWriteOffs(s, { days: 3, nowMs: NOW }).writeOff), /gap book/);
  assert.deepEqual(s, copy);
});

test("planning changes nothing (the dry run)", () => {
  const s = books();
  const copy = structuredClone(s);
  openTrades(s, NOW);
  planWriteOffs(s, { days: 3, nowMs: NOW });
  assert.deepEqual(s, copy);
});

test("trim: old closed lots and recents go, the cycle count and arbitrage loss guard stay right", () => {
  const s = books();
  const cycles = summarize(s).cyclesClosed;
  trimBooks(s, NOW - 3 * DAY);
  assert.deepEqual(s.lots.map((l) => l.id), [74, 77, 80]);
  assert.equal(summarize(s).cyclesClosed, cycles);
  assert.equal(s.gap.recent.length, 1);
  assert.equal(s.cu.recent.length, 1);
  assert.equal(s.hedgeLive.recent.length, 0);
  assert.equal(s.cexArb.recent.length, 10, "the arbitrage's loss guard reads the last 10");
  assert.equal(s.realizedGainEtn, 20000, "totals kept");
  assert.equal(s.startedAt, ago(70));
});

test("history trim keeps the real-gain line identical (anchor + the rows flows are priced at)", () => {
  const row = (d, totalEtn, price = 0.001) => ({ at: ago(d), totalEtn, etn: totalEtn - 100 / price, usdt: 100, usdc: 0, emaPrice: price });
  const rows = [row(20, 1000000), row(15, 1010000, 0.0012), row(10, 1020000), row(5, 1030000), row(2, 1040000), row(1, 1050000)];
  const anchor = { at: rows[0].at, totalEtn: 1000000 };
  const flows = [{ at: ago(15), asset: "USDC", amount: -50 }, { at: ago(6), asset: "ETN", amount: 10000 }];
  const p = planHistoryTrim(rows, flows, anchor, NOW - 3 * DAY);
  assert.equal(p.identical, true);
  assert.ok(p.keep.some((r) => r.at === anchor.at), "anchor kept");
  assert.ok(p.keep.some((r) => r.at === ago(15)), "row pricing the USDC flow kept");
  assert.ok(p.drop.some((r) => r.at === ago(10)));
  const a = withRealGain(rows, flows, anchor).rows.filter((r) => Date.parse(r.at) >= NOW - 3 * DAY).map((r) => r.gainEtn);
  const b = withRealGain(p.keep, flows, anchor).rows.filter((r) => Date.parse(r.at) >= NOW - 3 * DAY).map((r) => r.gainEtn);
  assert.deepEqual(a, b);
  assert.equal(planHistoryTrim(rows, flows, null, NOW - 3 * DAY).drop.length, 0, "no saved start balance: nothing dropped");
});

test("closing off buy-first lots: their ETN joins the inventory, ETN accumulated, mark-to-market and the reconcile don't move", async () => {
  const { closeBuyFirstLots } = await import("../services/etnBotLedgerReset.js");
  const { totalAccruedEtn } = await import("../services/etnAccumulatorStrategy.js");
  const s = books();
  s.cu.lots.push({ id: 26, kind: undefined, stable: "USDC", usd: 45, etn: 29222, openedAt: ago(57) });
  const inv = botEtnInventory(s);
  const acc = totalAccruedEtn(s);
  const held = (x) => x.cu.lots.filter((l) => l.kind !== "sellFirst").reduce((a, l) => a + l.etn, 0);
  const mtm = (x) => summarize(x, {}, 0, { heldEtn: held(x) }).etnEquivalentNow;
  const m = mtm(s);
  const rec = { USDT: booked(s, "USDT"), USDC: booked(s, "USDC") };
  closeBuyFirstLots(s, [22, 26], { at: ago(0), needNow: { 22: 58644 } });
  assert.equal(botEtnInventory(s), inv + 40000 + 29222);
  assert.equal(totalAccruedEtn(s), acc, "no gain booked");
  assert.equal(mtm(s), m, "mark-to-market unchanged");
  assert.deepEqual({ USDT: booked(s, "USDT"), USDC: booked(s, "USDC") }, rec);
  assert.ok(!s.cu.lots.some((l) => l.id === 22 || l.id === 26));
  assert.equal(s.cu.lots.filter((l) => l.kind === "sellFirst").length, 2, "sell-first lots untouched");
  assert.equal(s.writeOffs.filter((w) => w.kind === "buyFirst").length, 2);
});

test("closing off refuses anything that isn't an open buy-first lot, changing nothing", async () => {
  const { closeBuyFirstLots } = await import("../services/etnBotLedgerReset.js");
  const s = books();
  const copy = structuredClone(s);
  assert.throws(() => closeBuyFirstLots(s, [22, 25]), /#25/); // 25 is sell-first
  assert.throws(() => closeBuyFirstLots(s, [99]), /#99/);
  assert.deepEqual(s, copy);
});
