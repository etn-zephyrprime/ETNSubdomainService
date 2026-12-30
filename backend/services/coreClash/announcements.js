// backend/services/coreClash/announcements.js
//
// Telegram announcements for Core Clash V2 — posted where the original game posted them: the "Core Clash"
// bot into the Core Clash group (COREBOT_TELEGRAM_BOT_TOKEN / COREBOT_TELEGRAM_CHAT_ID), in the game topic
// COREBOT_GAME_THREAD_ID (copy the old CoreClashGame service's TELEGRAM_MESSAGE_THREAD_ID). Wallets are
// shown by .etn name where they have one (primaryNameResolver), raw short address otherwise.
//
// The old game also posted reveal-progress and reveal-deadline messages; with automatic reveals those
// would be noise, so they're gone. A player 1 who never revealed shows up as a forfeit result instead.
import { ethers } from "ethers";
import { sendCoreClashMessage, sendCoreClashPhoto, escapeHtml, coreClashBotConfigured } from "../../utils/coreClashTelegram.js";
import { roundBreakdown } from "./battle.js";
import { renderBattleCard, renderCreatedCard, renderJoinedCard, renderStandingsCard, renderFinalCard, roundScore } from "./battleCard.js";
import { weekStart } from "./standings.js";
import { leagueLabelFor, battleTag, leagueWeekNumber } from "./battleLabels.js";
import { getMetadataFor } from "./metadata.js";
import { createPrimaryNameResolver } from "../../utils/primaryNameResolver.js";
import { getProvider } from "./chain.js";
import { GAME_THREAD_ID, TOKEN_BY_ADDRESS } from "./config.js";

const REVERSE_REGISTRAR_ADDRESS = process.env.REVERSE_REGISTRAR_ADDRESS || "0xFBB14eDBD8D3f6E7BB240bFA388f6582df0d8E7A";
const GAME_URL = process.env.CORE_CLASH_GAME_URL || "https://coreclash.planetzephyros.xyz";

let resolveName = null;
async function nameOf(addr) {
  if (!addr) return "Unknown";
  try {
    resolveName ??= createPrimaryNameResolver(getProvider(), REVERSE_REGISTRAR_ADDRESS);
    return await resolveName(addr);
  } catch {
    return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
  }
}

function amount(token, raw) {
  const t = TOKEN_BY_ADDRESS[String(token).toLowerCase()];
  const v = Number(ethers.formatUnits(BigInt(String(raw).split(".")[0]), t?.decimals ?? 18));
  const shown = v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toPrecision(3);
  return `${shown} ${t?.symbol || "tokens"}`;
}

const modeLabel = (mode) => (mode === "league" ? "League battle" : "Staked battle");

async function post(text) {
  try {
    await sendCoreClashMessage(text, { threadId: GAME_THREAD_ID });
  } catch (err) {
    console.warn("⚠️  [CoreClash V2] Telegram announcement failed:", err.message);
  }
}

/** Posts `caption` with a rendered picture; falls back to the caption as plain text if the picture or
 *  the photo upload fails. The picture lives only in memory — rendered, uploaded, dropped. */
async function postWithImage(caption, render, filename) {
  try {
    const png = await render();
    await sendCoreClashPhoto(png, caption, { threadId: GAME_THREAD_ID, filename });
  } catch (err) {
    console.warn(`⚠️  [CoreClash V2] ${filename} failed (${err.message}) — posting text instead`);
    await post(caption);
  }
}

/** { caption: "League · Wk1 Battle 2" / "Staked battle #5", card: "LEAGUE WK1 BATTLE 2" (the title font has no "·") / "STAKED BATTLE #5" }.
 *  A league battle is only numbered once it's joined; before that it's "New league battle". */
async function battleNames(game) {
  if (game.mode === "league") {
    const label = game.joined_at ? await leagueLabelFor(game).catch(() => null) : null;
    if (label) return { caption: `League · ${battleTag(game, label)}`, card: `LEAGUE ${battleTag(game, label).toUpperCase()}` };
    if (!game.joined_at) return { caption: "New league battle", card: "NEW LEAGUE BATTLE" };
  }
  return { caption: `${modeLabel(game.mode)} #${game.game_id}`, card: `${game.mode === "league" ? "LEAGUE" : "STAKED"} BATTLE #${game.game_id}` };
}

