// backend/services/etnManualBuy.js
//
// The core of scripts/buyEtnOnKucoin.js: turn $N of the bot wallet's free USDC into ETN on KuCoin, fast,
// for the owner — ETN withdrawn to the owner's holding wallet — leaving KuCoin's USDT where it started.
//
//   1. buy1     buy ETN now with USDT already in KuCoin's trading account (the bot's float), up to $N
//   2. bridge   $N of USDC (or, if the price cap stopped step 1, just what step 1 spent) to KuCoin's Base
//               deposit address over Hyperlane — the same route the round trip uses (utils/etnKucoinBridge.js)
//   3. arrive   wait for KuCoin to credit it; move it Main -> Trade; convert USDC -> USDT
//   4. buy2     buy the rest with the converted USDT — after first repaying step 1's USDT to the float, so
//               KuCoin's USDT ends where it started and the total spent on ETN stays under $N
//   5. withdraw the ETN this run bought (never any other), in ONE withdrawal, less KuCoin's fee, to --to
//
// Every ETN purchase is an IOC LIMIT buy priced from the live book and never above maxPrice (no market buys
// of ETN); the fee is budgeted in, so spend never passes the step's budget. When the cap stops a step the
// run reports the unspent dollars and stops cleanly (after step 1: it bridges only what was spent and
// finishes; in step 4: the run stays open, its funds held, and a re-run carries on).
//
// RESUMABLE. The run lives in state.manualBuys.runs and is saved before and after every step that moves
// money: each order's clientOid (an order that may have gone through is looked up by it, never placed
// again), the bridge transaction signed up front (its hash is known before it's sent; a re-run re-sends
// the SAME signed transaction, or — if its nonce was used by another — knows it never happened), the
// deposit credited, the conversion's clientOid, the withdrawal (looked up in KuCoin's history; retried only
// when KuCoin's balance proves it wasn't taken).
//
// BOOKS. The USDC leaving the wallet is money TAKEN OUT, not a trading loss (bookWithdrawal): it comes off
// the wallet-backed books in the order the bot's own reconcile uses for a shortfall — the gap book first
// (as a negative deposit at the moment's ETN value, so "money put in" falls too), then the hedge dollars,
// then the catch-up pot (and its funded total). No gain total moves. While a run is open, manualBuyReserve
// tells the bot which KuCoin funds are the run's, so it never converts, sweeps, hedges or arbitrages them.
import { buyLegOrder, netFill } from "./cexArbStrategy.js";
import { applyGapDeposit } from "./etnGapStrategy.js";

export const MANUAL_BUY_DEFAULTS = {
  chain: "etnevm",
  maxAttempts: 12, // IOC attempts per buy step
  maxZeroFills: 3, // IOCs in a row that filled nothing -> stop the step
  arrivalTimeoutMs: 45 * 60000, // how long one run waits for the bridge to be credited before stopping (re-run to keep waiting)
  pollMs: 20000,
  feeSlack: 1.0005, // budget headroom on top of the taker fee (rounding)
  convertFeePct: 0.15, // USDC -> USDT conversion cost allowed for when the bridge only repays step 1 (KuCoin ~0.1% taker + spread)
};

const round2 = (n) => Math.floor(n * 100 + 1e-6) / 100;
const roundUp2 = (n) => Math.ceil(n * 100 - 1e-6) / 100;

// ---- pure helpers -----------------------------------------------------------------------------------

/** Dollars owed to open lots in one stablecoin: ladder lots' stableAmount + sell-first lots' usd. */
export function owedToLots(state, stable) {
  const ladder = (state.lots || []).filter((l) => l.status === "open" && l.stable === stable).reduce((s, l) => s + (l.stableAmount || 0), 0);
  const sellFirst = (state.cu?.lots || []).filter((l) => l.kind === "sellFirst" && l.stable === stable).reduce((s, l) => s + (l.usd || 0), 0);
  return ladder + sellFirst;
}

/** The wallet's free stablecoin: what it holds less what open lots are owed. */
export function freeStable(state, stable, walletHeld) {
  return walletHeld - owedToLots(state, stable);
}

