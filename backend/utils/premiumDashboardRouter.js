// backend/utils/premiumDashboardRouter.js
//
// HTTP surface for Core tier — the first premium dashboard feature beyond PnL Statements: up to
// MAX_TRACKED_WALLETS explicitly-tracked wallets a member can add, PLUS their own connected wallet
// (always included automatically, doesn't spend one of those slots — see trackedWallets.js's
// getCoveredWallets) for the combined portfolio view (see
// src/dashboard/premium/components/CoreTierPortfolio.jsx). Every endpoint here requires the same
// signed proof of wallet ownership GET /pnl/statements uses (walletAuth.js) — keyed on nothing but
// a bare wallet address otherwise, same reasoning as that route's own comment — AND an active
// Core tier membership (hasCoreAccess: either PremiumSubscription tier, see premiumAccess.js).
// Mounted at /api/premium in backend/index.js.
//
// Add/remove are separate endpoints (not a single "PUT the whole list") deliberately: each of the
// two 30-day cooldowns (can't untrack a just-added wallet, can't re-track a just-removed one — see
// trackedWallets.js / migrations/007_tracked_wallets.sql) is checked against ONE wallet's own
// add/remove history. A whole-list replace would have to diff the old and new arrays to even know
// which addresses are "new adds" needing a cooldown check in the first place — fragile, and an
// easy place for the cooldown to quietly stop applying. One wallet per call sidesteps that
// entirely.
import express from "express";
import { ethers } from "ethers";
import { verifyWalletOwnership } from "./walletAuth.js";
import { hasCoreAccess } from "./premiumAccess.js";
import { recordCoreTierLastSeen } from "../db/premiumMemberships.js";
import { getYieldFarmSnapshot } from "../services/yieldFarmSnapshot.js";
import { getBotReport, botViewers } from "../services/etnBotReport.js";
import { getHistory } from "../services/etnBotHistory.js";
import {
  getCoveredWallets,
  getCoolingDownWallets,
  addTrackedWallet,
  removeTrackedWallet,
  MAX_TRACKED_WALLETS,
  TRACK_COOLDOWN_DAYS,
} from "../db/trackedWallets.js";
import { getOpenDefiPositionsUsd, getClosedFarmPositionsUsd } from "../services/defiPositionValuation.js";
import { getLiquidityPositionsUsd } from "../services/lpPositionValuation.js";
import { checkAndStartDefiIngestIfNeeded } from "../services/pnlIngestion.js";
import { getDailyGasByWallet } from "../db/gasSpend.js";
import { getCostBasisTotalsByToken } from "../services/avgCostBasisService.js";
import { simulateSell, simulateExit, listSellableHoldings, WhatIfInputError } from "../services/whatIfSimulator.js";
import { runStressTest, StressInputError } from "../services/scenarioStressTest.js";
import { runFarmScenario, runRewardProjection, listActiveFarms, RewardsInputError } from "../services/scenarioRewards.js";
import { runBacktest, listBacktestTokens, BacktestInputError } from "../services/scenarioBacktest.js";
import { getTokenBalanceHistory } from "../services/tokenBalanceHistoryService.js";
import { getPortfolioSummary, upsertPortfolioSummary } from "../db/portfolioSummaryCache.js";

// Folded into the signed message (see walletAuth.js) — one literal shared by every route below,
// so a signature cached client-side (see useWalletAuthSignature.js) works across all of them
// within its lifetime instead of forcing a fresh signature per action.
const AUTH_PURPOSE = "Premium Dashboard";

function requireAuthAndAccess(req, res, wallet, signature, timestamp) {
  try {
    verifyWalletOwnership(wallet, signature, timestamp, AUTH_PURPOSE);
    return true;
  } catch (err) {
    res.status(401).json({ error: err.message });
    return false;
  }
}

/** wallet_ingestion_jobs row -> the shape the frontend polls (see CoreTierPortfolio.jsx). Same
 * shape as pnlSnapshotRouter.js's own identical helper — duplicated rather than shared across
 * router files, same "small per-file helpers are fine to drift independently" convention this
 * backend already uses elsewhere. */
