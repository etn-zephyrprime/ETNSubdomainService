import { test } from "node:test";
import assert from "node:assert/strict";
import { claimEtnBotOpportunityNotification, DEFAULT_ETN_BOT_ALERT_WALLET, etnBotAlertWallets, formatEtnBotNotification } from "../services/etnBotNotifications.js";

test("ETN Bot alert recipients default only to the 5099 wallet and can be overridden", () => {
  assert.deepEqual([...etnBotAlertWallets(undefined)], [DEFAULT_ETN_BOT_ALERT_WALLET.toLowerCase()]);
  assert.deepEqual([...etnBotAlertWallets("0xAbC, 0xabc, 0xDef")], ["0xabc", "0xdef"]);
  assert.equal(etnBotAlertWallets("").size, 0);
});

test("notifications label mode, include realized accrued ETN, and keep paper estimates separate", () => {
  const state = {
    realizedGainEtn: 10,
    gap: { gainEtn: 20 },
    tri: { gainEtn: 30 },
    cu: { gainEtn: 40 },
    hedgeLive: { gainEtn: 50, costsEtn: 5 },
    cexArb: { gainEtn: 60, costsEtn: 6, paper: { profitUsd: 9999 } },
    hedge: { profitUsd: 9999 },
  };
  const live = formatEtnBotNotification("Trade completed", "live", state);
  assert.match(live, /ETN Accumulator Bot — LIVE/);
  assert.match(live, /Realized ETN accrued: \+199 ETN/);
  assert.doesNotMatch(live, /9999/);

  const paper = formatEtnBotNotification("Opportunity observed", "paper", state);
  assert.match(paper, /ETN Accumulator Bot — PAPER/);
  assert.match(paper, /strategy trades are simulated/);

  const opportunity = formatEtnBotNotification("Spread detected; not executed", "opportunity", state);
  assert.match(opportunity, /ETN Accumulator Bot — MARKET OPPORTUNITY/);
  assert.doesNotMatch(opportunity, /Realized ETN accrued|9999|PAPER/);
});

test("market opportunity Telegram alerts share a persistent one-hour cooldown", () => {
  const state = {};
  const start = Date.parse("2026-11-18T08:00:00.000Z");
  assert.equal(claimEtnBotOpportunityNotification(state, start), true);
  assert.equal(state.lastOpportunityNotificationAt, new Date(start).toISOString());
  assert.equal(claimEtnBotOpportunityNotification(state, start + 60 * 60 * 1000 - 1), false);
  assert.equal(claimEtnBotOpportunityNotification(state, start + 60 * 60 * 1000), true);
});

test("notifications add profit not yet taken once some profit has been taken out", () => {
  const state = { realizedGainEtn: 94075, profitTakenEtn: 90000 };
  const msg = formatEtnBotNotification("Trade completed", "live", state);
  assert.match(msg, /Realized ETN accrued: \+94,075 ETN/);
  assert.match(msg, /Profit not yet taken \(after 90,000 ETN taken out\): \+4,075 ETN/);
  assert.doesNotMatch(formatEtnBotNotification("x", "live", { realizedGainEtn: 5 }), /not yet taken/);
  assert.doesNotMatch(formatEtnBotNotification("x", "opportunity", state), /not yet taken/);
});
