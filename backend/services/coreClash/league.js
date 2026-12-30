// backend/services/coreClash/league.js
//
// Weekly league automation (anyone may do all of this on-chain; the backend just makes sure it happens):
//   - finalize each finished week (in batches, CoreClashGameV2.finalizeWeek),
//   - claim prizes for the winners and the marketing wallet's share (claimPrize sends to the account, never to the caller),
//   - daily standings post at 00:00 UTC (not Mondays: the week has just rolled over, and the final-result
//     post for the week that ended goes out instead), and the final result once a week is finalized —
//     both into the Core Clash game topic (announcements.js).
import { ethers } from "ethers";
import { getGameContract, getResolverWallet, getProvider } from "./chain.js";
import * as db from "../../db/coreClash.js";
import { computeStandings, weekOf } from "./standings.js";
import { announceStandings } from "./announcements.js";

const FINALIZE_BATCH = 200;
const CLAIM_LOOKBACK_WEEKS = 8;
const STANDINGS_HOUR_UTC = 0;
const STANDINGS_STATE_ID = "standings-post-day";

async function finalizeWeeks(currentWeek) {
  const game = getGameContract(getResolverWallet());
  const read = getGameContract();
  // Weeks with games or pots, plus every week that RECEIVED a rollover (unfilled places roll into the week
  // that was current when the earlier week was finalized) — a quiet week holding only rolled-over prizes
  // still has to be finalized, or that pot would sit there until the next one is.
  const candidates = new Set(await db.listLeagueWeeksWithActivity());
  for (const fin of await db.listFinalizedWeekTimes()) candidates.add(weekOf(Math.floor(new Date(fin.finalized_at).getTime() / 1000)));
  const weeks = [...candidates].filter((w) => w < currentWeek).sort((x, y) => x - y);
  for (const week of weeks) {
    const row = await db.getLeagueWeek(week);
    if (row?.finalized) continue;
    let [info, playerCount] = await read.getWeek(week);
    if (info.finalized) continue;
    const [, pots] = await read.weekPots(week);
    if (Number(playerCount) === 0 && pots.every((p) => p === 0n)) continue;
    for (let i = 0; i < 1000 && !info.finalized; i++) {
      const tx = await game.finalizeWeek(week, FINALIZE_BATCH);
      await tx.wait();
      [info] = await read.getWeek(week);
    }
    console.log(`✅ [CoreClash V2] finalized league week ${week}`);
  }
}

async function claimPrizes(currentWeek) {
  const game = getGameContract(getResolverWallet());
  const read = getGameContract();
  const tokens = await read.leagueTokens();
  const marketing = await read.marketingWallet();
  const accounts = new Set([marketing.toLowerCase()]);
  // Winners are read from the contract, not the index: a week finalized earlier in this same pass isn't
  // indexed yet, and its winners shouldn't have to wait for the next pass to be paid.
  for (let w = Math.max(currentWeek - CLAIM_LOOKBACK_WEEKS, 0); w < currentWeek; w++) {
    const [info] = await read.getWeek(w);
    if (!info.finalized) continue;
    for (const a of info.top) if (a !== ethers.ZeroAddress) accounts.add(a.toLowerCase());
  }
  for (const account of accounts) {
    for (const token of tokens) {
      const owed = await read.claimable(account, token);
      if (owed === 0n) continue;
      const tx = await game.claimPrize(account, token);
      await tx.wait();
      console.log(`✅ [CoreClash V2] claimed prize for ${account}: ${ethers.formatEther(owed)} of ${token} (${tx.hash})`);
    }
  }
}

async function postFinalResults() {
  for (const wk of await db.listUnannouncedFinalizedWeeks()) {
    const week = Number(wk.week);
    const top = typeof wk.top === "string" ? JSON.parse(wk.top) : wk.top;
    const pots = await db.getLeaguePots(week);
    const prizesByToken = pots.map((p) => ({ token: p.token, prizes: typeof p.prizes === "string" ? JSON.parse(p.prizes) : p.prizes }));
    await announceStandings({ week, standings: [], pots, final: true, top, prizesByToken });
    await db.markWeekAnnounced(week);
  }
}

async function postDailyStandings(nowS, currentWeek) {
  const now = new Date(nowS * 1000);
  if (now.getUTCHours() !== STANDINGS_HOUR_UTC) return;
  if (now.getUTCDay() === 1) return; // Monday 00:00: a brand-new empty week — the final-result post covers it
  const day = Number(now.toISOString().slice(0, 10).replaceAll("-", ""));
  if ((await db.getIndexerBlock(STANDINGS_STATE_ID)) === day) return;
  await db.setIndexerBlock(STANDINGS_STATE_ID, day); // mark first: never double-post on a crash mid-send
  const standings = computeStandings(await db.listLeagueGamesForWeek(currentWeek));
  const read = getGameContract();
  const [tokens, amounts] = await read.weekPots(currentWeek);
  const pots = tokens.map((t, i) => ({ token: t, pot: amounts[i].toString() }));
  await announceStandings({ week: currentWeek, standings, pots });
}

export async function leagueOnce() {
  const nowS = Number((await getProvider().getBlock("latest")).timestamp);
  const currentWeek = weekOf(nowS);
  if (getResolverWallet()) {
    await finalizeWeeks(currentWeek);
    await claimPrizes(currentWeek);
  }
  await postFinalResults();
  await postDailyStandings(nowS, currentWeek);
}
