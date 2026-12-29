// backend/services/coreClash/priceOracle.js
//
// The CORE/CLUB USD price oracle for the league's value-matched entry fees (CoreClashGameV2.updatePrices,
// posted by the contract's `priceKeeper` = CORE_CLASH_PRICE_KEEPER_PRIVATE_KEY).
//
// Sampling: ElectroSwap batch prices, ridden on other callers' batch calls (registerPricePiggyback — pays
// 10 credits/token instead of the 100-credit base; see electroSwapPriceCache.js), with its own call only if
// nothing else called within the grace period. ElectroSwap is metered and has suspended this backend's key
// before, so this never adds a polling loop of its own at a faster cadence than ORACLE_SAMPLE_MS.
//
// Posting: the MEDIAN of the last ORACLE_WINDOW_MS of samples (oracleMath.js — resists a one-off spike or a
// deliberate push in a thin pool), only when it moved >= ORACLE_MIN_MOVE_BPS or the on-chain price is
// getting old (ORACLE_MAX_POST_INTERVAL_MS; the contract blocks new league games in a token whose price is
// older than its priceMaxAge). A move beyond the contract's ±50%/update keeper limit is clamped and walked
// over successive posts, and logged loudly — if it's a real move, the owner can post the correction directly.
import { registerPricePiggyback, getCachedBatchTokenPrices } from "../../utils/electroSwapPriceCache.js";
import { isElectroSwapConfigured } from "../../utils/electroSwapApi.js";
import { getGameContract, getKeeperWallet } from "./chain.js";
import { ORACLE_SAMPLE_MS, ORACLE_WINDOW_MS, ORACLE_MAX_POST_INTERVAL_MS, ORACLE_MIN_MOVE_BPS, TOKENS } from "./config.js";
import { toUsd18, median, clampToKeeperLimit, shouldPost } from "./oracleMath.js";
import * as db from "../../db/coreClash.js";

const PIGGYBACK_GRACE_MS = 6 * 60_000;
const MIN_SAMPLES = 3;
const ORACLE_TOKENS = [TOKENS.CORE.address, TOKENS.CLUB.address];

let lastSampleAt = 0;
let dueSince = null;
let registered = false;

async function recordSamples(prices) {
  for (const token of ORACLE_TOKENS) {
    const entry = prices.get(token);
    const usd18 = entry ? toUsd18(entry.usd) : null;
    if (usd18) await db.insertPriceSample(token, usd18);
  }
  lastSampleAt = Date.now();
  dueSince = null;
}

function isDue() {
  return Date.now() - lastSampleAt >= ORACLE_SAMPLE_MS;
}

export function registerOracleSampling() {
  if (registered) return;
  registered = true;
  registerPricePiggyback({
    isDue,
    addresses: ORACLE_TOKENS,
    onPrices: (prices) => {
      recordSamples(prices).catch((err) => console.warn("⚠️  [CoreClash V2] price sample failed:", err.message));
    },
  });
}

/** Called every minute: takes its own sample only if no piggyback happened within the grace period. */
export async function sampleIfStale() {
  if (!isElectroSwapConfigured() || !isDue()) return;
  dueSince ??= Date.now();
  if (Date.now() - dueSince < PIGGYBACK_GRACE_MS) return;
  await recordSamples(await getCachedBatchTokenPrices(ORACLE_TOKENS));
}

/** Posts smoothed prices for every league token that needs one. Returns what it posted. */
export async function postPricesIfNeeded({ nowMs = Date.now() } = {}) {
  const keeper = getKeeperWallet();
  if (!keeper) return [];
  const read = getGameContract();
  if ((await read.priceKeeper()).toLowerCase() !== keeper.address.toLowerCase()) {
    console.warn(`⚠️  [CoreClash V2] price keeper key ${keeper.address} isn't the contract's priceKeeper — not posting`);
    return [];
  }

  const tokens = [];
  const prices = [];
  const posts = [];
  for (const token of await read.leagueTokens()) {
    const t = token.toLowerCase();
    if (!ORACLE_TOKENS.includes(t)) continue;
    const samples = await db.getPriceSamplesSince(t, nowMs - ORACLE_WINDOW_MS);
    if (samples.length < MIN_SAMPLES) continue;
    const candidate = median(samples.map((s) => s.usd18));
    const lt = await read.leagueToken(token);
    const onChainPrice = lt.usdPrice;
    if (onChainPrice === 0n) {
      console.warn(`⚠️  [CoreClash V2] ${t} has no on-chain price yet — the owner must post the first one`);
      continue;
    }
    if (!shouldPost({ onChainPrice, onChainUpdatedAtMs: Number(lt.priceUpdatedAt) * 1000, candidate, nowMs, maxIntervalMs: ORACLE_MAX_POST_INTERVAL_MS, minMoveBps: ORACLE_MIN_MOVE_BPS })) continue;
    const { price, clamped } = clampToKeeperLimit(onChainPrice, candidate);
    if (clamped) {
      console.warn(`⚠️  [CoreClash V2] ${t} smoothed price moved more than the keeper's ±50% limit — posting a capped step (target ${candidate}, posting ${price}). If this is a real move, the owner can post it directly with updatePrices.`);
    }
    tokens.push(token);
    prices.push(price);
    posts.push({ token: t, usd18: price, target18: candidate, clamped });
  }
  if (!tokens.length) return [];

  const tx = await getGameContract(keeper).updatePrices(tokens, prices);
  await tx.wait();
  for (const p of posts) await db.insertPricePost({ ...p, txHash: tx.hash });
  await db.prunePriceSamples(nowMs - 7 * 24 * 3600_000);
  console.log(`✅ [CoreClash V2] posted prices for ${posts.length} token(s): ${tx.hash}`);
  return posts;
}