// Created / joined pictures never show NFT artwork: player 1's team is hidden until the reveal, and the
// cards stay character-free by design (the result card is the one that shows the teams).
export async function announceCreated(game) {
  if (!coreClashBotConfigured()) return; // don't spend ENS lookups on a message that won't be sent
  const player = await nameOf(game.player1);
  const stake = amount(game.token1, game.amount1);
  const league = game.mode === "league";
  const names = await battleNames(game);
  const caption =
    `🎮 <b>${escapeHtml(names.caption)}</b> created\n` +
    `By: <b>${escapeHtml(player)}</b>\n` +
    `${league ? "Entry" : "Stake"}: <b>${escapeHtml(stake)}</b>\n` +
    `<a href="${GAME_URL}">Join the battle</a>`;
  await postWithImage(
    caption,
    () =>
      renderCreatedCard({
        title: names.card,
        subtitle: league ? "Weekly league — top 3 share the pot" : "Open challenge — winner takes the pot",
        player,
        stakes: { label: league ? "ENTRY" : "STAKE", text: stake },
      }),
    `core-clash-${game.game_id}-created.png`
  );
}

export async function announceJoined(game) {
  if (!coreClashBotConfigured()) return; // don't spend ENS lookups on a message that won't be sent
  const [p1, p2] = await Promise.all([nameOf(game.player1), nameOf(game.player2)]);
  const league = game.mode === "league";
  const label = league ? "ENTRY" : "STAKE";
  const names = await battleNames(game);
  const caption =
    `⚔️ <b>${escapeHtml(names.caption)}</b> joined\n` +
    `<b>${escapeHtml(p1)}</b> vs <b>${escapeHtml(p2)}</b>\n` +
    `Result coming up…`;
  await postWithImage(
    caption,
    () =>
      renderJoinedCard({
        title: names.card,
        subtitle: "Battle joined — result coming up",
        left: p1,
        right: p2,
        leftStake: { label, text: amount(game.token1, game.amount1) },
        rightStake: { label, text: amount(game.token2 || game.token1, game.amount2 || game.amount1) },
      }),
    `core-clash-${game.game_id}-joined.png`
  );
}

/** [{ name, image, tokenId }] x3 for the battle card, or null if that team isn't known (never revealed). */
async function teamForCard(team) {
  if (!team?.contracts?.length) return null;
  const pairs = team.contracts.map((c, i) => ({ collection: c, tokenId: team.ids[i] }));
  const meta = await getMetadataFor(pairs).catch(() => new Map());
  return pairs.map((p) => {
    const m = meta.get(`${String(p.collection).toLowerCase()}:${String(p.tokenId)}`)?.metadata || null;
    return { name: m?.name || `#${p.tokenId}`, image: m?.image || null, tokenId: String(p.tokenId) };
  });
}

/** Round-by-round stats for the result card (player 1 = left). Empty when the battle has no rounds
 *  (e.g. a forfeit decided by a broken team rule, or player 1 never revealing). */
function roundsForCard(battle, leftNfts, rightNfts) {
  const t1 = battle?.traits1, t2 = battle?.traits2;
  if (!Array.isArray(t1) || !Array.isArray(t2) || t1.length < 3 || t2.length < 3) return {};
  const sideOf = (w) => (w === "player1" ? "left" : w === "player2" ? "right" : "tie");
  const rounds = [0, 1, 2].map((i) => {
    const b = roundBreakdown(t1[i], t2[i]);
    const name = (team, nfts) => nfts?.[i]?.name || battle?.[team]?.[i]?.name || `#${battle?.[team]?.[i]?.tokenId ?? "?"}`;
    return {
      left: { name: name("team1", leftNfts), traits: t1[i], coreLeft: b.p1.coreLeft, damage: b.p1.damage },
      right: { name: name("team2", rightNfts), traits: t2[i], coreLeft: b.p2.coreLeft, damage: b.p2.damage },
      winner: sideOf(b.winner),
      tiebreak: b.tiebreak,
    };
  });
  return { rounds, bonus: { left: battle.factionBonus?.player1 || null, right: battle.factionBonus?.player2 || null } };
}

