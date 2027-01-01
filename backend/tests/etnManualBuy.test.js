import { test } from "node:test";
import assert from "node:assert/strict";
import { owedToLots, freeStable, manualBuyReserve, lessManualBuyReserve, bookWithdrawal, toAddressProblem, planCappedBuy, newRun, runManualBuy, activeRun, manualBridgeUnbooked } from "../services/etnManualBuy.js";
import { LeaseLostError } from "../services/etnBotMaintenance.js";

const RULES = { sizeStep: 0.01, minSize: 1, priceStep: 0.0000001, minFunds: 0.1 };
const FEE = 0.3;

/** A fake KuCoin + chain that remembers every order, transfer, bridge and withdrawal. */
function world({ tradeUsdt = 100, walletUsdc = 500, asks = [[0.001, 1e9]], partial = 1, noPerm = false } = {}) {
  const w = {
    trade: { USDT: tradeUsdt, USDC: 0, ETN: 5000 },
    main: { USDT: 0, USDC: 0, ETN: 0 },
    asks: asks.map((a) => [...a]),
    partial,
    noPerm,
    walletUsdc,
    nonce: 7,
    orders: new Map(),
    transfers: new Set(),
    mined: new Map(),
    deposits: [],
    withdrawals: [],
    calls: { ioc: 0, broadcast: 0, convert: 0, withdraw: 0, transfer: 0 },
    prices: [],
  };
  let afterAction = () => {};
  w.onAction = (fn) => (afterAction = fn);
  const act = (name) => afterAction(name);
  w.kc = {
    feePct: FEE,
    tradeBalances: async () => ({ USDT: w.trade.USDT, ETN: w.trade.ETN }),
    balances: async (type) => ({ ...w[type] }),
    book: async () => ({ asks: w.asks.map((a) => [...a]), bids: [[0.0009, 1e9]] }),
    rules: async () => RULES,
    ioc: async ({ side, size, price, clientOid }) => {
      assert.equal(side, "buy");
      if (w.orders.has(clientOid)) throw new Error("duplicate clientOid");
      w.prices.push(price);
      let want = size * w.partial;
      let dealSize = 0, dealFunds = 0;
      for (const lvl of w.asks) {
        if (lvl[0] > price || want <= 0) break;
        const q = Math.min(lvl[1], want);
        dealSize += q;
        dealFunds += q * lvl[0];
        lvl[1] -= q;
        want -= q;
      }
      w.asks = w.asks.filter((l) => l[1] > 0);
      const fee = dealFunds * (FEE / 100);
      if (dealFunds + fee > w.trade.USDT + 1e-9) throw new Error("insufficient USDT");
      w.trade.USDT -= dealFunds + fee;
      w.trade.ETN += dealSize;
      const o = { orderId: `o${w.orders.size}`, done: true, dealSize, dealFunds, fee, feeCurrency: "USDT" };
      w.orders.set(clientOid, o);
      w.calls.ioc++;
      act("ioc");
      return o;
    },
    orderByClientOid: async (oid) => w.orders.get(oid) || null,
    deposits: async () => w.deposits.map((d) => ({ ...d })),
    innerTransfer: async ({ currency, from, to, amount, clientOid }) => {
      if (w.transfers.has(clientOid)) throw new Error("duplicate clientOid");
      if (w[from][currency] + 1e-9 < amount) throw new Error(`insufficient ${currency} in ${from}`);
      w.transfers.add(clientOid);
      w[from][currency] -= amount;
      w[to][currency] += amount;
      w.calls.transfer++;
      act("transfer");
    },
    usdcSize: (a) => a,
    convertUsdc: async (size, oid) => {
      if (w.orders.has(oid)) throw new Error("duplicate clientOid");
      w.trade.USDC -= size;
      const o = { orderId: `c${w.orders.size}`, done: true, dealSize: size, dealFunds: size * 0.999, fee: 0, feeCurrency: "USDT" };
      w.trade.USDT += o.dealFunds;
      w.orders.set(oid, o);
      w.calls.convert++;
      act("convert");
      return o;
    },
    withdraw: async ({ address, amount }) => {
      if (w.noPerm) throw new Error("KuCoin 400007: no permission");
      w.main.ETN -= amount + 308;
      const id = `w${w.withdrawals.length}`;
      w.withdrawals.push({ id, address, amount, fee: 308, status: "PROCESSING" });
      w.calls.withdraw++;
      act("withdraw");
      return id;
    },
    withdrawals: async () => w.withdrawals.map((x) => ({ ...x })),
    withdrawRules: async () => ({ fee: 308, min: 500, enabled: true }),
    depositAddress: async () => ({ address: "0x000000000000000000000000000000000000dE90" }),
  };
  w.chain = {
    walletUsdc: async () => w.walletUsdc,
    pendingNonce: async () => w.nonce,
    latestNonce: async () => w.nonce,
    signBridge: async ({ amountUsd, nonce }) => ({ hash: `0xhash-${nonce}-${amountUsd}`, raw: JSON.stringify({ amountUsd, nonce }), feeEtn: 64 }),
    broadcast: async (raw) => {
      const { amountUsd, nonce } = JSON.parse(raw);
      const hash = `0xhash-${nonce}-${amountUsd}`;
      if (w.mined.has(hash)) throw new Error("already known");
      if (nonce < w.nonce) throw new Error("nonce too low");
      w.walletUsdc -= amountUsd;
      w.nonce++;
      w.mined.set(hash, { status: 1 });
      w.deposits.push({ id: `d${w.deposits.length}`, amount: amountUsd, status: "SUCCESS" });
      w.main.USDC += amountUsd;
      w.calls.broadcast++;
      act("broadcast");
    },
    receipt: async (hash) => w.mined.get(hash) || null,
  };
  return w;
}

