// backend/utils/argusV2.js
//
// Shared plumbing for ArgusV2, the UUPS PnL statement contract that replaces PlanetZephyrosPnLStatement
// (V1) for new purchases. V1 keeps its own code paths (premiumSplitQuote.js, pnlSplitExecutionScheduler.js,
// subscriptionRevenueSweepScheduler.js) so its in-flight requests are unaffected. Everything V2-specific
// lives here: the ABI, the split arithmetic (mirroring ArgusV2.executeSplitForPeriod exactly), minOut
// quoting from the router, the safe-sweep accounting, and token formatting.
import { ethers } from "ethers";
import { queryLogsChunked } from "./premiumSubscriptionWatcher.js";
import { getPremiumSubscriptionWatcherState } from "../state/premiumSubscriptionWatcherState.js";
import { getTotalPnlEscrowOwed, NATIVE_TOKEN } from "../db/statementRequests.js";

export const ARGUS_V2_ADDRESS = (process.env.ARGUS_V2_ADDRESS || "").toLowerCase();
export const ARGUS_V2_DEPLOY_BLOCK = process.env.ARGUS_V2_DEPLOY_BLOCK ? parseInt(process.env.ARGUS_V2_DEPLOY_BLOCK, 10) : 0;
export const ARGUS_V2_WATCHER_STATE_KEY = "argus-v2-watcher-state.json";
// Pay tokens the V2 sweep and split schedulers act on. Native ETN plus CORE by default.
export const ARGUS_V2_PAY_TOKENS = (process.env.ARGUS_V2_PAY_TOKENS || `${NATIVE_TOKEN},${process.env.ARGUS_V2_CORE_TOKEN || ""}`)
  .split(",")
  .map((t) => t.trim().toLowerCase())
  .filter((t) => ethers.isAddress(t));

const BPS = 10000n;
const MAX_BURN_TOKENS = 10;
const MAX_UNRECORDED_SCAN_BLOCKS = 200000;

export const ARGUS_V2_ABI = [
  "function operator() view returns (address)",
  "function paused() view returns (bool)",
  "function coreToken() view returns (address)",
  "function swapRouter() view returns (address)",
  "function devShareBps() view returns (uint16)",
  "function burnTokenList(uint256) view returns (address)",
  "function burnTokens(address) view returns (uint16 bps, uint8 method)",
  "function getSwapPath(address payToken, address burnToken) view returns (address[])",
  "function escrowed(address) view returns (uint256)",
  "function pendingBurn(address payToken, address burnToken) view returns (uint256)",
  "function executeSplitForPeriod(address payToken, uint256 amount, uint256[] minOuts, uint256 deadline)",
  "function retryPendingBurn(address payToken, address burnToken, uint256 amount, uint256 minOut, uint256 deadline)",
  "function refundPnlPeriod(address payToken, address to, uint256 amount)",
  "event MembershipPurchased(address indexed subscriber, address indexed payToken, uint256 numMonths, uint256 paid, uint256 newExpiry)",
  "event AnnualMembershipPurchased(address indexed subscriber, address indexed payToken, uint256 numYears, uint256 paid, uint256 newExpiry)",
  "event PnlPeriodPurchased(address indexed payer, address indexed trackedWallet, address indexed payToken, uint8 periodType, uint16 year, uint64 periodEnd, uint256 amountPaid)",
  "event PnlPeriodSplitExecuted(address indexed operator, address indexed payToken, uint256 amount, uint256 devAmount, address splitDestination)",
  "event BurnExecuted(address indexed burnToken, address indexed payToken, uint256 amountIn, uint256 burned, uint8 method)",
  "event BurnSliceFailed(address indexed payToken, address indexed burnToken, uint256 amount)",
];

const ROUTER_ABI = [
  "function WETH() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
];

export function isArgusV2Request(request) {
  return !!ARGUS_V2_ADDRESS && request.contract_address === ARGUS_V2_ADDRESS;
}

/** Mirrors ArgusV2.executeSplitForPeriod: dev share first, then each burn token gets pool * bps / 10000,
 * with the last token taking the remainder so no dust is left behind. */
export function computeSplitSlices(amount, devShareBps, burnBpsList) {
  const devAmount = (amount * BigInt(devShareBps)) / BPS;
  const pool = amount - devAmount;
  const slices = [];
  let remaining = pool;
  burnBpsList.forEach((bps, i) => {
    const slice = i === burnBpsList.length - 1 ? remaining : (pool * BigInt(bps)) / BPS;
    remaining -= slice;
    slices.push(slice);
  });
  return { devAmount, pool, slices };
}

