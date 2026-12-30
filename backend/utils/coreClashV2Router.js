// backend/utils/coreClashV2Router.js
//
// /api/coreclash/* — the Core Clash V2 game API (moved here from the old coreclashgame.onrender.com
// backend). Read endpoints are public (everything they return is on-chain anyway); the one write endpoint,
// POST /coreclash/commit, requires a wallet-ownership signature (walletAuth.js) — unlike the old backend,
// which trusted a bare x-wallet header (CoreClash audit finding #1).
//
// Player 1's hidden team never leaves the backend before the on-chain reveal: game listings show team1
// only once team1_revealed is true.
import express from "express";
import { ethers } from "ethers";
import { verifyWalletOwnership } from "./walletAuth.js";
import { isConfigured, GAME_ADDRESS, CHAIN_ID, TOKENS, COLLECTIONS, COLLECTION_BY_ADDRESS, COMPROMISED_COLLECTIONS, RARE_BACKGROUNDS, SALT_KEY_HEX } from "../services/coreClash/config.js";
import { getGameContract, getProvider, chainNowSeconds } from "../services/coreClash/chain.js";
import { computeCommit, randomSalt, sealSecret } from "../services/coreClash/commit.js";
import { validateTeam } from "../services/coreClash/battle.js";
import { loadTeam, listOwnedNfts, ipfsToHttp, getMetadataFor } from "../services/coreClash/metadata.js";
import { computeStandings, weekOf, weekStart } from "../services/coreClash/standings.js";
import { getNftThumbnail } from "../services/coreClash/nftImages.js";
import { leagueLabelsFor, leagueWeekNumber } from "../services/coreClash/battleLabels.js";
import { roundBreakdown } from "../services/coreClash/battle.js";
import { renderResultImage } from "../services/coreClash/announcements.js";
import * as db from "../db/coreClash.js";
import { createPrimaryNameResolver } from "./primaryNameResolver.js";

const router = express.Router();
export const CORE_CLASH_AUTH_PURPOSE = "Core Clash";
const MAX_COMMITS_PER_HOUR = 30;
const CONFIG_TTL_MS = 60_000;
const ERC721_ABI = ["function ownerOf(uint256) view returns (address)"];

router.use("/coreclash", (req, res, next) => {
  if (!isConfigured()) return res.status(503).json({ error: "Core Clash V2 isn't live yet" });
  next();
});

function parseJson(v) {
  return typeof v === "string" ? JSON.parse(v) : v;
}

/** Adds the per-round working (damage taken, CORE left, tiebreak) the result image shows, so the site can
 *  show the same numbers. Computed from the stored stats by the same function the image uses. */
function withBreakdown(battle) {
  const t1 = battle?.traits1, t2 = battle?.traits2;
  if (!Array.isArray(t1) || !Array.isArray(t2) || t1.length < 3 || t2.length < 3) return battle;
  return { ...battle, breakdown: [0, 1, 2].map((i) => roundBreakdown(t1[i], t2[i])) };
}

const GAME_STATUSES = new Set(["open", "joined", "settled", "cancelled"]);

