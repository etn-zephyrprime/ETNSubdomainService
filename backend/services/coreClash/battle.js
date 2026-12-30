// backend/services/coreClash/battle.js
//
// The Core Clash battle itself — pure functions, no I/O. Ported from CoreClashGame's backend/gameLogic.js
// (getRoundResult / computeWinner / getTeamFactionBonus / applyAttackBoost), with one deliberate change for
// the V2 restart: there is NO XP any more (user decision 2026-12-29), so a battle is purely the NFTs' own
// stats plus the faction bonus. Everything else — the round formula, the deterministic tie-breakers, the
// +10% attack (rounded up) for an all-one-faction team — is unchanged.
//
// Team rules (also enforced by the original frontend before a team could be submitted):
//   - no duplicate character (same name ignoring its "#123" number),
//   - each RARE background at most once per team.
// The contract can't see metadata, so these are enforced here when the resolver decides a result: a team
// that breaks them forfeits (both broken -> tie). The commit endpoint refuses such a team up front for
// player 1, and the frontend does the same for player 2.
import { COLLECTION_BY_ADDRESS, COMPROMISED_COLLECTIONS, RARE_BACKGROUNDS } from "./config.js";

/** traits = [attack, defense, vitality, agility, core] */
export function extractTraits(metadata) {
  const find = (name) => {
    const attr = metadata?.attributes?.find((a) => String(a.trait_type || "").toLowerCase() === name.toLowerCase());
    const n = attr ? Number(attr.value) : 0;
    return Number.isFinite(n) ? n : 0;
  };
  return [find("Attack"), find("Defense"), find("Vitality"), find("Agility"), find("CORE")];
}

export function extractBackground(metadata) {
  const attr = metadata?.attributes?.find((a) => String(a.trait_type || "").toLowerCase() === "background");
  return attr?.value != null ? String(attr.value).trim() : "Unknown";
}

