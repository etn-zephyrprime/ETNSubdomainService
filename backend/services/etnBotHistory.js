// backend/services/etnBotHistory.js
//
// Hourly balance snapshots of the ETN accumulator bot (ETN, USDT, USDC across the bot wallet and the
// exchanges), kept for HISTORY_DAYS in R2 for the ETN Bot tab's chart. The bot keeps only current balances,
// so the history starts when this first runs. "Total in ETN" is a simple sum: every asset converted at the
// bot's price EMA (not the mark-to-market figure, which also values open lots and the catch-up pot).
import { getBotReport } from "./etnBotReport.js";
import { getBotHistory, setBotHistory } from "../state/etnAccumulatorBotState.js";
import { readConfig } from "../utils/etnAccumulatorBot.js";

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
  return { at, etn, usdt, usdc, totalEtn: etn + (usdt + usdc) / report.emaPrice };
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

/** The saved snapshots for the bot's current mode, within HISTORY_DAYS. */
export async function getHistory() {
  const { mode } = readConfig();
  const cutoff = Date.now() - HISTORY_DAYS * DAY_MS;
  const rows = (await getBotHistory(mode)).filter((r) => Date.parse(r.at) >= cutoff);
  return { mode, everyMs: SNAPSHOT_EVERY_MS, rows };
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