/** Public shape of a game row. */
export function publicGame(row, labels = null) {
  const team1 = row.team1_revealed ? parseJson(row.team1) : null;
  return {
    id: Number(row.game_id),
    // League battles' friendly name: { week: 1, battle: 2 } = "Wk1 Battle 2" (null for staked battles)
    leagueLabel: labels?.get(String(row.game_id)) || null,
    mode: row.mode,
    status: row.status,
    player1: row.player1,
    player2: row.player2,
    token1: row.token1,
    amount1: String(row.amount1),
    token2: row.token2,
    amount2: row.amount2 != null ? String(row.amount2) : null,
    commit1: row.commit1, // public on-chain anyway; lets player 1's browser find its local secret backup
    team1,
    team2: row.team2 ? parseJson(row.team2) : null,
    team1Revealed: row.team1_revealed,
    createdAt: row.created_at,
    joinedAt: row.joined_at,
    revealDeadline: row.reveal_deadline,
    settledAt: row.settled_at,
    cancelledAt: row.cancelled_at,
    winner: row.winner,
    outcome: row.outcome,
    pot: row.pot != null ? String(row.pot) : null,
    fee: row.fee != null ? String(row.fee) : null,
    leagueWeek: row.league_week != null ? Number(row.league_week) : null,
    leagueWeekNumber: row.league_week != null ? leagueWeekNumber(row.league_week) : null, // the week its result counted in, as players number it
    leagueWinCounted: row.league_win_counted,
    battle: row.team1_revealed && row.battle ? withBreakdown(parseJson(row.battle)) : null,
    // Public on purpose: anyone may submit it (CoreClashGameV2.settle), so the frontend can offer a manual
    // "settle" fallback if the backend's own settlement is ever delayed.
    result: row.result_signature ? { winner: row.result_winner || ethers.ZeroAddress, signature: row.result_signature } : null,
    txs: { create: row.create_tx, join: row.join_tx, reveal: row.reveal_tx, settle: row.settle_tx },
    pendingError: row.status === "joined" ? row.last_action_error : null,
  };
}

let configCache = null;
router.get("/coreclash/config", async (req, res) => {
  try {
    if (!configCache || Date.now() - configCache.at > CONFIG_TTL_MS) {
      const c = getGameContract();
      const tokens = {};
      for (const t of Object.values(TOKENS)) {
        const cfg = await c.tokenConfig(t.address);
        const lt = await c.leagueToken(t.address);
        let leagueEntryFee = null;
        try {
          leagueEntryFee = (await c.entryFeeFor(t.address)).toString();
        } catch {
          leagueEntryFee = null; // closed, or price stale
        }
        tokens[t.symbol] = {
          ...t,
          staked: { allowed: cfg.allowed, minStake: cfg.minStake.toString(), feeMinPot: cfg.feeMinPot.toString() },
          league: { open: lt.open, entryFee: leagueEntryFee, usdPrice: lt.usdPrice.toString(), priceUpdatedAt: Number(lt.priceUpdatedAt) },
        };
      }
      const collections = [];
      for (const col of COLLECTIONS) collections.push({ ...col, allowed: await c.allowedCollection(col.address) });
      configCache = {
        at: Date.now(),
        body: {
          gameAddress: GAME_ADDRESS,
          chainId: CHAIN_ID,
          paused: await c.paused(),
          feeBps: Number(await c.feeBps()),
          revealWindowSeconds: Number(await c.revealWindow()),
          leagueEntryUsd: (await c.leagueEntryUsd()).toString(),
          tokens,
          collections,
          rareBackgrounds: RARE_BACKGROUNDS,
          authPurpose: CORE_CLASH_AUTH_PURPOSE,
        },
      };
    }
    res.json(configCache.body);
  } catch (err) {
    console.error("[CoreClash V2] /config failed:", err.message);
    res.status(502).json({ error: "Couldn't read the game contract" });
  }
});

/**
 * Player 1 asks for a commit for their hidden team. The backend checks the team (ownership, whitelisted
 * collections, team rules), generates the salt, stores it sealed, and returns the commit to pass to
 * createGame / createLeagueGame. The salt is also returned, to player 1 only (it's their own secret — it
 * only hides their team from player 2): the frontend keeps it silently in the browser as a fallback, so
 * if this backend were ever down near the reveal deadline player 1 could still reveal themselves. The
 * player never has to download, keep or upload anything.
 */
