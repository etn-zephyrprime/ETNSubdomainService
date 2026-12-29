// backend/services/coreClash/config.js
//
// Configuration for Core Clash V2 (the restarted game): the CoreClashGameV2 contract (PlanetZephyros
// contracts/coreclash/CoreClashGameV2.sol) plus everything this backend runs for it — chain indexer,
// automatic reveal/settle (resolver), weekly league finalization + prize claims, the CORE/CLUB USD price
// oracle, Telegram announcements, and the /api/coreclash routes.
//
// Every background part no-ops (logs once and returns) until CORE_CLASH_V2_GAME_ADDRESS is set, same
// optional-feature pattern as the rest of this backend.
//
// KEYS — deliberately separate from every other key in this backend, and from the old CoreClashGame
// backend key (0x21e00566…), which must never be reused:
//   CORE_CLASH_RESOLVER_PRIVATE_KEY   signs battle results (the contract's `resolver`) and pays gas for
//                                     reveals, settlements, timeouts, week finalization and prize claims.
//                                     It cannot move escrowed funds: it can only pick player 1, player 2
//                                     or a tie on a fully revealed game.
//   CORE_CLASH_PRICE_KEEPER_PRIVATE_KEY posts CORE/CLUB USD prices (the contract's `priceKeeper`).
//   CORE_CLASH_SALT_KEY               32-byte hex key that encrypts stored player-1 salts + hidden teams
//                                     at rest (AES-256-GCM). Losing it means pending hidden teams can't be
//                                     revealed by the backend (players would forfeit after the window), so
//                                     keep it as safe as the private keys.
import { ethers } from "ethers";

const env = process.env;

export const GAME_ADDRESS = env.CORE_CLASH_V2_GAME_ADDRESS ? ethers.getAddress(env.CORE_CLASH_V2_GAME_ADDRESS) : null;
/** Block the V2 contract was deployed at — the indexer starts here on first run. */
export const GAME_START_BLOCK = env.CORE_CLASH_V2_START_BLOCK ? parseInt(env.CORE_CLASH_V2_START_BLOCK, 10) : 0;
export const CHAIN_ID = env.CORE_CLASH_CHAIN_ID ? parseInt(env.CORE_CLASH_CHAIN_ID, 10) : 52014;

export const RESOLVER_PRIVATE_KEY = env.CORE_CLASH_RESOLVER_PRIVATE_KEY || null;
export const PRICE_KEEPER_PRIVATE_KEY = env.CORE_CLASH_PRICE_KEEPER_PRIVATE_KEY || null;
export const SALT_KEY_HEX = env.CORE_CLASH_SALT_KEY || null;

// Mainnet addresses by default. A testnet deploy (the Remix script's USE_MOCKS) gets mock tokens and
// collections at other addresses: point the backend at them with CORE_CLASH_CORE_ADDRESS /
// CORE_CLASH_CLUB_ADDRESS and CORE_CLASH_COLLECTION_<KEY>_ADDRESS (e.g. CORE_CLASH_COLLECTION_VKIN_ADDRESS).
const addr = (override, fallback) => (override ? ethers.getAddress(override) : fallback).toLowerCase();

export const TOKENS = {
  CORE: { symbol: "CORE", address: addr(env.CORE_CLASH_CORE_ADDRESS, "0x309b916b3a90cb3e071697ea9680e9217a30066f"), decimals: 18 },
  CLUB: { symbol: "CLUB", address: addr(env.CORE_CLASH_CLUB_ADDRESS, "0xc9fc4ab00911793d99b5c7bd01f01203c21d4131"), decimals: 18 },
};
export const TOKEN_BY_ADDRESS = Object.fromEntries(Object.values(TOKENS).map((t) => [t.address, t]));

// The collections the original game used (gameLogic.js in CoreClashGame), minus EVG — see
// COMPROMISED_COLLECTIONS below. The contract keeps its own on-chain whitelist (setCollection); this list
// is what the backend knows how to read metadata for and how factions are grouped for the +10% attack bonus.
export const COLLECTIONS = [
  { key: "VKIN", name: "Verdant Kin", faction: "KIN", address: "0x3fc7665b1f6033ff901405cddf31c2e04b8a2ab4" },
  { key: "VQLE", name: "Verdant Queen", faction: "KIN", address: "0x8cfbb04c54d35e2e8471ad9040d40d73c08136f0" },
  { key: "SCIONS", name: "Aether Scions", faction: "SCIONS", address: "0xac620b1a3de23f4eb0a69663613babf73f6c535d" },
].map((c) => ({ ...c, address: addr(env[`CORE_CLASH_COLLECTION_${c.key}_ADDRESS`], c.address) }));
export const COLLECTION_BY_ADDRESS = Object.fromEntries(COLLECTIONS.map((c) => [c.address, c]));