const TO = "0x1111111111111111111111111111111111111111";
function books(over = {}) {
  return {
    budgetEtn: 100000,
    realizedGainEtn: 0,
    lots: [],
    gap: { stables: { USDT: 50, USDC: 400 }, depositsUsd: { USDT: 50, USDC: 400 }, depositEtn: 450000, gainEtn: 0, seedEtn: 0 },
    hedgeLive: { stables: { USDT: 0, USDC: 0 } },
    cu: { lots: [], cash: { USDT: 0, USDC: 0 }, gainEtn: 0 },
    manualBuys: { runs: [] },
    ...over,
  };
}

function startRun(state, w, usd = 250, maxPrice = 0.0011) {
  state.manualBuys.runs.push(newRun({ id: "t1", usd, to: TO, maxPrice, startKucoinUsdt: w.trade.USDT, at: new Date(0).toISOString() }));
}

/** Runs until done, restarting from the last SAVED books whenever the fake process "dies". */
async function runWithCrashes(w, state0, { crashAt = [], maxPrice = 0.0011, checkFails = () => false } = {}) {
  let persisted = structuredClone(state0);
  let actions = 0;
  const crashSet = new Set(crashAt);
  w.onAction(() => {
    actions++;
    if (crashSet.has(actions)) throw new Error("CRASH");
  });
  let checks = 0;
  for (let round = 0; round < 20; round++) {
    const state = structuredClone(persisted);
    const ctx = {
      state,
      save: async (s) => {
        persisted = structuredClone(s);
      },
      check: async () => {
        if (checkFails(++checks)) throw new LeaseLostError("lost");
      },
      kc: w.kc,
      chain: w.chain,
      etnPerUsd: 1000,
      maxPrice,
      now: () => 1e12,
      sleep: async () => {},
      cfg: { arrivalTimeoutMs: 0 },
    };
    try {
      const r = await runManualBuy(ctx);
      if (r.status === "done" || r.status === "stopped") return { r, state: persisted, rounds: round };
    } catch (err) {
      if (err.message !== "CRASH") throw err;
    }
  }
  throw new Error("never finished");
}

const spent = (run) => run.buy1.spentUsd + run.buy2.spentUsd;
const bought = (run) => run.buy1.etn + run.buy2.etn;

