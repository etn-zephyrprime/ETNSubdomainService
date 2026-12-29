// backend/services/coreClash/standings.js
//
// Live weekly league standings, computed from indexed league results with the SAME ranking the contract
// uses at finalization (CoreClashGameV2._ranksAbove): most counted wins, then FEWER league games, then the
// earlier last counted win, then whoever played first that week. This is a display of the week in
// progress; the contract's own WeekFinalized result is what pays out.

/**
 * games: league games settled in the week, in settlement order, each
 *   { player1, player2, winner (address|null), league_win_counted, settled_at }.
 * Returns ranked [{ address, wins, games, lastWinAt (ms|null), rank }], players with 0 wins included
 * (ranked after everyone with wins, unranked for prizes).
 */
export function computeStandings(games) {
  const players = new Map(); // address -> { address, wins, games, lastWinAt, order }
  let order = 0;
  const touch = (addr) => {
    const a = String(addr).toLowerCase();
    if (!players.has(a)) players.set(a, { address: a, wins: 0, games: 0, lastWinAt: null, order: order++ });
    return players.get(a);
  };
  for (const g of games) {
    const p1 = touch(g.player1);
    const p2 = touch(g.player2);
    p1.games += 1;
    p2.games += 1;
    if (g.winner && g.league_win_counted) {
      const w = String(g.winner).toLowerCase() === p1.address ? p1 : p2;
      w.wins += 1;
      w.lastWinAt = new Date(g.settled_at).getTime();
    }
  }
  const ranked = [...players.values()].sort((a, b) => {
    if (a.wins !== b.wins) return b.wins - a.wins;
    if (a.wins === 0) return a.order - b.order;
    if (a.games !== b.games) return a.games - b.games;
    if (a.lastWinAt !== b.lastWinAt) return a.lastWinAt - b.lastWinAt;
    return a.order - b.order;
  });
  return ranked.map((p, i) => ({ address: p.address, wins: p.wins, games: p.games, lastWinAt: p.lastWinAt, rank: p.wins > 0 ? i + 1 : null }));
}

/** League week number and bounds, matching CoreClashGameV2.weekOf / weekStart (Monday 00:00 UTC). */
const WEEK_S = 7 * 24 * 3600;
const OFFSET_S = 4 * 24 * 3600;
export function weekOf(tsSeconds) {
  return Math.floor((tsSeconds - OFFSET_S) / WEEK_S);
}
export function weekStart(week) {
  return week * WEEK_S + OFFSET_S;
}

export const PRIZE_BPS = [6000, 2000, 1000];
