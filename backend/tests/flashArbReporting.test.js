// Telegram alerts (services/flashArbNotifications.js + the bot's alert hooks) and the ETN Bot tab's
// flash-arb section (services/flashArbReport.js, etnBotReport.withFlashArb). Run from backend/: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { ARB_POOLS, KIND_V3, WETN, BOLT, freshFlashBook, applyFlashTrade } from "../services/flashArbStrategy.js";
import { formatTrade, formatFailure, formatGasCap, formatLowGas, formatDailySummary } from "../services/flashArbNotifications.js";
import { createFlashArbBot, readFlashArbConfig } from "../utils/flashArbBot.js";
import { flashArbSectionFrom } from "../services/flashArbReport.js";
import { withFlashArb } from "../services/etnBotReport.js";

const lc = (a) => a.toLowerCase();
const sqrtWord = (p) => BigInt(Math.round(Math.sqrt(p) * 2 ** 48)) * 2n ** 48n;
const v2Word = (r0, r1) => (ethers.parseEther(String(r0)) << 112n) | ethers.parseEther(String(r1));
const v2 = ARB_POOLS.find((p) => p.name === "BOLT/WETN v2");

function fairStates() {
  const price = { [lc(WETN)]: 1, [lc(BOLT)]: 2, [lc("0xEe432C220273e4F949007B4c1946562826Efa055")]: 1000, [lc("0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131")]: 25 };
  const states = {};
  for (const p of ARB_POOLS) {
    const p01 = price[lc(p.token0)] / price[lc(p.token1)];
    states[lc(p.pool)] = p.kind === KIND_V3 ? sqrtWord(p01) : v2Word(1000, 1000 * p01);
  }
  return states;
}
// Concave profit peaking at 30,000 ETN in, for loops starting on the V2 pair; scale sets its size.
const curve = (scale) => (route, amountWei) => {
  if (lc(route[0].pool) !== lc(v2.pool)) return 0n;
  const x = Number(ethers.formatEther(amountWei));
  const p = scale * (x * 0.1 - (x * x) / 600000);
  return p > 0 ? ethers.parseEther(p.toFixed(6)) : 0n;
};

function harness({ mode = "paper", scale = 1, receipt = null, balance = 10000, cfgOver = {} } = {}) {
  let block = 100;
  let tick = 0;
  const sent = [];
  const chain = {
    executorAddress: "0x1111111111111111111111111111111111111111",
    async readStates() {
      return { blockNumber: block, states: tick === 0 ? fairStates() : { ...fairStates(), [lc(v2.pool)]: v2Word(1000, 1800 + tick) } };
    },
    async quote(routes, amounts) {
      return { profits: amounts.map((l, i) => l.map((a) => curve(scale)(routes[i], a))), gas: amounts.map((l) => l.map(() => 160000n)) };
    },
    balanceEtn: async () => balance,
    async send() {
      return { hash: "0x" + "ab".repeat(32), nonce: 1 };
    },
    receipt: async () => receipt,
  };
  const saved = {};
  const store = { get: async (m) => saved[m] || null, set: async (m, s) => (saved[m] = JSON.parse(JSON.stringify(s))), claimLease: async () => ({ ok: true }), releaseLease: async () => {} };
  const alert = { wallets: () => ["0xaa", "0xbb"], chatIdFor: async (a) => (a === "0xaa" ? 42 : null), send: async (chatId, text) => sent.push({ chatId, text }) };
  const bot = createFlashArbBot({ chain, cfg: { ...readFlashArbConfig(), mode, ...cfgOver }, store, alert, log: () => {} });
  const step = async () => {
    block++;
    const r = await bot.poll(); // the first step sees fair prices, every later one a fresh gap
    tick++;
    await bot.alerts();
    return r;
  };
  return { bot, step, sent, saved, chain };
}

