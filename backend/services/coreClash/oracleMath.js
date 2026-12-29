// backend/services/coreClash/oracleMath.js
//
// Pure decision logic for the CORE/CLUB USD price oracle (priceOracle.js does the I/O).
//
// Why a MEDIAN over a window rather than the latest price: CORE and CLUB trade in thin ElectroSwap pools,
// and the league's combined leaderboard is only fair while both tokens' entry fees are worth the same. A
// one-off spike (a big swap, or someone pushing the price on purpose just before an update) should not
// move the posted price; only a move that holds for a good part of the window does.
import { CONTRACT_MAX_PRICE_MOVE_BPS } from "./config.js";

/** USD prices as 1e18-scaled bigints. */
export function toUsd18(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 12 significant decimals is plenty for a token price and keeps this exact in a string.
  const [whole, frac = ""] = n.toFixed(12).split(".");
  return BigInt(whole) * 10n ** 18n + BigInt((frac + "000000").slice(0, 18));
}

export function median(values) {
  const sorted = values.filter((v) => typeof v === "bigint" && v > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2n;
}

export function moveBps(from, to) {
  if (!from || from === 0n) return Infinity;
  const diff = to > from ? to - from : from - to;
  return Number((diff * 10_000n) / from);
}

/**
 * Clamps a target price to what the contract will accept from the keeper in one update (slightly inside
 * ±50% so rounding can never tip it over). A real move bigger than that is reached over successive
 * updates; the caller alerts so a human can make a one-off owner correction if it's genuine.
 */
export function clampToKeeperLimit(lastOnChain, target) {
  if (!lastOnChain || lastOnChain === 0n) return { price: target, clamped: false };
  const limitBps = BigInt(CONTRACT_MAX_PRICE_MOVE_BPS - 100); // 49%
  const maxUp = lastOnChain + (lastOnChain * limitBps) / 10_000n;
  const maxDown = lastOnChain - (lastOnChain * limitBps) / 10_000n;
  if (target > maxUp) return { price: maxUp, clamped: true };
  if (target < maxDown) return { price: maxDown, clamped: true };
  return { price: target, clamped: false };
}

/**
 * Should a new price be posted? Yes if there is none on-chain, if the on-chain one is getting old, or if
 * the smoothed price has moved enough to matter.
 */
export function shouldPost({ onChainPrice, onChainUpdatedAtMs, candidate, nowMs, maxIntervalMs, minMoveBps }) {
  if (!candidate) return false;
  if (!onChainPrice || onChainPrice === 0n) return true;
  if (nowMs - onChainUpdatedAtMs >= maxIntervalMs) return true;
  return moveBps(onChainPrice, candidate) >= minMoveBps;
}