function parseTeam(t) {
  if (!t) return null;
  return typeof t === "string" ? JSON.parse(t) : t;
}

export async function announceSettled(game) {
  if (!coreClashBotConfigured()) return; // don't spend ENS lookups on a message that won't be sent
  const names = await battleNames(game);
  const id = escapeHtml(names.caption);
  if (game.outcome === "refund") {
    await post(`↩️ <b>${id}</b> refunded to both players`);
    return;
  }
  const [p1Name, p2Name] = await Promise.all([nameOf(game.player1), nameOf(game.player2)]);
  const prizeAmount = game.mode === "staked" && game.pot ? amount(game.token1, BigInt(String(game.pot)) - BigInt(String(game.fee || 0))) : null;
  let caption;
  if (game.outcome === "tie") {
    caption = `🤝 <b>${id}</b> — it's a tie!\n<b>${escapeHtml(p1Name)}</b> vs <b>${escapeHtml(p2Name)}</b>`;
  } else {
    const winner = escapeHtml(game.winner?.toLowerCase() === game.player1?.toLowerCase() ? p1Name : p2Name);
    const forfeit = game.outcome === "forfeit" ? " (opponent forfeited)" : "";
    const prize = prizeAmount ? `\nPrize: <b>${escapeHtml(prizeAmount)}</b>` : "";
    const league = game.mode === "league" ? (game.league_win_counted === false ? "\n(win not counted: already 3 wins vs this opponent this week)" : "\n+1 league win") : "";
    caption = `🏆 <b>${id}</b>\nWinner: <b>${winner}</b>${forfeit}${prize}${league}`;
  }

  // The battle picture: rendered in memory, uploaded, then dropped — nothing is stored. Any failure
  // (render, IPFS, Telegram photo upload) falls back to the plain text message so the result is never lost.
  await postWithImage(caption, () => renderResultImage(game, { names, p1Name, p2Name, prizeAmount }), `core-clash-${game.game_id}.png`);
}

/**
 * The battle result picture (the one posted to Telegram) for a settled game row. Also served on the
 * site (/coreclash/games/:id/result.png), so "the image" and the site always show the same thing.
 */
export async function renderResultImage(game, pre = {}) {
  const names = pre.names || (await battleNames(game));
  const [p1Name, p2Name] = pre.p1Name ? [pre.p1Name, pre.p2Name] : await Promise.all([nameOf(game.player1), nameOf(game.player2)]);
  const prizeAmount =
    pre.prizeAmount !== undefined ? pre.prizeAmount : game.mode === "staked" && game.pot ? amount(game.token1, BigInt(String(game.pot)) - BigInt(String(game.fee || 0))) : null;
  const side = (addr) => (addr?.toLowerCase() === game.player1?.toLowerCase() ? "left" : "right");
  const winnerSide = game.outcome === "tie" ? "tie" : side(game.winner);
  const battle = typeof game.battle === "string" ? JSON.parse(game.battle) : game.battle;
  const [leftNfts, rightNfts] = await Promise.all([teamForCard(parseTeam(game.team1)), teamForCard(parseTeam(game.team2))]);
  const leagueLine = game.league_win_counted === false ? "Win not counted (3 vs this opponent)" : "+1 league win";
  return renderBattleCard({
    title: names.card,
    subtitle:
      game.mode === "league"
        ? game.outcome === "tie" ? "Draw — both entries go to the weekly pot" : leagueLine
        : prizeAmount ? (game.outcome === "tie" ? `Draw — ${prizeAmount} split between both players` : `Prize: ${prizeAmount}`) : null,
    left: { name: p1Name, nfts: leftNfts },
    right: { name: p2Name, nfts: rightNfts },
    winner: winnerSide,
    score: roundScore(battle),
    forfeit: game.outcome === "forfeit" ? (winnerSide === "left" ? "right" : "left") : null,
    ...roundsForCard(battle, leftNfts, rightNfts),
  });
}

