// backend/utils/argusV2Watcher.js
//
// Polls ArgusV2 (the UUPS PnL statement contract, see argusV2.js) for MembershipPurchased,
// AnnualMembershipPurchased and PnlPeriodPurchased, and writes them to Postgres. Like the V1 watcher
// (premiumSubscriptionWatcher.js), this is the only thing that creates statement_requests rows for V2,
// and it only does so from a confirmed on-chain event. V2 events carry a payToken, so every row records
// which token was paid, and membership posts show the amount in that token. Has its own R2 cursor, so
// it never disturbs V1's.
import { ethers } from "ethers";
import { createRpcProvider } from "./rpcProvider.js";
import { getPremiumSubscriptionWatcherState, setPremiumSubscriptionWatcherState } from "../state/premiumSubscriptionWatcherState.js";
import { upsertMembership, getMembership } from "../db/premiumMemberships.js";
import { createFromPurchase } from "../db/statementRequests.js";
import { findStatementOrderIntent, markStatementOrderIntentConsumed } from "../db/statementOrderIntents.js";
import { getPool } from "../db/pool.js";
import { sendZephyrosMessage, zephyrosBotConfigured, escapeHtml } from "./coreClashTelegram.js";
import { createPrimaryNameResolver } from "./primaryNameResolver.js";
import { EXPLORER_BASE_URL } from "../services/pnlIngestion.js";
import { queryLogsChunked } from "./premiumSubscriptionWatcher.js";
import { ARGUS_V2_ABI, ARGUS_V2_ADDRESS, ARGUS_V2_DEPLOY_BLOCK, ARGUS_V2_WATCHER_STATE_KEY, formatTokenAmount } from "./argusV2.js";

const REVERSE_REGISTRAR_ADDRESS = process.env.REVERSE_REGISTRAR_ADDRESS || "0xFBB14eDBD8D3f6E7BB240bFA388f6582df0d8E7A";
const POLL_INTERVAL_MS = process.env.ARGUS_V2_POLL_INTERVAL_MS ? parseInt(process.env.ARGUS_V2_POLL_INTERVAL_MS, 10) : 60000;
const WATCHER_LOOKBACK_BLOCKS = process.env.ARGUS_V2_LOOKBACK_BLOCKS ? parseInt(process.env.ARGUS_V2_LOOKBACK_BLOCKS, 10) : 50000;

async function notifyMembershipGroup({ subscriber, tier, payToken, paid, duration, expiryTimestamp, txHash, isRenewal, resolveDisplayName, coreToken }) {
  if (!zephyrosBotConfigured()) return;

  const display = await resolveDisplayName(subscriber);
  const tierLabel = tier === "annual" ? "Annual" : "Monthly";
  const durationNum = Number(duration);
  const durationLabel = `${durationNum} ${tier === "annual" ? "year" : "month"}${durationNum === 1 ? "" : "s"}`;
  const txUrl = `${EXPLORER_BASE_URL}/tx/${txHash}`;

  await sendZephyrosMessage(
    `${isRenewal ? "🔁 <b>Core Tier Renewal</b>" : "💳 <b>New Core Tier Subscriber</b>"}\n` +
    `Member: <code>${escapeHtml(display)}</code>\n` +
    `Tier: <code>${escapeHtml(tierLabel)} (${escapeHtml(durationLabel)})</code>\n` +
    `Paid: <code>${escapeHtml(formatTokenAmount(paid, payToken, coreToken))}</code>\n` +
    `Now expires: <code>${expiryTimestamp.toISOString().slice(0, 10)}</code>\n` +
    `<a href="${txUrl}">View Transaction</a>`
  );
}

async function handleMembershipPurchased(event, tier, resolveDisplayName, coreToken) {
  const { subscriber, payToken, paid, newExpiry } = event.args;
  const duration = tier === "annual" ? event.args.numYears : event.args.numMonths;
  const expiryTimestamp = new Date(Number(newExpiry) * 1000);

  const existing = await getMembership(subscriber);
  const priorExpiry = tier === "annual" ? existing?.annual_expiry : existing?.monthly_expiry;
  const isRenewal = priorExpiry != null && !String(existing?.last_tx_hash || "").startsWith("trial");

  await upsertMembership(subscriber, tier, expiryTimestamp, event.transactionHash);
  console.log(`💳 [ArgusV2] ${tier === "annual" ? "Annual" : "Monthly"} membership purchased: ${subscriber} in ${payToken} — now expires ${expiryTimestamp.toISOString()} (tx ${event.transactionHash})`);

  try {
    await notifyMembershipGroup({
      subscriber,
      tier,
      payToken,
      paid,
      duration,
      expiryTimestamp,
      txHash: event.transactionHash,
      isRenewal,
      resolveDisplayName,
      coreToken,
    });
  } catch (err) {
    console.warn(`⚠️  [ArgusV2] Membership group notification failed for ${subscriber}:`, err.message);
  }
}

