// backend/services/etnBotHistory.js
//
// Hourly balance snapshots of the ETN accumulator bot (ETN, USDT, USDC across the bot wallet and the
// exchanges), kept for HISTORY_DAYS in R2 for the ETN Bot tab's chart. The bot keeps only current balances,
// so the history starts when this first runs. "Total in ETN" is a simple sum: every asset converted at the
// bot's price EMA (not the mark-to-market figure, which also values open lots and the catch-up pot).
import { getBotReport } from "./etnBotReport.js";
import { getBotHistory, setBotHistory, getGainAnchor, setGainAnchor } from "../state/etnAccumulatorBotState.js";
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

// ---- Real gain: the change in the balance since the start, less money put in, plus money taken out ----
//
// The balance alone jumps with every deposit and withdrawal, so it can't show whether the bot made
// money. Gain = total now - total at the start (the first snapshot from ETN_BOT_GAIN_SINCE, saved
// once so it outlives the rolling window) - money put in since + money taken out since. The start
// matters because the bot trades on the owner's own exchange accounts, which already held ETN.
// Money in and out is read on-chain since the start:
//   - ETN, USDT and USDC moved between the bot wallet and the owner's wallets (ETN_BOT_OWNER_WALLETS)
//   - ETN sent into the exchange accounts' deposit addresses (ETN_BOT_EXCHANGE_DEPOSIT_ADDRESSES) by
//     anyone but the bot wallet: put in
//   - ETN from the exchanges' hot wallets (ETN_BOT_EXCHANGE_HOT_WALLETS) to the owner's wallets: taken out
// Stablecoin moves are valued in ETN at the nearest snapshot's price. Not seen: stablecoin moved straight
// to or from an exchange, and exchange withdrawals to wallets not in ETN_BOT_OWNER_WALLETS.

const DEFAULT_OWNER_WALLETS = "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099,0x2871835ca982f248f61c3a1995931e205c9d5243";
const DEFAULT_GAIN_SINCE = "2026-10-23T00:00:00.000Z"; // the live bot's launch; earlier moves were setup tests
// HTX: 0x2228 (the owner's long-standing deposit address), 0x436e, 0xc998; KuCoin: 0xccb2.
const DEFAULT_EXCHANGE_DEPOSITS =
  "0x22284a16827cf19fd35fda7d182fb0a1ee4b0c83,0xccb2e2c6a5915dcb6c236778c1236a0cbdfcbf58,0x436e957c7cf1c213f81a7b2bf541d92460f427ec,0xc99867e847a36d579487f38b1a5a0acd7b3e5395";
// HTX, KuCoin: where the exchanges' withdrawals come from.
const DEFAULT_EXCHANGE_HOT = "0x203529b532d96aa792edd7f6db6b7c1376da8131,0x92f0bac0f513ccafc2b4101365e2d1afcf9874e4";
const FLOWS_TTL_MS = 60 * 60 * 1000;
const MAX_PAGES = 200;

const addressList = (value) =>
  String(value || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
export const ownerWallets = () => addressList(process.env.ETN_BOT_OWNER_WALLETS || DEFAULT_OWNER_WALLETS);
export const exchangeDeposits = () => addressList(process.env.ETN_BOT_EXCHANGE_DEPOSIT_ADDRESSES ?? DEFAULT_EXCHANGE_DEPOSITS);
export const exchangeHotWallets = () => addressList(process.env.ETN_BOT_EXCHANGE_HOT_WALLETS ?? DEFAULT_EXCHANGE_HOT);

const botWallet = () => (process.env.ETN_BOT_WALLET || "0xa48Bc549a329EEd01E491C7CD950857A8ae56E73").toLowerCase();
const gainSince = () => process.env.ETN_BOT_GAIN_SINCE || DEFAULT_GAIN_SINCE;

const units = (raw, decimals) => {
  try {
    return Number(ethers.formatUnits(BigInt(raw || 0), decimals));
  } catch {
    return 0;
  }
};

async function walkPages(path, fetchJson, sinceMs, onItem, query = {}) {
  let next = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const qs = new URLSearchParams({ ...query, ...(next || {}) }).toString();
    const data = await fetchJson(qs ? `${path}?${qs}` : path);
    for (const item of data?.items || []) {
      if (Date.parse(item.timestamp) < sinceMs) return;
      onItem(item);
    }
    next = data?.next_page_params;
    if (!next) return;
  }
  throw new Error(`more than ${MAX_PAGES} pages at ${path}`);
}