/** The open (not finished) manual-buy run, or null. */
export const activeRun = (state) => (state?.manualBuys?.runs || []).find((r) => r.status !== "done") || null;

/**
 * KuCoin funds that belong to open manual-buy runs, which the bot must treat as not its own:
 *   USDC  bridged (mined) and not yet converted — on its way, in Main or in Trade
 *   USDT  converted and not yet spent on ETN, less what repaid step 1's use of the bot's float
 *   ETN   bought and not yet withdrawn (in Trade, or moved to Main for the withdrawal)
 */
export function manualBuyReserve(state) {
  // ETN: bought, still in Trade. ETNMain: moved to Main for the withdrawal — it's
  // taken off Main ONLY, so the round trip never sweeps it back to Trade.
  const out = { USDC: 0, USDT: 0, ETN: 0, ETNMain: 0 };
  for (const r of (state?.manualBuys?.runs || []).filter((x) => x.status !== "done")) {
    const bridged = r.bridge?.mined ? r.bridge.amountUsd : 0;
    if (bridged && !r.convert?.done) out.USDC += bridged;
    if (r.convert?.done) out.USDT += Math.max(0, (r.convert.usdtGot || 0) - (r.buy1?.spentUsd || 0) - (r.buy2?.spentUsd || 0));
    const w = r.withdraw?.status;
    const bought = (r.buy1?.etn || 0) + (r.buy2?.etn || 0);
    if (w === "requesting" || w === "manual") out.ETNMain += bought;
    else if (!(w === "requested" || w === "done")) out.ETN += bought;
  }
  return out;
}

/** True while an open run's bridge has been signed (it may be sent or mined) but not yet booked: the wallet's
 * USDC and the books may disagree by its amount until the script books it, so the bot's wallet reconcile
 * waits (as it does for a gap rebalance in flight) instead of booking the gap as "missing" money. */
export function manualBridgeUnbooked(state) {
  return (state?.manualBuys?.runs || []).some((r) => r.status !== "done" && r.bridge && !r.bridge.skipped && !r.booked);
}

/** Balances with a manual-buy reserve taken out. `accounts` = { trade, main } (either may be missing): the
 * reserve comes off Main first for USDC (deposits land there), off Trade first for USDT and ETN. Numbers
 * never go below 0. Returns a new object of the same shape. */
export function lessManualBuyReserve(accounts, reserve) {
  const out = { trade: accounts.trade ? { ...accounts.trade } : undefined, main: accounts.main ? { ...accounts.main } : undefined };
  const take = (cur, order) => {
    let left = reserve[cur] || 0;
    for (const a of order) {
      if (!out[a] || left <= 0 || !(cur in out[a])) continue;
      const t = Math.min(left, Math.max(0, out[a][cur] || 0));
      out[a][cur] = (out[a][cur] || 0) - t;
      left -= t;
    }
  };
  take("USDC", ["main", "trade"]);
  take("USDT", ["trade", "main"]);
  take("ETN", ["trade", "main"]);
  // The withdrawal's ETN, in Main: off Main only (never spilling into Trade, which is the bot's).
  const inMain = reserve.ETNMain || 0;
  if (out.main && "ETN" in out.main && inMain > 0) out.main.ETN -= Math.min(inMain, Math.max(0, out.main.ETN || 0));
  return out;
}

/** Money taken out of the wallet's books (mutates): `usd` of `stable` off the gap book (at etnPerUsd, so the
 * money put in falls by its ETN value), then the hedge dollars, then the catch-up pot. What no book holds
 * (wallet stablecoin the bot hadn't booked yet) is reported as unbooked. Returns the split. */
