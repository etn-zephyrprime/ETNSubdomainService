import { totalAccruedEtn } from "./etnAccumulatorStrategy.js";

export const DEFAULT_ETN_BOT_ALERT_WALLET = "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099";
const OPPORTUNITY_ALERT_INTERVAL_MS = 60 * 60 * 1000;

export function etnBotAlertWallets(value = process.env.ETN_BOT_ALERT_WALLETS) {
  const list = value == null ? DEFAULT_ETN_BOT_ALERT_WALLET : value;
  return new Set(String(list).split(",").map((address) => address.trim().toLowerCase()).filter(Boolean));
}

export function formatEtnBotNotification(text, mode, state) {
  const opportunity = mode === "opportunity";
  const total = !opportunity && state ? totalAccruedEtn(state) : null;
  const accrued = total == null ? "unavailable" : `${total >= 0 ? "+" : "−"}${Math.round(Math.abs(total)).toLocaleString("en-US")} ETN`;
  const label = opportunity ? "MARKET OPPORTUNITY" : mode.toUpperCase();
  // Profit still in the bot after what the owner has taken out (ETN_BOT_PROFIT_TAKEN_ETN): the figure
  // to watch for the next withdrawal.
  const taken = !opportunity && state ? state.profitTakenEtn || 0 : 0;
  const leftEtn = total == null ? null : total - taken;
  const left = leftEtn == null || !(taken > 0) ? "" : `\n*Profit not yet taken (after ${Math.round(taken).toLocaleString("en-US")} ETN taken out): ${leftEtn >= 0 ? "+" : "−"}${Math.round(Math.abs(leftEtn)).toLocaleString("en-US")} ETN*`;
  const footer = opportunity ? "" : `\n\n*Realized ETN accrued: ${accrued}*${left}${mode === "paper" ? "\n\n_ETN strategy trades are simulated in PAPER mode._" : ""}`;
  return `*ETN Accumulator Bot — ${label}*\n\n${text}${footer}`;
}

export function claimEtnBotOpportunityNotification(state, now = Date.now()) {
  const last = Date.parse(state.lastOpportunityNotificationAt || "");
  if (Number.isFinite(last) && now - last < OPPORTUNITY_ALERT_INTERVAL_MS) return false;
  state.lastOpportunityNotificationAt = new Date(now).toISOString();
  return true;
}
