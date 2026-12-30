// Core Clash — friendly league battle names: "Wk1 Battle 2" instead of the on-chain game id.
//
// Week 1 is the league week V2 launched in (Mon 28 Dec 2026, chain week 2973; override with
// CORE_CLASH_V2_LEAGUE_WEEK_ONE, e.g. for a local chain). A battle's number is its order among the league
// battles CREATED that week, counted by game id. Cancelled/refunded battles keep their number, so a label
// never changes once given. Note it's the creation week: a battle created late on Sunday and settled after
// Monday 00:00 UTC still carries the old week's label, though its win counts in the week it settled.
// Staked battles keep their game id ("Staked battle #5").

import * as db from "../../db/coreClash.js";
import { weekOf, weekStart } from "./standings.js";

const weekOneEnv = String(process.env.CORE_CLASH_V2_LEAGUE_WEEK_ONE ?? "").trim();
export const LEAGUE_WEEK_ONE = /^\d+$/.test(weekOneEnv) ? Number(weekOneEnv) : 2973;

/** Chain week -> the number players see (1, 2, 3…). */
export const leagueWeekNumber = (week) => Number(week) - LEAGUE_WEEK_ONE + 1;

const toSeconds = (t) => Math.floor(new Date(t).getTime() / 1000);

// Finished weeks never change: their id lists are kept; the current week is re-read each time.
const pastWeeks = new Map(); // chain week -> Map(gameId -> battle number)
const PAST_WEEKS_MAX = 60;

async function battleNumbersForWeek(week, nowS = Math.floor(Date.now() / 1000)) {
  if (pastWeeks.has(week)) return pastWeeks.get(week);
  const ids = await db.listLeagueGameIdsCreatedBetween(new Date(weekStart(week) * 1000), new Date(weekStart(week + 1) * 1000));
  const map = new Map(ids.map((id, i) => [String(id), i + 1]));
  if (weekStart(week + 1) + 3600 < nowS) {
    pastWeeks.set(week, map);
    if (pastWeeks.size > PAST_WEEKS_MAX) pastWeeks.delete(pastWeeks.keys().next().value);
  }
  return map;
}

/**
 * { week, battle } for each league row (keyed by game id); staked rows are skipped.
 * @param {Array<{game_id, mode, created_at}>} rows
 */
export async function leagueLabelsFor(rows) {
  const out = new Map();
  const byWeek = new Map();
  for (const r of rows) {
    if (r?.mode !== "league" || !r.created_at) continue;
    const w = weekOf(toSeconds(r.created_at));
    if (!byWeek.has(w)) byWeek.set(w, []);
    byWeek.get(w).push(String(r.game_id));
  }
  for (const [w, ids] of byWeek) {
    const numbers = await battleNumbersForWeek(w);
    for (const id of ids) if (numbers.has(id)) out.set(id, { week: leagueWeekNumber(w), battle: numbers.get(id) });
  }
  return out;
}

export async function leagueLabelFor(row) {
  return (await leagueLabelsFor([row])).get(String(row?.game_id)) || null;
}

/** "Wk1 Battle 2" (league) / "#5" (staked, or a league battle whose label couldn't be worked out). */
export function battleTag(row, label) {
  return label ? `Wk${label.week} Battle ${label.battle}` : `#${row.game_id}`;
}