/** Reads the burn registry in list order. Stops at the first index the contract rejects. */
export async function readBurnTokens(v2) {
  const tokens = [];
  for (let i = 0; i < MAX_BURN_TOKENS; i++) {
    let token;
    try {
      token = await v2.burnTokenList(i);
    } catch {
      break;
    }
    const { bps, method } = await v2.burnTokens(token);
    tokens.push({ token, bps: BigInt(bps), method: Number(method) });
  }
  return tokens;
}

/** minOut for a single swap slice of `amountIn` from payToken into burnToken along the configured route.
 * Returns null when no route is configured, so the caller can leave that slice pending instead. */
export async function quoteSliceMinOut(v2, provider, payToken, burnToken, amountIn, slippageBps = 500n) {
  const path = await v2.getSwapPath(payToken, burnToken);
  if (path.length < 2) return null;
  const routerAddress = await v2.swapRouter();
  const router = new ethers.Contract(routerAddress, ROUTER_ABI, provider);
  const amounts = await router.getAmountsOut(amountIn, path);
  const out = (amounts[amounts.length - 1] * (BPS - BigInt(slippageBps))) / BPS;
  return out > 0n ? out : 1n;
}

/** minOuts for executeSplitForPeriod, indexed like burnTokenList. Slices that are burned directly
 * (pay token == burn token) get 1, which the contract ignores. A slice with no configured route also
 * gets 1, so the contract leaves it pending rather than swapping blindly. Throws if the router can't
 * quote a route, so the caller skips the split this tick instead of executing with a guess. */
export async function quoteMinOuts(v2, provider, payToken, amount, slippageBps = 500n) {
  const [devShareBps, burns] = await Promise.all([v2.devShareBps(), readBurnTokens(v2)]);
  const { slices } = computeSplitSlices(amount, devShareBps, burns.map((b) => b.bps));

  const minOuts = [];
  for (let i = 0; i < burns.length; i++) {
    const burn = burns[i];
    if (slices[i] === 0n || payToken.toLowerCase() === burn.token.toLowerCase()) {
      minOuts.push(1n);
      continue;
    }
    const out = await quoteSliceMinOut(v2, provider, payToken, burn.token, slices[i], slippageBps);
    minOuts.push(out ?? 1n);
  }
  return minOuts;
}

/** The amount of `payToken` that's safe to pass to executeSplitForPeriod right now for V2: the
 * contract's escrow for that token, minus everything still owed to PnL statement requests (database
 * total plus PnlPeriodPurchased events the watcher hasn't recorded yet), minus a margin. Same ordering
 * and watcher-lag guard as premiumSplitQuote.js's computeSafeSplitAmount. */
export async function computeSafeV2Sweep(provider, v2Address, payToken, { safetyMarginWei = 0n } = {}) {
  const state = await getPremiumSubscriptionWatcherState(ARGUS_V2_WATCHER_STATE_KEY);
  const cursor = state?.lastProcessedBlock;
  if (!Number.isFinite(cursor)) {
    throw new Error("ArgusV2 watcher has no recorded position yet — can't tell which purchases are unrecorded, so no safe amount can be computed.");
  }
  const owedDb = BigInt(await getTotalPnlEscrowOwed(v2Address, payToken));

  const latestBlock = await provider.getBlockNumber();
  if (latestBlock - cursor > MAX_UNRECORDED_SCAN_BLOCKS) {
    throw new Error(`ArgusV2 watcher is ${latestBlock - cursor} blocks behind (max ${MAX_UNRECORDED_SCAN_BLOCKS}) — refusing to quote until it catches up.`);
  }

  const v2 = new ethers.Contract(v2Address, ARGUS_V2_ABI, provider);
  const [escrow, purchases] = await Promise.all([
    v2.escrowed(payToken, { blockTag: latestBlock }),
    latestBlock > cursor ? queryLogsChunked(v2, v2.filters.PnlPeriodPurchased(null, null, payToken), cursor + 1, latestBlock) : [],
  ]);
  const unrecorded = purchases.reduce((sum, e) => sum + e.args.amountPaid, 0n);

  const owed = owedDb + unrecorded;
  let amount = escrow - owed - safetyMarginWei;
  if (amount < 0n) amount = 0n;
  return { latestBlock, watcherCursor: cursor, escrow, owedDb, unrecorded, owed, safetyMarginWei, amount };
}

/** Human-readable token symbol: ETN for native, CORE for the configured CORE token, else a short address. */
export function tokenSymbol(payToken, coreToken) {
  const t = payToken.toLowerCase();
  if (t === NATIVE_TOKEN) return "ETN";
  if (coreToken && t === coreToken.toLowerCase()) return "CORE";
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

export function formatTokenAmount(wei, payToken, coreToken) {
  return `${parseFloat(ethers.formatEther(wei)).toFixed(2)} ${tokenSymbol(payToken, coreToken)}`;
}