test("formatting: trades, failures, the cap, low gas and the daily summary read right", () => {
  const totals = { sent: 4, won: 3, stale: 1, failed: 0, netEtn: 1234.5, paperOpportunities: 2, paperEtn: 50 };
  const live = formatTrade({ route: "ETN>BOLT(v2)>ETN(v3)", sizeEtn: 30000, profitEtn: 1500.4, gasEtn: 21.5, position: 0, txHash: "0x" + "ab".repeat(32) }, totals, "live");
  assert.match(live, /LIVE/);
  assert.match(live, /\+1,500 ETN\* on \*ETN>BOLT\(v2\)>ETN\(v3\)\*/);
  assert.match(live, /blockexplorer\.electroneum\.com\/tx\/0xabab/);
  assert.match(live, /3\/4 races won/);
  const paper = formatTrade({ route: "r", sizeEtn: 500, profitEtn: 3.456, netEtn: 2.6, priorityGwei: 4000 }, totals, "paper");
  assert.match(paper, /PAPER/);
  assert.match(paper, /\+3\.46 ETN/); // small amounts keep two decimals
  assert.match(formatFailure({ route: "r", sizeEtn: 10, gasEtn: 3, txHash: "0x12" }, "live"), /worth a look/);
  assert.match(formatGasCap(301.2, 300, "live"), /301\.2 ETN.*300 ETN daily cap/);
  assert.match(formatGasCap(301.2, 300, "live"), /`ETN_BOT_ARB_BID_SHARE`/);
  assert.match(formatLowGas("0x1111111111111111111111111111111111111111", 42.4, 100, "live"), /\*42\.4 ETN\*/);
  assert.match(formatDailySummary("2026-12-19", { won: 2, lost: 1, netEtn: 99, gasEtn: 3, lossGasEtn: 0.5 }, totals, "live"), /2\/3 races won · \*\+99 ETN net\*/);
  assert.match(formatDailySummary("2026-12-19", undefined, totals, "live"), /Nothing sent/);
  assert.match(formatDailySummary("2026-12-19", { paperCount: 3, paperEtn: 12 }, totals, "paper"), /3 opportunities, \+12 ETN/);
  // Markdown v1 safety: every * and _ pairs up (an odd count breaks Telegram's parser).
  for (const m of [live, paper, formatGasCap(1, 2, "live"), formatDailySummary("d", undefined, totals, "paper")]) {
    const stripped = m.replace(/`[^`]*`/g, "").replace(/\([^)]*\)/g, "");
    assert.equal((stripped.match(/\*/g) || []).length % 2, 0, m);
    assert.equal((stripped.match(/_/g) || []).length % 2, 0, m);
  }
});

test("alerts: a paper opportunity over the minimum goes to linked alert wallets only; small ones don't", async () => {
  const small = harness({ scale: 0.001 }); // ~3 ETN at best: under the 10 ETN alert minimum
  await small.step(); // first read: fair prices
  assert.equal((await small.step()).action, "paper");
  assert.equal(small.sent.length, 0);

  const h = harness({ scale: 1 }); // ~1,500 ETN
  await h.step();
  assert.equal((await h.step()).action, "paper");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].chatId, 42); // 0xbb isn't linked: skipped
  assert.match(h.sent[0].text, /PAPER/);
});

test("alerts (live): a win, an expensive revert, and the daily gas-loss cap (once a day)", async () => {
  const win = harness({ mode: "live", receipt: { status: 1, gasUsed: 210000n, gasPrice: ethers.parseUnits("100000", "gwei"), blockNumber: 1, index: 0, profit: ethers.parseEther("1490") } });
  await win.step();
  assert.equal((await win.step()).outcome, "won");
  assert.equal(win.sent.length, 1);
  assert.match(win.sent[0].text, /✅ \*\+1,490 ETN\*/);

  const bad = harness({ mode: "live", receipt: { status: 0, gasUsed: 300000n, gasPrice: ethers.parseUnits("10000", "gwei"), blockNumber: 1, index: 3, profit: 0n } });
  await bad.step();
  assert.equal((await bad.step()).outcome, "failed");
  assert.match(bad.sent[0].text, /worth a look/);

  // Cheap lost races (40 ETN each) up to a 100 ETN cap: no alert per loss, one alert when the cap stops it.
  const lost = harness({ mode: "live", cfgOver: { maxGasLossEtnPerDay: 100 }, receipt: { status: 0, gasUsed: 40000n, gasPrice: ethers.parseUnits("1000000", "gwei"), blockNumber: 1, index: 0, profit: 0n } });
  await lost.step();
  const outcomes = [];
  for (let i = 0; i < 6; i++) outcomes.push((await lost.step()).outcome || "capped");
  assert.deepEqual(outcomes, ["stale", "stale", "stale", "capped", "capped", "capped"]);
  assert.equal(lost.sent.length, 1);
  assert.match(lost.sent[0].text, /daily cap/);
});

test("health: low executor gas alerts at most every 6h; the daily summary goes out once per new day", async () => {
  const h = harness({ mode: "live", balance: 42 });
  await h.bot.health(new Date("2026-12-19T10:00:00Z")); // first run: low gas alert, summary clock starts
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /⛽/);
  await h.bot.health(new Date("2026-12-19T10:10:00Z"));
  assert.equal(h.sent.length, 1); // throttled
  assert.equal(h.saved.live.lastSummaryDay, "2026-12-19");

  const s = harness({ mode: "paper" });
  await s.bot.health(new Date("2026-12-19T23:50:00Z"));
  assert.equal(s.sent.length, 0);
  await s.bot.health(new Date("2026-12-20T00:05:00Z"));
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /Daily summary — 2026-12-19/);
  await s.bot.health(new Date("2026-12-20T00:15:00Z"));
  assert.equal(s.sent.length, 1); // not twice
});

test("telegram off: no alerts at all", async () => {
  const h = harness({ scale: 1, cfgOver: { telegram: false } });
  await h.step();
  await h.step();
  assert.equal(h.sent.length, 0);
});

test("tab section: totals, the last 7 days, recent trades and issues", () => {
  const book = freshFlashBook();
  book.startedAt = "2026-12-17T00:00:00Z";
  applyFlashTrade(book, { outcome: "won", route: "A", sizeEtn: 30000, profitEtn: 1500, gasEtn: 20, priorityGwei: 90000, txHash: "0x1", position: 0, at: "2026-12-18T12:00:00Z" });
  applyFlashTrade(book, { outcome: "stale", route: "B", sizeEtn: 500, gasEtn: 350, priorityGwei: 9000, txHash: "0x2", at: "2026-12-19T09:00:00Z" });
  const cfg = { ...readFlashArbConfig(), mode: "live", contract: "0x2222222222222222222222222222222222222222" };
  const f = flashArbSectionFrom({ cfg, enabled: true, book, executor: { address: "0x1111111111111111111111111111111111111111", etn: 40 }, recipient: "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099", now: new Date("2026-12-19T12:00:00Z") });
  assert.equal(f.days.length, 7);
  assert.equal(f.days.at(-1).day, "2026-12-19");
  assert.equal(f.days.at(-2).netEtn, 1480);
  assert.equal(f.days.at(-1).lossGasEtn, 350);
  assert.equal(f.recent[0].outcome, "stale");
  assert.equal(f.totals.netEtn, 1130);
  assert.ok(f.issues.some((i) => i.startsWith("Executor wallet low")));
  assert.ok(f.issues.some((i) => i.startsWith("Daily gas-loss cap hit")));
  assert.ok(Math.abs(f.perDayEtn - 1130 / 2.5) < 1e-9);

  const off = flashArbSectionFrom({ cfg: { ...cfg, contract: "" }, enabled: false, book: null, executor: null, recipient: null });
  assert.equal(off.totals, null);
  assert.match(off.issues[0], /switched off/);
});

test("ETN Bot report: the section is attached, and live wins join the activity feed", () => {
  const report = { activity: [{ at: "2026-12-18T00:00:00Z", kind: "Gap", text: "x", gainEtn: 5 }] };
  const live = { enabled: true, mode: "live", totals: {}, recent: [{ at: "2026-12-19T00:00:00Z", outcome: "won", route: "A", sizeEtn: 1000, netEtn: 12 }, { at: "2026-12-19T01:00:00Z", outcome: "stale", route: "B", sizeEtn: 5, netEtn: -1 }] };
  const out = withFlashArb(report, live);
  assert.equal(out.flashArb, live);
  assert.deepEqual(out.activity.map((a) => a.kind), ["Flash arb", "Gap"]);
  // Paper opportunities stay in the section only.
  assert.deepEqual(withFlashArb(report, { ...live, mode: "paper" }).activity.map((a) => a.kind), ["Gap"]);
  // Switched off and never run: the report is left alone.
  assert.equal(withFlashArb(report, { enabled: false }), report);
  assert.ok(withFlashArb(report, { error: "R2 down" }).flashArb.error);
});