test("a clean run: USDT float ends where it started, one withdrawal of only the ETN bought, spend ≤ --usd", async () => {
  const w = world();
  const s = books();
  startRun(s, w);
  const { r, state } = await runWithCrashes(w, s);
  assert.equal(r.status, "done");
  const run = state.manualBuys.runs[0];
  assert.ok(spent(run) <= 250 + 1e-9);
  assert.ok(w.trade.USDT >= 100 - 0.01, `KuCoin USDT ended at ${w.trade.USDT}`);
  assert.ok(w.trade.USDT <= 100 + 1, `KuCoin USDT ended at ${w.trade.USDT}`);
  assert.equal(w.withdrawals.length, 1);
  assert.equal(w.withdrawals[0].address, TO);
  assert.equal(w.withdrawals[0].amount, Math.floor(bought(run) - 308));
  assert.ok(w.trade.ETN + w.main.ETN >= 5000 - 1, "the bot's own KuCoin ETN isn't withdrawn");
  assert.equal(w.calls.broadcast, 1);
  assert.equal(activeRun(state), null);
});

test("the books: the bridge is money taken out (gap book + money put in), not a trading loss", async () => {
  const w = world();
  const s = books();
  startRun(s, w);
  const { state } = await runWithCrashes(w, s);
  assert.equal(state.gap.stables.USDC, 150);
  assert.equal(state.gap.depositEtn, 450000 - 250 * 1000);
  assert.equal(state.realizedGainEtn, 0);
  assert.equal(state.cu.gainEtn, 0);
  // what the wallet reconcile compares: wallet USDC less its books is unchanged
  assert.equal(w.walletUsdc - state.gap.stables.USDC, 500 - 400);
});

test("a crash after every single outside action never repeats an order, the bridge or the withdrawal", async () => {
  // count the actions of a clean run, then crash after each one in turn
  const w0 = world();
  const s0 = books();
  startRun(s0, w0);
  await runWithCrashes(w0, s0);
  const n = Object.values(w0.calls).reduce((a, b) => a + b, 0);
  assert.ok(n >= 6);
  for (let k = 1; k <= n; k++) {
    const w = world();
    const s = books();
    startRun(s, w);
    const { r, state } = await runWithCrashes(w, s, { crashAt: [k] });
    const run = state.manualBuys.runs[0];
    assert.equal(r.status, "done", `crash after action ${k}`);
    assert.equal(w.calls.broadcast, 1, `crash ${k}: bridged once`);
    assert.equal(w.calls.withdraw, 1, `crash ${k}: withdrew once`);
    assert.equal(w.calls.convert, 1, `crash ${k}: converted once`);
    assert.ok(spent(run) <= 250 + 1e-9, `crash ${k}: spent ${spent(run)}`);
    assert.ok(Math.abs(w.withdrawals[0].amount - Math.floor(bought(run) - 308)) < 1e-9, `crash ${k}`);
    // the fake's own ETN bought equals the books' (no order lost or counted twice)
    const etnFilled = [...w.orders.values()].filter((o) => o.orderId.startsWith("o")).reduce((a, o) => a + o.dealSize, 0);
    assert.ok(Math.abs(etnFilled - bought(run)) < 1e-6, `crash ${k}: filled ${etnFilled} vs booked ${bought(run)}`);
    assert.equal(state.gap.stables.USDC, 150, `crash ${k}: booked once`);
  }
});

test("partial fills keep buying within the budget, and never over it", async () => {
  const w = world({ partial: 0.5 });
  const s = books();
  startRun(s, w);
  const { state } = await runWithCrashes(w, s);
  const run = state.manualBuys.runs[0];
  assert.ok(run.buy1.attempts.length > 2);
  assert.ok(run.buy1.spentUsd <= run.buy1.budget + 1e-9);
  assert.ok(run.buy2.spentUsd <= run.buy2.budget + 1e-9);
  assert.ok(spent(run) <= 250);
});