router.post("/coreclash/commit", express.json(), async (req, res) => {
  const { wallet, signature, timestamp, nftContracts, nftIds } = req.body || {};
  try {
    verifyWalletOwnership(wallet, signature, timestamp, CORE_CLASH_AUTH_PURPOSE);
  } catch (err) {
    return res.status(401).json({ error: err.message });
  }
  if (!SALT_KEY_HEX) return res.status(503).json({ error: "Game creation is temporarily unavailable" });
  if (!Array.isArray(nftContracts) || !Array.isArray(nftIds) || nftContracts.length !== 3 || nftIds.length !== 3) {
    return res.status(400).json({ error: "Pick exactly 3 NFTs" });
  }
  let contracts;
  let ids;
  try {
    contracts = nftContracts.map((c) => ethers.getAddress(String(c)));
    ids = nftIds.map((id) => BigInt(String(id)));
  } catch {
    return res.status(400).json({ error: "Invalid NFT contract or token id" });
  }
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const k = `${contracts[i].toLowerCase()}:${ids[i]}`;
    if (seen.has(k)) return res.status(400).json({ error: "The same NFT can't be picked twice" });
    seen.add(k);
    const compromised = COMPROMISED_COLLECTIONS[contracts[i].toLowerCase()];
    if (compromised) return res.status(400).json({ error: `${compromised} NFTs are no longer part of Core Clash` });
    if (!COLLECTION_BY_ADDRESS[contracts[i].toLowerCase()]) return res.status(400).json({ error: `Not a Core Clash collection: ${contracts[i]}` });
  }

  try {
    if ((await db.countRecentCommits(wallet, Date.now() - 3600_000)) >= MAX_COMMITS_PER_HOUR) {
      return res.status(429).json({ error: "Too many new games this hour — try again later" });
    }
    const game = getGameContract();
    for (let i = 0; i < 3; i++) {
      if (!(await game.allowedCollection(contracts[i]))) return res.status(400).json({ error: `${COLLECTION_BY_ADDRESS[contracts[i].toLowerCase()].name} isn't allowed right now` });
      const owner = await new ethers.Contract(contracts[i], ERC721_ABI, getProvider()).ownerOf(ids[i]);
      if (owner.toLowerCase() !== wallet.toLowerCase()) return res.status(400).json({ error: `You don't own token #${ids[i]}` });
    }
    const team = await loadTeam(contracts, ids);
    const check = validateTeam(team);
    if (!check.valid) return res.status(400).json({ error: check.reason });

    const salt = randomSalt();
    const commit1 = computeCommit({ chainId: CHAIN_ID, gameAddress: GAME_ADDRESS, player: ethers.getAddress(wallet), salt, nftContracts: contracts, nftIds: ids });
    await db.insertCommit({ commit1, player: wallet, sealed: sealSecret(SALT_KEY_HEX, { salt, nftContracts: contracts, nftIds: ids }) });
    res.json({ commit: commit1, salt: salt.toString() });
  } catch (err) {
    console.error("[CoreClash V2] /commit failed:", err.message);
    res.status(502).json({ error: "Couldn't prepare your team — please try again" });
  }
});

/**
 * Checks a team against the team rules (same code the resolver uses) — the frontend calls this before
 * player 2 joins, since breaking a rule means forfeiting and the contract can't see metadata.
 */
router.post("/coreclash/check-team", express.json(), async (req, res) => {
  const { nftContracts, nftIds } = req.body || {};
  if (!Array.isArray(nftContracts) || !Array.isArray(nftIds) || nftContracts.length !== 3 || nftIds.length !== 3) {
    return res.status(400).json({ error: "Pick exactly 3 NFTs" });
  }
  if (nftIds.some((id) => !/^\d{1,78}$/.test(String(id))) || nftContracts.some((c) => !ethers.isAddress(String(c)))) {
    return res.status(400).json({ error: "Invalid NFT contract or token id" });
  }
  for (const c of nftContracts) {
    const compromised = COMPROMISED_COLLECTIONS[String(c).toLowerCase()];
    if (compromised) return res.json({ valid: false, reason: `${compromised} NFTs are no longer part of Core Clash` });
    if (!COLLECTION_BY_ADDRESS[String(c).toLowerCase()]) return res.json({ valid: false, reason: `Not a Core Clash collection: ${c}` });
  }
  const seen = new Set(nftContracts.map((c, i) => `${String(c).toLowerCase()}:${nftIds[i]}`));
  if (seen.size !== 3) return res.json({ valid: false, reason: "The same NFT can't be picked twice" });
  try {
    const check = validateTeam(await loadTeam(nftContracts, nftIds));
    res.json({ valid: check.valid, reason: check.reason });
  } catch {
    res.status(502).json({ error: "Couldn't load NFT metadata — please try again" });
  }
});