async function handlePnlPeriodPurchased(event) {
  const { payer, trackedWallet, payToken, periodType, year, amountPaid } = event.args;

  const intent = await findStatementOrderIntent({ payerWallet: payer, trackedWallet, periodType: Number(periodType), year: Number(year) });
  const created = await createFromPurchase({
    txHash: event.transactionHash,
    logIndex: event.index,
    periodType: Number(periodType),
    year: Number(year),
    trackedWallet,
    payerWallet: payer,
    amountPaidWei: amountPaid,
    costModel: intent?.cost_model ?? "fifo",
    contractAddress: ARGUS_V2_ADDRESS,
    payToken,
  });
  if (created) {
    console.log(`📄 [ArgusV2] Statement request created: ${created.id} (wallet ${trackedWallet}, ${ethers.formatEther(amountPaid)} in ${payToken}, tx ${event.transactionHash})`);
    if (intent) await markStatementOrderIntentConsumed(intent.id);
  }
}

let isPolling = false;

async function poll(contract, resolveDisplayName, coreToken) {
  if (isPolling) return;
  isPolling = true;
  try {
    const latestBlock = await contract.runner.getBlockNumber();
    const saved = await getPremiumSubscriptionWatcherState(ARGUS_V2_WATCHER_STATE_KEY);
    let fromBlock = saved?.lastProcessedBlock ?? null;

    if (fromBlock === null) {
      fromBlock = Math.max(ARGUS_V2_DEPLOY_BLOCK, latestBlock - WATCHER_LOOKBACK_BLOCKS) - 1;
      console.log(`💳 [ArgusV2] watcher initialized — no saved state, looking back to block ${fromBlock + 1}`);
    }
    if (latestBlock <= fromBlock) return;

    const [monthly, annual, pnl] = await Promise.all([
      queryLogsChunked(contract, contract.filters.MembershipPurchased(), fromBlock + 1, latestBlock),
      queryLogsChunked(contract, contract.filters.AnnualMembershipPurchased(), fromBlock + 1, latestBlock),
      queryLogsChunked(contract, contract.filters.PnlPeriodPurchased(), fromBlock + 1, latestBlock),
    ]);

    const events = [...monthly, ...annual, ...pnl].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);

    for (const event of events) {
      try {
        if (event.eventName === "MembershipPurchased") {
          await handleMembershipPurchased(event, "monthly", resolveDisplayName, coreToken);
        } else if (event.eventName === "AnnualMembershipPurchased") {
          await handleMembershipPurchased(event, "annual", resolveDisplayName, coreToken);
        } else if (event.eventName === "PnlPeriodPurchased") {
          await handlePnlPeriodPurchased(event);
        }
      } catch (err) {
        console.error(`❌ [ArgusV2] Failed to process ${event.eventName} for tx ${event.transactionHash} — this payment may need manual reconciliation:`, err.message);
      }
    }

    await setPremiumSubscriptionWatcherState({ lastProcessedBlock: latestBlock }, ARGUS_V2_WATCHER_STATE_KEY);
  } catch (err) {
    console.error("⚠️  [ArgusV2] watcher poll failed:", err.message);
  } finally {
    isPolling = false;
  }
}

/** Starts the ArgusV2 poller. No-ops if ARGUS_V2_ADDRESS or DATABASE_URL isn't configured. */
export async function startArgusV2Watcher() {
  if (!ARGUS_V2_ADDRESS) {
    console.log("ℹ️  ARGUS_V2_ADDRESS not set — ArgusV2 watcher disabled");
    return;
  }
  if (!getPool()) {
    console.log("ℹ️  DATABASE_URL not set — ArgusV2 watcher disabled");
    return;
  }

  const provider = createRpcProvider({ batchMaxCount: 1 });
  const contract = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, provider);
  const resolveDisplayName = createPrimaryNameResolver(provider, REVERSE_REGISTRAR_ADDRESS);
  const coreToken = await contract.coreToken();

  console.log(`💳 ArgusV2 watcher started (contract ${ARGUS_V2_ADDRESS}, polling every ${POLL_INTERVAL_MS / 1000}s)`);
  poll(contract, resolveDisplayName, coreToken);
  setInterval(() => poll(contract, resolveDisplayName, coreToken), POLL_INTERVAL_MS);
}
