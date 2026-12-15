// backend/utils/argusV2SweepScheduler.js
//
// Sweeps membership revenue out of ArgusV2 per pay token. ArgusV2 escrows membership payments alongside
// PnL payments, so the sweepable amount is escrow minus everything still owed to PnL statement requests
// (computeSafeV2Sweep in argusV2.js: database owed plus unrecorded on-chain purchases, minus a margin).
// It never touches the pending-burn slices, which already sit outside escrow. Runs as the operator, same
// as the split scheduler.
import { ethers } from "ethers";
import { createRpcProvider } from "./rpcProvider.js";
import { getPool } from "../db/pool.js";
import { insertSubscriptionRevenueSweep } from "../db/subscriptionRevenueSweeps.js";
import { ARGUS_V2_ABI, ARGUS_V2_ADDRESS, ARGUS_V2_PAY_TOKENS, computeSafeV2Sweep, quoteMinOuts, formatTokenAmount } from "./argusV2.js";

const CHECK_INTERVAL_MS = process.env.ARGUS_V2_SWEEP_CHECK_INTERVAL_MS ? parseInt(process.env.ARGUS_V2_SWEEP_CHECK_INTERVAL_MS, 10) : 30 * 60 * 1000;
const MIN_SWEEP_ETN = process.env.ARGUS_V2_SWEEP_MIN_ETN || "100";
const SAFETY_MARGIN_ETN = process.env.ARGUS_V2_SWEEP_SAFETY_MARGIN_ETN || "10";
const SLIPPAGE_BPS = BigInt(process.env.ARGUS_V2_SLIPPAGE_BPS || "500");
const SWEEP_GAS_LIMIT = process.env.ARGUS_V2_SWEEP_GAS_LIMIT ? parseInt(process.env.ARGUS_V2_SWEEP_GAS_LIMIT, 10) : 800000;
const DEADLINE_SECONDS = 600;

let isRunning = false;

async function sweepToken(ctx, payToken) {
  const { v2, v2Signed, provider, wallet, coreToken } = ctx;

  const safe = await computeSafeV2Sweep(provider, ARGUS_V2_ADDRESS, payToken, {
    safetyMarginWei: ethers.parseEther(SAFETY_MARGIN_ETN),
  });
  const { escrow, owed, unrecorded, amount: sweepable } = safe;

  const minSweepWei = ethers.parseEther(MIN_SWEEP_ETN);
  // <= 0n as well: with ARGUS_V2_SWEEP_MIN_ETN=0 a zero sweep used to be sent and revert ("Nothing to split").
  if (sweepable <= 0n || sweepable < minSweepWei) {
    console.log(`⏭️  [ArgusV2] sweep of ${payToken}: ${formatTokenAmount(sweepable, payToken, coreToken)} sweepable (escrow ${formatTokenAmount(escrow, payToken, coreToken)}, owed ${formatTokenAmount(owed, payToken, coreToken)}${unrecorded > 0n ? `, incl. ${formatTokenAmount(unrecorded, payToken, coreToken)} not yet recorded` : ""}) — below ${MIN_SWEEP_ETN} minimum, skipping`);
    return;
  }

  console.log(`🔥 [ArgusV2] Sweeping ${formatTokenAmount(sweepable, payToken, coreToken)} of membership revenue (escrow ${formatTokenAmount(escrow, payToken, coreToken)})`);

  const minOuts = await quoteMinOuts(v2, provider, payToken, sweepable, SLIPPAGE_BPS);
  const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SECONDS;
  const tx = await v2Signed.executeSplitForPeriod(payToken, sweepable, minOuts, deadline, { gasLimit: SWEEP_GAS_LIMIT });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("executeSplitForPeriod transaction failed");

  let coreBurned = 0n;
  for (const log of receipt.logs) {
    let parsed;
    try {
      parsed = v2.interface.parseLog(log);
    } catch {
      continue;
    }
    if (parsed?.name === "BurnExecuted" && coreToken && parsed.args.burnToken.toLowerCase() === coreToken.toLowerCase()) {
      coreBurned += parsed.args.burned;
    }
  }

  await insertSubscriptionRevenueSweep({
    amountSweptWei: sweepable,
    balanceAtSweepWei: escrow,
    pnlOwedAtSweepWei: owed,
    blockNumber: receipt.blockNumber,
    swapAndBurnTxHash: tx.hash,
    coreReceived: null,
    coreBurned: coreBurned > 0n ? ethers.formatEther(coreBurned) : null,
    operatorAddress: wallet.address,
    payToken,
    contractAddress: ARGUS_V2_ADDRESS,
  });
  console.log(`✅ [ArgusV2] Membership revenue sweep executed for ${payToken} (tx ${tx.hash})`);
}

async function checkAndSweep(ctx) {
  if (isRunning) return;
  isRunning = true;
  try {
    for (const payToken of ARGUS_V2_PAY_TOKENS) {
      try {
        await sweepToken(ctx, payToken);
      } catch (err) {
        console.error(`⚠️  [ArgusV2] sweep check failed for ${payToken}:`, err.message);
        if (err.data) console.error("   Raw data:", err.data);
      }
    }
  } finally {
    isRunning = false;
  }
}

/** Starts the ArgusV2 membership-revenue sweeper. No-ops if BACKEND_PRIVATE_KEY, ARGUS_V2_ADDRESS or DATABASE_URL is unset. */
export async function startArgusV2SweepScheduler() {
  if (!process.env.BACKEND_PRIVATE_KEY) {
    console.log("ℹ️  BACKEND_PRIVATE_KEY not set — ArgusV2 sweep scheduler disabled");
    return;
  }
  if (!ARGUS_V2_ADDRESS) {
    console.log("ℹ️  ARGUS_V2_ADDRESS not set — ArgusV2 sweep scheduler disabled");
    return;
  }
  if (!getPool()) {
    console.log("ℹ️  DATABASE_URL not set — ArgusV2 sweep scheduler disabled");
    return;
  }

  const provider = createRpcProvider();
  const wallet = new ethers.Wallet(process.env.BACKEND_PRIVATE_KEY, provider);
  const v2 = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, provider);
  const v2Signed = v2.connect(wallet);
  const coreToken = await v2.coreToken();

  const ctx = { v2, v2Signed, provider, wallet, coreToken };
  console.log(`🔥 ArgusV2 sweep scheduler started (pay tokens ${ARGUS_V2_PAY_TOKENS.join(", ")}, checking every ${CHECK_INTERVAL_MS / 1000}s)`);
  checkAndSweep(ctx);
  setInterval(() => checkAndSweep(ctx), CHECK_INTERVAL_MS);
}
