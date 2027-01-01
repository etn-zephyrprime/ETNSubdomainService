// backend/scripts/etnBotStatus.js
//
// Read-only: the ETN accumulator bot's books (utils/etnAccumulatorBot.js) plus live buyback quotes
// for its open lots — how much ETN it has gained, and what it would hold if it closed everything now.
//
// Usage (from backend/):
//   node scripts/etnBotStatus.js           the mode in ETN_BOT_MODE (paper unless set to live)
//   node scripts/etnBotStatus.js --live    the live books
//   node scripts/etnBotStatus.js --paper   the paper books
import dotenv from "dotenv";
import { createRpcProvider } from "../utils/rpcProvider.js";
import { getBotState } from "../state/etnAccumulatorBotState.js";
import { ethers } from "ethers";
import { gatherQuotes, readConfig, POOLS } from "../utils/etnAccumulatorBot.js";
import { summarize, botEtnInventory, totalAccruedEtn } from "../services/etnAccumulatorStrategy.js";
import { catchupContributedEtn } from "../services/etnCatchupStrategy.js";
import { kucoinConfigured, getTradeBalances } from "../utils/kucoinClient.js";
import { htxConfigured, getBalances as htxBalances } from "../utils/htxClient.js";

dotenv.config();

const args = process.argv.slice(2);
const mode = args.includes("--live") ? "live" : args.includes("--paper") ? "paper" : readConfig().mode;
const etn = (n) => Math.round(n).toLocaleString("en-US");

