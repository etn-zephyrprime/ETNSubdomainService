// backend/services/etnBotHistory.js
//
// Hourly balance snapshots of the ETN accumulator bot (ETN, USDT, USDC across the bot wallet and the
// exchanges), kept for HISTORY_DAYS in R2 for the ETN Bot tab's chart. The bot keeps only current balances,
// so the history starts when this first runs. "Total in ETN" is a simple sum: every asset converted at the
// bot's price EMA (not the mark-to-market figure, which also values open lots and the catch-up pot).
import { getBotReport } from "./etnBotReport.js";
import { getBotHistory, setBotHistory } from "../state/etnAccumulatorBotState.js";
import { readConfig, POOLS } from "../utils/etnAccumulatorBot.js";
import { fetchBlockscoutJson } from "../utils/blockscoutClient.js";
import { ethers } from "ethers";

export const HISTORY_DAYS = 90;
export const SNAPSHOT_EVERY_MS = 60 * 60 * 1000;
const CHECK_EVERY_MS = 10 * 60 * 1000;
const DAY_MS = 86400000;

/** One snapshot from a bot report, or null if a venue's balance couldn't be read (a partial total would
 * show a false dip). USDC is read from the wallet only: the venues' USDC balances aren't read. */
export function snapshotFromReport(report, at = new Date().toISOString()) {
  if (!report?.wallet || !(report.emaPrice > 0)) return null;
  let etn = report.wallet.etn;
  let usdt = report.wallet.USDT || 0;
  for (const x of Object.values(report.exchanges || {})) {
    if (x.error) return null;
    etn += (x.ETN || 0) + (x.main?.ETN || 0);
    usdt += (x.USDT || 0) + (x.main?.USDT || 0);
  }
  const usdc = report.wallet.USDC || 0;
  return { at, etn, usdt, usdc, totalEtn: etn + (usdt + usdc) / report.emaPrice, emaPrice: report.emaPrice };
}

/** The rows with `snap` added if the newest is at least SNAPSHOT_EVERY_MS old, and rows past HISTORY_DAYS dropped. */
export function appendSnapshot(rows, snap) {
  const nowMs = Date.parse(snap.at);
  const kept = rows.filter((r) => Date.parse(r.at) >= nowMs - HISTORY_DAYS * DAY_MS);
  const newest = kept[kept.length - 1];
  if (newest && nowMs - Date.parse(newest.at) < SNAPSHOT_EVERY_MS) return kept;
  return [...kept, snap];
}

async function recordFromReport(mode, report) {
  const snap = snapshotFromReport(report);
  if (!snap) return;
  const rows = await getBotHistory(mode);
  const next = appendSnapshot(rows, snap);
  if (next.length !== rows.length) await setBotHistory(mode, next);
}

// ---- Real gain: the balance less what the owner put in, plus what they took out ----
//
// The balance alone jumps with every deposit and withdrawal, so it can't show whether the bot made
// money. Owner money is read on-chain: ETN, USDT and USDC moved directly between the bot wallet and
// the owner's wallets (ETN_BOT_OWNER_WALLETS) since ETN_BOT_GAIN_SINCE. Stablecoin moves are
// converted to ETN at the price of the nearest snapshot. Not seen: money the owner moved straight to
// or from an exchange account, or through any other wallet.

const DEFAULT_OWNER_WALLETS = "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099,0x2871835ca982f248f61c3a1995931e205c9d5243";
const DEFAULT_GAIN_SINCE = "2026-10-23T00:00:00.000Z"; // the live bot's launch; earlier moves were setup tests
const FLOWS_TTL_MS = 60 * 60 * 1000;
const MAX_PAGES = 200;

export function ownerWallets() {
  return (process.env.ETN_BOT_OWNER_WALLETS || DEFAULT_OWNER_WALLETS)
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
}

const botWallet = () => (process.env.ETN_BOT_WALLET || "0xa48Bc549a329EEd01E491C7CD950857A8ae56E73").toLowerCase();
const gainSince = () => process.env.ETN_BOT_GAIN_SINCE || DEFAULT_GAIN_SINCE;

const units = (raw, decimals) => {
  try {
    return Number(ethers.formatUnits(BigInt(raw || 0), decimals));
  } catch {
    return 0;
  }
};

async function walkPages(path, fetchJson, sinceMs, onItem) {
  let params = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await fetchJson(`${path}${params}`);
    for (const item of data?.items || []) {
      if (Date.parse(item.timestamp) < sinceMs) return;
      onItem(item);
    }
    const next = data?.next_page_params;
    if (!next) return;
    params = `?${new URLSearchParams(next)}`;
  }
  throw new Error(`more than ${MAX_PAGES} pages at ${path}`);
}

