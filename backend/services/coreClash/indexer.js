// backend/services/coreClash/indexer.js
//
// Indexes CoreClashGameV2's events into Postgres (db/coreClash.js). The chain is the source of truth; every
// write here is idempotent, so re-processing a block range (after a restart mid-range, or a full rebuild
// from CORE_CLASH_V2_START_BLOCK) can never double-count anything.
//
// Announcements fire only for events from the last ANNOUNCE_MAX_AGE_S, so a catch-up after downtime (or a
// rebuild) doesn't flood the Telegram group with old games.
import { getProvider, gameInterface } from "./chain.js";
import { GAME_ADDRESS, GAME_START_BLOCK, INDEXER_MAX_BLOCK_RANGE } from "./config.js";
import * as db from "../../db/coreClash.js";
import { announceCreated, announceJoined, announceSettled, announceCancelled } from "./announcements.js";

const STATE_ID = "game-v2";
const CONFIRMATIONS = parseInt(process.env.CORE_CLASH_CONFIRMATIONS || "2", 10);
const ANNOUNCE_MAX_AGE_S = 30 * 60;

const MODE = ["staked", "league"];
const OUTCOME = ["win", "tie", "refund", "forfeit"];

const blockTimes = new Map();
async function blockTime(blockNumber) {
  if (blockTimes.has(blockNumber)) return blockTimes.get(blockNumber);
  const block = await getProvider().getBlock(blockNumber);
  const ts = Number(block.timestamp);
  blockTimes.set(blockNumber, ts);
  if (blockTimes.size > 2000) blockTimes.delete(blockTimes.keys().next().value);
  return ts;
}

/** Applies one parsed log. Returns a follow-up announcement thunk (or null). */
async function applyLog(log, parsed, announce) {
  const ts = await blockTime(log.blockNumber);
  const at = new Date(ts * 1000);
  const recent = announce && Date.now() / 1000 - ts < ANNOUNCE_MAX_AGE_S;
  const a = parsed.args;
  const gameId = a.gameId !== undefined ? Number(a.gameId) : null;
  const txHash = log.transactionHash;

  switch (parsed.name) {
    case "GameCreated":
      await db.applyGameCreated({ gameId, player1: a.player1, mode: MODE[Number(a.mode)], token: a.stakeToken, amount: a.stakeAmount, commit1: a.commit1, at, txHash });
      return recent ? async () => announceCreated(await db.getGame(gameId)) : null;
    case "GameJoined":
      await db.applyGameJoined({
        gameId,
        player2: a.player2,
        token: a.token,
        amount: a.amount,
        nftContracts: [...a.nftContracts],
        nftIds: [...a.nftIds],
        revealDeadline: new Date(Number(a.revealDeadline) * 1000),
        at,
        txHash,
      });
      return recent ? async () => announceJoined(await db.getGame(gameId)) : null;
    case "TeamRevealed":
      await db.applyTeamRevealed({ gameId, nftContracts: [...a.nftContracts], nftIds: [...a.nftIds], at, txHash });
      return null;
    case "LeagueResult":
      await db.applyLeagueResult({ gameId, week: Number(a.week), winCounted: a.winCounted });
      return null;
    case "GameSettled":
      await db.applyGameSettled({ gameId, winner: a.winner, outcome: OUTCOME[Number(a.outcome)], pot: a.pot, fee: a.fee, at, txHash });
      return recent ? async () => announceSettled(await db.getGame(gameId)) : null;
    case "GameCancelled":
      await db.applyGameCancelled({ gameId, at, txHash });
      return recent ? async () => announceCancelled(await db.getGame(gameId)) : null;
    case "WeekPotPaid":
      await db.applyWeekPotPaid({ week: Number(a.week), token: a.token, pot: a.pot, prizes: [...a.prizes], burned: a.burned, marketingShare: a.marketingShare, rolledOver: a.rolledOver });
      return null;
    case "WeekFinalized":
      await db.applyWeekFinalized({ week: Number(a.week), top: [...a.top], at, txHash });
      // The final-standings announcement is posted by league.js (it also needs the pots); old weeks found
      // during a catch-up are marked announced straight away.
      if (!recent) await db.markWeekAnnounced(Number(a.week));
      return null;
    case "PrizeClaimed":
      await db.applyPrizeClaimed({ txHash, logIndex: log.index ?? log.logIndex, account: a.account, token: a.token, amount: a.amount, at });
      return null;
    default:
      return null; // config events (fees, tokens, prices, ...) aren't indexed — read live from the contract
  }
}

/**
 * Indexes up to the confirmed head. Returns the number of logs applied.
 * announce=false during tests or a deliberate rebuild.
 */
export async function indexOnce({ announce = true } = {}) {
  const provider = getProvider();
  const head = (await provider.getBlockNumber()) - CONFIRMATIONS;
  const last = await db.getIndexerBlock(STATE_ID);
  let from = last == null ? Math.max(GAME_START_BLOCK, 0) : last + 1;
  let applied = 0;
  const followUps = [];

  while (from <= head) {
    const to = Math.min(from + INDEXER_MAX_BLOCK_RANGE - 1, head);
    const logs = await provider.getLogs({ address: GAME_ADDRESS, fromBlock: from, toBlock: to });
    logs.sort((x, y) => x.blockNumber - y.blockNumber || (x.index ?? x.logIndex) - (y.index ?? y.logIndex));
    for (const log of logs) {
      let parsed;
      try {
        parsed = gameInterface.parseLog(log);
      } catch {
        continue;
      }
      if (!parsed) continue;
      const followUp = await applyLog(log, parsed, announce);
      if (followUp) followUps.push(followUp);
      applied++;
    }
    await db.setIndexerBlock(STATE_ID, to);
    from = to + 1;
  }

  for (const f of followUps) await f();
  return applied;
}