function serializeJob(walletAddress, job) {
  return {
    walletAddress,
    status: job?.status || "RUNNING",
    stage: job?.stage || "Starting…",
    current: job?.progress_current != null ? Number(job.progress_current) : 0,
    total: job?.progress_total != null ? Number(job.progress_total) : 0,
    errorMessage: job?.error_message || null,
  };
}

const router = express.Router();

router.get("/premium/tracked-wallets", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;

  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  try {
    await recordCoreTierLastSeen(wallet);
  } catch (err) {
    console.error("⚠️  Core Tier: couldn't record member last-seen time:", err.message);
  }

  const [active, cooling] = await Promise.all([
    getCoveredWallets(wallet),
    getCoolingDownWallets(wallet),
  ]);
  res.json({ active, cooling, maxWallets: MAX_TRACKED_WALLETS, cooldownDays: TRACK_COOLDOWN_DAYS });
});

router.post("/premium/tracked-wallets", async (req, res) => {
  const { wallet, signature, timestamp, walletToTrack } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!walletToTrack || !ethers.isAddress(walletToTrack)) {
    return res.status(400).json({ error: "walletToTrack must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;

  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  try {
    // addTrackedWallet itself returns getActiveTrackedWallets's explicit-only list (that's what
    // its own cap check needs) — re-fetched here via getCoveredWallets so this endpoint's response
    // always includes the owner's own wallet too, same shape as the GET above.
    await addTrackedWallet(wallet, walletToTrack);
    const active = await getCoveredWallets(wallet);
    res.json({ active, maxWallets: MAX_TRACKED_WALLETS, cooldownDays: TRACK_COOLDOWN_DAYS });
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

router.delete("/premium/tracked-wallets", async (req, res) => {
  const { wallet, signature, timestamp, walletToUntrack } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!walletToUntrack || !ethers.isAddress(walletToUntrack)) {
    return res.status(400).json({ error: "walletToUntrack must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;

  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  try {
    // Same reasoning as the POST handler above — re-fetch via getCoveredWallets for a consistent
    // response shape across all three endpoints.
    await removeTrackedWallet(wallet, walletToUntrack);
    const active = await getCoveredWallets(wallet);
    res.json({ active, maxWallets: MAX_TRACKED_WALLETS, cooldownDays: TRACK_COOLDOWN_DAYS });
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

// Live value of every currently-open yield-farm/staking position, per covered wallet AND combined
// — the counterpart to Combined Holdings/Total Portfolio Balance's Blockscout-only token-balance
// view, which has no way to see funds that have moved into a farm/staking contract (see
// defiPositionValuation.js's own header comment). A separate endpoint rather than folded into GET
// /premium/tracked-wallets above: this does real on-chain reads (not just a DB lookup) and a member
// with no DeFi activity at all shouldn't pay for it on every tracked-wallet-list fetch.
// Cumulative gas spent (in ETN) by each covered wallet, as a per-day series the frontend
// accumulates and filters by wallet. Reads only what's already ingested — a wallet whose history
// hasn't been ingested yet simply has no rows (it fills in once its ingestion runs).
router.get("/premium/gas-spend", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    const active = await getCoveredWallets(wallet);
    const rows = await getDailyGasByWallet(active.map((w) => w.address));
    const byWallet = {};
    for (const w of active) byWallet[w.address] = [];
    const lcToAddr = new Map(active.map((w) => [w.address.toLowerCase(), w.address]));
    for (const r of rows) {
      const addr = lcToAddr.get(r.tracked_wallet);
      if (!addr) continue;
      byWallet[addr].push({ day: r.day, etn: parseFloat(ethers.formatEther(BigInt(r.gas_wei))), txCount: r.tx_count });
    }
    res.json({ perWallet: active.map((w) => ({ walletAddress: w.address, daily: byWallet[w.address] })) });
  } catch (err) {
    console.error("Gas spend lookup failed:", err);
    res.status(500).json({ error: "Failed to load gas spend" });
  }
});

// What-If simulator's token picker: what one covered wallet can sell (freely-held ledger lots).
router.get("/premium/what-if-holdings", async (req, res) => {
  const { wallet, signature, timestamp, walletAddress } = req.query;
  if (!wallet || !ethers.isAddress(wallet) || !walletAddress || !ethers.isAddress(walletAddress)) {
    return res.status(400).json({ error: "wallet and walletAddress must be valid addresses" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    const addresses = (await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase());
    const target = walletAddress.toLowerCase();
    if (!addresses.includes(target)) {
      return res.status(403).json({ error: "That wallet isn't one of your tracked wallets" });
    }
    res.json(await listSellableHoldings(target, addresses.filter((a) => a !== target), req.query.costModel === "pooled" ? "pooled" : "fifo")); // { tokens, positions }
  } catch (err) {
    console.error("What-if holdings lookup failed:", err);
    res.status(500).json({ error: "Couldn't load this wallet's holdings" });
  }
});

// ---- Core Tier Scenarios (read-only what-if tools) ----
// Each tool ships behind its own flag (env SCENARIO_<TOOL>_ENABLED=false turns it off); the UI reads
// /premium/scenarios/config to decide what to show. Runs are explicit ("Run" button), server-side,
// and rate-limited per member — they fan out to RPC/Blockscout, which are shared.
const SCENARIO_TOOLS = ["stress", "sell", "exit", "farm", "rewards", "backtest"];
const scenarioEnabled = (tool) => String(process.env[`SCENARIO_${tool.toUpperCase()}_ENABLED`] ?? "true").toLowerCase() !== "false";
const SCENARIO_MIN_INTERVAL_MS = 5000;
const lastScenarioRun = new Map(); // owner -> ms

/** true if `owner` may run another scenario now (records the run); otherwise sends 429 and returns false. */
function allowScenarioRun(res, owner) {
  const key = owner.toLowerCase();
  const last = lastScenarioRun.get(key) || 0;
  const wait = SCENARIO_MIN_INTERVAL_MS - (Date.now() - last);
  if (wait > 0) {
    res.status(429).json({ error: `Please wait ${Math.ceil(wait / 1000)}s before running another scenario` });
    return false;
  }
  lastScenarioRun.set(key, Date.now());
  if (lastScenarioRun.size > 1000) lastScenarioRun.delete(lastScenarioRun.keys().next().value);
  return true;
}

router.get("/premium/scenarios/config", (req, res) => {
  res.json({ tools: Object.fromEntries(SCENARIO_TOOLS.map((t) => [t, scenarioEnabled(t)])) });
});

// Active yield farms for the reward-projection picker (public contract data, cached server-side).
router.get("/premium/scenarios/farms", async (req, res) => {
  try {
    res.json({ farms: await listActiveFarms() });
  } catch (err) {
    console.error("Farm list failed:", err);
    res.status(502).json({ error: "Couldn't read the farm list right now" });
  }
});

// Tool 1 — portfolio stress test (scenarioStressTest.js). `scope` = "all" or one tracked wallet.
router.post("/premium/scenarios/stress", async (req, res) => {
  if (!scenarioEnabled("stress")) return res.status(404).json({ error: "The stress test isn't available right now" });
  const { wallet, signature, timestamp, scope, shocks } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  if (!allowScenarioRun(res, wallet)) return;
  try {
    const addresses = (await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase());
    let targets = addresses;
    if (scope && scope !== "all") {
      const one = String(scope).toLowerCase();
      if (!addresses.includes(one)) return res.status(403).json({ error: "That wallet isn't one of your tracked wallets" });
      targets = [one];
    }
    res.json(await runStressTest(targets, addresses, shocks || {}, req.body?.costModel === "pooled" ? "pooled" : "fifo"));
  } catch (err) {
    if (err instanceof StressInputError) return res.status(400).json({ error: err.message });
    console.error("Stress test failed:", err);
    res.status(500).json({ error: "Couldn't run the stress test right now" });
  }
});

/** Shared guard for the per-wallet scenario tools: auth, Core tier, rate limit, and that
 * `walletAddress` is one of the member's tracked wallets. Returns the lowercased wallet or null (sent). */
async function scenarioWalletGuard(req, res, tool) {
  if (!scenarioEnabled(tool)) {
    res.status(404).json({ error: "This scenario tool isn't available right now" });
    return null;
  }
  const { wallet, signature, timestamp, walletAddress } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet) || !walletAddress || !ethers.isAddress(walletAddress)) {
    res.status(400).json({ error: "wallet and walletAddress must be valid addresses" });
    return null;
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return null;
  if (!(await hasCoreAccess(wallet))) {
    res.status(403).json({ error: "Core tier membership required" });
    return null;
  }
  const addresses = (await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase());
  const target = walletAddress.toLowerCase();
  if (!addresses.includes(target)) {
    res.status(403).json({ error: "That wallet isn't one of your tracked wallets" });
    return null;
  }
  if (!allowScenarioRun(res, wallet)) return null;
  return target;
}

// Tool 5 — historical backtest (scenarioBacktest.js). Market data only, no wallet needed beyond the
// Core tier check.
router.get("/premium/scenarios/backtest-tokens", async (req, res) => {
  try {
    res.json({ tokens: await listBacktestTokens() });
  } catch (err) {
    console.error("Backtest token list failed:", err);
    res.status(500).json({ error: "Couldn't load the token list" });
  }
});

router.post("/premium/scenarios/backtest", async (req, res) => {
  if (!scenarioEnabled("backtest")) return res.status(404).json({ error: "The backtest isn't available right now" });
  const { wallet, signature, timestamp, asset, amountType, amount, start, end, mode } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) return res.status(400).json({ error: "wallet must be a valid address" });
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) return res.status(403).json({ error: "Core tier membership required" });
  if (!allowScenarioRun(res, wallet)) return;
  try {
    res.json(await runBacktest({ asset, amountType, amount, start, end, mode }));
  } catch (err) {
    if (err instanceof BacktestInputError) return res.status(400).json({ error: err.message });
    console.error("Backtest failed:", err);
    res.status(500).json({ error: "Couldn't run the backtest right now" });
  }
});

// Tool 2 — yield farm "add more / withdraw now" (scenarioRewards.js runFarmScenario).
router.post("/premium/scenarios/farm", async (req, res) => {
  const target = await scenarioWalletGuard(req, res, "farm");
  if (!target) return;
  const { farmKey, action, addUsd, withdrawPct } = req.body;
  try {
    res.json(await runFarmScenario(target, { farmKey, action, addUsd, withdrawPct }));
  } catch (err) {
    if (err instanceof RewardsInputError) return res.status(400).json({ error: err.message });
    console.error("Farm scenario failed:", err);
    res.status(500).json({ error: "Couldn't run the farm scenario right now" });
  }
});

// Tool 4 — reward projection for a yield farm or Core Ascension (scenarioRewards.js).
router.post("/premium/scenarios/rewards", async (req, res) => {
  const target = await scenarioWalletGuard(req, res, "rewards");
  if (!target) return;
  const { projectionTarget, deposit } = req.body;
  try {
    res.json(await runRewardProjection(target, { target: projectionTarget, deposit: deposit || null }));
  } catch (err) {
    if (err instanceof RewardsInputError) return res.status(400).json({ error: err.message });
    console.error("Reward projection failed:", err);
    res.status(500).json({ error: "Couldn't run the projection right now" });
  }
});

// What-If position exit (whatIfSimulator.js simulateExit): read-only — what exiting `exitPct` of one
// LP / farm / staking position would return, optionally all sold to ETN, against its cost basis.
router.post("/premium/what-if-exit", async (req, res) => {
  if (!scenarioEnabled("exit")) return res.status(404).json({ error: "This simulator isn't available right now" });
  const { wallet, signature, timestamp, walletAddress, positionKey, exitPct, sellToEtn } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet) || !walletAddress || !ethers.isAddress(walletAddress)) {
    return res.status(400).json({ error: "wallet and walletAddress must be valid addresses" });
  }
  if (typeof positionKey !== "string" || !/^(farm|staking|v2|v3):/.test(positionKey)) {
    return res.status(400).json({ error: "positionKey is required" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  if (!allowScenarioRun(res, wallet)) return;
  try {
    const addresses = (await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase());
    const target = walletAddress.toLowerCase();
    if (!addresses.includes(target)) {
      return res.status(403).json({ error: "That wallet isn't one of your tracked wallets" });
    }
    res.json(await simulateExit(target, addresses.filter((a) => a !== target), positionKey, exitPct, sellToEtn !== false, req.body?.costModel === "pooled" ? "pooled" : "fifo"));
  } catch (err) {
    if (err instanceof WhatIfInputError) return res.status(400).json({ error: err.message });
    console.error("What-if exit simulation failed:", err);
    res.status(500).json({ error: "Couldn't run the simulation right now" });
  }
});

// What-If sell simulator (whatIfSimulator.js): read-only — which FIFO lots a sale of `quantity` of
// `tokenAddress` from ONE covered wallet would consume, what the V2 router would pay for it, and the
// realized P&L in USD and ETN, before and after gas. A POST only because it carries a body.
router.post("/premium/what-if-sell", async (req, res) => {
  if (!scenarioEnabled("sell")) return res.status(404).json({ error: "This simulator isn't available right now" });
  const { wallet, signature, timestamp, walletAddress, tokenAddress, quantity } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!walletAddress || !ethers.isAddress(walletAddress)) {
    return res.status(400).json({ error: "walletAddress must be a valid address" });
  }
  if (!tokenAddress || !(tokenAddress === "NATIVE" || ethers.isAddress(tokenAddress))) {
    return res.status(400).json({ error: "tokenAddress must be a token address or NATIVE" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  if (!allowScenarioRun(res, wallet)) return;
  try {
    const addresses = (await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase());
    const target = walletAddress.toLowerCase();
    if (!addresses.includes(target)) {
      return res.status(403).json({ error: "That wallet isn't one of your tracked wallets" });
    }
    const result = await simulateSell(target, addresses.filter((a) => a !== target), tokenAddress, quantity, req.body?.costModel === "pooled" ? "pooled" : "fifo");
    res.json(result);
  } catch (err) {
    if (err instanceof WhatIfInputError) return res.status(400).json({ error: err.message });
    console.error("What-if simulation failed:", err);
    res.status(500).json({ error: "Couldn't run the simulation right now" });
  }
});

// Average purchase price per held token (USD + ETN), combined across every covered wallet — see
// avgCostBasisService.js's own header comment for why ETN needs real new work (a per-lot historical
// ETN price lookup) rather than just a cheap conversion of the USD figure. Wallets' own RAW totals
// are combined first (same reasoning combineLivePnlSnapshots uses for holdings — averaging each
// wallet's own average would be wrong once wallets hold different quantities of the same token),
// then divided once at the end.
router.get("/premium/avg-cost-basis", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    const active = await getCoveredWallets(wallet);
    const addresses = active.map((w) => w.address);

    const perWalletTotals = await Promise.all(
      addresses.map((address) => getCostBasisTotalsByToken(address, addresses.filter((a) => a !== address)))
    );

    const combined = new Map(); // tokenAddress -> { quantity, costBasisUsd, costBasisEtn, etnQuantity } (BigNumber-ish via plain numbers — see note below)
    for (const totals of perWalletTotals) {
      for (const [tokenAddress, t] of Object.entries(totals)) {
        const entry = combined.get(tokenAddress) || { quantity: 0, costBasisUsd: 0, costBasisEtn: 0, etnQuantity: 0 };
        // Plain float addition, not Decimal — these are already-summed per-wallet totals (each a
        // single decimal string), combined across at most a handful of wallets; the precision this
        // app's internal FIFO math itself cares about (fifoLotEngine.js's own Decimal usage) has
        // already happened upstream. Good enough for a display-only "average price" figure.
        entry.quantity += Number(t.quantity);
        entry.costBasisUsd += Number(t.costBasisUsd);
        entry.costBasisEtn += Number(t.costBasisEtn);
        entry.etnQuantity += Number(t.etnQuantity);
        combined.set(tokenAddress, entry);
      }
    }

    const avgCostByToken = {};
    for (const [tokenAddress, entry] of combined) {
      if (entry.quantity <= 0) continue;
      avgCostByToken[tokenAddress] = {
        avgCostUsd: entry.costBasisUsd / entry.quantity,
        avgCostEtn: entry.etnQuantity > 0 ? entry.costBasisEtn / entry.etnQuantity : null,
      };
    }
    res.json({ avgCostByToken });
  } catch (err) {
    console.error("Avg cost basis lookup failed:", err);
    res.status(500).json({ error: "Failed to load average cost basis" });
  }
});

// Per-token balance-over-time, one wallet at a time — see tokenBalanceHistoryService.js's own
// header comment for why this is a new capability (no existing source has per-token historical
// balance) and why it's safe to build from plain transfer summation rather than the FIFO ledger.
router.get("/premium/token-balance-history", async (req, res) => {
  const { wallet, signature, timestamp, tokenAddress } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!tokenAddress || !ethers.isAddress(tokenAddress)) {
    return res.status(400).json({ error: "Query param tokenAddress must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    const active = await getCoveredWallets(wallet);
    const perWallet = await Promise.all(
      active.map(async (w) => ({ walletAddress: w.address, series: await getTokenBalanceHistory(w.address, tokenAddress) }))
    );
    res.json({ perWallet });
  } catch (err) {
    console.error("Token balance history lookup failed:", err);
    res.status(500).json({ error: "Failed to load token balance history" });
  }
});

router.get("/premium/defi-positions", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  const active = await getCoveredWallets(wallet);
  const perWallet = [];
  const jobs = [];
  for (const w of active) {
    // Every reconnect/load attempts a fresh DeFi sync (same "always sync, short grace period"
    // design as pnlSnapshotRouter.js's own /pnl-snapshot — see checkAndStartDefiIngestIfNeeded's
    // own header comment), reporting live progress instead of blocking this response on a
    // genuinely slow cold-start scan. Wrapped in try/catch for the same reason as that file's own
    // identical guard: this progress-reporting layer must never be able to take the whole endpoint
    // down for every member over what's fundamentally a nice-to-have (a live progress readout) —
    // a failure here falls back to computing normally, same as before this feature existed.
    let ingestCheck;
    try {
      ingestCheck = await checkAndStartDefiIngestIfNeeded(w.address);
    } catch (err) {
      console.error(`⚠️  checkAndStartDefiIngestIfNeeded failed for wallet ${w.address} (falling back to computing normally):`, err.message);
      ingestCheck = { needed: false };
    }
    if (ingestCheck.needed) {
      jobs.push(serializeJob(w.address, ingestCheck.job));
      continue;
    }

    try {
      const result = await getOpenDefiPositionsUsd(w.address);
      perWallet.push({ walletAddress: w.address, ...result });
    } catch (err) {
      console.error(`DeFi position lookup failed for wallet ${w.address}:`, err);
      perWallet.push({ walletAddress: w.address, positions: [], totalUsd: null, hasUnpriced: true, failed: true });
    }
  }

  let totalUsd = null;
  let hasUnpriced = false;
  const allPositions = [];
  for (const w of perWallet) {
    if (w.totalUsd != null) totalUsd = (totalUsd ?? 0) + Number(w.totalUsd);
    if (w.hasUnpriced) hasUnpriced = true;
    for (const p of w.positions) allPositions.push({ ...p, walletAddress: w.walletAddress });
  }

  // A wallet still ingesting (in `jobs`) simply doesn't contribute to `perWallet`/`combined` yet —
  // whatever DID finish this round still shows, same "partial results over blocking everything"
  // reasoning as pnlSnapshotRouter.js's own identical shape.
  //
  // `refreshing` (distinct from `ingesting`): true when at least one wallet's own result came from
  // getOpenDefiPositionsUsd's persisted cache but is now known stale (see that function's own
  // `refreshing` comment) — a background recompute is already running. Unlike `ingesting`, this
  // wallet's real (if momentarily outdated) figures ARE already included above; the frontend should
  // keep showing them as normal and just poll again shortly for the refreshed ones, not hide them
  // behind a progress banner the way `ingesting` (genuinely nothing to show yet) does.
  const refreshing = perWallet.some((w) => w.refreshing);
  res.json({ perWallet, combined: { positions: allPositions, totalUsd, hasUnpriced }, ingesting: jobs.length > 0, jobs, refreshing });
});

// Closed farm-position history — lazily fetched (the frontend only calls this behind a "Show closed
// positions" toggle, not on every page load, since this is a nice-to-have history view, not the
// live figures the rest of this router prioritizes). No ingestion-progress reporting the way
// /defi-positions has: a wallet still mid cold-start scan just comes back with whatever closed
// cycles have been found SO FAR, same "partial results over blocking" posture as everywhere else in
// this router, without needing its own job-polling UI for what's explicitly a secondary view.
router.get("/premium/defi-closed-positions", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  try {
    const active = await getCoveredWallets(wallet);
    const perWallet = await Promise.all(
      active.map(async (w) => {
        try {
          const result = await getClosedFarmPositionsUsd(w.address);
          return { walletAddress: w.address, ...result };
        } catch (err) {
          console.error(`Closed DeFi position lookup failed for wallet ${w.address}:`, err);
          return { walletAddress: w.address, positions: [], failed: true };
        }
      })
    );
    const allPositions = perWallet.flatMap((w) => w.positions.map((p) => ({ ...p, walletAddress: w.walletAddress })));
    res.json({ perWallet, combined: { positions: allPositions } });
  } catch (err) {
    console.error("Closed DeFi position lookup failed:", err);
    res.status(500).json({ error: "Failed to load closed DeFi positions" });
  }
});

// Live value of every LP/V3 position covered wallets DIRECTLY hold (not locked in a farm/staking
// contract — see defiPositionValuation.js's own comment on that distinction), per wallet AND
// combined. A POST, not a GET like the other endpoints on this router: valuing a V2 LP token
// requires knowing which of a wallet's held tokens are worth even probing as candidate pools, and
// that token list already lives client-side (useCombinedPortfolio.js calls Blockscout directly,
// no backend round-trip) — sending it here avoids this endpoint independently re-fetching the same
// balances Combined Holdings already has loaded. `walletTokens` is keyed by lowercased wallet
// address; a wallet with no entry (or an empty list) just skips V2 LP candidate-checking for it —
// V3 position discovery below is unaffected either way, since that's a live Blockscout NFT lookup
// with no dependency on the caller's own token list.
router.post("/premium/liquidity-positions", async (req, res) => {
  const { wallet, signature, timestamp, walletTokens } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  const active = await getCoveredWallets(wallet);
  const perWallet = [];
  for (const w of active) {
    const candidateTokens = walletTokens?.[w.address.toLowerCase()] || [];
    try {
      const result = await getLiquidityPositionsUsd(w.address, candidateTokens);
      perWallet.push({ walletAddress: w.address, ...result, lpTokenAddresses: [...result.lpTokenAddresses] });
    } catch (err) {
      console.error(`Liquidity position lookup failed for wallet ${w.address}:`, err);
      perWallet.push({ walletAddress: w.address, v2Positions: [], v3Positions: [], totalUsd: null, hasUnpriced: true, lpTokenAddresses: [], failed: true });
    }
  }

  let totalUsd = null;
  let hasUnpriced = false;
  const allLpTokenAddresses = new Set();
  for (const w of perWallet) {
    if (w.totalUsd != null) totalUsd = (totalUsd ?? 0) + Number(w.totalUsd);
    if (w.hasUnpriced) hasUnpriced = true;
    for (const addr of w.lpTokenAddresses) allLpTokenAddresses.add(addr);
  }

  // See the identical `refreshing` comment on /premium/defi-positions above — same meaning here:
  // at least one wallet's figures came from a persisted-but-now-stale cache row, with a background
  // recompute already running. The real (if momentarily outdated) figures are already in `perWallet`
  // above; the frontend should keep showing them and just poll again shortly.
  const refreshing = perWallet.some((w) => w.refreshing);
  // The combined view needs the actual position rows too (not just the total) — CoreTierPortfolio's
  // Liquidity Positions list reads `combined.v2Positions/v3Positions` when no single wallet is
  // filtered, and this used to omit them, so the "All wallets" view counted liquidity in the total but
  // listed none of it. Each row keeps its wallet so two wallets in the same pool stay distinguishable.
  const tag = (list, walletAddress) => (list || []).map((p) => ({ ...p, walletAddress }));
  const v2Positions = perWallet.flatMap((w) => tag(w.v2Positions, w.walletAddress));
  const v3Positions = perWallet.flatMap((w) => tag(w.v3Positions, w.walletAddress));
  res.json({ perWallet, combined: { totalUsd, hasUnpriced, lpTokenAddresses: [...allLpTokenAddresses], v2Positions, v3Positions }, refreshing });
});


// Last-known portfolio summary — see migrations/018_portfolio_summary_cache.sql. GET is what the
// Portfolio tab reads FIRST on load so real numbers show immediately; POST is the tab saving its own
// freshly-settled live figures back. The figures are computed client-side (native/token balances come
// straight from Blockscout in the browser), so the server never trusts the body as-is: it rebuilds a
// bounded object from finite, non-negative numbers for covered wallets only, so a bad/odd client can
// only ever put junk in its OWN member's cached display, never anything structural.
const MAX_SUMMARY_USD = 1e12;
function cleanUsd(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_SUMMARY_USD ? n : null;
}

// Core Tier "Yield Farms" tab: every farm's wallets and their remaining token0/token1 (see
// yieldFarmSnapshot.js). The same for every member — cached 10 minutes server-side.
router.get("/premium/yield-farms", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    res.json(await getYieldFarmSnapshot());
  } catch (err) {
    console.error("⚠️  Yield farm snapshot failed:", err.message);
    res.status(502).json({ error: "Couldn't read the yield farms right now — try again shortly" });
  }
});

// The ETN accumulator bot's report — owner-only. Only a SIGNED request from one of botViewers()
// (ETN_BOT_VIEWERS) gets it; anyone else gets a plain 404, so the endpoint doesn't advertise itself.
// Hiding the tab in the frontend is cosmetic; this is the real gate.
router.get("/premium/etn-bot", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet) || !botViewers().has(wallet.toLowerCase())) return res.status(404).json({ error: "Not found" });
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  try {
    res.json(await getBotReport());
  } catch (err) {
    console.error("⚠️  ETN bot report failed:", err.message);
    res.status(502).json({ error: "Couldn't build the bot report right now — try again shortly" });
  }
});

router.get("/premium/etn-bot-history", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet) || !botViewers().has(wallet.toLowerCase())) return res.status(404).json({ error: "Not found" });
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  try {
    res.json(await getHistory());
  } catch (err) {
    console.error("⚠️  ETN bot history failed:", err.message);
    res.status(502).json({ error: "Couldn't load the bot's balance history right now — try again shortly" });
  }
});

