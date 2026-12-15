// backend/scripts/backfillEtnBotHistory.js
//
// One-off: rebuilds the ETN bot's hourly balance history for the HISTORY_DAYS before its live recording
// started, then merges it into the R2 history file. Dry run by default; --write saves it.
// Each balance is replayed backward from today's balance using signed changes:
//   wallet ETN   Blockscout coin-balance-history          wallet USDT/USDC  Blockscout ERC-20 transfers
//   KuCoin       account ledgers (Main + Trading)         HTX               spot account history
// Price is the hourly ETN-USDT close from KuCoin. Usage (from backend/, where the bot's env is set):
//   node scripts/backfillEtnBotHistory.js           print a summary, write nothing
//   node scripts/backfillEtnBotHistory.js --write   save the rows
import dotenv from "dotenv";
import { ethers } from "ethers";
import { getBotReport } from "../services/etnBotReport.js";
import { getBotHistory, setBotHistory } from "../state/etnAccumulatorBotState.js";
import { readConfig, POOLS } from "../utils/etnAccumulatorBot.js";
import { getLedgerChanges } from "../utils/kucoinClient.js";
import { getAccountChanges } from "../utils/htxClient.js";
import { hourlyTimes, balancesBackward, pricesAt, buildRows, mergeRows, HOUR_MS } from "../services/etnBotBackfill.js";
import { HISTORY_DAYS } from "../services/etnBotHistory.js";

dotenv.config();

const WRITE = process.argv.includes("--write");
const EXPLORER = `${process.env.EXPLORER_BASE_URL || "https://blockexplorer.electroneum.com"}/api/v2`;
const WALLET = (process.env.ETN_BOT_WALLET || "0xa48Bc549a329EEd01E491C7CD950857A8ae56E73").toLowerCase();
const DAY_MS = 86400000;
const CANDLE_CHUNK_MS = 1000 * HOUR_MS;
const EXPLORER_PACE_MS = 1100;

// Walks a paginated Blockscout list, newest first. `onItem` returns false to stop (the list only gets older).
// Paced between pages, and retried with backoff on 429 (Blockscout rate-limits the public API).
async function explorerList(path, params, onItem) {
  let next = null;
  do {
    const qs = new URLSearchParams({ ...params, ...(next || {}) }).toString();
    const json = await explorerGet(`${EXPLORER}${path}?${qs}`);
    for (const item of json.items || []) if (onItem(item) === false) return;
    next = json.next_page_params;
    if (next) await new Promise((r) => setTimeout(r, EXPLORER_PACE_MS));
  } while (next);
}

async function explorerGet(url, tries = 6) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt >= tries) throw new Error(`Blockscout returned ${res.status} for ${url.split("?")[0]}`);
    await new Promise((r) => setTimeout(r, EXPLORER_PACE_MS * 2 ** attempt));
  }
}

async function walletEtnChanges(startMs) {
  const out = [];
  await explorerList(`/addresses/${WALLET}/coin-balance-history`, {}, (item) => {
    const t = Date.parse(item.block_timestamp);
    if (t < startMs) return false;
    out.push({ t, d: Number(ethers.formatEther(item.delta)) });
  });
  return out;
}

// Token changes for the wallet, keyed by stablecoin: { USDT: [{t,d}], USDC: [...] }.
async function walletStableChanges(startMs) {
  const byToken = new Map(Object.entries(POOLS).map(([k, p]) => [p.token.toLowerCase(), k]));
  const out = { USDT: [], USDC: [] };
  await explorerList(`/addresses/${WALLET}/token-transfers`, { type: "ERC-20" }, (item) => {
    const t = Date.parse(item.timestamp);
    if (t < startMs) return false;
    const key = byToken.get((item.token?.address_hash || "").toLowerCase());
    if (!key) return;
    const amount = Number(ethers.formatUnits(item.total.value, Number(item.total.decimals)));
    const to = (item.to?.hash || "").toLowerCase();
    const from = (item.from?.hash || "").toLowerCase();
    if (to === WALLET && from !== WALLET) out[key].push({ t, d: amount });
    else if (from === WALLET && to !== WALLET) out[key].push({ t, d: -amount });
  });
  return out;
}

// KuCoin's hourly ETN-USDT candles, as { t, close } where t is when the candle closed (so no price is used early).
async function hourlyCloses(startMs, endMs) {
  const out = [];
  for (let s = startMs; s < endMs; s += CANDLE_CHUNK_MS) {
    const e = Math.min(s + CANDLE_CHUNK_MS, endMs);
    const res = await fetch(`https://api.kucoin.com/api/v1/market/candles?type=1hour&symbol=ETN-USDT&startAt=${Math.floor(s / 1000)}&endAt=${Math.floor(e / 1000)}`, { signal: AbortSignal.timeout(15000) });
    const json = await res.json();
    if (json.code !== "200000") throw new Error(`KuCoin candles: ${json.code} ${json.msg || ""}`);
    for (const c of json.data) out.push({ t: Number(c[0]) * 1000 + HOUR_MS, close: Number(c[2]) });
  }
  return out;
}

