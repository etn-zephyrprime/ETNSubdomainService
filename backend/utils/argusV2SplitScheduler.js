// backend/utils/argusV2SplitScheduler.js
//
// Executes ArgusV2.executeSplitForPeriod() for every FINALIZED ArgusV2 statement request, per pay token
// (see argusV2.js's ARGUS_V2_PAY_TOKENS). Same trust boundary as the V1 scheduler
// (pnlSplitExecutionScheduler.js): the contract trusts the operator's amount, and the operator is this
// backend's BACKEND_PRIVATE_KEY wallet. Also retries any burn slices ArgusV2 left pending after a failed
// swap, via retryPendingBurn, using a fresh router quote.
import { ethers } from "ethers";
import { createRpcProvider } from "./rpcProvider.js";
import { getPool } from "../db/pool.js";
import { findFinalizedNeedingSplit } from "../db/statementRequests.js";
import { insertBuyAndBurnLog } from "../db/buyAndBurnLog.js";
import { ARGUS_V2_ABI, ARGUS_V2_ADDRESS, ARGUS_V2_PAY_TOKENS, quoteMinOuts, quoteSliceMinOut, readBurnTokens } from "./argusV2.js";

const CHECK_INTERVAL_MS = process.env.ARGUS_V2_SPLIT_CHECK_INTERVAL_MS ? parseInt(process.env.ARGUS_V2_SPLIT_CHECK_INTERVAL_MS, 10) : 5 * 60 * 1000;
const SLIPPAGE_BPS = BigInt(process.env.ARGUS_V2_SLIPPAGE_BPS || "500");
const SPLIT_GAS_LIMIT = process.env.ARGUS_V2_SPLIT_GAS_LIMIT ? parseInt(process.env.ARGUS_V2_SPLIT_GAS_LIMIT, 10) : 800000;
const DEADLINE_SECONDS = 600;

let isRunning = false;

async function splitOneRequest(ctx, request, payToken) {
  const { v2, v2Signed, provider, wallet, coreToken } = ctx;
  const amount = BigInt(request.amount_paid_wei);

  const escrow = await v2.escrowed(payToken);
  if (escrow < amount) {
    console.log(`⏭️  [ArgusV2] request ${request.id} waiting: escrow ${ethers.formatEther(escrow)} < ${ethers.formatEther(amount)}`);
    return;
  }

  const minOuts = await quoteMinOuts(v2, provider, payToken, amount, SLIPPAGE_BPS);
  const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SECONDS;

  console.log(`🔥 [ArgusV2] Executing split for request ${request.id} — ${ethers.formatEther(amount)} of ${payToken}`);
  const tx = await v2Signed.executeSplitForPeriod(payToken, amount, minOuts, deadline, { gasLimit: SPLIT_GAS_LIMIT });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("executeSplitForPeriod transaction failed");

  let devAmount = 0n;
  let coreBurned = 0n;
  for (const log of receipt.logs) {
    let parsed;
    try {
      parsed = v2.interface.parseLog(log);
    } catch {
      continue;
    }
    if (parsed?.name === "PnlPeriodSplitExecuted") devAmount = parsed.args.devAmount;
    if (parsed?.name === "BurnExecuted" && coreToken && parsed.args.burnToken.toLowerCase() === coreToken.toLowerCase()) {
      coreBurned += parsed.args.burned;
    }
  }

  await insertBuyAndBurnLog({
    statementRequestId: request.id,
    splitWalletAmountWei: devAmount,
    swapAndBurnTxHash: tx.hash,
    ethSwappedWei: amount - devAmount,
    coreReceived: null,
    coreBurned: coreBurned > 0n ? ethers.formatEther(coreBurned) : null,
    operatorAddress: wallet.address,
    payToken,
  });
  console.log(`✅ [ArgusV2] Split executed for request ${request.id} (tx ${tx.hash})`);
}

async function retryPending(ctx, payToken) {
  const { v2, v2Signed, provider, coreToken } = ctx;
  const burns = await readBurnTokens(v2);
  for (const burn of burns) {
    const pending = await v2.pendingBurn(payToken, burn.token);
    if (pending === 0n) continue;

    const minOut = await quoteSliceMinOut(v2, provider, payToken, burn.token, pending, SLIPPAGE_BPS);
    if (minOut === null) continue;
    const deadline = Math.floor(Date.now() / 1000) + DEADLINE_SECONDS;

    console.log(`🔁 [ArgusV2] Retrying pending burn of ${ethers.formatEther(pending)} ${payToken} into ${burn.token}`);
    const tx = await v2Signed.retryPendingBurn(payToken, burn.token, pending, minOut, deadline, { gasLimit: SPLIT_GAS_LIMIT });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error("retryPendingBurn transaction failed");
    console.log(`✅ [ArgusV2] Pending burn retried (tx ${tx.hash})`);
  }
}

async function checkAndExecute(ctx) {
  if (isRunning) return;
  isRunning = true;
  try {
    for (const payToken of ARGUS_V2_PAY_TOKENS) {
      try {
        await retryPending(ctx, payToken);
      } catch (err) {
        console.error(`❌ [ArgusV2] Pending-burn retry failed for ${payToken}:`, err.message);
      }

      const pending = await findFinalizedNeedingSplit(ARGUS_V2_ADDRESS, payToken);
      for (const request of pending) {
        try {
          await splitOneRequest(ctx, request, payToken);
        } catch (err) {
          console.error(`❌ [ArgusV2] Failed to execute split for request ${request.id}:`, err.message);
          if (err.data) console.error("   Raw data:", err.data);
          // No rethrow: the request stays unsplit and is re-selected next tick.
        }
      }
    }
  } catch (err) {
    console.error("⚠️  [ArgusV2] split check failed:", err.message);
  } finally {
    isRunning = false;
  }
}

/** Starts the ArgusV2 split executor. No-ops if BACKEND_PRIVATE_KEY, ARGUS_V2_ADDRESS or DATABASE_URL is unset. */
export async function startArgusV2SplitScheduler() {
  if (!process.env.BACKEND_PRIVATE_KEY) {
    console.log("ℹ️  BACKEND_PRIVATE_KEY not set — ArgusV2 split scheduler disabled");
    return;
  }
  if (!ARGUS_V2_ADDRESS) {
    console.log("ℹ️  ARGUS_V2_ADDRESS not set — ArgusV2 split scheduler disabled");
    return;
  }
  if (!getPool()) {
    console.log("ℹ️  DATABASE_URL not set — ArgusV2 split scheduler disabled");
    return;
  }

  const provider = createRpcProvider();
  const wallet = new ethers.Wallet(process.env.BACKEND_PRIVATE_KEY, provider);
  const v2 = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, provider);
  const v2Signed = v2.connect(wallet);
  const coreToken = await v2.coreToken();

  try {
    const operator = await v2.operator();
    if (operator.toLowerCase() !== wallet.address.toLowerCase()) {
      console.error(`❌ CRITICAL: this wallet is NOT ArgusV2's operator (${operator}) — executeSplitForPeriod calls will revert`);
    } else {
      console.log("✅ [ArgusV2] Operator verification passed");
    }
  } catch (err) {
    console.error("❌ [ArgusV2] Failed to read operator:", err.message);
  }

  const ctx = { v2, v2Signed, provider, wallet, coreToken };
  console.log(`🔥 ArgusV2 split scheduler started (pay tokens ${ARGUS_V2_PAY_TOKENS.join(", ")}, checking every ${CHECK_INTERVAL_MS / 1000}s)`);
  checkAndExecute(ctx);
  setInterval(() => checkAndExecute(ctx), CHECK_INTERVAL_MS);
}
