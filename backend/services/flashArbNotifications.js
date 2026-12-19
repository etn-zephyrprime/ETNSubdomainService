// backend/services/flashArbNotifications.js
//
// Telegram texts for the flash-arb bot (utils/flashArbBot.js), sent as DMs through the same Core Tier
// Telegram bot and to the same wallets as the ETN accumulator bot's alerts (etnBotAlertWallets). Pure —
// tested in tests/flashArbNotifications.test.js. Telegram "Markdown" (v1): only * _ ` [ are special, and
// nothing user-controlled goes in here.

const EXPLORER = "https://blockexplorer.electroneum.com";
const etn = (n, d = 0) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (n, d = 0) => `${n >= 0 ? "+" : "−"}${etn(Math.abs(n), d)}`;
const small = (n) => (Math.abs(n) < 10 ? 2 : 0); // decimals: show pennies-sized amounts properly
const txLink = (hash) => (hash ? `[${hash.slice(0, 10)}…](${EXPLORER}/tx/${hash})` : "");

export const header = (mode) => `*⚡ ETN Flash Arb — ${mode === "live" ? "LIVE" : "PAPER"}*`;

/** One trade worth telling about (a live win, or a paper opportunity it would have sent). */
export function formatTrade(t, totals, mode) {
  const lines = [header(mode), ""];
  if (mode === "paper") {
    lines.push(`Would have sent *${t.route}* with ${etn(t.sizeEtn)} ETN borrowed: *${signed(t.profitEtn, small(t.profitEtn))} ETN*, bidding ${etn(t.priorityGwei)} gwei (net ${signed(t.netEtn, small(t.netEtn))} after gas).`);
    lines.push("", `_Paper: ${totals.paperOpportunities} opportunit${totals.paperOpportunities === 1 ? "y" : "ies"} so far, ${signed(totals.paperEtn)} ETN net._`);
  } else {
    lines.push(`✅ *${signed(t.profitEtn, small(t.profitEtn))} ETN* on *${t.route}* (${etn(t.sizeEtn)} ETN borrowed), gas ${etn(t.gasEtn, 2)} ETN, block position ${t.position ?? "?"}.`);
    if (t.txHash) lines.push(txLink(t.txHash));
    lines.push("", `*Total: ${signed(totals.netEtn)} ETN net* · ${totals.won}/${totals.sent} races won`);
  }
  return lines.join("\n");
}

/** A send that reverted after doing real work (not a cheap lost race) — shouldn't happen; worth a look. */
export function formatFailure(t, mode) {
  return [header(mode), "", `❌ A send reverted after running the loop (${t.route}, ${etn(t.sizeEtn)} ETN): ${etn(t.gasEtn, 2)} ETN of gas lost. Lost races revert cheaply, so this one is worth a look.`, txLink(t.txHash)].join("\n");
}

export function formatGasCap(lostEtn, capEtn, mode) {
  return [header(mode), "", `🛑 ${etn(lostEtn, 1)} ETN of gas lost on lost races today — over the ${etn(capEtn)} ETN daily cap. No more sends until 00:00 UTC.`, "", "Someone is outbidding us often: consider a higher `ETN_BOT_ARB_BID_SHARE`, or a lower cap."].join("\n");
}

export function formatLowGas(address, balanceEtn, thresholdEtn, mode) {
  return [header(mode), "", `⛽ The executor wallet is down to *${etn(balanceEtn, 1)} ETN* (alert below ${etn(thresholdEtn)}). Top it up or big opportunities will be skipped.`, `[${address.slice(0, 6)}…${address.slice(-4)}](${EXPLORER}/address/${address})`].join("\n");
}

/** Yesterday (UTC) in one message. `day` is the book's byDay entry (or undefined if nothing happened). */
export function formatDailySummary(dayKey, day, totals, mode) {
  const d = day || { won: 0, lost: 0, netEtn: 0, gasEtn: 0, lossGasEtn: 0, paperEtn: 0, paperCount: 0 };
  const lines = [header(mode), "", `*Daily summary — ${dayKey}*`];
  if (mode === "paper") {
    lines.push(d.paperCount ? `${d.paperCount} opportunit${d.paperCount === 1 ? "y" : "ies"}, ${signed(d.paperEtn, small(d.paperEtn))} ETN net it would have made.` : "No opportunities worth sending.");
    lines.push("", `_All-time paper: ${totals.paperOpportunities} opportunities, ${signed(totals.paperEtn)} ETN._`);
  } else {
    const sent = d.won + d.lost;
    lines.push(sent ? `${d.won}/${sent} races won · *${signed(d.netEtn, small(d.netEtn))} ETN net* (gas ${etn(d.gasEtn, 2)} ETN, of which ${etn(d.lossGasEtn || 0, 2)} on lost races).` : "Nothing sent — no gaps worth closing.");
    lines.push("", `*All-time: ${signed(totals.netEtn)} ETN net* · ${totals.won}/${totals.sent} won`);
  }
  return lines.join("\n");
}