test("the price cap holds: no order above it; capped step 1 bridges only what it spent and reports the rest", async () => {
  const w = world({ asks: [[0.0009, 20000], [0.0013, 1e9]] });
  const s = books();
  startRun(s, w, 250, 0.001);
  const { r, state } = await runWithCrashes(w, s, { maxPrice: 0.001 });
  const run = state.manualBuys.runs[0];
  assert.equal(r.status, "done");
  assert.ok(w.prices.every((p) => p <= 0.001), `prices ${w.prices}`);
  assert.ok(Math.abs(bought(run) - 20000) < 1e-6);
  assert.ok(run.bridge.amountUsd < 20, `bridged ${run.bridge.amountUsd}`);
  assert.ok(run.unspentUsd > 230);
  assert.ok(w.trade.USDT >= 100 - 0.01, "the float is repaid");
});

test("the cap stopping step 4 keeps the run open with its funds held; a re-run with a higher cap finishes it", async () => {
  const w = world({ asks: [[0.001, 100500], [0.00105, 1e9]] }); // step 1 fills under the cap; step 4 runs out of it
  const s = books();
  startRun(s, w, 250, 0.001);
  const first = await runWithCrashes(w, s, { maxPrice: 0.001 });
  const run1 = first.state.manualBuys.runs[0];
  assert.equal(first.r.status, "stopped");
  assert.match(first.r.message, /price cap/);
  assert.equal(w.withdrawals.length, 0);
  const res = manualBuyReserve(first.state);
  assert.ok(res.ETN > 50000 && res.USDT > 100, JSON.stringify(res));
  const second = await runWithCrashes(w, first.state, { maxPrice: 0.0011 });
  const run = second.state.manualBuys.runs[0];
  assert.equal(second.r.status, "done");
  assert.ok(bought(run) > bought(run1));
  assert.ok(spent(run) <= 250);
  assert.equal(w.withdrawals.length, 1);
  assert.equal(w.calls.broadcast, 1);
});

test("owed dollars are never spent: short of free USDC, nothing is bridged", async () => {
  const w = world({ walletUsdc: 300 });
  const s = books({ lots: [{ id: 1, status: "open", stable: "USDC", stableAmount: 60, etnSold: 60000 }], cu: { lots: [{ id: 2, kind: "sellFirst", stable: "USDC", usd: 40, etn: 40000 }], cash: { USDT: 0, USDC: 0 }, gainEtn: 0 } });
  assert.equal(owedToLots(s, "USDC"), 100);
  assert.equal(freeStable(s, "USDC", 300), 200);
  startRun(s, w);
  const { r } = await runWithCrashes(w, s);
  assert.equal(r.status, "stopped");
  assert.match(r.message, /free USDC/);
  assert.equal(w.calls.broadcast, 0);
  assert.equal(w.walletUsdc, 300);
});

test("a lost lease stops the run at once: nothing after it is placed", async () => {
  const w = world();
  const s = books();
  startRun(s, w);
  await assert.rejects(runWithCrashes(w, s, { checkFails: (n) => n >= 2 }), LeaseLostError);
  assert.ok(w.calls.ioc <= 1);
  assert.equal(w.calls.broadcast, 0);
  assert.equal(w.calls.withdraw, 0);
});

test("no withdraw permission: the ETN is left in Main with instructions, and a re-run closes the run once it's sent by hand", async () => {
  const w = world({ noPerm: true });
  const s = books();
  startRun(s, w);
  const first = await runWithCrashes(w, s);
  assert.equal(first.r.status, "stopped");
  assert.match(first.r.message, /by hand/);
  const run = first.state.manualBuys.runs[0];
  assert.ok(w.main.ETN >= run.withdraw.amount + 308);
  assert.equal(manualBuyReserve(first.state).ETNMain, bought(run), "still held from the bot, in Main");
  const again = await runWithCrashes(w, first.state);
  assert.equal(again.r.status, "stopped");
  w.withdrawals.push({ id: "manual1", address: TO, amount: run.withdraw.amount, status: "SUCCESS" });
  const done = await runWithCrashes(w, again.state);
  assert.equal(done.r.status, "done");
});