export function bookWithdrawal(state, stable, usd, etnPerUsd) {
  let left = usd;
  const split = { fromGap: 0, fromHedge: 0, fromPot: 0, unbooked: 0, etnValue: usd * etnPerUsd };
  if (state.gap?.stables && left > 0) {
    const before = state.gap.stables[stable] || 0;
    const take = Math.min(before, left);
    if (take > 0) applyGapDeposit(state.gap, stable, -take, -take * etnPerUsd);
    split.fromGap = take;
    left -= take;
  }
  if (state.hedgeLive?.stables && left > 0) {
    const take = Math.min(Math.max(0, state.hedgeLive.stables[stable] || 0), left);
    state.hedgeLive.stables[stable] -= take;
    split.fromHedge = take;
    left -= take;
  }
  if (state.cu?.cash && left > 0) {
    const take = Math.min(Math.max(0, state.cu.cash[stable] || 0), left);
    state.cu.cash[stable] -= take;
    if (take > 0) {
      const covered = Math.min(take, state.cu.fundedEtnUsd || 0);
      if (covered > 0 && state.cu.fundedEtnUsd > 0) {
        state.cu.fundedEtn = (state.cu.fundedEtn || 0) * (1 - covered / state.cu.fundedEtnUsd);
        state.cu.fundedEtnUsd -= covered;
      }
      state.cu.funded = Math.max(0, (state.cu.funded || 0) - take);
    }
    split.fromPot = take;
    left -= take;
  }
  split.unbooked = Math.max(0, left);
  return split;
}

/** Whether `to` may receive the ETN: a plain address, not the bot wallet, not a known contract/exchange
 * address, no contract code. Returns the problem, or null. */
export function toAddressProblem(to, { isAddress, botWallet, known = [], code = "0x" }) {
  if (!to || !isAddress(to)) return `--to ${to ?? "(missing)"} is not a valid address`;
  const lc = to.toLowerCase();
  if (/^0x0{40}$/.test(lc)) return "--to is the zero address";
  if (botWallet && lc === botWallet.toLowerCase()) return "--to is the bot wallet — the ETN would just become the bot's again";
  const hit = known.find((k) => k.address && k.address.toLowerCase() === lc);
  if (hit) return `--to is ${hit.label}`;
  if (code && code !== "0x") return "--to is a contract, not a wallet";
  return null;
}

/** One IOC buy within budget and never above maxPrice, from the live asks: { size, price } or { capped } /
 * { tooSmall }. Uses the hedges' buyLegOrder with a break-even equal to the cap. */
export function planCappedBuy({ asks, budgetUsd, maxPrice, feePct, rules, slack = MANUAL_BUY_DEFAULTS.feeSlack }) {
  const best = Number(asks?.[0]?.[0]);
  if (!(best > 0)) return { tooSmall: true, reason: "no asks" };
  if (best > maxPrice) return { capped: true, reason: `best ask ${best} is above the ${maxPrice} cap` };
  const fee = (feePct / 100 + 1) * slack - 1; // as a % below
  const budget = budgetUsd;
  const breakEvenEtn = budget / ((1 + fee) * maxPrice);
  const o = buyLegOrder({ asks, budgetUsd: budget, breakEvenEtn, feePct: fee * 100, rules });
  if (!o) return { tooSmall: true, reason: "what's left is below KuCoin's minimum order" };
  return { size: o.size, price: Math.min(o.price, maxPrice) };
}

// ---- the run ---------------------------------------------------------------------------------------

export class StopRun extends Error {
  constructor(msg, { clean = true } = {}) {
    super(msg);
    this.name = "StopRun";
    this.clean = clean;
  }
}

/** A new run record. */
export function newRun({ id, usd, to, maxPrice, startKucoinUsdt, at }) {
  return {
    id,
    usd,
    to,
    maxPrice,
    createdAt: at,
    status: "active",
    startKucoinUsdt,
    buy1: { budget: null, spentUsd: 0, etn: 0, attempts: [], done: false, capped: false },
    bridge: null,
    arrival: null,
    transfer: null,
    convert: null,
    buy2: { budget: null, spentUsd: 0, etn: 0, attempts: [], done: false, capped: false },
    withdraw: null,
    log: [],
  };
}

