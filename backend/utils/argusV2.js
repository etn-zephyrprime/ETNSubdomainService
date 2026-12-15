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
import { sellTaxBpsForSupply } from "../services/coreTaxScheduleService.js";

// ElectroSwap QuoterV2 (same default as etnAccumulatorBot.js), for routes with a V3 final hop.
const V3_QUOTER = process.env.ELECTROSWAP_V3_QUOTER_ADDRESS || "0xba3CAfCc197E71b9d114E515E75c037dA09A6312";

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
  // Added by the V3-route upgrade (PlanetZephyros PR #35). Reverts on the pre-upgrade implementation.
  "function getSwapRoute(address payToken, address burnToken) view returns (address[] v2Path, uint24 v3Fee, address v3TokenIn)",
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
const QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
];
const TOTAL_SUPPLY_ABI = ["function totalSupply() view returns (uint256)"];

/** Chain access used by quoteSliceMinOut, injectable so tests can run without an RPC. */
export function defaultQuoteDeps(provider) {
  return {
    async v2AmountsOut(routerAddress, amountIn, path) {
      return new ethers.Contract(routerAddress, ROUTER_ABI, provider).getAmountsOut(amountIn, path);
    },
    async v3AmountOut({ tokenIn, tokenOut, amountIn, fee }) {
      const quoter = new ethers.Contract(V3_QUOTER, QUOTER_ABI, provider);
      const [amountOut] = await quoter.quoteExactInputSingle.staticCall({ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 });
      return amountOut;
    },
    async coreSellTaxBps(coreToken) {
      const supply = await new ethers.Contract(coreToken, TOTAL_SUPPLY_ABI, provider).totalSupply();
      return sellTaxBpsForSupply(Number(ethers.formatEther(supply)));
    },
  };
}

/** The contract's route for payToken -> burnToken as plain (unfrozen) values. Uses getSwapRoute when the
 * V3-route upgrade is live, else falls back to getSwapPath as a V2-only route. ethers returns frozen
 * Result arrays, and passing one straight into another contract call throws "Cannot assign to read only
 * property '0'", so the path is always copied. */
export async function readSwapRoute(v2, payToken, burnToken) {
  try {
    const [v2Path, v3Fee, v3TokenIn] = await v2.getSwapRoute(payToken, burnToken);
    return { v2Path: [...v2Path], v3Fee: Number(v3Fee), v3TokenIn };
  } catch (err) {
    if (err?.code !== "CALL_EXCEPTION" && err?.code !== "BAD_DATA") throw err;
    return { v2Path: [...(await v2.getSwapPath(payToken, burnToken))], v3Fee: 0, v3TokenIn: null };
  }
}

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

/** minOut for a single swap slice of `amountIn` from payToken into burnToken along the configured route:
 * an optional V2 prefix (quoted with getAmountsOut) then, when v3Fee is set, a V3 hop (quoted with
 * QuoterV2). getAmountsOut ignores transfer taxes, so when the V2 prefix sells CORE the input is first
 * reduced by CORE's current sell tax. sellTaxBpsForSupply errs high by up to one tier: on 2026-12-15 at
 * 808.8k supply it returns 7.2% while a mainnet-fork split was charged 6.8% (output 93.2% of the untaxed
 * quote). Over-estimating only loosens minOut by ~0.4%; under-estimating would fail slices, so this is
 * the safe side. Returns null when no route is configured, so the caller can leave that slice pending. */
export async function quoteSliceMinOut(v2, provider, payToken, burnToken, amountIn, slippageBps = 500n, deps = defaultQuoteDeps(provider)) {
  const { v2Path, v3Fee, v3TokenIn } = await readSwapRoute(v2, payToken, burnToken);
  const hasV2 = v2Path.length >= 2;
  if (!hasV2 && !v3Fee) return null;

  let out = amountIn;
  if (hasV2) {
    const coreToken = await v2.coreToken();
    if (coreToken && v2Path[0].toLowerCase() === coreToken.toLowerCase()) {
      const taxBps = await deps.coreSellTaxBps(coreToken);
      out = (out * (BPS - taxBps)) / BPS;
    }
    const amounts = await deps.v2AmountsOut(await v2.swapRouter(), out, v2Path);
    out = amounts[amounts.length - 1];
  }
  if (v3Fee) {
    if (!v3TokenIn || v3TokenIn === ethers.ZeroAddress) return null;
    out = await deps.v3AmountOut({ tokenIn: v3TokenIn, tokenOut: burnToken, amountIn: out, fee: v3Fee });
  }

  out = (out * (BPS - BigInt(slippageBps))) / BPS;
  return out > 0n ? out : 1n;
}

/** minOuts for executeSplitForPeriod, indexed like burnTokenList. Slices that are burned directly
 * (pay token == burn token) get 1, which the contract ignores. A slice with no configured route also
 * gets 1, so the contract leaves it pending rather than swapping blindly. Throws if the router can't
 * quote a route, so the caller skips the split this tick instead of executing with a guess. */
export async function quoteMinOuts(v2, provider, payToken, amount, slippageBps = 500n, deps = defaultQuoteDeps(provider)) {
  const [devShareBps, burns] = await Promise.all([v2.devShareBps(), readBurnTokens(v2)]);
  const { slices } = computeSplitSlices(amount, devShareBps, burns.map((b) => b.bps));

  const minOuts = [];
  for (let i = 0; i < burns.length; i++) {
    const burn = burns[i];
    if (slices[i] === 0n || payToken.toLowerCase() === burn.token.toLowerCase()) {
      minOuts.push(1n);
      continue;
    }
    const out = await quoteSliceMinOut(v2, provider, payToken, burn.token, slices[i], slippageBps, deps);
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
