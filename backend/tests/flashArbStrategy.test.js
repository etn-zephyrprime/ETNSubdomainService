// Tests for services/flashArbStrategy.js and the poll loop in utils/flashArbBot.js (against a fake
// chain). Run from backend/: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import {
  ARB_POOLS,
  FLASH_DEFAULTS,
  KIND_V2,
  KIND_V3,
  WETN,
  BOLT,
  enumerateRoutes,
  midRate,
  routeEdgeBps,
  changedPools,
  screenRoutes,
  sizeGrid,
  refineSizes,
  gasBid,
  decideFlashArb,
  contractHops,
  freshFlashBook,
  applyFlashTrade,
  splitReserves,
} from "../services/flashArbStrategy.js";
import { createFlashArbBot, readFlashArbConfig, stateHashOf } from "../utils/flashArbBot.js";

const lc = (a) => a.toLowerCase();
const Q96 = 2n ** 96n;
const sqrtWord = (p) => BigInt(Math.round(Math.sqrt(p) * 2 ** 48)) * 2n ** 48n; // V3 sqrtPriceX96 for token1/token0 = p
const v2Word = (r0, r1) => (ethers.parseEther(String(r0)) << 112n) | ethers.parseEther(String(r1));
const pool = (name) => ARB_POOLS.find((p) => p.name === name);

/** Every pool at a consistent price: 1 BOLT = 2 ETN, 1 DYNO = 1000 ETN, 1 CLUB = 25 ETN. */
function fairStates() {
  const price = { [lc(WETN)]: 1, [lc(BOLT)]: 2, [lc("0xEe432C220273e4F949007B4c1946562826Efa055")]: 1000, [lc("0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131")]: 25 };
  const states = {};
  for (const p of ARB_POOLS) {
    const p01 = price[lc(p.token0)] / price[lc(p.token1)]; // token1 per token0
    states[lc(p.pool)] = p.kind === KIND_V3 ? sqrtWord(p01) : v2Word(1000, 1000 * p01);
  }
  return states;
}

test("routes: every WETN loop over the eight pools, 2-4 hops, no pool or token twice", () => {
  const routes = enumerateRoutes();
  assert.ok(routes.length > 20, `only ${routes.length} routes`);
  for (const r of routes) {
    assert.equal(lc(r.hops[0].tokenIn), lc(WETN));
    assert.equal(lc(r.hops.at(-1).tokenOut), lc(WETN));
    assert.ok(r.hops.length >= 2 && r.hops.length <= 4);
    assert.equal(new Set(r.hops.map((h) => lc(h.pool))).size, r.hops.length);
    for (let i = 1; i < r.hops.length; i++) assert.equal(lc(r.hops[i].tokenIn), lc(r.hops[i - 1].tokenOut));
    const mids = r.hops.slice(0, -1).map((h) => lc(h.tokenOut));
    assert.equal(new Set(mids).size, mids.length);
    assert.ok(!mids.includes(lc(WETN)));
  }
  const names = routes.map((r) => r.name);
  // The competitor's money-makers are all in there: V2<->V3 BOLT both ways, and the V3 triangles.
  assert.ok(names.includes("ETN>BOLT(v3)>ETN(v2)"));
  assert.ok(names.includes("ETN>BOLT(v2)>ETN(v3)"));
  assert.ok(names.includes("ETN>BOLT(v3 .05)>ETN(v2)"));
  assert.ok(names.includes("ETN>DYNO(v3)>CLUB(v3)>ETN(v3)"));
  assert.ok(names.includes("ETN>BOLT(v3)>DYNO(v3)>CLUB(v3)>ETN(v3)"));
  // V2 hops carry the pair fee for the contract; V3 hops carry 0.
  const r = routes.find((x) => x.name === "ETN>BOLT(v3)>ETN(v2)");
  assert.deepEqual(contractHops(r).map((h) => [h.kind, h.v2FeeBps]), [[KIND_V3, 0], [KIND_V2, 30]]);
  assert.equal(enumerateRoutes(ARB_POOLS, { maxHops: 2 }).every((x) => x.hops.length === 2), true);
});