/**
 * Runs (or resumes) the open run until it's done or a step has to wait/stop. Everything outside is
 * injected (ctx):
 *   state                the live books (mutated; ctx.save persists them)
 *   save(state)          persist (throws on failure)
 *   check()              the lease check before every action (throws to stop)
 *   kc                   KuCoin: tradeBalances, balances(type), book, rules, ioc, orderByClientOid,
 *                        deposits(currency, startAt), innerTransfer, convertUsdc(size, clientOid),
 *                        withdraw, withdrawals(currency, startAt), withdrawRules(currency, chain),
 *                        depositAddress(currency, chain), feePct
 *   chain                signBridge({ amountUsd, depositAddress, nonce }) -> { hash, raw, feeEtn }, broadcast(raw),
 *                        receipt(hash) -> { status } | null, latestNonce(), pendingNonce(), walletUsdc()
 *   etnPerUsd            ETN per dollar now (booking the withdrawal)
 *   maxPrice             this invocation's price cap (a re-run may change it)
 *   now(), sleep(ms), log(text), cfg
 * Returns { status: "done" | "waiting" | "stopped", message }.
 */
export async function runManualBuy(ctx) {
  const cfg = { ...MANUAL_BUY_DEFAULTS, ...(ctx.cfg || {}) };
  const run = activeRun(ctx.state);
  if (!run) throw new Error("no open manual-buy run");
  const log = (t) => {
    ctx.log?.(t);
    run.log = [...(run.log || []), `${new Date(ctx.now()).toISOString()} ${t}`].slice(-60);
  };
  const save = async () => ctx.save(ctx.state);
  run.maxPrice = ctx.maxPrice ?? run.maxPrice;
  ctx.cfgResolved = cfg;
  try {
    if (!run.buy1.done) await buyStep(ctx, run, "buy1", cfg, log, save);
    if (!run.bridge && run.buy1.done) await startBridge(ctx, run, cfg, log, save);
    if (run.bridge && !run.bridge.mined && !run.bridge.skipped) await finishBridge(ctx, run, log, save);
    if (run.bridge?.mined && !run.arrival) await waitArrival(ctx, run, cfg, log, save);
    if (run.arrival && !run.transfer?.done) await moveToTrade(ctx, run, log, save);
    if (run.transfer?.done && !run.convert?.done) await convert(ctx, run, log, save);
    if (!run.bridge?.skipped && run.convert?.done && !run.buy2.done) {
      if (run.buy2.budget == null) {
        // Repay what step 1 took from the bot's float first; the rest buys ETN.
        run.buy2.budget = round2(Math.max(0, run.convert.usdtGot - run.buy1.spentUsd));
        await save();
      }
      run.buy2.capped = false; // a re-run tries again (perhaps with a new --max-price)
      await buyStep(ctx, run, "buy2", cfg, log, save);
      if (run.buy2.capped) {
        const left = run.buy2.budget - run.buy2.spentUsd;
        throw new StopRun(`the price cap stopped the buy with $${left.toFixed(2)} unspent (kept on KuCoin for this run). Re-run — with the same or a higher --max-price — to finish; the ETN bought so far stays on KuCoin until then, held for this run.`);
      }
    }
    if ((run.buy2.done || run.bridge?.skipped) && run.withdraw?.status !== "done") await withdrawStep(ctx, run, cfg, log, save);
    run.status = "done";
    run.doneAt = new Date(ctx.now()).toISOString();
    await save();
    return { status: "done", message: summary(run) };
  } catch (err) {
    if (err instanceof StopRun) {
      run.stopReason = err.message;
      await save().catch(() => null);
      return { status: err.clean ? "stopped" : "waiting", message: err.message };
    }
    throw err;
  }
}

export function summary(run) {
  const etn = (run.buy1.etn || 0) + (run.buy2.etn || 0);
  const spent = (run.buy1.spentUsd || 0) + (run.buy2.spentUsd || 0);
  return `bought ${Math.round(etn).toLocaleString("en-US")} ETN for $${spent.toFixed(2)} (avg ${(spent / Math.max(etn, 1e-9)).toPrecision(4)} incl. fee)${run.withdraw?.amount ? (run.withdraw.status === "requested" || run.withdraw.status === "done" ? `; withdrew ${Math.round(run.withdraw.withdrawnEtn ?? run.withdraw.amount).toLocaleString("en-US")} ETN to ${run.to} (fee${run.withdraw.feesEtn ? `s ${run.withdraw.feesEtn}` : ` ${run.withdraw.fee}`} ETN)` : `; NOT withdrawn yet: ${Math.round(run.withdraw.amount).toLocaleString("en-US")} ETN to go to ${run.to}`) : ""}${run.unspentUsd > 0 ? `; $${run.unspentUsd.toFixed(2)} not spent (price cap)` : ""}`;
}