/** The owner's deposits (+) and withdrawals (-), oldest first: [{ at, asset: "ETN"|"USDT"|"USDC", amount }]. */
export async function fetchOwnerFlows({ fetchJson = fetchBlockscoutJson, wallet = botWallet(), owners = ownerWallets(), since = gainSince() } = {}) {
  const me = wallet.toLowerCase();
  const own = new Set(owners.map((a) => a.toLowerCase()));
  const sinceMs = Date.parse(since);
  const flows = [];
  const push = (at, asset, from, to, amount) => {
    if (!(amount > 0)) return;
    if (from === me && own.has(to)) flows.push({ at, asset, amount: -amount });
    else if (to === me && own.has(from)) flows.push({ at, asset, amount });
  };
  await walkPages(`/addresses/${wallet}/transactions`, fetchJson, sinceMs, (t) => {
    if (t.status !== "ok") return;
    push(t.timestamp, "ETN", t.from?.hash?.toLowerCase(), t.to?.hash?.toLowerCase(), units(t.value, 18));
  });
  const stables = Object.fromEntries(Object.entries(POOLS).map(([k, p]) => [p.token.toLowerCase(), { asset: k, decimals: p.decimals }]));
  await walkPages(`/addresses/${wallet}/token-transfers`, fetchJson, sinceMs, (t) => {
    const s = stables[t.token?.address_hash?.toLowerCase() || t.token?.address?.toLowerCase()];
    if (!s) return;
    push(t.timestamp, s.asset, t.from?.hash?.toLowerCase(), t.to?.hash?.toLowerCase(), units(t.total?.value, s.decimals));
  });
  return flows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** A snapshot's ETN price in dollars: the saved EMA, or worked out from its own totals. */
function rowPrice(r) {
  if (r.emaPrice > 0) return r.emaPrice;
  const stableEtn = r.totalEtn - r.etn;
  return stableEtn > 1e-9 && r.usdt + r.usdc > 0 ? (r.usdt + r.usdc) / stableEtn : null;
}

/** The dollar price of ETN nearest in time to `atMs`, or null if no snapshot has one. */
function priceNear(rows, atMs) {
  let best = null;
  let bestDist = Infinity;
  for (const r of rows) {
    const p = rowPrice(r);
    if (!p) continue;
    const d = Math.abs(Date.parse(r.at) - atMs);
    if (d < bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return best;
}

/** Each flow's value in ETN (stablecoins at the nearest snapshot's price). */
export function flowsInEtn(flows, rows) {
  return flows.map((f) => {
    if (f.asset === "ETN") return { ...f, etn: f.amount };
    const price = priceNear(rows, Date.parse(f.at));
    return { ...f, etn: price ? f.amount / price : 0 };
  });
}

/** The rows with `gainEtn` (balance - put in + taken out, up to that row) added, plus the totals. */
export function withRealGain(rows, flows) {
  const valued = flowsInEtn(flows, rows);
  let i = 0;
  let net = 0;
  const out = rows.map((r) => {
    const t = Date.parse(r.at);
    while (i < valued.length && Date.parse(valued[i].at) <= t) net += valued[i++].etn;
    return { ...r, gainEtn: r.totalEtn - net };
  });
  const putInEtn = valued.filter((f) => f.etn > 0).reduce((s, f) => s + f.etn, 0);
  const takenOutEtn = -valued.filter((f) => f.etn < 0).reduce((s, f) => s + f.etn, 0);
  return { rows: out, flows: valued, putInEtn, takenOutEtn };
}

let flowsCache = null; // { at, flows }

async function cachedOwnerFlows() {
  if (flowsCache && Date.now() - flowsCache.at < FLOWS_TTL_MS) return flowsCache.flows;
  try {
    const flows = await fetchOwnerFlows();
    flowsCache = { at: Date.now(), flows };
    return flows;
  } catch (err) {
    console.error("⚠️  ETN bot owner flows failed:", err.message);
    return flowsCache?.flows ?? null; // last good list, or none (no gain line)
  }
}

/** The saved snapshots for the bot's current mode, within HISTORY_DAYS, each with its real gain. */
export async function getHistory() {
  const { mode } = readConfig();
  const cutoff = Date.now() - HISTORY_DAYS * DAY_MS;
  const all = await getBotHistory(mode);
  const flows = await cachedOwnerFlows();
  // Gain is worked out over every saved row (for prices), then cut to the window.
  const gain = flows ? withRealGain(all, flows) : null;
  const rows = (gain ? gain.rows : all).filter((r) => Date.parse(r.at) >= cutoff);
  return {
    mode,
    everyMs: SNAPSHOT_EVERY_MS,
    rows,
    gain: gain ? { putInEtn: gain.putInEtn, takenOutEtn: gain.takenOutEtn, since: gainSince(), flows: gain.flows } : null,
  };
}

/** Records a snapshot hourly while the live bot runs. Started from backend/index.js. */
export function startEtnBotHistory() {
  const { mode } = readConfig();
  if (process.env.ETN_BOT_ENABLED !== "true" || mode !== "live") return;
  const tick = async () => {
    try {
      const report = await getBotReport();
      if (!report.empty) await recordFromReport(mode, report);
    } catch (err) {
      console.error("⚠️  ETN bot balance history failed:", err.message);
    }
  };
  tick();
  setInterval(tick, CHECK_EVERY_MS);
}