test("mid rates read the right direction for V3 and V2", () => {
  const v3 = pool("BOLT/WETN v3 0.3%"); // token0 BOLT, token1 WETN
  assert.ok(Math.abs(midRate(v3, sqrtWord(2), BOLT) - 2) < 1e-9);
  assert.ok(Math.abs(midRate(v3, sqrtWord(2), WETN) - 0.5) < 1e-9);
  assert.equal(midRate(v3, Q96, WETN), 1);
  const v2 = pool("BOLT/WETN v2");
  const w = v2Word(100, 250);
  assert.deepEqual(splitReserves(w), { r0: ethers.parseEther("100"), r1: ethers.parseEther("250") });
  assert.ok(Math.abs(midRate(v2, w, BOLT) - 2.5) < 1e-12);
  assert.ok(Math.abs(midRate(v2, w, WETN) - 0.4) < 1e-12);
  assert.equal(midRate(v2, 0n, WETN), null);
  assert.equal(midRate(v2, null, WETN), null);
});

test("pre-screen: fair prices lose exactly the fees; a skewed pool shows up on the routes through it", () => {
  const routes = enumerateRoutes();
  const fair = fairStates();
  for (const r of routes) {
    const fees = r.hops.reduce((m, h) => m * (1 - h.feeBps / 10000), 1);
    assert.ok(Math.abs(routeEdgeBps(r, fair) - (fees - 1) * 10000) < 1e-6, r.name);
  }
  assert.equal(screenRoutes(routes, fair, new Set(Object.keys(fair))).length, 0);

  // A whale dumps BOLT into the V2 pair: BOLT is 10% cheap there (1.8 ETN). Buy it on V2, sell on V3.
  const v2 = pool("BOLT/WETN v2");
  const skew = { ...fair, [lc(v2.pool)]: v2Word(1000, 1800) };
  const changed = changedPools(fair, skew);
  assert.deepEqual([...changed], [lc(v2.pool)]);
  const screened = screenRoutes(routes, skew, changed);
  assert.ok(screened.length > 0);
  assert.equal(screened[0].route.hops[0].pool, v2.pool); // starts by buying BOLT on the cheap pair
  assert.ok(screened.every((s) => s.route.hops.some((h) => lc(h.pool) === lc(v2.pool))));
  assert.ok(screened[0].edgeBps > 1000 && screened[0].edgeBps < 1100); // ~ +11.1% less ~0.6% fees
  for (let i = 1; i < screened.length; i++) assert.ok(screened[i].edgeBps <= screened[i - 1].edgeBps);
  // Routes through untouched pools aren't even looked at.
  assert.equal(screenRoutes(routes, skew, new Set()).length, 0);
  assert.equal(changedPools(null, skew).size, ARB_POOLS.length);
});

test("size grid and refinement", () => {
  const g = sizeGrid(50, 400000, 14);
  assert.equal(g[0], 50);
  assert.equal(g.at(-1), 400000);
  for (let i = 1; i < g.length; i++) assert.ok(g[i] > g[i - 1]);
  const r = refineSizes(g, 5, 6);
  assert.equal(r.length, 6);
  assert.ok(r.every((s) => s > g[4] && s < g[6] && !g.includes(s)));
  assert.ok(refineSizes(g, 0, 3).every((s) => s > g[0] && s < g[1]));
  assert.ok(refineSizes(g, g.length - 1, 3).every((s) => s > g.at(-2) && s < g.at(-1)));
});

test("gas bid: a share of the profit, floored and capped, and the decision nets it off", () => {
  const cfg = FLASH_DEFAULTS;
  // 1,536 ETN (the competitor's best trade): 25% would be 384 ETN, capped at 100 ETN of gas.
  const big = gasBid(1536, 160000, cfg);
  assert.ok(Math.abs(big.gasCostEtn - 100) < 0.01);
  assert.ok(big.priorityGwei > 5000 * 50); // far above the competitor's 5,000 gwei cap
  assert.equal(big.gasLimit, Math.ceil(220000 * 1.3));
  // 4 ETN: 1 ETN of gas -> ~4,500 gwei, more than the competitor's ~16%.
  const mid = gasBid(4, 160000, cfg);
  assert.ok(Math.abs(mid.gasCostEtn - 1) < 0.01);
  assert.ok(mid.priorityGwei > 0.16 * 4 * 1e9 / 220000);
  // Tiny: the floor.
  assert.equal(gasBid(0.0001, 160000, cfg).priorityGwei, cfg.minGwei);

  const route = { name: "r" };
  const pick = decideFlashArb(
    [
      { route, sizeEtn: 1000, profitEtn: 3, gasUsed: 160000 },
      { route, sizeEtn: 5000, profitEtn: 12, gasUsed: 160000 },
      { route, sizeEtn: 20000, profitEtn: 9, gasUsed: 160000 },
      { route, sizeEtn: 50000, profitEtn: 0, gasUsed: 0 },
    ],
    cfg
  );
  assert.equal(pick.sizeEtn, 5000);
  assert.ok(Math.abs(pick.netEtn - 12 * 0.75) < 0.01);
  // Too small once our own gas is paid.
  assert.equal(decideFlashArb([{ route, sizeEtn: 100, profitEtn: 1.2, gasUsed: 160000 }], cfg), null);
  assert.equal(decideFlashArb([], cfg), null);
});