async function buyStep(ctx, run, key, cfg, log, save) {
  const b = run[key];
  if (b.budget == null) {
    const trade = await ctx.kc.tradeBalances();
    b.budget = round2(Math.max(0, Math.min(run.usd, (trade.USDT || 0) - 0.01)));
    log(`${key}: budget $${b.budget.toFixed(2)} (KuCoin trading USDT ${trade.USDT.toFixed(2)})`);
    await save();
  }
  // An attempt that may have been placed before a restart: look it up by its clientOid first.
  for (const a of b.attempts.filter((x) => x.status === "placing")) {
    await ctx.check();
    const found = await ctx.kc.orderByClientOid(a.clientOid);
    if (found === undefined) throw new StopRun(`couldn't look up order ${a.clientOid} on KuCoin — re-run`, { clean: false });
    if (found && !found.done) throw new StopRun(`order ${a.clientOid} is still working on KuCoin — re-run in a moment`, { clean: false });
    settleAttempt(b, a, found);
    await save();
  }
  const rules = await ctx.kc.rules();
  let zero = 0;
  let tries = 0;
  for (;;) {
    if (tries >= cfg.maxAttempts) {
      b.capped = true;
      log(`${key}: ${tries} orders this run and budget left — stopped`);
      break;
    }
    const left = round2(b.budget - b.spentUsd);
    if (left < Math.max(1, rules.minFunds || 0)) break;
    await ctx.check();
    const book = await ctx.kc.book();
    const p = planCappedBuy({ asks: book.asks, budgetUsd: left, maxPrice: run.maxPrice, feePct: ctx.kc.feePct, rules });
    if (p.capped) {
      b.capped = true;
      log(`${key}: stopped by the price cap — ${p.reason}`);
      break;
    }
    if (p.tooSmall) {
      log(`${key}: ${p.reason}`);
      break;
    }
    const a = { clientOid: `mb-${run.id}-${key}-${b.attempts.length}`, size: p.size, price: p.price, status: "placing", at: new Date(ctx.now()).toISOString() };
    b.attempts.push(a);
    tries += 1;
    await save(); // recorded before it's placed
    const fill = await ctx.kc.ioc({ side: "buy", size: p.size, price: p.price, clientOid: a.clientOid }).catch(async (err) => {
      // Unknown whether it went through: look it up rather than guess.
      const found = await ctx.kc.orderByClientOid(a.clientOid).catch(() => undefined);
      if (found === undefined || (found && !found.done)) throw new StopRun(`order ${a.clientOid} errored (${err.message}) and couldn't be confirmed — re-run to look it up`, { clean: false });
      return found;
    });
    settleAttempt(b, a, fill);
    await save();
    if (b.spentUsd > b.budget + 0.01) throw new Error(`${key} spent $${b.spentUsd.toFixed(4)}, over its $${b.budget} budget — stop and check KuCoin (fees above ${ctx.kc.feePct}%?)`);
    log(`${key}: IOC ${p.size} ETN at ≤ ${p.price} -> ${a.etn} ETN for $${a.usd.toFixed(4)}`);
    zero = a.etn > 0 ? 0 : zero + 1;
    if (zero >= cfg.maxZeroFills) {
      b.capped = true;
      log(`${key}: ${zero} orders in a row filled nothing at or under the cap — stopped`);
      break;
    }
  }
  // Step 1 ends either way (the bridge then repays what it spent). Step 4 stopped by the cap stays open:
  // its dollars are still on KuCoin, held for this run, and a re-run carries on.
  b.done = key === "buy1" || !b.capped;
  if (key === "buy1" && b.capped) run.unspentUsd = round2(run.usd - b.spentUsd);
  if (key === "buy2") run.unspentUsd = b.capped ? round2(b.budget - b.spentUsd) : run.buy1.capped ? run.unspentUsd : 0;
  await save();
}