// .etn names for wallets shown in the game (players, winners, standings). Cached an hour per address.
const NAME_TTL_MS = 3600_000;
const nameCache = new Map();
let resolveName = null;
router.get("/coreclash/names", async (req, res) => {
  const addrs = [...new Set(String(req.query.addresses || "").split(",").map((a) => a.trim().toLowerCase()).filter((a) => ethers.isAddress(a)))].slice(0, 50);
  resolveName ??= createPrimaryNameResolver(getProvider(), process.env.REVERSE_REGISTRAR_ADDRESS || "0xFBB14eDBD8D3f6E7BB240bFA388f6582df0d8E7A");
  const out = {};
  await Promise.all(
    addrs.map(async (a) => {
      const hit = nameCache.get(a);
      if (hit && Date.now() - hit.at < NAME_TTL_MS) return void (out[a] = hit.name);
      try {
        const name = await resolveName(ethers.getAddress(a));
        const isName = name && !/\.\.\./.test(name); // the resolver falls back to a shortened address
        nameCache.set(a, { name: isName ? name : null, at: Date.now() });
        if (nameCache.size > 5000) nameCache.delete(nameCache.keys().next().value);
        out[a] = isName ? name : null;
      } catch {
        out[a] = null;
      }
    })
  );
  res.json({ names: out });
});

router.get("/coreclash/games", async (req, res) => {
  try {
    const { mode, player, limit, offset } = req.query;
    if (player && !ethers.isAddress(String(player))) return res.status(400).json({ error: "player must be an address" });
    // ?status=open | joined | settled | cancelled, or several comma-separated (e.g. joined,settled)
    const statuses = req.query.status ? String(req.query.status).split(",").map((s) => s.trim()).filter(Boolean) : null;
    if (statuses && statuses.some((s) => !GAME_STATUSES.has(s))) return res.status(400).json({ error: "Unknown status" });
    const rows = await db.listGames({ status: statuses, mode, player, limit, offset });
    const labels = await leagueLabelsFor(rows).catch(() => null);
    res.json({ games: rows.map((r) => publicGame(r, labels)) });
  } catch (err) {
    res.status(500).json({ error: "Couldn't load games" });
  }
});

router.get("/coreclash/games/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 0) return res.status(400).json({ error: "Invalid game id" });
  const row = await db.getGame(id).catch(() => null);
  if (!row) return res.status(404).json({ error: "Game not found (it may still be indexing)" });
  res.json(publicGame(row, await leagueLabelsFor([row]).catch(() => null)));
});

// The battle result picture (same as the Telegram post), rendered on demand. A settled result never changes,
// so it's cached here (a few, by game) and in browsers for a day (a day, not forever: .etn names can change).
const RESULT_CACHE_MAX = 16;
const resultCache = new Map(); // gameId -> Buffer
const resultInflight = new Map();
router.get("/coreclash/games/:id/result.png", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 0) return res.status(400).json({ error: "Invalid game id" });
  try {
    let png = resultCache.get(id);
    if (!png) {
      if (!resultInflight.has(id)) {
        resultInflight.set(
          id,
          (async () => {
            const row = await db.getGame(id);
            if (!row || row.status !== "settled" || row.outcome === "refund") return null;
            const out = await renderResultImage(row);
            resultCache.set(id, out);
            if (resultCache.size > RESULT_CACHE_MAX) resultCache.delete(resultCache.keys().next().value);
            return out;
          })().finally(() => resultInflight.delete(id))
        );
      }
      png = await resultInflight.get(id);
    }
    if (!png) return res.status(404).json({ error: "No result picture for this game" });
    res.set("Cache-Control", "public, max-age=86400");
    res.type("image/png").send(png);
  } catch (err) {
    console.error(`[CoreClash V2] result image #${id} failed:`, err.message);
    res.set("Cache-Control", "no-store");
    res.status(502).json({ error: "Couldn't draw the result picture" });
  }
});