router.get("/premium/portfolio-summary", async (req, res) => {
  const { wallet, signature, timestamp } = req.query;
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "Query param wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }
  try {
    const row = await getPortfolioSummary(wallet);
    res.json(row ? { summary: row.payload, computedAt: row.computedAt } : { summary: null, computedAt: null });
  } catch (err) {
    // A cache read must never break the tab — degrade to "nothing saved yet".
    console.error("⚠️  Portfolio summary read failed:", err.message);
    res.json({ summary: null, computedAt: null });
  }
});

router.post("/premium/portfolio-summary", async (req, res) => {
  const { wallet, signature, timestamp, summary } = req.body || {};
  if (!wallet || !ethers.isAddress(wallet)) {
    return res.status(400).json({ error: "wallet must be a valid address" });
  }
  if (!requireAuthAndAccess(req, res, wallet, signature, timestamp)) return;
  if (!(await hasCoreAccess(wallet))) {
    return res.status(403).json({ error: "Core tier membership required" });
  }

  const covered = new Set((await getCoveredWallets(wallet)).map((w) => w.address.toLowerCase()));
  const perWallet = [];
  for (const w of Array.isArray(summary?.perWallet) ? summary.perWallet.slice(0, 10) : []) {
    if (!w || !ethers.isAddress(w.address) || !covered.has(String(w.address).toLowerCase())) continue;
    const native = cleanUsd(w.native);
    const tokens = cleanUsd(w.tokens);
    const liquidity = cleanUsd(w.liquidity);
    const staking = cleanUsd(w.staking);
    if ([native, tokens, liquidity, staking].some((v) => v === null)) continue;
    // The ETN amount itself (Core Tier's ETN Balance headline card) — optional, so a summary saved
    // by an older page still goes through; the card estimates from `native` when it's missing.
    const nativeEtn = cleanUsd(w.nativeEtn);
    perWallet.push({ address: String(w.address).toLowerCase(), native, tokens, liquidity, staking, ...(nativeEtn !== null ? { nativeEtn } : {}) });
  }
  if (perWallet.length === 0) return res.status(400).json({ error: "No valid wallets in summary" });

  try {
    await upsertPortfolioSummary(wallet, { perWallet, hasUnpriced: Boolean(summary?.hasUnpriced) });
    res.json({ ok: true });
  } catch (err) {
    console.error("⚠️  Portfolio summary save failed:", err.message);
    res.status(500).json({ error: "Couldn't save summary" });
  }
});

export default router;