async function main() {
  const state = await getBotState(mode);
  if (!state) {
    console.log(`No ${mode} books yet — the bot hasn't run in ${mode} mode.`);
    return;
  }
  const provider = createRpcProvider();
  const { buyback } = await gatherQuotes(provider, state, readConfig().clipEtn);
  // What stablecoin would buy in ETN right now (one quote per pool for each pile of dollars).
  const quoter = new ethers.Contract(process.env.ELECTROSWAP_V3_QUOTER_ADDRESS || "0xba3CAfCc197E71b9d114E515E75c037dA09A6312", ["function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160, uint32, uint256)"], provider);
  const usdToEtn = async (byStable) => {
    let total = 0;
    for (const [k, p] of Object.entries(POOLS)) {
      const usd = byStable[k] || 0;
      if (usd < 0.01) continue;
      const r = await quoter.quoteExactInputSingle.staticCall({ tokenIn: p.token, tokenOut: "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77", amountIn: ethers.parseUnits((Math.floor(usd * 1e6) / 1e6).toFixed(6), 6), fee: p.fee, sqrtPriceLimitX96: 0 });
      total += Number(ethers.formatEther(r[0]));
    }
    return total;
  };
  const gapStablesEtn = state.gap ? await usdToEtn(state.gap.stables) : 0;
  // KuCoin catch-up: ETN its buy-first lots hold, plus its pot cash and sell-first lots' dollars
  // converted back to ETN; its pot counts as money put in (at the ETN value recorded on arrival — or,
  // for dollars funded before that was recorded, at today's price, flagged as an estimate).
  let catchup = {};
  let cuEstimated = false;
  if (state.cu) {
    const cu = state.cu;
    const dollars = { USDT: cu.cash.USDT || 0, USDC: cu.cash.USDC || 0 };
    for (const l of cu.lots) if (l.kind === "sellFirst") dollars[l.stable] = (dollars[l.stable] || 0) + l.usd;
    const etnPerUsd = (await usdToEtn({ USDT: 10 })) / 10; // today's rate, for any unrecorded deposit value
    cuEstimated = (cu.funded || 0) - (cu.fundedEtnUsd || 0) > 0.01;
    catchup = {
      heldEtn: cu.lots.filter((l) => l.kind !== "sellFirst").reduce((sum, l) => sum + l.etn, 0),
      stablesEtn: await usdToEtn(dollars),
      contributedEtn: catchupContributedEtn(cu, etnPerUsd),
    };
  }
  const s = summarize(state, buyback, gapStablesEtn, catchup);

  // Led by ETN ACCUMULATED: ETN the bot's trades have added, which is what it's for. The stablecoin is
  // working capital, shown in dollars; its ETN value moves with ETN's price and isn't the goal, so the
  // mark-to-market "if everything were converted now" figure is the last line, not the headline.
  const hedgeGainEtn = (state.hedgeLive?.gainEtn || 0) - (state.hedgeLive?.costsEtn || 0); // net of round-trip fees
  const arbGainEtn = (state.cexArb?.gainEtn || 0) - (state.cexArb?.costsEtn || 0); // net of withdrawal fees
  const accumulated = totalAccruedEtn(state);
  const days = Math.max((Date.parse(state.updatedAt) - Date.parse(state.startedAt)) / 86400000, 1 / 24);
  const signed = (n) => `${n >= 0 ? "+" : "−"}${etn(Math.abs(n))}`;
  const deposits = Object.entries(s.gapDepositsUsd || {}).filter(([, v]) => Math.abs(v) >= 0.01);

  console.log(`\nETN accumulator bot — ${mode.toUpperCase()} (since ${state.startedAt.slice(0, 16)}Z, updated ${state.updatedAt.slice(0, 16)}Z)`);
  console.log(`\n  ETN ACCUMULATED:     ${signed(accumulated)} ETN   (${((accumulated / s.budgetEtn) * 100).toFixed(2)}% of the ${etn(s.budgetEtn)} ETN budget, ~${signed(accumulated / days)} ETN/day)`);
  if (state.gap) console.log(`    from gap trades:   ${signed(s.gapGainEtn)} ETN over ${s.gapTrades} trade(s)${state.gap.rebalances ? `, net of ${state.gap.rebalances} book rebalance(s) costing $${state.gap.rebalanceCostUsd.toFixed(2)} (${etn(state.gap.rebalanceCostEtn)} ETN)` : ""}${state.gapRebalancePending ? ` · rebalance in flight: ${state.gapRebalancePending.txHash}` : ""}`);
  if (state.tri) console.log(`    from triangles:    ${signed(s.triGainEtn)} ETN over ${s.triTrades} trade(s)`);
  if (state.horkos) console.log(`    from Horkos fills: ${signed(state.horkos.gainEtn)} ETN over ${state.horkos.fills} fill(s), gas included${state.horkosLeg ? ` — offer #${state.horkosLeg.offerId} between its steps (${state.horkosLeg.stage})` : ""}`);
  if (state.cu) console.log(`    from KuCoin catch-up: ${signed(s.cuGainEtn)} ETN over ${s.cuClosed} closed lot(s)`);
  if (state.hedgeLive) console.log(`    from hedged trades:   ${signed(hedgeGainEtn)} ETN over ${state.hedgeLive.trades} hedge(s), net of round-trip fees`);
  const pf = state.profitFloor;
  if (pf?.floorEtn > 0) console.log(`    profit floor:      ${etn(pf.floorEtn)} ETN — ${signed(pf.profitEtn)} ETN counting open lots (buy side ${signed(pf.buyOpenEtn ?? pf.openEtn)}, sell side ${signed(pf.sellOpenEtn ?? 0)}) at ${(pf.at || "").slice(5, 16)} — ${pf.below ? `BELOW since ${(pf.since || "").slice(5, 16)}: no new ${pf.blockBuys && pf.blockSells ? "lots" : pf.blockBuys ? "buy lots (sells carry on)" : "sell lots (buys carry on)"}` : "OK"}`);
  if (state.cexArb?.trades) console.log(`    from CEX arbitrage:   ${signed(arbGainEtn)} ETN over ${state.cexArb.trades} trade(s) (KuCoin <-> HTX)${state.cexArb.costsEtn ? ", net of withdrawal fees" : ""}`);
  console.log(`    from sell/buyback: ${signed(s.realizedGainEtn)} ETN over ${s.cyclesClosed} cycle(s)`);
  if (s.profitTakenEtn > 0) console.log(`\n  PROFIT TAKEN OUT:    ${etn(s.profitTakenEtn)} ETN   (you withdrew it; ${signed(accumulated - s.profitTakenEtn)} ETN of the profit is still in the bot)`);

  console.log(`\n  ETN held by the bot: ${etn(botEtnInventory(state))} ETN   (budget${state.gap ? ", less the seed," : ""} plus gains${s.lotsOpen ? ", less open lots" : ""}${s.profitTakenEtn > 0 ? ", less profit taken out" : ""})`);
  if (state.gap) {
    const usdt = state.gap.stables.USDT || 0, usdc = state.gap.stables.USDC || 0;
    console.log(`  Working capital:     $${usdt.toFixed(2)} USDT + $${usdc.toFixed(2)} USDC = $${(usdt + usdc).toFixed(2)}   (from the ${etn(s.gapSeedEtn)} ETN seed${deposits.length ? ` + your top-ups of ${deposits.map(([k, v]) => `$${v.toFixed(2)} ${k}`).join(" + ")}` : ""})`);
    if (state.gapLeg) console.log(`  GAP LEG OPEN:        sold ${etn(state.gapLeg.etnSold)} ETN into ${state.gapLeg.dear}; buy leg in ${state.gapLeg.cheap} still to run`);
  }
  console.log(`  Sell/buyback lots:   ${s.lotsOpen}${s.lotsOpen ? `   (${etn(s.openEtnSold)} ETN sold${s.openBuybackEtn != null ? `, would buy back ${etn(s.openBuybackEtn)} now` : ""})` : ""}`);
  console.log(`  Price EMA:           $${state.ema?.toPrecision(4)} over ${state.samples} samples`);
  if (state.pending) console.log(`  PENDING tx:          ${state.pending.kind} ${state.pending.txHash}`);

  if (state.gap?.recent?.length) {
    console.log("\n  Recent gap trades:  sold in   ETN sold    $       ETN back    gain");
    for (const t of state.gap.recent.slice(-10)) console.log(`  ${(t.at || "").slice(5, 16).padEnd(18)} ${t.dear.padEnd(6)} ${etn(t.etnSold).padStart(9)}  ${t.stableReceived.toFixed(2).padStart(6)}  ${etn(t.etnBought).padStart(9)}   ${t.gainEtn >= 0 ? "+" : ""}${etn(t.gainEtn)}`);
  }

  if (state.cu) {
    const cu = state.cu;
    console.log(`\n  KuCoin catch-up pot: $${(cu.cash.USDT || 0).toFixed(2)} USDT + $${(cu.cash.USDC || 0).toFixed(2)} USDC free (target $${(cu.target || 0).toFixed(2)}, funded $${(cu.funded || 0).toFixed(2)}); ${cu.lots.length} open lot(s)`);
    for (const l of cu.lots) {
      const when = `at ${(l.openedAt || "").slice(5, 16)} (ElectroSwap was ${l.lagPct != null ? (l.lagPct >= 0 ? "+" : "") + l.lagPct.toFixed(1) + "%" : "?"} vs KuCoin)`;
      console.log(l.kind === "sellFirst"
        ? `    open #${l.id} (sell first): sold ${etn(l.etn)} ETN for $${l.usd.toFixed(2)} ${l.stable} ${when}`
        : `    open #${l.id}: $${l.usd.toFixed(2)} ${l.stable} -> ${etn(l.etn)} ETN ${when}`);
    }
    for (const r of (cu.recent || []).slice(-10)) console.log(r.kind === "sellFirst"
      ? `    closed #${r.id} (sell first): sold ${etn(r.etnSold)} ETN, bought back ${etn(r.etnBought)} -> ${signed(r.gainEtn)} ETN`
      : `    closed #${r.id}: ${etn(r.etnBought)} ETN in, ${etn(r.etnSold)} sold back for $${r.usdReceived.toFixed(2)} -> ${signed(r.gainEtn)} ETN`);
  }

  if (state.hedgeLive) {
    const hb = state.hedgeLive;
    const usd = (n) => `$${Math.abs(n).toFixed(2)}`;
    console.log(`\n  Hedged trades (LIVE): ${signed(hb.gainEtn)} ETN over ${hb.trades} hedge(s), ${usd(hb.notionalUsd)} traded, since ${hb.since.slice(0, 10)}${hb.pausedReason ? ` — PAUSED: ${hb.pausedReason}` : ""}`);
    if (hb.costsEtn || hb.costsUsd) console.log(`    round-trip costs: ${etn(hb.costsEtn || 0)} ETN (withdrawal + bridge fees)${hb.costsUsd ? ` + ${usd(hb.costsUsd)} (USDC->USDT)` : ""} — net ${signed(hb.gainEtn - (hb.costsEtn || 0))} ETN`);
    console.log(`    wallet: ${signed(hb.walletEtnNet)} ETN net, hedge dollars ${usd(hb.stables.USDT || 0)} USDT + ${usd(hb.stables.USDC || 0)} USDC`);
    console.log(`    KuCoin: ${signed(hb.kucoinEtnNet)} ETN net, ${hb.kucoinUsdNet >= 0 ? "+" : "−"}${usd(hb.kucoinUsdNet)} USDT net`);
    for (const t of hb.inTransit || []) console.log(`    in transit to KuCoin: ${t.currency === "ETN" ? `${etn(t.etn)} ETN` : `${usd(t.usd)} ${t.currency}`} since ${(t.at || "").slice(0, 16)} (${t.tx})`);
    if (state.hedgeLeg) console.log(`    ⚠️ unfinished leg: ${state.hedgeLeg.dir === "sellOnEs" ? `${etn(state.hedgeLeg.esEtn)} ETN sold on ElectroSwap, not yet bought back on KuCoin` : `${etn(state.hedgeLeg.esEtn)} ETN bought on ElectroSwap, not yet sold on KuCoin`} (${state.hedgeLeg.txHash})`);
    if (kucoinConfigured()) {
      const kc = await getTradeBalances().catch((err) => ({ error: err.message }));
      console.log(kc.error ? `    KuCoin balances unavailable: ${kc.error}` : `    KuCoin trading account now: ${etn(kc.ETN)} ETN + ${usd(kc.USDT)} USDT`);
    }
    for (const r of (hb.recent || []).slice(-10)) console.log(`    ${(r.at || "").slice(5, 16)}  ${r.dir === "sellOnEs" ? "sold ES / bought KuCoin" : "bought ES / sold KuCoin"}  ${etn(r.esEtn).padStart(8)} / ${etn(r.kcEtn).padStart(8)} ETN  ${usd(r.esUsd).padStart(8)}  ${signed(r.gainEtn)} ETN`);
  }

  if (state.cexSweep && Object.keys(state.cexSweep).length) {
    const parts = Object.entries(state.cexSweep).map(([v, r]) => `${v === "htx" ? "HTX" : "KuCoin"} ${etn(r.etn)} ETN in ${r.count} withdrawal(s), fees ${etn(r.feesEtn)} ETN, last ${(r.last || "").slice(0, 16)}`);
    console.log(`
  Swept back to the wallet: ${parts.join("; ")}`);
  }

  const rf = state.cexRefill;
  if (rf?.etn?.count || rf?.usdt?.count) {
    console.log("\n  Refills for the CEX arbitrage:");
    if (rf.etn?.count) console.log(`    ETN wallet -> HTX:   ${etn(rf.etn.etn)} ETN in ${rf.etn.count} transfer(s), gas ${rf.etn.gasEtn.toFixed(4)} ETN, last ${(rf.etn.last || "").slice(5, 16)}${rf.etn.pending ? ` — ${etn(rf.etn.pending.etn)} ETN on its way` : ""}`);
    if (rf.usdt?.count) console.log(`    USDT HTX -> KuCoin:  $${rf.usdt.usd.toFixed(2)} in ${rf.usdt.count} withdrawal(s), fees $${rf.usdt.feesUsd.toFixed(2)}, last ${(rf.usdt.last || "").slice(5, 16)}${rf.usdt.pending ? ` — $${rf.usdt.pending.usd.toFixed(2)} on its way` : ""}`);
  }

  if (state.cexArb) {
    const ab = state.cexArb;
    const usd = (n) => `${Math.abs(n).toFixed(2)}`;
    console.log(`
  CEX arbitrage (KuCoin <-> HTX, LIVE): ${signed(ab.gainEtn)} ETN${Math.abs(ab.gainUsd) >= 0.01 ? ` ${ab.gainUsd >= 0 ? "+" : "−"}${usd(ab.gainUsd)}` : ""} over ${ab.trades} trade(s), ${usd(ab.notionalUsd)} traded${ab.paused ? ` — PAUSED: ${ab.paused}` : ""}`);
    if (ab.costsEtn) console.log(`    withdrawal fees: ${etn(ab.costsEtn)} ETN (${ab.manual?.count || 0} manual KuCoin withdrawal(s), ${etn(ab.manual?.etn || 0)} ETN brought home) — net ${signed(ab.gainEtn - ab.costsEtn)} ETN`);
    if (state.arbLeg) console.log(`    ⚠️ unfinished: ${state.arbLeg.stage === "first" ? `first leg on ${state.arbLeg.firstOrder.venue} not yet confirmed (${state.arbLeg.firstOrder.clientOid})` : `second leg on ${state.arbLeg.cex.venue} — ${state.arbLeg.cex.attempts} attempt(s)`}`);
    if (htxConfigured()) {
      const hb = await htxBalances().catch((err) => ({ error: err.message }));
      console.log(hb.error ? `    HTX balances unavailable: ${hb.error}` : `    HTX spot account now: ${etn(hb.ETN)} ETN + ${usd(hb.USDT)} USDT`);
    }
    for (const r of (ab.recent || []).slice(-10)) console.log(`    ${(r.at || "").slice(5, 16)}  buy ${r.buyVenue} / sell ${r.sellVenue}  ${etn(r.etn).padStart(8)} ETN  ${usd(r.usd).padStart(8)}  ${signed(r.gainEtn)} ETN`);
  }

  if (state.tri?.recent?.length) {
    console.log("\n  Recent triangles:   route                 ETN in     ETN out    gain");
    for (const t of state.tri.recent.slice(-10)) console.log(`  ${(t.at || "").slice(5, 16).padEnd(18)} ${t.route.padEnd(20)} ${etn(t.etnIn).padStart(8)}  ${etn(t.etnOut).padStart(9)}   ${signed(t.gainEtn)}`);
  }

  if (state.horkos) {
    const lc = state.horkos.lastCheck;
    if (lc) console.log(`\n  Horkos (last read ${String(lc.at).slice(5, 16)}): ${lc.open} open offer(s); ${lc.candidates.length ? lc.candidates.map((c) => `#${c.id} ${c.side === "payEtn" ? "pay ETN for" : "pay"} ${c.symbol} ${c.gainEtn >= 0 ? "+" : ""}${c.gainEtn} ETN (${c.gainPct}%)${c.blocked ? ` — ${c.blocked}` : " — fillable"}`).join("; ") : "none the bot could fill"}`);
    for (const f of (state.horkos.recent || []).slice(-10)) console.log(`  ${(f.at || "").slice(5, 16).padEnd(18)} offer #${f.offerId} ${f.side === "payEtn" ? "paid ETN, sold" : "bought, paid"} ${f.symbol}${f.unwound ? " (unwound)" : ""}   ${etn(f.etnIn)} in  ${etn(f.etnOut)} out   ${signed(f.gainEtn)}`);
  }

  if (state.lots.length) {
    console.log("\n  #    status  stable   ETN sold     stable   sell price    ETN back   gain");
    for (const l of state.lots.slice(-25)) {
      const back = l.status === "closed" ? l.etnBought : buyback[l.id];
      const gain = back ? `${((back / l.etnSold - 1) * 100).toFixed(1)}%${l.status === "open" ? " (now)" : ""}` : "—";
      console.log(`  ${String(l.id).padEnd(4)} ${l.status.padEnd(7)} ${l.stable.padEnd(6)} ${etn(l.etnSold).padStart(9)}  ${l.stableAmount.toFixed(2).padStart(9)}   ${l.sellPrice.toPrecision(4).padStart(10)}   ${back ? etn(back).padStart(9) : "        —"}   ${gain}`);
    }
  }

  console.log(`\n  (Mark-to-market, moves with ETN's price: converting everything back to ETN right now would leave ${etn(s.etnEquivalentNow)} ETN${s.profitTakenEtn > 0 ? ` (counting the ${etn(s.profitTakenEtn)} you took out)` : ""} against ${etn(s.contributedEtn)} ETN put in — after one-off fees and price impact${state.cu ? `; includes the KuCoin catch-up pot and its open lots${cuEstimated ? " (pot deposits made before 28 Oct valued at today's price)" : ""}` : ""}.)`);
}

main().catch((err) => {
  console.error("❌ ETN bot status failed:", err.message);
  process.exitCode = 1;
});