// Lifetime CORE / CLUB burned by the game (staked-game fees + the league's weekly 5%), from indexed events,
// plus what the ORIGINAL game contracts burned before the relaunch.
//
// Both burned CORE by sending it to the zero address in settleGame (summed from their CORE transfers to
// 0x0/0xdead on Blockscout, checked 31 Dec 2026; neither ever burned CLUB or any other token):
//   CoreClashGame             0x113129F0865058A840d7ad78A655735A590C7c03 — 1 burn,   15 Jan 2026,          0.1 CORE
//   CoreClashTradingCardGame  0xBB9ec09EAB6D680E2A6c4794C34A9B3C0208fce2 — 94 burns, 25 Jan – 10 Aug 2026, 294.7 CORE
// Both are retired and hold no tokens, so the 294.8 total is final — a constant, not a live lookup.
const LEGACY_BURNED = {
  "0x309b916b3a90cb3e071697ea9680e9217a30066f": {
    amount: 100000000000000000n + 294_700000000000000000n, // 0.1 + 294.7 = 294.8 CORE
    contracts: ["0x113129f0865058a840d7ad78a655735a590c7c03", "0xbb9ec09eab6d680e2a6c4794c34a9b3c0208fce2"],
  },
};
let burnsCache = null;
router.get("/coreclash/burns", async (req, res) => {
  try {
    if (!burnsCache || Date.now() - burnsCache.at > 60_000) {
      const { staked, league } = await db.getBurnTotals();
      const tokens = Object.values(TOKENS).map((t) => {
        const addr = t.address.toLowerCase();
        const s = staked.find((r) => String(r.token).toLowerCase() === addr);
        const l = league.find((r) => String(r.token).toLowerCase() === addr);
        const sb = BigInt(String(s?.burned || "0").split(".")[0]);
        const lb = BigInt(String(l?.burned || "0").split(".")[0]);
        const legacy = LEGACY_BURNED[addr]?.amount || 0n;
        return {
          token: addr,
          symbol: t.symbol,
          staked: sb.toString(),
          league: lb.toString(),
          legacy: legacy.toString(), // burned by the original game contract
          total: (sb + lb + legacy).toString(),
          stakedGames: s?.games || 0,
          leagueWeeks: l?.weeks || 0,
        };
      });
      burnsCache = { at: Date.now(), body: { tokens, since: "2026-12-29T21:47:49Z" } };
    }
    res.set("Cache-Control", "public, max-age=30");
    res.json(burnsCache.body);
  } catch (err) {
    console.error("[CoreClash V2] /burns failed:", err.message);
    res.status(502).json({ error: "Couldn't load burn totals" });
  }
});

router.get("/coreclash/players/:address/nfts", async (req, res) => {
  const addr = String(req.params.address);
  if (!ethers.isAddress(addr)) return res.status(400).json({ error: "Invalid address" });
  try {
    res.json({ nfts: await listOwnedNfts(addr.toLowerCase()) });
  } catch (err) {
    console.error("[CoreClash V2] owned NFTs failed:", err.message);
    res.status(502).json({ error: "Couldn't load NFTs — please try again" });
  }
});

router.get("/coreclash/metadata/:collection/:tokenId", async (req, res) => {
  const { collection, tokenId } = req.params;
  if (!COLLECTION_BY_ADDRESS[String(collection).toLowerCase()] || !/^\d+$/.test(tokenId)) return res.status(400).json({ error: "Unknown NFT" });
  try {
    const m = (await getMetadataFor([{ collection, tokenId }])).get(`${collection.toLowerCase()}:${tokenId}`);
    res.json({ ...m.metadata, image_http: ipfsToHttp(m.image) });
  } catch {
    res.status(502).json({ error: "Couldn't load metadata" });
  }
});