test("manualBuyReserve + lessManualBuyReserve: the bot never sees a run's KuCoin funds", () => {
  const s = books();
  s.manualBuys.runs.push({ ...newRun({ id: "x", usd: 250, to: TO, maxPrice: 1, startKucoinUsdt: 100, at: "" }), buy1: { etn: 90000, spentUsd: 99, done: true }, bridge: { mined: true, amountUsd: 250 } });
  assert.deepEqual(manualBuyReserve(s), { USDC: 250, USDT: 0, ETN: 90000, ETNMain: 0 });
  const seen = lessManualBuyReserve({ trade: { USDT: 1, USDC: 0, ETN: 95000 }, main: { USDT: 0, USDC: 250, ETN: 0 } }, manualBuyReserve(s));
  assert.equal(seen.main.USDC, 0); // not swept or converted as a round trip's
  assert.equal(seen.trade.ETN, 5000); // not swept, hedged or withdrawn
  s.manualBuys.runs[0].status = "done";
  assert.deepEqual(manualBuyReserve(s), { USDC: 0, USDT: 0, ETN: 0, ETNMain: 0 });
  const tradeOnly = lessManualBuyReserve({ trade: { USDT: 10, ETN: 100 } }, { USDC: 5, USDT: 50, ETN: 30 });
  assert.deepEqual(tradeOnly.trade, { USDT: 0, ETN: 70 });
});

test("bookWithdrawal: gap book first, then hedge dollars, then the catch-up pot; no gain total moves", () => {
  const s = books({ gap: { stables: { USDC: 100 }, depositsUsd: { USDC: 100 }, depositEtn: 100000, gainEtn: 5, seedEtn: 0 }, hedgeLive: { stables: { USDC: 100 } }, cu: { lots: [], cash: { USDC: 100 }, funded: 100, gainEtn: 7 } });
  const split = bookWithdrawal(s, "USDC", 250, 1000);
  assert.deepEqual([split.fromGap, split.fromHedge, split.fromPot, split.unbooked], [100, 100, 50, 0]);
  assert.equal(s.gap.stables.USDC, 0);
  assert.equal(s.gap.depositEtn, 0);
  assert.equal(s.hedgeLive.stables.USDC, 0);
  assert.equal(s.cu.cash.USDC, 50);
  assert.equal(s.gap.gainEtn, 5);
  assert.equal(s.cu.gainEtn, 7);
});

test("the wallet reconcile waits while a signed bridge isn't booked yet", () => {
  const s = books();
  s.manualBuys.runs.push({ ...newRun({ id: "x", usd: 1, to: TO, maxPrice: 1, at: "" }), bridge: { hash: "0x1", mined: false } });
  assert.equal(manualBridgeUnbooked(s), true);
  s.manualBuys.runs[0].booked = { fromGap: 1 };
  assert.equal(manualBridgeUnbooked(s), false);
});

test("--to: must be a plain wallet, not the bot or a known contract/exchange address", () => {
  const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
  const bot = "0x2222222222222222222222222222222222222222";
  const known = [{ address: "0x3333333333333333333333333333333333333333", label: "KuCoin's ETN deposit address" }];
  assert.match(toAddressProblem("0x12", { isAddress, botWallet: bot }), /not a valid/);
  assert.match(toAddressProblem(bot, { isAddress, botWallet: bot }), /bot wallet/);
  assert.match(toAddressProblem(known[0].address, { isAddress, botWallet: bot, known }), /KuCoin/);
  assert.match(toAddressProblem(TO, { isAddress, botWallet: bot, known, code: "0x6080" }), /contract/);
  assert.equal(toAddressProblem(TO, { isAddress, botWallet: bot, known }), null);
});

test("planCappedBuy never prices above the cap and budgets the fee in", () => {
  const p = planCappedBuy({ asks: [[0.0009, 1000], [0.0015, 1e9]], budgetUsd: 100, maxPrice: 0.001, feePct: FEE, rules: RULES });
  assert.ok(p.price <= 0.001);
  assert.ok(p.size * p.price * (1 + FEE / 100) <= 100);
  assert.equal(planCappedBuy({ asks: [[0.0011, 1e9]], budgetUsd: 100, maxPrice: 0.001, feePct: FEE, rules: RULES }).capped, true);
});