// Collections that must never be playable again, whatever the contract's whitelist says. Guardians of Erevos
// (EVG) was compromised (user decision 2026-12-29: "Treat as a compromised asset"). Even if it were ever
// whitelisted on-chain by mistake, the backend refuses to build a commit with one, the frontend won't offer
// one, and the resolver treats a team containing one as breaking the team rules (that player forfeits).
export const COMPROMISED_COLLECTIONS = {
  "0x5c81a5609eaeef7962f1d089d6343f9790387901": "Guardians of Erevos (EVG)",
};

/** Each of these backgrounds may appear at most once per team (same list the original frontend enforced). */
export const RARE_BACKGROUNDS = ["Gold", "Silver", "Verdant Green", "Rose Gold", "Aether Purple"];

// Poll cadence. Events matter for gameplay latency (the backend reveals + settles right after a join), so
// the indexer runs quickly while any game is in flight and backs off when idle.
export const INDEXER_ACTIVE_MS = env.CORE_CLASH_INDEXER_ACTIVE_MS ? parseInt(env.CORE_CLASH_INDEXER_ACTIVE_MS, 10) : 15_000;
export const INDEXER_IDLE_MS = env.CORE_CLASH_INDEXER_IDLE_MS ? parseInt(env.CORE_CLASH_INDEXER_IDLE_MS, 10) : 60_000;
export const INDEXER_MAX_BLOCK_RANGE = env.CORE_CLASH_INDEXER_MAX_RANGE ? parseInt(env.CORE_CLASH_INDEXER_MAX_RANGE, 10) : 2_000;

// Price oracle: sample ElectroSwap often, post a smoothed (median) price on a slower cadence. The contract
// blocks new league games in a token whose price is older than its priceMaxAge (24h by default), so
// ORACLE_MAX_POST_INTERVAL_MS must stay well under that.
export const ORACLE_SAMPLE_MS = env.CORE_CLASH_ORACLE_SAMPLE_MS ? parseInt(env.CORE_CLASH_ORACLE_SAMPLE_MS, 10) : 15 * 60_000;
export const ORACLE_WINDOW_MS = env.CORE_CLASH_ORACLE_WINDOW_MS ? parseInt(env.CORE_CLASH_ORACLE_WINDOW_MS, 10) : 6 * 3600_000;
export const ORACLE_POST_CHECK_MS = env.CORE_CLASH_ORACLE_POST_CHECK_MS ? parseInt(env.CORE_CLASH_ORACLE_POST_CHECK_MS, 10) : 60 * 60_000;
export const ORACLE_MAX_POST_INTERVAL_MS = env.CORE_CLASH_ORACLE_MAX_POST_INTERVAL_MS
  ? parseInt(env.CORE_CLASH_ORACLE_MAX_POST_INTERVAL_MS, 10)
  : 8 * 3600_000;
/** Post early if the smoothed price has moved at least this much (basis points) since the last post. */
export const ORACLE_MIN_MOVE_BPS = env.CORE_CLASH_ORACLE_MIN_MOVE_BPS ? parseInt(env.CORE_CLASH_ORACLE_MIN_MOVE_BPS, 10) : 300;
/** Mirrors the contract's MAX_PRICE_MOVE_BPS (keeper updates are rejected beyond ±50%). */
export const CONTRACT_MAX_PRICE_MOVE_BPS = 5000;

// Telegram: game announcements go where the original game posted them — the "Core Clash" bot, Core Clash
// group, in the topic that used to be TELEGRAM_MESSAGE_THREAD_ID on the old CoreClashGame Render service.
export const GAME_THREAD_ID = env.COREBOT_GAME_THREAD_ID ? Number(env.COREBOT_GAME_THREAD_ID) : null;

export function isConfigured() {
  return !!GAME_ADDRESS;
}
