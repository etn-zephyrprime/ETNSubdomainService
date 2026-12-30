// backend/db/coreClash.js
//
// Data access for Core Clash V2 (see migrations/038_core_clash_v2.sql). Amounts are NUMERIC in Postgres and
// passed around as decimal strings so nothing is ever rounded through a JS number. Addresses are stored
// lowercased.
import { query } from "./pool.js";

const lc = (a) => (a ? String(a).toLowerCase() : null);

// ---- indexer cursor ---------------------------------------------------------------------------------------

export async function getIndexerBlock(id) {
  const res = await query("SELECT last_block FROM coreclash_indexer_state WHERE id = $1", [id]);
  return res?.rows[0] ? Number(res.rows[0].last_block) : null;
}

export async function setIndexerBlock(id, block) {
  await query(
    `INSERT INTO coreclash_indexer_state (id, last_block, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO UPDATE SET last_block = EXCLUDED.last_block, updated_at = now()`,
    [id, block]
  );
}

// ---- games (applied from contract events; every write is idempotent so re-indexing is safe) -------------

export async function applyGameCreated({ gameId, player1, mode, token, amount, commit1, at, txHash }) {
  await query(
    `INSERT INTO coreclash_games (game_id, mode, status, player1, token1, amount1, commit1, created_at, create_tx)
     VALUES ($1, $2, 'open', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (game_id) DO NOTHING`,
    [gameId, mode, lc(player1), lc(token), String(amount), commit1, at, txHash]
  );
  await query("UPDATE coreclash_commits SET used_at = COALESCE(used_at, now()) WHERE commit1 = $1", [commit1]);
}

export async function applyGameJoined({ gameId, player2, token, amount, nftContracts, nftIds, revealDeadline, at, txHash }) {
  await query(
    `UPDATE coreclash_games SET status = CASE WHEN status = 'open' THEN 'joined' ELSE status END,
       player2 = $2, token2 = $3, amount2 = $4, team2 = $5, reveal_deadline = $6, joined_at = $7, join_tx = $8,
       updated_at = now()
     WHERE game_id = $1`,
    [gameId, lc(player2), lc(token), String(amount), JSON.stringify({ contracts: nftContracts.map(lc), ids: nftIds.map(String) }), revealDeadline, at, txHash]
  );
}

export async function applyTeamRevealed({ gameId, nftContracts, nftIds, at, txHash }) {
  await query(
    `UPDATE coreclash_games SET team1_revealed = true, team1 = $2, revealed_at = $3, reveal_tx = $4, updated_at = now()
     WHERE game_id = $1`,
    [gameId, JSON.stringify({ contracts: nftContracts.map(lc), ids: nftIds.map(String) }), at, txHash]
  );
}

export async function applyGameSettled({ gameId, winner, outcome, pot, fee, at, txHash }) {
  await query(
    `UPDATE coreclash_games SET status = 'settled', winner = $2, outcome = $3, pot = $4, fee = $5, settled_at = $6,
       settle_tx = $7, last_action_error = NULL, updated_at = now()
     WHERE game_id = $1`,
    [gameId, winner && winner !== "0x0000000000000000000000000000000000000000" ? lc(winner) : null, outcome, String(pot), String(fee), at, txHash]
  );
}

export async function applyGameCancelled({ gameId, at, txHash }) {
  await query(
    `UPDATE coreclash_games SET status = 'cancelled', cancelled_at = $2, settle_tx = $3, updated_at = now() WHERE game_id = $1`,
    [gameId, at, txHash]
  );
}

export async function applyLeagueResult({ gameId, week, winCounted }) {
  await query("UPDATE coreclash_games SET league_week = $2, league_win_counted = $3, updated_at = now() WHERE game_id = $1", [
    gameId,
    week,
    winCounted,
  ]);
}

/** Ids of league games joined in [from, to), in join order — for "Wk1 Battle 2" numbering. */
export async function listLeagueGameIdsJoinedBetween(from, to) {
  const res = await query(
    "SELECT game_id FROM coreclash_games WHERE mode = 'league' AND joined_at >= $1 AND joined_at < $2 ORDER BY joined_at ASC, game_id ASC",
    [from, to]
  );
  return (res?.rows || []).map((r) => String(r.game_id));
}

/**
 * Lifetime CORE/CLUB burned by the game, per token (raw amounts as strings):
 *   staked — each settled staked game's fee is split in the contract as marketing = fee / 2 (rounded down),
 *            burn = the rest, so burn = fee − floor(fee / 2);
 *   league — the 5% burned when each week is finalized (WeekPotPaid.burned).
 */
export async function getBurnTotals() {
  const [staked, league] = await Promise.all([
    query(
      `SELECT token1 AS token, SUM(fee - FLOOR(fee / 2))::text AS burned, COUNT(*)::int AS games
         FROM coreclash_games WHERE mode = 'staked' AND status = 'settled' AND fee > 0 GROUP BY token1`
    ),
    query("SELECT token, SUM(burned)::text AS burned, COUNT(*) FILTER (WHERE burned > 0)::int AS weeks FROM coreclash_league_pots GROUP BY token"),
  ]);
  return { staked: staked?.rows || [], league: league?.rows || [] };
}

