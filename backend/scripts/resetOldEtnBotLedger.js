// backend/scripts/resetOldEtnBotLedger.js
//
// One-off maintenance of the ETN accumulator bot's LIVE books:
//   1. Lists every open trade — ladder lots, sell-first and buy-first catch-up lots — with its age, ETN,
//      dollars and what it's worth now (live ElectroSwap quotes).
//   2. Writes off open ladder and sell-first lots older than --days (default 3). Sends NO transaction: the
//      lot leaves the books, its dollars join the gap book, and its full ETN is booked as a loss in its own
//      gain total, so the bot's ETN inventory doesn't change (services/etnBotLedgerReset.js explains it).
//      Old buy-first lots are listed and left alone — unless named with --close-buy-first 22,26, which closes
//      them off: their ETN becomes the bot's own, the dollars they owed back are dropped, no gain total moves
//      (services/etnBotLedgerReset.js closeBuyFirstLots).
//   3. Drops closed ladder lots, `recent` entries and balance-history rows older than --days — keeping what
//      a total or a guard still reads (the arbitrage's last 10 trades, the closed-lot count, the history
//      rows the real-gain line values its stablecoin flows with).
//      --keep-history skips this step: the balance chart and the activity lists stay as they are, and only
//      the write-offs (step 2) are applied.
// Budget, every gain and cost total, startedAt, the lot counters and the real-gain start balance are kept.
//
// Dry run by default (prints everything, writes nothing). --apply takes the bot's lease (the bot stands by),
// waits 45 s for a running check to finish, re-reads and re-checks the books, saves a timestamped backup
// to R2, writes, verifies the save, and hands the lease back.
//
// Usage (from backend/, in the Render shell):
//   node scripts/resetOldEtnBotLedger.js [--days 3]
//   node scripts/resetOldEtnBotLedger.js [--days 3] --apply
//   add --keep-history to either to write off old lots without trimming any history
//   add --close-buy-first 22,26 to close off those buy-first lots too
import dotenv from "dotenv";
import { ethers } from "ethers";
import { createRpcProvider } from "../utils/rpcProvider.js";
import { getBotState, setBotState, getBotHistory, setBotHistory, getGainAnchor, backupBotState, forceBotLease, claimBotLease, releaseBotLease } from "../state/etnAccumulatorBotState.js";
import { readConfig, POOLS, WETN, QUOTER } from "../utils/etnAccumulatorBot.js";
import { botEtnInventory, totalAccruedEtn, profitNowEtn, profitFloorBlocks } from "../services/etnAccumulatorStrategy.js";
import { openSellEtn } from "../services/etnCatchupStrategy.js";
import { fetchOwnerFlows } from "../services/etnBotHistory.js";
import { openTrades, planWriteOffs, applyWriteOffs, trimBooks, planHistoryTrim, closeBuyFirstLots } from "../services/etnBotLedgerReset.js";
import { createLeaseKeeper, busyReason, LEASE_SETTLE_MS } from "../services/etnBotMaintenance.js";