function settleAttempt(b, a, fill) {
  if (!fill) {
    a.status = "not placed";
    a.etn = 0;
    a.usd = 0;
    return;
  }
  const n = netFill("buy", fill);
  a.status = "done";
  a.etn = Math.max(0, n.etn);
  a.usd = Math.max(0, n.usd);
  a.orderId = fill.orderId || null;
  b.etn += a.etn;
  b.spentUsd += a.usd;
}

async function startBridge(ctx, run, cfg, log, save) {
  // Capped step 1: bridge only what it took from the float (plus the conversion's cost), never more than --usd.
  const amountUsd = run.buy1.capped ? Math.min(run.usd, roundUp2(run.buy1.spentUsd / (1 - cfg.convertFeePct / 100))) : run.usd;
  if (!(amountUsd > 0)) {
    run.bridge = { skipped: true, amountUsd: 0 };
    log("nothing bought and nothing to bridge");
    await save();
    return;
  }
  await ctx.check();
  const free = await ctx.chain.walletUsdc().then((held) => freeStable(ctx.state, "USDC", held));
  if (free + 1e-6 < amountUsd) throw new StopRun(`the wallet's free USDC is $${free.toFixed(2)}, short of the $${amountUsd.toFixed(2)} to bridge — nothing bridged. Step 1 used $${run.buy1.spentUsd.toFixed(2)} of KuCoin's USDT, which is still to be replaced.`);
  const dep = await ctx.kc.depositAddress("USDC", "base");
  if (!dep?.address) throw new StopRun("KuCoin has no USDC deposit address on Base — create one on KuCoin's Deposit page, then re-run");
  const nonce = await ctx.chain.pendingNonce();
  const signed = await ctx.chain.signBridge({ amountUsd, depositAddress: dep.address, nonce });
  run.bridge = { amountUsd, depositAddress: dep.address, nonce, hash: signed.hash, raw: signed.raw, feeEtn: signed.feeEtn, signedAt: new Date(ctx.now()).toISOString(), mined: false };
  if (run.buy2) run.buy2.capped = false;
  await save(); // the hash is known before anything is sent
  log(`bridge: signed $${amountUsd.toFixed(2)} USDC -> KuCoin (Base), fee ${signed.feeEtn} ETN, tx ${signed.hash}`);
}

