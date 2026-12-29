// backend/services/coreClash/index.js
//
// Starts Core Clash V2's background work (see config.js for the overview):
//   engine loop  — index contract events, then let the resolver reveal/settle/timeout joined games.
//                  Runs every INDEXER_ACTIVE_MS while any game is open/joined, INDEXER_IDLE_MS otherwise.
//   league loop  — every 10 min: finalize finished weeks, claim prizes, standings posts.
//   price oracle — sample every minute if due (piggybacked), post smoothed prices hourly-ish.
// The resolver and the league loop sign with the same key, so they share one lock (no nonce collisions);
// the price keeper is a different key and runs independently.
import { isConfigured, GAME_ADDRESS, INDEXER_ACTIVE_MS, INDEXER_IDLE_MS, ORACLE_POST_CHECK_MS, SALT_KEY_HEX } from "./config.js";
import { getResolverWallet, getKeeperWallet } from "./chain.js";
import { indexOnce } from "./indexer.js";
import { resolveOnce } from "./resolver.js";
import { leagueOnce } from "./league.js";
import { registerOracleSampling, sampleIfStale, postPricesIfNeeded } from "./priceOracle.js";
import { countInFlightGames } from "../../db/coreClash.js";
import { getPool } from "../../db/pool.js";

let resolverLock = Promise.resolve();
function withResolverLock(fn) {
  const run = resolverLock.then(fn, fn);
  resolverLock = run.catch(() => {});
  return run;
}

function loop(name, fn, nextDelayMs) {
  const tick = async () => {
    let delay = typeof nextDelayMs === "function" ? INDEXER_IDLE_MS : nextDelayMs;
    try {
      await fn();
      if (typeof nextDelayMs === "function") delay = await nextDelayMs();
    } catch (err) {
      console.warn(`⚠️  [CoreClash V2] ${name} failed:`, err.shortMessage || err.message);
    }
    setTimeout(tick, delay).unref?.();
  };
  setTimeout(tick, 5_000).unref?.();
}

export async function startCoreClashV2() {
  if (!isConfigured()) {
    console.log("ℹ️  [CoreClash V2] CORE_CLASH_V2_GAME_ADDRESS not set — Core Clash V2 disabled");
    return;
  }
  if (!getPool()) {
    console.log("ℹ️  [CoreClash V2] DATABASE_URL not set — Core Clash V2 disabled");
    return;
  }
  const resolver = getResolverWallet();
  const keeper = getKeeperWallet();
  console.log(
    `🎮 [CoreClash V2] game ${GAME_ADDRESS} — resolver ${resolver?.address || "NOT SET (indexing only)"}, ` +
      `price keeper ${keeper?.address || "NOT SET"}, salt key ${SALT_KEY_HEX ? "set" : "NOT SET (commits disabled)"}`
  );

  loop(
    "engine",
    async () => {
      await indexOnce();
      const acted = await withResolverLock(() => resolveOnce());
      if (acted) await indexOnce();
    },
    async () => ((await countInFlightGames()) > 0 ? INDEXER_ACTIVE_MS : INDEXER_IDLE_MS)
  );
  loop("league", () => withResolverLock(() => leagueOnce()), 10 * 60_000);

  if (keeper) {
    registerOracleSampling();
    loop("price sampling", () => sampleIfStale(), 60_000);
    loop("price posting", () => postPricesIfNeeded(), ORACLE_POST_CHECK_MS);
  }
}
