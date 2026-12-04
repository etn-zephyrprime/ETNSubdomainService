import { query } from "./pool.js";

/** Total CORE burned by Core Tier subscription-revenue sweeps (the sweep scheduler's own log) — the
 * Core Tier counterpart to buyAndBurnLog.getTotalCoreBurned, which covers PnL Statements. */
export async function getTotalCoreBurnedBySweeps() {
  const res = await query(`SELECT COALESCE(SUM(core_burned), 0) AS total FROM subscription_revenue_sweeps`);
  return res?.rows[0]?.total || "0";
}

/** Every executed sweep, most recent first — the sweep scheduler's own audit trail (see
 * migrations/008_subscription_revenue_sweeps.sql for why balance/owed are recorded alongside the
 * swept amount, not just the amount itself). */
export async function getRecentSweeps(limit = 20) {
  const res = await query(
    `SELECT * FROM subscription_revenue_sweeps ORDER BY executed_at DESC LIMIT $1`,
    [limit]
  );
  return res?.rows || [];
}

export async function insertSubscriptionRevenueSweep({
  amountSweptWei,
  balanceAtSweepWei,
  pnlOwedAtSweepWei,
  blockNumber,
  swapAndBurnTxHash,
  coreReceived,
  coreBurned,
  operatorAddress,
  payToken = null,
  contractAddress = null,
}) {
  await query(
    `INSERT INTO subscription_revenue_sweeps
       (amount_swept_wei, balance_at_sweep_wei, pnl_owed_at_sweep_wei, block_number,
        swap_and_burn_tx_hash, core_received, core_burned, operator_address, pay_token, contract_address)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      amountSweptWei.toString(),
      balanceAtSweepWei.toString(),
      pnlOwedAtSweepWei.toString(),
      blockNumber,
      swapAndBurnTxHash,
      coreReceived,
      coreBurned,
      operatorAddress.toLowerCase(),
      payToken ? payToken.toLowerCase() : null,
      contractAddress ? contractAddress.toLowerCase() : null,
    ]
  );
}