test("a signed bridge whose nonce another transaction used is known never to have happened: signed again, sent once", async () => {
  const w = world();
  const s = books();
  startRun(s, w);
  const run = s.manualBuys.runs[0];
  run.buy1 = { budget: 99.99, spentUsd: 99.9, etn: 99600, attempts: [], done: true, capped: false };
  w.trade.USDT -= 99.9;
  w.trade.ETN += 99600;
  run.bridge = { amountUsd: 250, depositAddress: "0xdep", nonce: 5, hash: "0xhash-5-250", raw: JSON.stringify({ amountUsd: 250, nonce: 5 }), feeEtn: 64, signedAt: new Date(0).toISOString(), mined: false };
  const { r, state } = await runWithCrashes(w, s);
  assert.equal(r.status, "done");
  assert.equal(w.calls.broadcast, 1);
  assert.equal(state.manualBuys.runs[0].bridge.nonce, 7);
  assert.equal(w.walletUsdc, 250);
});

test("withdrawal stage: the run's ETN in Main is hidden from Main only — the round trip can't sweep it, the bot's Trade ETN is untouched", () => {
  // the live case on 2027-01-01: 321,311 bought and moved to Main; 755 of it already swept back to Trade
  const s = books();
  s.manualBuys.runs.push({ ...newRun({ id: "myctmybt", usd: 250, to: TO, maxPrice: 0.00079, at: "" }), buy1: { etn: 133356, spentUsd: 103.02, done: true }, buy2: { etn: 187955, spentUsd: 146.25, done: true }, withdraw: { status: "manual", amount: 321002, fee: 308.13 } });
  const seen = lessManualBuyReserve({ trade: { USDT: 103.73, USDC: 0.0066, ETN: 106510 }, main: { USDT: 0, USDC: 0, ETN: 320556 } }, manualBuyReserve(s));
  assert.equal(seen.main.ETN, 0, "nothing in Main for the round trip to sweep");
  assert.equal(seen.trade.ETN, 106510, "the bot's own Trade ETN is what it sees");
  // the old ordering (trade first) left 105,755 of the run's ETN visible in Main
  assert.ok(seen.main.ETN < 100);
});

test("the summary never says 'withdrew' before the withdrawal is sent", async () => {
  const w = world({ noPerm: true });
  const s = books();
  startRun(s, w);
  const { state } = await runWithCrashes(w, s);
  const { summary } = await import("../services/etnManualBuy.js");
  assert.match(summary(state.manualBuys.runs[0]), /NOT withdrawn yet/);
  assert.doesNotMatch(summary(state.manualBuys.runs[0]), /withdrew/);
});

test("a withdrawal KuCoin's cap split in two still closes the run (the live case), and is reported as the total", async () => {
  const w = world({ noPerm: true });
  const s = books();
  startRun(s, w);
  const first = await runWithCrashes(w, s);
  const run = first.state.manualBuys.runs[0];
  assert.match((await runWithCrashes(w, first.state)).r.message, /in one go/);
  const a = Math.floor(run.withdraw.amount * 0.73);
  w.withdrawals.push({ id: "k1", address: TO.toLowerCase(), amount: a, fee: 308.13, status: "SUCCESS" });
  assert.equal((await runWithCrashes(w, first.state)).r.status, "stopped", "one part alone doesn't close it");
  w.withdrawals.push({ id: "k2", address: TO, amount: run.withdraw.amount - a - 400, fee: 308.13, status: "SUCCESS" });
  const done = await runWithCrashes(w, first.state);
  assert.equal(done.r.status, "done");
  const wd = done.state.manualBuys.runs[0].withdraw;
  assert.equal(wd.id, "k1,k2");
  assert.equal(wd.withdrawnEtn, run.withdraw.amount - 400);
  assert.match(done.r.message, /fees 616\.26/);
  assert.deepEqual(manualBuyReserve(done.state), { USDC: 0, USDT: 0, ETN: 0, ETNMain: 0 });
});