// KuCoin's own post-entry balances should move by exactly the signed amount, account by account.
// Returns how many entries disagree, so a fee or sign problem shows up before anything is written.
function ledgerMismatches(entries) {
  const byAcct = new Map();
  for (const e of entries) byAcct.set(e.acct, [...(byAcct.get(e.acct) || []), e]);
  let bad = 0;
  for (const list of byAcct.values()) {
    list.sort((a, b) => a.t - b.t);
    for (let i = 1; i < list.length; i++) {
      if (Math.abs(list[i].balance - list[i - 1].balance - list[i].d) > 1e-6) bad++;
    }
  }
  return bad;
}

function sumSeries(...series) {
  return series[0].map((_, i) => series.reduce((s, x) => s + x[i], 0));
}

async function main() {
  const { mode } = readConfig();
  if (mode !== "live") throw new Error(`The backfill targets the live books (ETN_BOT_MODE is "${mode}")`);

  const now = Date.now();
  const start = now - HISTORY_DAYS * DAY_MS;
  const report = await getBotReport();
  if (report.empty) throw new Error("No live books to anchor the backfill on");
  for (const [name, x] of Object.entries(report.exchanges)) {
    if (x.error) throw new Error(`${name} balance unavailable right now (${x.error}) — try again`);
  }

  // Backfill only the hours before the live recorder's first row, so the two never overlap.
  const live = await getBotHistory(mode);
  const firstLive = live.length ? Date.parse(live[0].at) : now;
  const times = hourlyTimes(start, Math.min(firstLive, now) - HOUR_MS);
  if (times.length === 0) throw new Error("No hours to backfill before the live history starts");

  const kc = report.exchanges.kucoin;
  const htx = report.exchanges.htx;
  const kcEtn = kc.ETN + (kc.main?.ETN || 0);
  const kcUsdt = kc.USDT + (kc.main?.USDT || 0);

  const etnWallet = await walletEtnChanges(start);
  const stables = await walletStableChanges(start);
  const [kcEtnLedger, kcUsdtLedger, closes] = await Promise.all([
    getLedgerChanges("ETN", start, now),
    getLedgerChanges("USDT", start, now),
    hourlyCloses(start, now),
  ]);
  // HTX and Blockscout are rate-limited, so their calls run one after the other.
  const htxEtn = await getAccountChanges("ETN", start, now);
  const htxUsdt = await getAccountChanges("USDT", start, now);

  const mismatches = ledgerMismatches(kcEtnLedger) + ledgerMismatches(kcUsdtLedger);
  const etn = sumSeries(
    balancesBackward(report.wallet.etn, etnWallet, times),
    balancesBackward(kcEtn, kcEtnLedger, times),
    balancesBackward(htx.ETN, htxEtn, times),
  );
  const usdt = sumSeries(
    balancesBackward(report.wallet.USDT || 0, stables.USDT, times),
    balancesBackward(kcUsdt, kcUsdtLedger, times),
    balancesBackward(htx.USDT, htxUsdt, times),
  );
  const usdc = balancesBackward(report.wallet.USDC || 0, stables.USDC, times);
  const prices = pricesAt(closes, times);
  const rows = buildRows({ times, etn, usdt, usdc, prices });

  const negative = rows.filter((r) => r.etn < 0 || r.usdt < 0 || r.usdc < 0).length;
  const missingPrice = times.length - rows.length;
  console.log(`Backfill window: ${new Date(start).toISOString()} → ${new Date(Math.min(firstLive, now)).toISOString()}`);
  console.log(`Rows: ${rows.length} (${missingPrice} hours without a candle, skipped)`);
  console.log(`KuCoin ledger entries whose balance doesn't match the signed amount: ${mismatches}`);
  console.log(`Rows with a negative balance: ${negative}`);
  for (const r of [rows[0], rows[rows.length - 1]].filter(Boolean)) {
    console.log(`  ${r.at}  ETN ${Math.round(r.etn)}  USDT ${r.usdt.toFixed(2)}  USDC ${r.usdc.toFixed(2)}  total ${Math.round(r.totalEtn)} ETN`);
  }

  if (mismatches > 0 || negative > 0) {
    console.log("\nNot written: fix the discrepancies above first (fees or signs may differ from the assumed model).");
    return;
  }
  if (!WRITE) {
    console.log("\nDry run: nothing written. Re-run with --write to save.");
    return;
  }
  const merged = mergeRows(rows, live);
  await setBotHistory(mode, merged);
  console.log(`\nWrote ${merged.length} rows to the ${mode} history (${rows.length} backfilled).`);
}

main().catch((err) => {
  console.error("Backfill failed:", err.message);
  process.exitCode = 1;
});