dotenv.config();

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const KEEP_HISTORY = args.includes("--keep-history"); // write-offs only: no closed lots, recents or balance-history rows removed
const closeIds = args.includes("--close-buy-first") ? String(args[args.indexOf("--close-buy-first") + 1] || "").split(",").map((x) => Number(x.replace("#", "").trim())).filter((n) => Number.isInteger(n) && n > 0) : [];
const daysArg = args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) : 3;
const MODE = "live";
const etn = (n) => (n == null ? "?" : Math.round(n).toLocaleString("en-US"));
const signed = (n) => (n == null ? "?" : `${n >= 0 ? "+" : "−"}${etn(Math.abs(n))}`);
const usd = (n) => `$${(n || 0).toFixed(2)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160, uint32, uint256)",
  "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160, uint32, uint256)",
];
const floorTo = (n, d) => (Math.floor(n * 10 ** d) / 10 ** d).toFixed(d);

/** Live value of each open trade: sell side (ladder, sell-first) = ETN its dollars buy back now; buy-first =
 * ETN it would take to get its dollars back. Unquotable -> missing. */
async function quoteTrades(provider, trades) {
  const quoter = new ethers.Contract(QUOTER, QUOTER_ABI, provider);
  const out = {};
  for (const t of trades) {
    const p = POOLS[t.stable];
    try {
      if (t.kind === "buyFirst") {
        const r = await quoter.quoteExactOutputSingle.staticCall({ tokenIn: WETN, tokenOut: p.token, amount: ethers.parseUnits(floorTo(t.usd, p.decimals), p.decimals), fee: p.fee, sqrtPriceLimitX96: 0 });
        out[`${t.kind}:${t.id}`] = Number(ethers.formatEther(r.amountIn));
      } else {
        const r = await quoter.quoteExactInputSingle.staticCall({ tokenIn: p.token, tokenOut: WETN, amountIn: ethers.parseUnits(floorTo(t.usd, p.decimals), p.decimals), fee: p.fee, sqrtPriceLimitX96: 0 });
        out[`${t.kind}:${t.id}`] = Number(ethers.formatEther(r.amountOut));
      }
    } catch {
      // left out
    }
  }
  return out;
}

function printTrades(trades, q, days) {
  console.log(`\nOpen trades (${trades.length}):`);
  console.log("  kind        #     stable      ETN         $      opened             age      value now              P/L ETN");
  for (const t of trades) {
    const v = q[`${t.kind}:${t.id}`];
    const value = t.kind === "buyFirst" ? (v ? `needs ${etn(v)} to restore $` : "unquoted") : v ? `buys back ${etn(v)}` : "unquoted";
    const pl = v == null ? null : t.kind === "buyFirst" ? t.etn - v : v - t.etn;
    const old = t.ageDays != null && t.ageDays > days;
    const action = t.kind === "buyFirst" ? (closeIds.includes(t.id) ? "  -> CLOSE OFF (keep the ETN)" : old ? "  (old, left alone)" : "") : old ? "  -> WRITE OFF" : t.ageDays == null ? "  (no open date: kept)" : "";
    console.log(`  ${t.kind.padEnd(10)} ${String(t.id).padStart(4)}   ${t.stable.padEnd(6)} ${etn(t.etn).padStart(9)}  ${usd(t.usd).padStart(9)}   ${(t.openedAt || "?").slice(0, 16).padEnd(17)}  ${t.ageDays == null ? "    ?" : `${t.ageDays.toFixed(1)}d`.padStart(5)}    ${value.padEnd(24)} ${signed(pl).padStart(9)}${action}`);
  }
}

/** The before/after figures: open lots, ETN out vs the catch-up cap, inventory, accumulated, stables, profit now. */
function figures(state, q, cfg) {
  const ladderBack = {}, cuBack = {}, cuNeed = {};
  for (const l of (state.lots || []).filter((x) => x.status === "open")) ladderBack[l.id] = q[`ladder:${l.id}`];
  for (const l of state.cu?.lots || []) (l.kind === "sellFirst" ? cuBack : cuNeed)[l.id] = q[`${l.kind === "sellFirst" ? "sellFirst" : "buyFirst"}:${l.id}`];
  const p = profitNowEtn(state, { ladderBack, cuBack, cuNeed });
  const lotUsd = (k) => (state.lots || []).filter((l) => l.status === "open" && l.stable === k).reduce((s, l) => s + l.stableAmount, 0) + (state.cu?.lots || []).filter((l) => l.kind === "sellFirst" && l.stable === k).reduce((s, l) => s + l.usd, 0);
  return {
    openLadder: (state.lots || []).filter((l) => l.status === "open").length,
    openCu: state.cu?.lots?.length || 0,
    sellOut: openSellEtn(state.cu),
    cap: cfg.cuMaxSellEtn,
    inventory: botEtnInventory(state),
    accumulated: totalAccruedEtn(state),
    gap: { ...(state.gap?.stables || {}) },
    lotUsd: { USDT: lotUsd("USDT"), USDC: lotUsd("USDC") },
    pot: { ...(state.cu?.cash || {}) },
    hedge: { ...(state.hedgeLive?.stables || {}) },
    profit: p,
    floor: cfg.profitFloorEtn > 0 ? profitFloorBlocks(p, cfg.profitFloorEtn) : null,
  };
}

function printFigures(label, f, cfg) {
  console.log(`  ${label}:`);
  console.log(`    open lots: ${f.openLadder} ladder, ${f.openCu} catch-up · sell-first ETN out ${etn(f.sellOut)} of the ${etn(f.cap)} cap (room ${etn(f.cap - f.sellOut)})`);
  console.log(`    ETN inventory ${etn(f.inventory)} · ETN accumulated ${signed(f.accumulated)}`);
  console.log(`    dollars: gap book ${usd(f.gap.USDT)} USDT / ${usd(f.gap.USDC)} USDC · open lots ${usd(f.lotUsd.USDT)} / ${usd(f.lotUsd.USDC)} · catch-up pot ${usd(f.pot.USDT)} / ${usd(f.pot.USDC)} · hedge ${usd(f.hedge.USDT)} / ${usd(f.hedge.USDC)}`);
  console.log(`    profit counting open lots (the profit floor's reading): ${signed(f.profit.profitEtn)} ETN${f.profit.allQuoted ? "" : " (some lots unquoted)"}${f.floor ? ` — floor ${etn(cfg.profitFloorEtn)}: ${f.floor.below ? `BELOW (blocks new ${f.floor.buys && f.floor.sells ? "buys and sells" : f.floor.buys ? "catch-up buys" : "sells"})` : "OK"}` : ""}`);
}