export async function announceCancelled(game) {
  if (!coreClashBotConfigured()) return; // don't spend ENS lookups on a message that won't be sent
  if (game.mode === "league" && !game.joined_at) {
    await post(`❌ <b>Open league battle</b> by <b>${escapeHtml(await nameOf(game.player1))}</b> cancelled`);
    return;
  }
  await post(`❌ <b>${escapeHtml((await battleNames(game)).caption)}</b> cancelled`);
}

const isZeroAddr = (a) => !a || /^0x0+$/i.test(a);

/** "5 Jan – 11 Jan 2027" for a league week (Monday 00:00 UTC to the next Monday). */
function weekRange(week) {
  const fmt = (d, year) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
  const start = new Date(weekStart(week) * 1000);
  const end = new Date((weekStart(week + 1) - 1) * 1000);
  return `${fmt(start)} – ${fmt(end, true)}`;
}

/** "2d 14h" / "5h 20m" until `toS` (unix seconds). */
function timeUntil(toS, nowS = Math.floor(Date.now() / 1000)) {
  const s = Math.max(0, toS - nowS);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m}m`;
}

/** standings: computeStandings() output; pots: [{ token, pot }] (raw amounts). Posted with a picture: the
 *  league table (daily) or the podium (final) — text and shapes only, rendered in memory, never stored. */
export async function announceStandings({ week, standings, pots, final = false, top = null, prizesByToken = null }) {
  if (!coreClashBotConfigured()) return; // don't spend ENS lookups on a message that won't be sent
  const medals = ["🥇", "🥈", "🥉"];
  const livePots = pots.filter((p) => BigInt(String(p.pot).split(".")[0]) > 0n);
  const potLines = livePots.map((p) => amount(p.token, p.pot));
  const potLine = potLines.join(" + ") || "empty";
  let lines;
  let render;
  if (final && top) {
    const places = await Promise.all(
      top.map(async (addr, i) => ({
        name: isZeroAddr(addr) ? null : await nameOf(addr),
        prize: (prizesByToken || []).filter((p) => p.prizes?.[i] && BigInt(String(p.prizes[i])) > 0n).map((p) => amount(p.token, p.prizes[i])).join(" + "),
      }))
    );
    lines = places.map((p, i) => (p.name ? `${medals[i]} <b>${escapeHtml(p.name)}</b>${p.prize ? ` — ${escapeHtml(p.prize)}` : ""}` : `${medals[i]} — unfilled (rolls into next week)`));
    render = () => renderFinalCard({ title: `LEAGUE WEEK ${leagueWeekNumber(week)} FINAL`, subtitle: weekRange(week), places, potLines });
  } else {
    const ranked = standings.filter((s) => s.rank);
    const rows = await Promise.all(ranked.slice(0, 8).map(async (s) => ({ rank: s.rank, name: await nameOf(s.address), wins: s.wins, games: s.games })));
    lines = rows.length
      ? rows.slice(0, 5).map((r, i) => `${medals[i] || `${i + 1}.`} <b>${escapeHtml(r.name)}</b> — ${r.wins} win${r.wins === 1 ? "" : "s"} (${r.games} played)`)
      : ["No wins yet — the top 3 spots are wide open!"];
    render = () =>
      renderStandingsCard({ title: `WEEK ${leagueWeekNumber(week)} STANDINGS`, subtitle: weekRange(week), rows, potLines, endsIn: timeUntil(weekStart(week + 1)) });
  }
  const title = final
    ? `🏁 <b>Core Clash League — Week ${leagueWeekNumber(week)} final results</b>\n${escapeHtml(weekRange(week))}`
    : `📊 <b>Core Clash League — Week ${leagueWeekNumber(week)}</b>\n${escapeHtml(weekRange(week))} · ends in ${escapeHtml(timeUntil(weekStart(week + 1)))}`;
  const footer = final ? "\nPrizes are being sent to the winners." : `\nPot: <b>${escapeHtml(potLine)}</b>\nTop 3 win 60% / 20% / 10% of the pot, 5% is burned. <a href="${GAME_URL}">Play now</a>`;
  await postWithImage(`${title}\n\n${lines.join("\n")}\n${footer}`, render, `core-clash-league-${week}${final ? "-final" : ""}.png`);
}