export async function getGame(gameId) {
  const res = await query("SELECT * FROM coreclash_games WHERE game_id = $1", [gameId]);
  return res?.rows[0] || null;
}

export async function listGames({ status, mode, player, limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (status) {
    // one status, or several ("joined,settled")
    params.push(Array.isArray(status) ? status : [status]);
    where.push(`status = ANY($${params.length}::text[])`);
  }
  if (mode) {
    params.push(mode);
    where.push(`mode = $${params.length}`);
  }
  if (player) {
    params.push(lc(player));
    where.push(`(player1 = $${params.length} OR player2 = $${params.length})`);
  }
  params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));
  params.push(Math.max(Number(offset) || 0, 0));
  const res = await query(
    `SELECT * FROM coreclash_games ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY game_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return res?.rows || [];
}

/** Games the resolver may need to act on (joined, not yet settled). */
export async function listJoinedGames() {
  const res = await query("SELECT * FROM coreclash_games WHERE status = 'joined' ORDER BY game_id ASC");
  return res?.rows || [];
}

export async function countInFlightGames() {
  const res = await query("SELECT count(*)::int AS n FROM coreclash_games WHERE status IN ('open', 'joined')");
  return res?.rows[0]?.n || 0;
}

export async function setGameResult(gameId, { battle, resultWinner, signature }) {
  await query(
    `UPDATE coreclash_games SET battle = $2, result_winner = $3, result_signature = $4, updated_at = now() WHERE game_id = $1`,
    [gameId, JSON.stringify(battle), resultWinner, signature]
  );
}

export async function setGameActionError(gameId, error) {
  await query(
    "UPDATE coreclash_games SET last_action_error = $2, last_action_at = now(), updated_at = now() WHERE game_id = $1",
    [gameId, error ? String(error).slice(0, 500) : null]
  );
}

/** League games settled in a week (wins only count where league_win_counted). */
export async function listLeagueGamesForWeek(week) {
  const res = await query(
    `SELECT game_id, player1, player2, winner, outcome, league_win_counted, settled_at, token1, amount1, token2, amount2
     FROM coreclash_games WHERE mode = 'league' AND league_week = $1 AND status = 'settled' AND outcome <> 'refund'
     ORDER BY settled_at ASC, game_id ASC`,
    [week]
  );
  return res?.rows || [];
}

export async function listLeagueWeeksWithActivity() {
  const res = await query(
    `SELECT DISTINCT league_week AS week FROM coreclash_games WHERE league_week IS NOT NULL
     UNION SELECT week FROM coreclash_league_pots ORDER BY week ASC`
  );
  return (res?.rows || []).map((r) => Number(r.week));
}

// ---- commits (sealed player-1 secrets) --------------------------------------------------------------------

export async function insertCommit({ commit1, player, sealed }) {
  await query(
    "INSERT INTO coreclash_commits (commit1, player, sealed) VALUES ($1, $2, $3) ON CONFLICT (commit1) DO NOTHING",
    [commit1, lc(player), sealed]
  );
}

export async function getCommit(commit1) {
  const res = await query("SELECT * FROM coreclash_commits WHERE commit1 = $1", [commit1]);
  return res?.rows[0] || null;
}

export async function countRecentCommits(player, sinceMs) {
  const res = await query(
    "SELECT count(*)::int AS n FROM coreclash_commits WHERE player = $1 AND created_at > to_timestamp($2 / 1000.0)",
    [lc(player), sinceMs]
  );
  return res?.rows[0]?.n || 0;
}

// ---- NFT metadata -----------------------------------------------------------------------------------------

export async function getNftMetadata(collection, tokenId) {
  const res = await query("SELECT * FROM coreclash_nft_metadata WHERE collection = $1 AND token_id = $2", [lc(collection), String(tokenId)]);
  return res?.rows[0] || null;
}

export async function getNftMetadataMany(pairs) {
  if (!pairs.length) return [];
  const cols = pairs.map((p) => lc(p.collection));
  const ids = pairs.map((p) => String(p.tokenId));
  const res = await query(
    `SELECT m.* FROM coreclash_nft_metadata m
     JOIN unnest($1::text[], $2::text[]) AS w(collection, token_id) ON m.collection = w.collection AND m.token_id = w.token_id`,
    [cols, ids]
  );
  return res?.rows || [];
}

export async function putNftMetadata({ collection, tokenId, tokenUri, metadata, name, background, image }) {
  await query(
    `INSERT INTO coreclash_nft_metadata (collection, token_id, token_uri, metadata, name, background, image, fetched_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (collection, token_id) DO UPDATE SET token_uri = EXCLUDED.token_uri, metadata = EXCLUDED.metadata,
       name = EXCLUDED.name, background = EXCLUDED.background, image = EXCLUDED.image, fetched_at = now()`,
    [lc(collection), String(tokenId), tokenUri, JSON.stringify(metadata), name, background, image]
  );
}

// ---- league weeks / pots / claims -------------------------------------------------------------------------

export async function applyWeekFinalized({ week, top, at, txHash }) {
  await query(
    `INSERT INTO coreclash_league_weeks (week, finalized, top, finalized_at, finalize_tx) VALUES ($1, true, $2, $3, $4)
     ON CONFLICT (week) DO UPDATE SET finalized = true, top = EXCLUDED.top, finalized_at = EXCLUDED.finalized_at,
       finalize_tx = EXCLUDED.finalize_tx`,
    [week, JSON.stringify(top.map(lc)), at, txHash]
  );
}

export async function applyWeekPotPaid({ week, token, pot, prizes, burned, marketingShare, rolledOver }) {
  await query(
    `INSERT INTO coreclash_league_pots (week, token, pot, prizes, burned, marketing_share, rolled_over) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (week, token) DO UPDATE SET pot = EXCLUDED.pot, prizes = EXCLUDED.prizes,
       burned = EXCLUDED.burned, marketing_share = EXCLUDED.marketing_share, rolled_over = EXCLUDED.rolled_over`,
    [week, lc(token), String(pot), JSON.stringify(prizes.map(String)), String(burned), String(marketingShare), String(rolledOver)]
  );
}

export async function applyPrizeClaimed({ txHash, logIndex, account, token, amount, at }) {
  await query(
    `INSERT INTO coreclash_prize_claims (tx_hash, log_index, account, token, amount, claimed_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [txHash, logIndex, lc(account), lc(token), String(amount), at]
  );
}

export async function getLeagueWeek(week) {
  const res = await query("SELECT * FROM coreclash_league_weeks WHERE week = $1", [week]);
  return res?.rows[0] || null;
}

export async function getLeaguePots(week) {
  const res = await query("SELECT * FROM coreclash_league_pots WHERE week = $1", [week]);
  return res?.rows || [];
}

export async function listFinalizedWeekTimes() {
  const res = await query("SELECT week, finalized_at FROM coreclash_league_weeks WHERE finalized AND finalized_at IS NOT NULL");
  return res?.rows || [];
}

/** Finalized weeks, newest first, each with its per-token pots/prizes — the league's hall of fame. */
export async function listFinalizedWeeksWithPots(limit = 52) {
  const res = await query(
    `SELECT w.week, w.top, w.finalized_at,
            COALESCE(json_agg(json_build_object('token', p.token, 'pot', p.pot::text, 'prizes', p.prizes)) FILTER (WHERE p.token IS NOT NULL), '[]') AS pots
       FROM coreclash_league_weeks w
       LEFT JOIN coreclash_league_pots p ON p.week = w.week
      WHERE w.finalized
      GROUP BY w.week, w.top, w.finalized_at
      ORDER BY w.week DESC
      LIMIT $1`,
    [limit]
  );
  return res?.rows || [];
}

export async function listUnannouncedFinalizedWeeks() {
  const res = await query("SELECT * FROM coreclash_league_weeks WHERE finalized AND NOT announced ORDER BY week ASC");
  return res?.rows || [];
}

export async function markWeekAnnounced(week) {
  await query("UPDATE coreclash_league_weeks SET announced = true WHERE week = $1", [week]);
}

// ---- price oracle -----------------------------------------------------------------------------------------

export async function insertPriceSample(token, usd18) {
  await query("INSERT INTO coreclash_price_samples (token, usd_price) VALUES ($1, $2)", [lc(token), usd18.toString()]);
}

export async function getPriceSamplesSince(token, sinceMs) {
  const res = await query(
    "SELECT usd_price, sampled_at FROM coreclash_price_samples WHERE token = $1 AND sampled_at > to_timestamp($2 / 1000.0) ORDER BY sampled_at ASC",
    [lc(token), sinceMs]
  );
  return (res?.rows || []).map((r) => ({ usd18: BigInt(String(r.usd_price).split(".")[0]), at: new Date(r.sampled_at).getTime() }));
}

export async function prunePriceSamples(beforeMs) {
  await query("DELETE FROM coreclash_price_samples WHERE sampled_at < to_timestamp($1 / 1000.0)", [beforeMs]);
}

export async function insertPricePost({ token, usd18, target18, clamped, txHash }) {
  await query("INSERT INTO coreclash_price_posts (token, usd_price, target_price, clamped, tx_hash) VALUES ($1, $2, $3, $4, $5)", [
    lc(token),
    usd18.toString(),
    target18.toString(),
    clamped,
    txHash,
  ]);
}

export async function getRecentPricePosts(limit = 20) {
  const res = await query("SELECT * FROM coreclash_price_posts ORDER BY posted_at DESC LIMIT $1", [limit]);
  return res?.rows || [];
}