function printTrims(report) {
  for (const r of report) if (r.before) console.log(`    ${r.list.padEnd(20)} ${r.removed} of ${r.before} removed`);
}

async function historyPlan(cutoffMs) {
  const [rows, anchor] = await Promise.all([getBotHistory(MODE), getGainAnchor(MODE)]);
  let flows;
  try {
    flows = await fetchOwnerFlows();
  } catch (err) {
    return { rows, plan: { keep: rows, drop: [], identical: true, reason: `couldn't read the money-in/out flows (${err.message}) — history left alone` } };
  }
  return { rows, plan: planHistoryTrim(rows, flows, anchor, cutoffMs) };
}

async function main() {
  if (!(daysArg > 0)) throw new Error("--days must be a positive number");
  const cfg = readConfig();
  const provider = createRpcProvider();
  const nowMs = Date.now();
  const cutoffMs = nowMs - daysArg * 86400000;
  let state = await getBotState(MODE);
  if (!state) throw new Error("no live books in R2");

  const plan = planWriteOffs(state, { days: daysArg, nowMs });
  const trades = openTrades(state, nowMs);
  const q = await quoteTrades(provider, trades);
  console.log(`ETN bot books (live), updated ${state.updatedAt || "?"} — older than ${daysArg} day(s) = opened before ${new Date(cutoffMs).toISOString().slice(0, 16)}Z`);
  printTrades(trades, q, daysArg);
  const leftOld = plan.keptOldBuyFirst.filter((t) => !closeIds.includes(t.id));
  if (leftOld.length) console.log(`\n  ${leftOld.length} old buy-first lot(s) are listed only: name them with --close-buy-first ${leftOld.map((t) => t.id).join(",")} to close them off (their ETN kept as the bot's own).`);

  const busy = busyReason(state);
  if (busy) console.log(`\n⚠️  The bot is mid-trade: ${busy}. --apply will refuse until that's settled.`);

  const after = structuredClone(state);
  const lossEtn = plan.writeOff.reduce((s, t) => s + t.etn, 0);
  if (plan.writeOff.length) {
    if (!after.gap?.stables) {
      console.log(`\n❌ ${plan.writeOff.length} lot(s) to write off, but there's no gap book to take their dollars:`);
      try {
        applyWriteOffs(after, plan.writeOff);
      } catch (err) {
        console.log(`   ${err.message}`);
      }
      process.exitCode = 1;
      return;
    }
    applyWriteOffs(after, plan.writeOff, { etnValueNow: q });
    console.log(`\nWrite-offs (${plan.writeOff.length}, no transactions): ${etn(lossEtn)} ETN booked as lost; their dollars move into the gap book.`);
    for (const t of plan.writeOff) console.log(`  ${t.kind} #${t.id}: ${etn(t.etn)} ETN -> ${t.kind === "ladder" ? "realizedGainEtn" : "cu.gainEtn"} −${etn(t.etn)}; ${usd(t.usd)} ${t.stable} -> gap book (they'd buy back ${etn(q[`${t.kind}:${t.id}`])} ETN now)`);
  } else {
    console.log(`\nNo ladder or sell-first lot is older than ${daysArg} day(s) — nothing to write off.`);
  }
  let closeEtn = 0;
  if (args.includes("--close-buy-first")) {
    if (!closeIds.length) throw new Error("--close-buy-first needs lot numbers, e.g. --close-buy-first 22,26");
    const closed = closeBuyFirstLots(after, closeIds, { needNow: Object.fromEntries(closeIds.map((id) => [id, q[`buyFirst:${id}`]])) });
    closeEtn = closed.reduce((a, l) => a + l.etn, 0);
    console.log(`\nBuy-first lots closed off (${closed.length}, no transactions): their ${etn(closeEtn)} ETN becomes the bot's own; the dollars they owed back are dropped. No gain total moves.`);
    for (const l of closed) console.log(`  buyFirst #${l.id}: $${l.usd.toFixed(2)} ${l.stable} bought ${etn(l.etn)} ETN on ${String(l.openedAt).slice(0, 10)} — kept (restoring the dollars would have taken ${etn(q[`buyFirst:${l.id}`])} ETN now)`);
  }

  console.log(`\nBefore / after:`);
  const fb = figures(state, q, cfg);
  const fa = figures(after, q, cfg);
  printFigures("before", fb, cfg);
  printFigures("after ", fa, cfg);
  if (Math.abs(fa.inventory - fb.inventory - closeEtn) > 1e-6) throw new Error(`BUG: inventory would change by ${fa.inventory - fb.inventory}, expected ${closeEtn} — not applying`);
  if (Math.abs(fa.accumulated - fb.accumulated + plan.writeOff.reduce((a, t) => a + t.etn, 0)) > 1e-6) throw new Error("BUG: ETN accumulated would move by more than the write-offs — not applying");
  if (closeEtn) console.log(`  The bot can now trade the ${etn(closeEtn)} ETN (ETN held +${etn(closeEtn)}); the profit floor no longer counts these lots' ${signed(-closeIds.reduce((a, id) => a + ((q[`buyFirst:${id}`] || 0) - (state.cu.lots.find((l) => l.id === id)?.etn || 0)), 0))} ETN.`);
  if (fa.floor?.below && !fb.floor?.below) console.log(`  ⚠️  After the write-off the profit floor's reading (${signed(fa.profit.profitEtn)}) is under the ${etn(cfg.profitFloorEtn)} ETN floor: the bot will block new ${fa.floor.buys ? "catch-up buys" : ""}${fa.floor.buys && fa.floor.sells ? " and " : ""}${fa.floor.sells ? "sells" : ""} until it recovers (or ETN_BOT_PROFIT_FLOOR_ETN is lowered).`);

  let trimReport = [];
  let hp = { drop: [] };
  if (KEEP_HISTORY) {
    console.log(`\n--keep-history: closed lots, activity lists and the balance history are left as they are.`);
  } else {
    console.log(`\nTrimming entries older than the cutoff (add --keep-history to skip this):`);
    trimReport = trimBooks(after, cutoffMs);
    printTrims(trimReport);
    const h = await historyPlan(cutoffMs);
    hp = h.plan;
    const rows = h.rows;
    console.log(`    ${"balance history".padEnd(20)} ${hp.drop.length} of ${rows.length} rows removed${hp.reason ? ` — ${hp.reason}` : hp.keep.length > rows.filter((r) => Date.parse(r.at) >= cutoffMs).length ? ` (older rows the real-gain line still reads are kept: ${hp.keep.length - rows.filter((r) => Date.parse(r.at) >= cutoffMs).length})` : ""}`);
  }
  console.log(`  Kept as they are: budget ${etn(state.budgetEtn)} ETN, every gain and cost total (less the write-offs), startedAt ${state.startedAt}, lot counters, the real-gain start balance.`);

  const nothing = !plan.writeOff.length && !closeEtn && !trimReport.some((r) => r.removed) && !hp.drop.length;
  if (nothing) return console.log("\nNothing to change.");
  if (!APPLY) return console.log("\nDry run — nothing written. Run again with --apply to save it.");

  // ---- apply ----
  const runId = `ledger-reset-${new Date().toISOString()}`;
  const lease = createLeaseKeeper({ owner: `maintenance:ledger-reset:${process.pid}`, force: forceBotLease, claim: claimBotLease, release: releaseBotLease });
  await lease.take();
  try {
    console.log(`\nTook the bot's lease; waiting ${LEASE_SETTLE_MS / 1000}s for any check in progress to finish…`);
    await sleep(LEASE_SETTLE_MS);
    await lease.check();
    state = await getBotState(MODE);
    const again = busyReason(state);
    if (again) return console.log(`Stopped: ${again}. Nothing written.`);
    const fresh = planWriteOffs(state, { days: daysArg, nowMs });
    const ids = (p) => p.writeOff.map((t) => `${t.kind}:${t.id}`).sort().join(",");
    if (ids(fresh) !== ids(plan)) return console.log("Stopped: the open lots changed since the dry run above — nothing written; run it again.");
    if (closeIds.some((id) => !state.cu?.lots?.some((l) => l.id === id && l.kind !== "sellFirst"))) return console.log("Stopped: a buy-first lot named in --close-buy-first is no longer open — nothing written.");
    const backupKey = await backupBotState(MODE, state, "ledger-reset");
    console.log(`Backup saved: ${backupKey}`);
    applyWriteOffs(state, fresh.writeOff, { etnValueNow: q });
    if (closeIds.length) closeBuyFirstLots(state, closeIds, { needNow: Object.fromEntries(closeIds.map((id) => [id, q[`buyFirst:${id}`]])) });
    if (!KEEP_HISTORY) trimBooks(state, cutoffMs);
    state.maintenance = [...(state.maintenance || []), { id: runId, at: new Date().toISOString(), script: "resetOldEtnBotLedger", days: daysArg, keepHistory: KEEP_HISTORY, writeOffs: fresh.writeOff.length, buyFirstClosed: closeIds, etnLost: fresh.writeOff.reduce((s, t) => s + t.etn, 0) }].slice(-20);
    await lease.check();
    await setBotState(MODE, state);
    await sleep(2000);
    const saved = await getBotState(MODE);
    if (!(saved.maintenance || []).some((m) => m.id === runId)) throw new Error(`the save didn't stick — nothing changed; the backup is ${backupKey}`);
    console.log("✅ Books saved and verified.");

    if (KEEP_HISTORY) return console.log("Balance history left as it is (--keep-history).");
    // History last (a separate object the hourly snapshot also writes): re-read and re-plan just before writing.
    const { rows: rowsNow, plan: hpNow } = await historyPlan(cutoffMs);
    if (hpNow.drop.length && !hpNow.reason) {
      await lease.check();
      const hKey = await backupBotState(`${MODE}-history`, rowsNow, "ledger-reset");
      console.log(`History backup saved: ${hKey}`);
      await setBotHistory(MODE, hpNow.keep);
      const back = await getBotHistory(MODE);
      console.log(back.length <= hpNow.keep.length + 1 ? `✅ Balance history trimmed: ${rowsNow.length} -> ${back.length} rows.` : `⚠️  Balance history shows ${back.length} rows after the write (the hourly snapshot may have saved meanwhile) — run again to trim it.`);
    } else {
      console.log(`Balance history left as it is${hpNow.reason ? ` (${hpNow.reason})` : ""}.`);
    }
  } finally {
    await lease.release();
    console.log("Lease released — the bot picks up on its next check.");
  }
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exitCode = 1;
});
