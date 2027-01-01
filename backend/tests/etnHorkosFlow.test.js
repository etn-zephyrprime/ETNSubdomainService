// Horkos arbitrage through the whole bot (utils/etnAccumulatorBot.js), LIVE mode against a fake chain: the
// chain runs Horkos' acceptOffer and the router's multicalls (exactInputSingle + unwrapWETH9,
// exactOutputSingle + refundETH) on in-memory balances, and returns receipts with the real events the bot
// reads (WETN Withdrawal, pool Swap). No network, no real transaction.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { createEtnAccumulatorBot, readConfig, POOLS } from "../utils/etnAccumulatorBot.js";
import { HORKOS_ADDRESS, HORKOS_TOKENS } from "../services/etnHorkosStrategy.js";
import { botEtnInventory, totalAccruedEtn } from "../services/etnAccumulatorStrategy.js";

const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77";
const ROUTER = "0x5A3AB7e9f405250B36e7e0a4654c1052EADC1F07";
const ZERO = ethers.ZeroAddress;
const BOT = "0x000000000000000000000000000000000000bEEF";
const STRANGER = "0x1234567890123456789012345678901234567890";
const OWNER = "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099";
const BOLT = HORKOS_TOKENS.BOLT;
const K_MID = 0.00077;
const OFFER_T = "(address maker, uint40 createdAt, uint40 expiresAt, uint16 feeBps, address taker, uint8 status, address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount)";
const iface = new ethers.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160, uint32, uint256)",
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160, uint32, uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function offerCount() view returns (uint256)",
  `function getOffers(uint256[] offerIds) view returns (${OFFER_T}[] out)`,
  "function acceptOffer(uint256 offerId) payable",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function refundETH() payable",
]);
const events = new ethers.Interface([
  "event Withdrawal(address indexed src, uint256 wad)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]);
const GAS = 100000n * 1000000000n; // 0.0001 ETN a transaction
const e18 = (n) => ethers.parseEther(String(n));
const lc = (a) => a.toLowerCase();

let c; // the chain
function newChain() {
  return { native: e18(500000), bolt: 0n, allowance: {}, offers: [], nonce: 0, receipts: new Map(), sent: [], etnPerBolt: 2, stables: { USDT: K_MID, USDC: K_MID }, hold: false };
}
const poolOf = (addr) => Object.entries(POOLS).find(([, p]) => lc(p.pool) === lc(addr) || lc(p.token) === lc(addr))?.[0];
const isBolt = (a) => lc(a) === lc(BOLT.token);
// BOLT <-> ETN at etnPerBolt (raw units both 18 decimals), no price impact.
const boltToEtn = (raw) => (raw * BigInt(Math.round(c.etnPerBolt * 1e6))) / 1000000n;
const etnForBolt = (raw) => (raw * BigInt(Math.round(c.etnPerBolt * 1e6)) + 999999n) / 1000000n;

function view(tx) {
  const f = iface.parseTransaction({ data: tx.data, value: tx.value });
  const enc = (v) => iface.encodeFunctionResult(f.name, v);
  switch (f.name) {
    case "slot0": {
      const sqrt = BigInt(Math.round(Math.sqrt(c.stables[poolOf(tx.to)] / 1e12) * 2 ** 96));
      return enc([sqrt, 0, 0, 1, 1, 0, true]);
    }
    case "quoteExactInputSingle": {
      const q = f.args[0];
      if (isBolt(q.tokenIn)) return enc([boltToEtn(q.amountIn), 0, 0, 0]);
      if (isBolt(q.tokenOut)) return enc([(q.amountIn * 1000000n) / BigInt(Math.round(c.etnPerBolt * 1e6)), 0, 0, 0]);
      const sellEtn = lc(q.tokenIn) === lc(WETN);
      const p = BigInt(Math.round(c.stables[poolOf(sellEtn ? q.tokenOut : q.tokenIn)] * 1e18));
      return enc([sellEtn ? (q.amountIn * p) / 10n ** 30n : (q.amountIn * 10n ** 30n) / p, 0, 0, 0]);
    }
    case "quoteExactOutputSingle": {
      const q = f.args[0];
      if (isBolt(q.tokenOut)) return enc([etnForBolt(q.amount), 0, 0, 0]);
      const p = BigInt(Math.round(c.stables[poolOf(q.tokenOut)] * 1e18));
      return enc([(q.amount * 10n ** 30n) / p, 0, 0, 0]);
    }
    case "balanceOf":
      return enc([isBolt(tx.to) && lc(f.args[0]) === lc(BOT) ? c.bolt : 0n]);
    case "allowance":
      return enc([c.allowance[`${lc(tx.to)}:${lc(f.args[1])}`] || 0n]);
    case "offerCount":
      return enc([BigInt(c.offers.length)]);
    case "getOffers":
      return enc([f.args[0].map((id) => c.offers[Number(id) - 1])]);
    case "acceptOffer":
    case "multicall":
      run(tx, f, { dry: true });
      return f.name === "multicall" ? enc([[]]) : "0x";
    default:
      throw new Error(`unexpected call ${f.name}`);
  }
}

/** Applies (or, dry, only checks) a transaction's effects; returns its logs. Throws like a revert. */
function run(tx, f, { dry = false } = {}) {
  const value = BigInt(tx.value || 0);
  const logs = [];
  const s = dry ? structuredClone({ native: c.native, bolt: c.bolt, offers: c.offers }) : c;
  if (f.name === "approve") {
    if (!dry) c.allowance[`${lc(tx.to)}:${lc(f.args[0])}`] = f.args[1];
    return logs;
  }
  if (f.name === "acceptOffer") {
    const o = s.offers[Number(f.args[0]) - 1];
    if (!o || o.status !== 0) throw new Error("OfferNotOpen");
    const fee = (x) => (x * BigInt(o.feeBps)) / 10000n;
    if (o.buyToken === ZERO) {
      if (value !== o.buyAmount) throw new Error("WrongEtnAmount");
      s.native -= value;
      s.bolt += o.sellAmount - fee(o.sellAmount);
    } else {
      const allowed = c.allowance[`${lc(BOLT.token)}:${lc(HORKOS_ADDRESS)}`] || 0n;
      if (allowed < o.buyAmount || s.bolt < o.buyAmount) throw new Error("ERC20: insufficient allowance/balance");
      s.bolt -= o.buyAmount;
      s.native += o.sellAmount - fee(o.sellAmount);
    }
    s.offers[Number(f.args[0]) - 1] = { ...o, status: 1, taker: BOT };
    return logs;
  }
  if (f.name === "multicall") {
    const [first] = f.args[1].map((d) => iface.parseTransaction({ data: d }));
    const p = first.args[0];
    if (first.name === "exactInputSingle") {
      // BOLT -> WETN into the router, unwrapped to us
      if (s.bolt < p.amountIn) throw new Error("STF");
      const out = boltToEtn(p.amountIn);
      if (out < p.amountOutMinimum) throw new Error("Too little received");
      s.bolt -= p.amountIn;
      s.native += out;
      logs.push({ address: BOLT.pool, ...events.encodeEventLog("Swap", [ROUTER, ROUTER, p.amountIn, -out, 0n, 0n, 0]) });
      logs.push({ address: WETN, ...events.encodeEventLog("Withdrawal", [ROUTER, out]) });
    } else {
      // WETN -> exact BOLT, refund the rest
      const cost = etnForBolt(p.amountOut);
      if (cost > p.amountInMaximum || cost > value) throw new Error("Too much requested");
      s.native -= cost;
      s.bolt += p.amountOut;
      logs.push({ address: BOLT.pool, ...events.encodeEventLog("Swap", [ROUTER, BOT, -p.amountOut, cost, 0n, 0n, 0]) });
    }
    return logs;
  }
  throw new Error(`unexpected send ${f.name}`);
}

const provider = {
  call: async (tx) => view(tx),
  getBalance: async () => c.native,
  getTransactionReceipt: async (h) => c.receipts.get(h) || null,
  getTransactionCount: async () => c.nonce,
};
const wallet = {
  address: BOT,
  provider,
  getAddress: async () => BOT,
  call: async (tx) => view(tx),
  resolveName: async (n) => n,
  async sendTransaction(tx) {
    const f = iface.parseTransaction({ data: tx.data, value: tx.value });
    const logs = run(tx, f);
    c.native -= GAS;
    const hash = ethers.id(`tx${c.nonce}`);
    const nonce = c.nonce++;
    c.sent.push(f.name === "multicall" ? iface.parseTransaction({ data: f.args[1][0] }).name : f.name);
    const receipt = { hash, status: 1, gasUsed: 100000n, gasPrice: 1000000000n, logs: logs.map((l) => ({ ...l, address: l.address })) };
    if (!c.hold) c.receipts.set(hash, receipt);
    return { hash, nonce, wait: async () => receipt };
  },
};

function offer({ maker = STRANGER, taker = ZERO, sell, buy, status = 0, feeBps = 30 }) {
  return { maker, createdAt: 1, expiresAt: 0n, feeBps, taker, status, sellToken: sell[0], buyToken: buy[0], sellAmount: e18(sell[1]), buyAmount: e18(buy[1]) };
}

function harness(over = {}, state = null) {
  const now = new Date().toISOString();
  const books = state || { budgetEtn: 500000, realizedGainEtn: 0, lots: [], ema: K_MID, emaAt: now, samples: 1000, nextLotId: 1, pending: null, tradesByDay: {}, startedAt: now };
  const store = { state: books, get: async () => structuredClone(store.state), set: async (_m, s) => { store.state = structuredClone(s); } };
  const sent = [];
  const cfg = {
    ...readConfig(),
    mode: "live", budgetEtn: 500000, gasReserveEtn: 100, gapEnabled: false, triEnabled: false, cuEnabled: false, cuSellEnabled: false,
    hedgePaper: false, hedgeLive: false, hedgeRebalance: false, arbPaper: false, arbLive: false, cexSweep: false, cexRefill: false,
    opportunityNotify: false, profitFloorEtn: 0, maxTotalEtnOut: 0, cuBigGapReserveEtn: 0, fastMs: 0,
    horkosEnabled: true, horkosLive: true,
    ...over,
    horkos: { minGainEtn: 500, minGainPct: 2, maxEtn: 100000, everyMs: 0, slippageBps: 100, maxTradesPerDay: 10, stuckAlertMs: 0, exclude: [], ...(over.horkos || {}) },
  };
  const bot = createEtnAccumulatorBot({ provider, wallet, cfg, store, owner: "test", alert: { wallets: () => [], chatIdFor: async () => null, send: async (_id, t) => sent.push(t) } });
  return { bot, store, sent };
}

let logs;
const realLog = console.log;
beforeEach(() => {
  c = newChain();
  logs = [];
  console.log = (...a) => logs.push(a.join(" "));
});
afterEach(() => {
  console.log = realLog;
});

test("payEtn: a stranger's offer of BOLT for too little ETN is filled and the BOLT sold — gain booked, inventory up by it", async () => {
  // 20,000 BOLT (worth 40,000 ETN at 2 ETN each) offered for 30,000 ETN
  c.offers.push(offer({ sell: [BOLT.token, 20000], buy: [ZERO, 30000] }));
  const { bot, store, sent } = harness();
  await bot.tick();
  const s = store.state;
  assert.deepEqual(c.sent, ["acceptOffer", "approve", "exactInputSingle"]);
  assert.equal(s.horkosLeg, null);
  assert.equal(s.horkos.fills, 1);
  const expected = 40000 * 0.997 - 30000; // 0.3% fee on the BOLT received
  assert.ok(Math.abs(s.horkos.gainEtn - (expected - 0.0003)) < 0.01, `gain ${s.horkos.gainEtn}`);
  assert.ok(Math.abs(botEtnInventory(s) - (500000 + s.horkos.gainEtn)) < 1e-6);
  assert.ok(Math.abs(totalAccruedEtn(s) - s.horkos.gainEtn) < 1e-6);
  assert.equal(c.bolt, 0n, "no BOLT left over");
  assert.ok(logs.some((t) => /Horkos offer #1 filled/.test(t)), "alerted (logged; Telegram goes to the alert wallets)");
  void sent;
});

test("payToken: an offer selling ETN too cheaply for BOLT — buy the BOLT on ElectroSwap, pay it, keep the difference", async () => {
  // 50,000 ETN offered for 20,000 BOLT (which costs 40,000 ETN)
  c.offers.push(offer({ sell: [ZERO, 50000], buy: [BOLT.token, 20000] }));
  const { bot, store } = harness();
  await bot.tick();
  const s = store.state;
  assert.deepEqual(c.sent, ["exactOutputSingle", "approve", "acceptOffer"]);
  assert.equal(s.horkos.fills, 1);
  const expected = 50000 * 0.997 - 40000;
  assert.ok(Math.abs(s.horkos.gainEtn - (expected - 0.0003)) < 0.01, `gain ${s.horkos.gainEtn}`);
  assert.equal(c.bolt, 0n);
});

test("never fills the owner's own offers, fairly priced ones, or anything while LIVE is off", async () => {
  c.offers.push(offer({ maker: OWNER, sell: [BOLT.token, 20000], buy: [ZERO, 30000] })); // owner's, mispriced
  c.offers.push(offer({ sell: [BOLT.token, 20000], buy: [ZERO, 39800] })); // fair: gain under 2%
  const a = harness();
  await a.bot.tick();
  assert.deepEqual(c.sent, []);
  assert.equal(a.store.state.horkos.fills, 0);

  c = newChain();
  c.offers.push(offer({ sell: [BOLT.token, 20000], buy: [ZERO, 30000] }));
  const b = harness({ horkosLive: false });
  await b.bot.tick();
  assert.deepEqual(c.sent, [], "watching only");
  assert.ok(logs.some((t) => /offer #1 is mispriced/.test(t)));
});

test("an offer reserved for someone else, or over the size limit, isn't filled", async () => {
  c.offers.push(offer({ taker: STRANGER, sell: [BOLT.token, 20000], buy: [ZERO, 30000] }));
  c.offers.push(offer({ sell: [BOLT.token, 200000], buy: [ZERO, 300000] })); // 300k ETN in, over maxEtn
  const { bot, store } = harness();
  await bot.tick();
  assert.deepEqual(c.sent, []);
  assert.match(JSON.stringify(store.state.horkos.lastCheck), /over the 100000 ETN limit/);
});

test("payEtn: BOLT falls after the accept — it's held, never sold below break-even, and sold once it recovers", async () => {
  c.offers.push(offer({ sell: [BOLT.token, 20000], buy: [ZERO, 30000] }));
  const { bot, store } = harness();
  // the price falls between the accept and the sale: make the accept's receipt the moment it drops
  const send = wallet.sendTransaction.bind(wallet);
  wallet.sendTransaction = async (tx) => {
    const r = await send(tx);
    if (c.sent.at(-1) === "acceptOffer") c.etnPerBolt = 1.2; // 20k BOLT now worth ~24k ETN < 30k paid
    return r;
  };
  try {
    await bot.tick();
  } finally {
    wallet.sendTransaction = send;
  }
  let s = store.state;
  assert.equal(s.horkosLeg.stage, "sell");
  assert.deepEqual(c.sent, ["acceptOffer"]);
  assert.ok(Math.abs(botEtnInventory(s) - (500000 - 30000)) < 1e-6, "the ETN paid is out until sold");
  await bot.tick(); // still low: waits
  assert.deepEqual(c.sent, ["acceptOffer"]);
  c.etnPerBolt = 2;
  await bot.tick();
  s = store.state;
  assert.equal(s.horkosLeg, null);
  assert.equal(s.horkos.fills, 1);
  assert.ok(s.horkos.gainEtn > 9000);
});

test("payToken: the offer is cancelled after the BOLT was bought — the BOLT is sold back and the loss booked", async () => {
  c.offers.push(offer({ sell: [ZERO, 50000], buy: [BOLT.token, 20000] }));
  const { bot, store } = harness();
  const send = wallet.sendTransaction.bind(wallet);
  wallet.sendTransaction = async (tx) => {
    const r = await send(tx);
    if (c.sent.at(-1) === "exactOutputSingle") c.offers[0] = { ...c.offers[0], status: 2 }; // maker cancels
    return r;
  };
  try {
    await bot.tick();
  } finally {
    wallet.sendTransaction = send;
  }
  const s = store.state;
  assert.deepEqual(c.sent, ["exactOutputSingle", "approve", "exactInputSingle"]);
  assert.equal(s.horkosLeg, null);
  assert.equal(s.horkos.recent[0].unwound, true);
  assert.ok(s.horkos.gainEtn < 0 && s.horkos.gainEtn > -1, `small loss (rounding + gas): ${s.horkos.gainEtn}`);
  assert.equal(c.bolt, 0n);
});

test("a restart between the two steps resumes the fill without repeating the first", async () => {
  c.offers.push(offer({ sell: [BOLT.token, 20000], buy: [ZERO, 30000] }));
  const { bot, store } = harness();
  // the process "dies" right after the accept is sent: its receipt isn't there yet
  c.hold = true;
  const send = wallet.sendTransaction.bind(wallet);
  let hash;
  wallet.sendTransaction = async (tx) => {
    const r = await send(tx);
    hash = r.hash;
    return { ...r, wait: async () => { throw new Error("process died"); } };
  };
  try {
    await bot.tick();
  } finally {
    wallet.sendTransaction = send;
    c.hold = false;
  }
  assert.equal(store.state.horkosLeg.stage, "accept");
  assert.ok(store.state.horkosLeg.acceptTx?.hash);
  c.receipts.set(hash, { hash, status: 1, gasUsed: 100000n, gasPrice: 1000000000n, logs: [] }); // it mined
  const again = harness({}, store.state);
  await again.bot.tick();
  assert.deepEqual(c.sent, ["acceptOffer", "approve", "exactInputSingle"], "accepted once");
  assert.equal(again.store.state.horkos.fills, 1);
});