test("books: wins, lost races and paper opportunities", () => {
  const b = freshFlashBook();
  applyFlashTrade(b, { outcome: "paper", netEtn: 7, at: "2026-12-19T10:00:00Z" });
  applyFlashTrade(b, { outcome: "won", profitEtn: 100, gasEtn: 5, at: "2026-12-19T10:01:00Z" });
  applyFlashTrade(b, { outcome: "stale", gasEtn: 0.5, at: "2026-12-19T10:02:00Z" });
  applyFlashTrade(b, { outcome: "failed", gasEtn: 2, at: "2026-12-19T10:03:00Z" });
  assert.deepEqual(
    { sent: b.totals.sent, won: b.totals.won, stale: b.totals.stale, failed: b.totals.failed, paper: b.totals.paperOpportunities },
    { sent: 3, won: 1, stale: 1, failed: 1, paper: 1 }
  );
  assert.ok(Math.abs(b.totals.netEtn - (100 - 7.5)) < 1e-9);
  assert.ok(Math.abs(b.byDay["2026-12-19"].lossGasEtn - 2.5) < 1e-9);
  assert.equal(b.trades[0].outcome, "failed");
  for (let i = 0; i < 150; i++) applyFlashTrade(b, { outcome: "paper", netEtn: 1 });
  assert.equal(b.trades.length, 100);
});

// ── The poll loop, against a fake chain ──────────────────────────────────────────────────────────

function fakeChain(statesByBlock, { profitFor = () => 0n, receipt = null } = {}) {
  let block = 100;
  const calls = { quote: [], send: [] };
  return {
    calls,
    setBlock: (b) => (block = b),
    async readStates() {
      return { blockNumber: block, states: statesByBlock(block) };
    },
    async quote(routes, amounts, blockTag) {
      calls.quote.push({ routes, amounts, blockTag });
      return {
        profits: amounts.map((list, i) => list.map((a) => profitFor(routes[i], a))),
        gas: amounts.map((list) => list.map(() => 160000n)),
      };
    },
    async balanceEtn() {
      return 10000;
    },
    async send(args) {
      calls.send.push(args);
      return { hash: "0xabc", nonce: 1 };
    },
    async receipt() {
      return receipt;
    },
  };
}

const memStore = () => {
  const saved = {};
  return { saved, get: async (m) => saved[m] || null, set: async (m, s) => (saved[m] = JSON.parse(JSON.stringify(s))), claimLease: async () => ({ ok: true }), releaseLease: async () => {} };
};

// A concave profit curve peaking at 30,000 ETN in: profit = x * 0.1 - x^2 / 600,000 (in ETN).
const curve = (amountWei) => {
  const x = Number(ethers.formatEther(amountWei));
  const p = x * 0.1 - (x * x) / 600000;
  return p > 0 ? ethers.parseEther(p.toFixed(6)) : 0n;
};

test("bot: does nothing while prices are fair, then prices, refines and (paper) books a real gap once", async () => {
  const fair = fairStates();
  const v2 = pool("BOLT/WETN v2");
  const skewed = { ...fair, [lc(v2.pool)]: v2Word(1000, 1800) };
  let states = fair;
  const chain = fakeChain(() => states, { profitFor: (route, a) => (lc(route[0].pool) === lc(v2.pool) ? curve(a) : 0n) });
  const store = memStore();
  const cfg = { ...readFlashArbConfig(), mode: "paper" };
  const bot = createFlashArbBot({ chain, cfg, store, log: () => {}, alert: { wallets: () => [], chatIdFor: async () => null, send: async () => {} } });

  assert.equal((await bot.poll()).skipped, "no edge");
  assert.equal((await bot.poll()).skipped, "same block");
  chain.setBlock(101);
  assert.equal((await bot.poll()).skipped, "no pool moved");
  assert.equal(chain.calls.quote.length, 0); // nothing priced while fair

  states = skewed;
  chain.setBlock(102);
  const r = await bot.poll();
  assert.equal(r.action, "paper");
  // Every quote was pinned to the block the states were read at.
  assert.ok(chain.calls.quote.length >= 2 && chain.calls.quote.every((q) => q.blockTag === 102));
  // The refined size lands near the true optimum (30,000), well inside the grid gap around it.
  assert.ok(Math.abs(r.pick.sizeEtn - 30000) < 6000, `picked ${r.pick.sizeEtn}`);
  assert.equal(lc(r.pick.route.hops[0].pool), lc(v2.pool));
  assert.equal(store.saved.paper.totals.paperOpportunities, 1);
  assert.equal(chain.calls.send.length, 0);

  // Paper fills don't move the pools: the same gap isn't booked again next block.
  chain.setBlock(103);
  assert.equal((await bot.poll()).skipped, "no pool moved");
});