async function finishBridge(ctx, run, log, save) {
  const br = run.bridge;
  await ctx.check();
  let rc = await ctx.chain.receipt(br.hash);
  if (!rc) {
    const latest = await ctx.chain.latestNonce();
    if (latest > br.nonce) {
      // Its nonce was used by another transaction, and it isn't mined itself: it can never be.
      log(`bridge: tx ${br.hash} was never mined (nonce ${br.nonce} used by another transaction) — signing again`);
      run.bridge = null;
      await save();
      await startBridge(ctx, run, ctx.cfgResolved, log, save);
      return finishBridge(ctx, run, log, save);
    }
    await ctx.chain.broadcast(br.raw).catch((err) => {
      if (!/already known|nonce too low|known transaction|already imported/i.test(err.message)) throw err;
    });
    br.sentAt = br.sentAt || new Date(ctx.now()).toISOString();
    await save();
    for (let i = 0; i < 40 && !rc; i++) {
      await ctx.sleep(3000);
      rc = await ctx.chain.receipt(br.hash);
    }
    if (!rc) throw new StopRun(`bridge tx ${br.hash} sent but not mined yet — re-run to carry on`, { clean: false });
  }
  if (rc.status !== 1) {
    run.bridge = null;
    await save();
    throw new StopRun(`bridge tx ${br.hash} reverted — nothing bridged; re-run to try again`);
  }
  br.mined = true;
  br.minedAt = new Date(ctx.now()).toISOString();
  br.sentAt = br.sentAt || br.minedAt;
  if (!run.booked) run.booked = { ...bookWithdrawal(ctx.state, "USDC", br.amountUsd, ctx.etnPerUsd), at: br.minedAt };
  await save();
  log(`bridge: mined; books: $${run.booked.fromGap.toFixed(2)} off the gap book, $${run.booked.fromHedge.toFixed(2)} off the hedge dollars, $${run.booked.fromPot.toFixed(2)} off the catch-up pot${run.booked.unbooked > 0 ? `, $${run.booked.unbooked.toFixed(2)} wasn't in any book` : ""}`);
}

async function waitArrival(ctx, run, cfg, log, save) {
  const br = run.bridge;
  const since = Date.parse(br.signedAt) - 10 * 60000;
  const used = new Set((ctx.state.manualBuys?.runs || []).map((r) => r.arrival?.depositId).filter(Boolean));
  const until = ctx.now() + cfg.arrivalTimeoutMs;
  for (;;) {
    await ctx.check();
    const deps = await ctx.kc.deposits("USDC", since);
    const hit = deps.find((d) => d.status === "SUCCESS" && Math.abs(d.amount - br.amountUsd) < 0.000002 && !used.has(String(d.id)));
    if (hit) {
      run.arrival = { depositId: String(hit.id), amount: hit.amount, at: new Date(ctx.now()).toISOString() };
      await save();
      log(`arrive: KuCoin credited $${hit.amount} USDC (deposit ${hit.id})`);
      return;
    }
    if (ctx.now() >= until) throw new StopRun(`the bridged USDC hasn't been credited on KuCoin yet — re-run later to carry on (the bot leaves it alone meanwhile)`, { clean: false });
    await ctx.sleep(cfg.pollMs);
  }
}

async function moveToTrade(ctx, run, log, save) {
  const amount = run.arrival.amount;
  run.transfer = run.transfer || { clientOid: `mb-${run.id}-t`, amount, done: false };
  await save();
  await ctx.check();
  const main = await ctx.kc.balances("main");
  if (main.USDC + 1e-6 < amount) {
    const trade = await ctx.kc.balances("trade");
    if (trade.USDC + 1e-6 >= amount) {
      run.transfer.done = true; // an earlier attempt went through
      await save();
      return;
    }
    throw new StopRun(`KuCoin's Main account holds $${main.USDC} USDC, less than the $${amount} credited — check KuCoin (nothing moved)`, { clean: false });
  }
  await ctx.kc.innerTransfer({ currency: "USDC", from: "main", to: "trade", amount, clientOid: run.transfer.clientOid }).catch((err) => {
    if (!/duplicate|exist/i.test(err.message)) throw err;
  });
  run.transfer.done = true;
  await save();
  log(`arrive: moved $${amount} USDC Main -> Trade`);
}

async function convert(ctx, run, log, save) {
  const c = (run.convert = run.convert || { clientOid: `mb-${run.id}-cv`, size: null, done: false });
  if (c.size == null) {
    c.size = ctx.kc.usdcSize(run.transfer.amount);
    c.status = "placing";
  }
  await save();
  await ctx.check();
  let fill = await ctx.kc.orderByClientOid(c.clientOid);
  if (fill === undefined) throw new StopRun(`couldn't look up the conversion order on KuCoin — re-run`, { clean: false });
  if (!fill) fill = await ctx.kc.convertUsdc(c.size, c.clientOid);
  if (!fill.done) throw new StopRun("the USDC -> USDT conversion is still working on KuCoin — re-run in a moment", { clean: false });
  c.usdtGot = fill.dealFunds - (fill.feeCurrency === "USDT" ? fill.fee : 0);
  c.done = true;
  c.status = "done";
  await save();
  log(`convert: $${c.size} USDC -> $${c.usdtGot.toFixed(4)} USDT`);
}

async function withdrawStep(ctx, run, cfg, log, save) {
  const etn = (run.buy1.etn || 0) + (run.buy2.etn || 0);
  let w = run.withdraw;
  if (!w) {
    const rules = await ctx.kc.withdrawRules("ETN", cfg.chain);
    const amount = Math.floor(etn - rules.fee);
    if (!(etn > 0)) {
      run.withdraw = { status: "done", amount: 0, fee: 0, note: "nothing bought" };
      await save();
      return;
    }
    if (amount < rules.min) throw new StopRun(`bought ${etn} ETN: less its ${rules.fee} ETN fee that's under KuCoin's ${rules.min} ETN withdrawal minimum — withdraw it by hand`);
    w = run.withdraw = { amount, fee: rules.fee, moveOid: `mb-${run.id}-wm`, moved: false, status: "moving", at: new Date(ctx.now()).toISOString() };
    await save();
  }
  if (w.status === "moving") {
    await ctx.check();
    const main = await ctx.kc.balances("main");
    if (main.ETN + 1e-6 < w.amount + w.fee) await ctx.kc.innerTransfer({ currency: "ETN", from: "trade", to: "main", amount: Math.ceil(w.amount + w.fee), clientOid: w.moveOid }).catch((err) => {
      if (!/duplicate|exist/i.test(err.message)) throw err;
    });
    w.status = "requesting";
    w.requestAt = new Date(ctx.now()).toISOString();
    await save();
  }
  if (w.status === "requesting") {
    await ctx.check();
    if (w.triedAt) {
      // A request that may have reached KuCoin: find it in the history, or prove it didn't by the balance.
      const found = (await ctx.kc.withdrawals("ETN", Date.parse(w.triedAt) - 120000)).find((x) => x.address.toLowerCase() === run.to.toLowerCase() && Math.abs(x.amount - w.amount) < 1);
      if (found) {
        w.id = found.id;
        w.status = "requested";
        await save();
      } else {
        const main = await ctx.kc.balances("main");
        if (main.ETN + 1e-6 < w.amount + w.fee) throw new StopRun(`can't tell whether KuCoin took the ${w.amount} ETN withdrawal (it's not in the history, and Main no longer holds it) — check KuCoin's withdrawal history before anything else; this run won't send it again`, { clean: false });
      }
    }
    if (w.status === "requesting") {
      w.triedAt = new Date(ctx.now()).toISOString();
      await save(); // recorded before the request
      try {
        w.id = String(await ctx.kc.withdraw({ currency: "ETN", address: run.to, amount: w.amount, chain: cfg.chain }));
        w.status = "requested";
        await save();
        log(`withdraw: ${w.amount} ETN to ${run.to} (fee ${w.fee} ETN), KuCoin id ${w.id}`);
      } catch (err) {
        if (/400007|permission|withdraw.*(not|disabled)|forbidden|white/i.test(err.message)) {
          w.status = "manual";
          w.error = err.message;
          await save();
          throw new StopRun(`KuCoin refused the withdrawal (${err.message}). Withdraw ${w.amount} ETN by hand from KuCoin's Main account to ${run.to} on Electroneum (ETN-EVM); it's already in Main. Then re-run this command to close the run — the bot leaves that ETN alone until then.`);
        }
        throw err;
      }
    }
  }
  if (w.status === "manual") {
    // ONE withdrawal (each costs KuCoin's ~308 ETN fee): wait for it rather than accept part-withdrawals.
    const sent = (await ctx.kc.withdrawals("ETN", Date.parse(w.at) - 120000)).filter((x) => x.address.toLowerCase() === run.to.toLowerCase() && !/fail|cancel|reject/i.test(x.status || ""));
    // One withdrawal is what's asked for; if KuCoin's cap made it two or more, their total closes the run too.
    const found = sent.find((x) => x.amount >= w.amount * 0.9) || (sent.length > 1 && sent.reduce((a, x) => a + x.amount, 0) >= w.amount * 0.9 ? { id: sent.map((x) => x.id).join(","), amount: sent.reduce((a, x) => a + x.amount, 0), fee: sent.reduce((a, x) => a + (x.fee || 0), 0), count: sent.length } : null);
    if (!found) throw new StopRun(`waiting for the manual withdrawal of the ETN in KuCoin's Main account (~${w.amount} ETN) to ${run.to} (ETN-EVM), in one go — if KuCoin caps it, wait until it allows the full amount; the bot leaves that ETN alone meanwhile. Re-run once it's sent`);
    w.id = found.id;
    if (found.count) {
      w.withdrawnEtn = found.amount;
      w.feesEtn = found.fee;
      log(`withdraw: found ${found.count} withdrawals to ${run.to} totalling ${found.amount} ETN (fees ${found.fee} ETN)`);
    }
    w.status = "requested";
    await save();
  }
  w.status = "done";
  await save();
}