/** Money put in (+) and taken out (-), oldest first: [{ at, asset: "ETN"|"USDT"|"USDC", amount, via }]. */
export async function fetchOwnerFlows({
  fetchJson = fetchBlockscoutJson,
  wallet = botWallet(),
  owners = ownerWallets(),
  deposits = exchangeDeposits(),
  hotWallets = exchangeHotWallets(),
  since = gainSince(),
} = {}) {
  const me = wallet.toLowerCase();
  const own = new Set(owners.map((a) => a.toLowerCase()));
  const sinceMs = Date.parse(since);
  const flows = [];
  const push = (at, asset, from, to, amount) => {
    if (!(amount > 0)) return;
    if (from === me && own.has(to)) flows.push({ at, asset, amount: -amount, via: "bot wallet" });
    else if (to === me && own.has(from)) flows.push({ at, asset, amount, via: "bot wallet" });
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
  // Straight into the exchange accounts, from anyone but the bot (the bot's own deposits are just moves).
  for (const dep of deposits) {
    await walkPages(`/addresses/${dep}/transactions`, fetchJson, sinceMs, (t) => {
      if (t.status !== "ok" || t.to?.hash?.toLowerCase() !== dep || t.from?.hash?.toLowerCase() === me) return;
      const amount = units(t.value, 18);
      if (amount > 0) flows.push({ at: t.timestamp, asset: "ETN", amount, via: "exchange deposit" });
    }, { filter: "to" });
  }
  // Exchange withdrawals to the owner's wallets.
  const hot = new Set(hotWallets.map((a) => a.toLowerCase()));
  if (hot.size) {
    for (const owner of own) {
      await walkPages(`/addresses/${owner}/transactions`, fetchJson, sinceMs, (t) => {
        if (t.status !== "ok" || !hot.has(t.from?.hash?.toLowerCase())) return;
        const amount = units(t.value, 18);
        if (amount > 0) flows.push({ at: t.timestamp, asset: "ETN", amount: -amount, via: "exchange withdrawal" });
      }, { filter: "to" });
    }
  }
  return flows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The first snapshot at or after `since`: the balance the gain is measured from. */
export function pickAnchor(rows, since) {
  const sinceMs = Date.parse(since);
  const row = rows.find((r) => Date.parse(r.at) >= sinceMs);
  return row ? { since, at: row.at, totalEtn: row.totalEtn } : null;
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

/** The rows with `gainEtn` (total - total at the anchor - put in + taken out since) added, plus the
 * totals. Rows before the anchor get gainEtn null. */
export function withRealGain(rows, flows, anchor) {
  const anchorMs = Date.parse(anchor.at);
  const valued = flowsInEtn(flows, rows).filter((f) => Date.parse(f.at) > anchorMs);
  let i = 0;
  let net = 0;
  const out = rows.map((r) => {
    const t = Date.parse(r.at);
    if (t < anchorMs) return { ...r, gainEtn: null };
    while (i < valued.length && Date.parse(valued[i].at) <= t) net += valued[i++].etn;
    return { ...r, gainEtn: r.totalEtn - anchor.totalEtn - net };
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

/** The saved start balance, or the first snapshot from ETN_BOT_GAIN_SINCE (then saved, so the gain keeps
 * its starting point after that snapshot leaves the rolling window). Picked again if the date changes. */
async function resolveAnchor(mode, rows) {
  const since = gainSince();
  try {
    const saved = await getGainAnchor(mode);
    if (saved && saved.since === since) return saved;
  } catch (err) {
    console.error("⚠️  ETN bot gain anchor read failed:", err.message);
  }
  const anchor = pickAnchor(rows, since);
  if (anchor) await setGainAnchor(mode, anchor).catch((err) => console.error("⚠️  ETN bot gain anchor save failed:", err.message));
  return anchor;
}

/** The saved snapshots for the bot's current mode, within HISTORY_DAYS, each with its real gain. */
export async function getHistory() {
  const { mode } = readConfig();
  const cutoff = Date.now() - HISTORY_DAYS * DAY_MS;
  const all = await getBotHistory(mode);
  const flows = await cachedOwnerFlows();
  const anchor = flows ? await resolveAnchor(mode, all) : null;
  // Gain is worked out over every saved row (for prices), then cut to the window.
  const gain = anchor ? withRealGain(all, flows, anchor) : null;
  const rows = (gain ? gain.rows : all).filter((r) => Date.parse(r.at) >= cutoff);
  return {
    mode,
    everyMs: SNAPSHOT_EVERY_MS,
    rows,
    gain: gain ? { putInEtn: gain.putInEtn, takenOutEtn: gain.takenOutEtn, since: anchor.at, startEtn: anchor.totalEtn, flows: gain.flows } : null,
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