test("bot (live): sends with the state guard, expiry and bid, then books the win from the receipt", async () => {
  const fair = fairStates();
  const v2 = pool("BOLT/WETN v2");
  const skewed = { ...fair, [lc(v2.pool)]: v2Word(1000, 1800) };
  let states = fair;
  const chain = fakeChain(() => states, {
    profitFor: (route, a) => (lc(route[0].pool) === lc(v2.pool) ? curve(a) : 0n),
    receipt: { status: 1, gasUsed: 210000n, gasPrice: ethers.parseUnits("100000", "gwei"), blockNumber: 201, index: 0, profit: ethers.parseEther("1490") },
  });
  const store = memStore();
  const cfg = { ...readFlashArbConfig(), mode: "live" };
  const bot = createFlashArbBot({ chain, cfg, store, log: () => {}, alert: { wallets: () => [], chatIdFor: async () => null, send: async () => {} } });
  chain.setBlock(199);
  await bot.poll();
  states = skewed;
  chain.setBlock(200);
  const r = await bot.poll();
  assert.equal(r.action, "sent");
  assert.equal(r.outcome, "won");
  const sent = chain.calls.send[0];
  assert.equal(sent.maxBlock, 200 + cfg.blocksAhead);
  assert.equal(sent.stateHash, stateHashOf(sent.hops, skewed));
  assert.ok(sent.priorityGwei > 5000); // outbids the competitor's cap on a ~1,500 ETN gap
  assert.ok(sent.minProfit > 0n);
  const b = store.saved.live;
  assert.equal(b.totals.won, 1);
  assert.ok(Math.abs(b.totals.netEtn - (1490 - 21)) < 1e-6);
});

test("bot (live): a cheap revert is booked as a lost race, and the daily gas-loss cap stops sending", async () => {
  const fair = fairStates();
  const v2 = pool("BOLT/WETN v2");
  let tick = 0;
  // A fresh gap every block (a different V2 reserve each time so the pool always "moved").
  const chain = fakeChain(() => ({ ...fair, [lc(v2.pool)]: v2Word(1000, 1800 + tick) }), {
    profitFor: (route, a) => (lc(route[0].pool) === lc(v2.pool) ? curve(a) : 0n),
    receipt: { status: 0, gasUsed: 40000n, gasPrice: ethers.parseUnits("1000000", "gwei"), blockNumber: 1, index: 0, profit: 0n }, // 40 ETN per loss
  });
  const store = memStore();
  const cfg = { ...readFlashArbConfig(), mode: "live", maxGasLossEtnPerDay: 100 };
  const bot = createFlashArbBot({ chain, cfg, store, log: () => {}, alert: { wallets: () => [], chatIdFor: async () => null, send: async () => {} } });
  const outcomes = [];
  for (let b = 300; b < 306; b++) {
    tick++;
    chain.setBlock(b);
    const r = await bot.poll();
    outcomes.push(r.outcome || r.skipped);
  }
  assert.deepEqual(outcomes.slice(0, 3), ["stale", "stale", "stale"]); // 120 ETN lost: over the 100 cap
  assert.ok(outcomes.slice(3).every((o) => o === "daily gas-loss cap"));
  assert.equal(store.saved.live.totals.stale, 3);
});

test("stateHashOf matches the contract's encoding: keccak of (pool, word) per hop", () => {
  const route = enumerateRoutes().find((x) => x.name === "ETN>BOLT(v3)>ETN(v2)");
  const states = fairStates();
  const hops = contractHops(route);
  const manual = ethers.keccak256(ethers.concat(hops.map((h) => ethers.concat([h.pool, ethers.toBeHex(BigInt(states[lc(h.pool)]), 32)]))));
  assert.equal(stateHashOf(hops, states), manual);
});