// Small JPEG thumbnail of an NFT's art (fetched from IPFS once, cached in memory). IPFS art never changes,
// so browsers may keep it for a year; ?v= is there to bust that if the thumbnail format ever changes.
router.get("/coreclash/nft-image/:collection/:tokenId", async (req, res) => {
  const collection = String(req.params.collection).toLowerCase();
  const { tokenId } = req.params;
  if (!COLLECTION_BY_ADDRESS[collection] || !/^\d{1,78}$/.test(tokenId)) return res.status(400).json({ error: "Unknown NFT" });
  const thumb = await getNftThumbnail(collection, tokenId);
  if (!thumb) {
    res.set("Cache-Control", "no-store");
    return res.status(404).json({ error: "Image not available" });
  }
  res.set("Cache-Control", "public, max-age=31536000, immutable");
  res.type("image/jpeg").send(thumb);
});

router.get("/coreclash/league", async (req, res) => {
  try {
    const nowS = await chainNowSeconds();
    const week = req.query.week != null ? Number(req.query.week) : weekOf(nowS);
    if (!Number.isInteger(week) || week < 0) return res.status(400).json({ error: "Invalid week" });
    const standings = computeStandings(await db.listLeagueGamesForWeek(week));
    const finalizedRow = await db.getLeagueWeek(week);
    let pots;
    if (finalizedRow?.finalized) {
      pots = (await db.getLeaguePots(week)).map((p) => ({ token: p.token, pot: String(p.pot), prizes: parseJson(p.prizes), burned: String(p.burned), marketingShare: String(p.marketing_share), rolledOver: String(p.rolled_over) }));
    } else {
      const [tokens, amounts] = await getGameContract().weekPots(week);
      pots = tokens.map((t, i) => ({ token: t.toLowerCase(), pot: amounts[i].toString() }));
    }
    res.json({
      week,
      weekNumber: leagueWeekNumber(week), // "Week 1" = the week V2 launched
      chainNow: nowS, // the contract's clock: the countdown runs against this, not the visitor's device clock
      startsAt: new Date(weekStart(week) * 1000).toISOString(),
      endsAt: new Date(weekStart(week + 1) * 1000).toISOString(),
      finalized: !!finalizedRow?.finalized,
      top: finalizedRow?.top ? parseJson(finalizedRow.top) : null,
      prizeSplitBps: [6000, 2000, 1000],
      maxCountedWinsPerOpponent: 3,
      pots,
      standings,
    });
  } catch (err) {
    console.error("[CoreClash V2] /league failed:", err.message);
    res.status(502).json({ error: "Couldn't load the league" });
  }
});

// Every finalized week's top 3 and what each place won, newest first (?limit=1..104, default 52).
router.get("/coreclash/league/history", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit || "52", 10) || 52, 1), 104);
    const rows = await db.listFinalizedWeeksWithPots(limit);
    res.json({
      weeks: rows.map((r) => {
        const week = Number(r.week);
        const pots = parseJson(r.pots) || [];
        return {
          week,
          weekNumber: leagueWeekNumber(week),
          startsAt: new Date(weekStart(week) * 1000).toISOString(),
          endsAt: new Date(weekStart(week + 1) * 1000).toISOString(),
          finalizedAt: r.finalized_at,
          top: parseJson(r.top) || [],
          prizes: pots.map((p) => ({ token: String(p.token).toLowerCase(), pot: String(p.pot), prizes: (parseJson(p.prizes) || []).map(String) })),
        };
      }),
    });
  } catch (err) {
    console.error("[CoreClash V2] /league/history failed:", err.message);
    res.status(502).json({ error: "Couldn't load the league history" });
  }
});

router.get("/coreclash/prices", async (req, res) => {
  try {
    const c = getGameContract();
    const prices = {};
    for (const t of Object.values(TOKENS)) {
      const lt = await c.leagueToken(t.address);
      prices[t.symbol] = { usdPrice: lt.usdPrice.toString(), updatedAt: Number(lt.priceUpdatedAt) };
    }
    res.json({ leagueEntryUsd: (await c.leagueEntryUsd()).toString(), priceMaxAge: Number(await c.priceMaxAge()), prices, recentPosts: await db.getRecentPricePosts(20) });
  } catch {
    res.status(502).json({ error: "Couldn't read prices" });
  }
});

export default router;