export function baseCharacterName(metadata) {
  return String(metadata?.name || "").replace(/\s*#\d+$/i, "").trim().toLowerCase();
}

/**
 * Checks a team's metadata against the team rules. `team` = [{ contract, tokenId, metadata }] x3.
 * Returns { valid, reason }.
 */
export function validateTeam(team) {
  if (!Array.isArray(team) || team.length !== 3) return { valid: false, reason: "A team is exactly 3 NFTs" };
  const names = new Set();
  const rare = new Set();
  for (const nft of team) {
    if (COMPROMISED_COLLECTIONS[String(nft.contract).toLowerCase()]) {
      return { valid: false, reason: `${COMPROMISED_COLLECTIONS[String(nft.contract).toLowerCase()]} is not playable (compromised collection)` };
    }
    if (!COLLECTION_BY_ADDRESS[String(nft.contract).toLowerCase()]) {
      return { valid: false, reason: `Unknown collection ${nft.contract}` };
    }
    if (!nft.metadata) return { valid: false, reason: `Missing metadata for token ${nft.tokenId}` };
    const name = baseCharacterName(nft.metadata);
    if (name && names.has(name)) return { valid: false, reason: `Duplicate character: ${nft.metadata.name}` };
    names.add(name);
    const bg = extractBackground(nft.metadata);
    const rareMatch = RARE_BACKGROUNDS.find((b) => b.toLowerCase() === bg.toLowerCase());
    if (rareMatch) {
      if (rare.has(rareMatch)) return { valid: false, reason: `Rare background used twice: ${rareMatch}` };
      rare.add(rareMatch);
    }
  }
  return { valid: true, reason: null };
}

/** Faction name if all three NFTs are from one faction (KIN: VKIN/VQLE, SCIONS: SCIONS), else null. */
export function getTeamFactionBonus(contracts) {
  if (!Array.isArray(contracts) || contracts.length !== 3) return null;
  const factions = contracts.map((c) => COLLECTION_BY_ADDRESS[String(c).toLowerCase()]?.faction || null);
  if (factions.some((f) => !f)) return null;
  return factions.every((f) => f === factions[0]) ? factions[0] : null;
}

/** +boostPercent% attack on each NFT, rounded up (attack is traits[0]). */
export function applyAttackBoost(traitsArr, boostPercent = 10) {
  const multiplier = 1 + boostPercent / 100;
  return traitsArr.map((t) => {
    const boosted = [...t];
    boosted[0] = Math.ceil(boosted[0] * multiplier);
    return boosted;
  });
}

export function getRoundResult(traits1, traits2) {
  const atk1 = traits1[0] + traits1[3];
  const def1 = traits1[1] + traits1[2];
  const core1 = traits1[4];
  const atk2 = traits2[0] + traits2[3];
  const def2 = traits2[1] + traits2[2];
  const core2 = traits2[4];

  const damage1 = atk2 > def1 ? atk2 - def1 : 0;
  const mod1 = core1 > damage1 ? core1 - damage1 : 0;
  const damage2 = atk1 > def2 ? atk1 - def2 : 0;
  const mod2 = core2 > damage2 ? core2 - damage2 : 0;

  let p1_wins = 0;
  let p2_wins = 0;
  if (mod1 > mod2) p1_wins = 1;
  else if (mod2 > mod1) p2_wins = 1;
  else {
    const score1 = traits1[0] + traits1[1] + traits1[2] + traits1[3];
    const score2 = traits2[0] + traits2[1] + traits2[2] + traits2[3];
    if (score1 > score2) p1_wins = 1;
    else if (score2 > score1) p2_wins = 1;
  }
  return { p1_wins, p2_wins, round_diff: mod1 - mod2 };
}

/**
 * The working behind getRoundResult, for showing players why a round went the way it did.
 * Same formula (and must stay in step with it): attack = Attack + Agility, defence = Defense + Vitality,
 * damage taken = opponent's attack − your defence (never below 0), core left = CORE − damage (never below 0).
 * Most core left wins; equal core left → higher total of the four combat stats wins.
 */
export function roundBreakdown(traits1, traits2) {
  const side = (mine, theirs) => {
    const attack = mine[0] + mine[3];
    const defence = mine[1] + mine[2];
    const theirAttack = theirs[0] + theirs[3];
    const damage = Math.max(0, theirAttack - defence);
    return { attack, defence, core: mine[4], damage, coreLeft: Math.max(0, mine[4] - damage), total: mine[0] + mine[1] + mine[2] + mine[3] };
  };
  const p1 = side(traits1, traits2);
  const p2 = side(traits2, traits1);
  const { p1_wins, p2_wins, round_diff } = getRoundResult(traits1, traits2);
  return { p1, p2, winner: p1_wins ? "player1" : p2_wins ? "player2" : "tie", diff: round_diff, tiebreak: p1.coreLeft === p2.coreLeft };
}

export function computeWinner(traits1Arr, traits2Arr) {
  let p1 = 0;
  let p2 = 0;
  let totalDiff = 0;
  const roundResults = [];
  for (let i = 0; i < 3; i++) {
    const { p1_wins, p2_wins, round_diff } = getRoundResult(traits1Arr[i], traits2Arr[i]);
    p1 += p1_wins;
    p2 += p2_wins;
    totalDiff += round_diff;
    roundResults.push({ round: i + 1, winner: p1_wins ? "player1" : p2_wins ? "player2" : "tie", diff: round_diff });
  }
  let winner = "tie";
  if (p1 > p2) winner = "player1";
  else if (p2 > p1) winner = "player2";
  else if (totalDiff > 0) winner = "player1";
  else if (totalDiff < 0) winner = "player2";
  return { winner, roundResults };
}

/**
 * Decides a battle. team1/team2 = [{ contract, tokenId, metadata }] x3 (round i = team1[i] vs team2[i]).
 * Returns { winner: "player1" | "player2" | "tie", reason, roundResults, traits1, traits2, factionBonus }.
 */
export function resolveBattle(team1, team2) {
  const v1 = validateTeam(team1);
  const v2 = validateTeam(team2);
  if (!v1.valid || !v2.valid) {
    const winner = !v1.valid && !v2.valid ? "tie" : !v1.valid ? "player2" : "player1";
    return {
      winner,
      reason: `Team rule broken — ${[!v1.valid && `player 1: ${v1.reason}`, !v2.valid && `player 2: ${v2.reason}`].filter(Boolean).join("; ")}`,
      roundResults: [],
      traits1: null,
      traits2: null,
      factionBonus: { player1: null, player2: null },
    };
  }

  let traits1 = team1.map((n) => extractTraits(n.metadata));
  let traits2 = team2.map((n) => extractTraits(n.metadata));
  const f1 = getTeamFactionBonus(team1.map((n) => n.contract));
  const f2 = getTeamFactionBonus(team2.map((n) => n.contract));
  if (f1) traits1 = applyAttackBoost(traits1, 10);
  if (f2) traits2 = applyAttackBoost(traits2, 10);

  const { winner, roundResults } = computeWinner(traits1, traits2);
  return { winner, reason: null, roundResults, traits1, traits2, factionBonus: { player1: f1, player2: f2 } };
}
