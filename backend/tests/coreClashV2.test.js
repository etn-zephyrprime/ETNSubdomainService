// Core Clash V2 — pure logic: battle engine, team rules, commit/secret sealing, oracle maths, standings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { resolveBattle, validateTeam, getTeamFactionBonus, applyAttackBoost, computeWinner, extractBackground } from "../services/coreClash/battle.js";
import { computeCommit, teamHash, randomSalt, sealSecret, openSecret } from "../services/coreClash/commit.js";
import { toUsd18, median, moveBps, clampToKeeperLimit, shouldPost } from "../services/coreClash/oracleMath.js";
import { computeStandings, weekOf, weekStart } from "../services/coreClash/standings.js";
import { publicGame } from "../utils/coreClashV2Router.js";
import { COLLECTION_BY_ADDRESS, COMPROMISED_COLLECTIONS } from "../services/coreClash/config.js";

const VKIN = "0x3fc7665b1f6033ff901405cddf31c2e04b8a2ab4";
const VQLE = "0x8cfbb04c54d35e2e8471ad9040d40d73c08136f0";
const SCIONS = "0xac620b1a3de23f4eb0a69663613babf73f6c535d";
const EVG = "0x5c81a5609eaeef7962f1d089d6343f9790387901"; // compromised — never playable

function nft(contract, tokenId, name, [atk, def, vit, agi, core], background = "Blue") {
  return {
    contract,
    tokenId: String(tokenId),
    metadata: {
      name,
      attributes: [
        { trait_type: "Background", value: background },
        { trait_type: "Attack", value: atk },
        { trait_type: "Defense", value: def },
        { trait_type: "Vitality", value: vit },
        { trait_type: "Agility", value: agi },
        { trait_type: "CORE", value: core },
      ],
    },
  };
}

// ---- battle ------------------------------------------------------------------------------------------------

test("faction bonus only for a single-faction team", () => {
  assert.equal(getTeamFactionBonus([VKIN, VQLE, VKIN]), "KIN");
  assert.equal(getTeamFactionBonus([SCIONS, SCIONS, SCIONS]), "SCIONS");
  assert.equal(getTeamFactionBonus([VKIN, SCIONS, VKIN]), null);
  assert.equal(getTeamFactionBonus([SCIONS, SCIONS, EVG]), null);
  assert.equal(getTeamFactionBonus([VKIN, VKIN, "0x0000000000000000000000000000000000000001"]), null);
});

test("attack boost rounds up and touches attack only", () => {
  assert.deepEqual(applyAttackBoost([[51, 1, 2, 3, 4]]), [[57, 1, 2, 3, 4]]); // 56.1 -> 57
  // 50 * 1.1 is 55.00000000000001 in floating point, so it rounds up to 56 — exactly what the original
  // game's gameLogic.js did; kept so V2 battles play out the same as V1 ones.
  assert.deepEqual(applyAttackBoost([[50, 1, 2, 3, 4]]), [[56, 1, 2, 3, 4]]);
  assert.deepEqual(applyAttackBoost([[40, 1, 2, 3, 4]]), [[44, 1, 2, 3, 4]]);
});

test("a stronger team wins every round", () => {
  const strong = [nft(VKIN, 1, "A", [90, 90, 90, 90, 90]), nft(VKIN, 2, "B", [90, 90, 90, 90, 90]), nft(SCIONS, 3, "C", [90, 90, 90, 90, 90])];
  const weak = [nft(SCIONS, 4, "D", [10, 10, 10, 10, 10]), nft(VQLE, 5, "E", [10, 10, 10, 10, 10]), nft(SCIONS, 6, "F", [10, 10, 10, 10, 10])];
  const r = resolveBattle(strong, weak);
  assert.equal(r.winner, "player1");
  assert.equal(r.roundResults.length, 3);
  assert.ok(r.roundResults.every((x) => x.winner === "player1"));
  assert.equal(resolveBattle(weak, strong).winner, "player2");
});

test("identical teams tie", () => {
  const t = (o) => [nft(VKIN, 1 + o, "A", [50, 50, 50, 50, 50]), nft(VQLE, 2 + o, "B", [50, 50, 50, 50, 50]), nft(SCIONS, 3 + o, "C", [50, 50, 50, 50, 50])];
  assert.equal(resolveBattle(t(0), t(10)).winner, "tie");
});

test("faction bonus can swing an otherwise-tied battle", () => {
  const kin = [nft(VKIN, 1, "A", [50, 50, 50, 50, 50]), nft(VKIN, 2, "B", [50, 50, 50, 50, 50]), nft(VQLE, 3, "C", [50, 50, 50, 50, 50])];
  const mixed = [nft(VKIN, 4, "D", [50, 50, 50, 50, 50]), nft(SCIONS, 5, "E", [50, 50, 50, 50, 50]), nft(SCIONS, 6, "F", [50, 50, 50, 50, 50])];
  const r = resolveBattle(kin, mixed);
  assert.equal(r.factionBonus.player1, "KIN");
  assert.equal(r.factionBonus.player2, null);
  assert.equal(r.winner, "player1");
});

test("total diff breaks a 1-1 round split", () => {
  // round 1 p1 wins by a lot, round 2 p2 by a little, round 3 tie
  const { winner } = computeWinner(
    [[100, 0, 0, 0, 100], [0, 0, 0, 0, 10], [0, 0, 0, 0, 0]],
    [[0, 0, 0, 0, 0], [0, 0, 0, 0, 12], [0, 0, 0, 0, 0]]
  );
  assert.equal(winner, "player1");
});

test("team rules: duplicate character and repeated rare background", () => {
  const ok = [nft(VKIN, 1, "Lumora #1", [1, 1, 1, 1, 1], "Gold"), nft(VKIN, 2, "Varkhul", [1, 1, 1, 1, 1], "Silver"), nft(SCIONS, 3, "Thorn", [1, 1, 1, 1, 1])];
  assert.equal(validateTeam(ok).valid, true);
  const dupName = [nft(VKIN, 1, "Lumora #1", [1, 1, 1, 1, 1]), nft(VKIN, 2, "Lumora #2", [1, 1, 1, 1, 1]), nft(SCIONS, 3, "Thorn", [1, 1, 1, 1, 1])];
  assert.match(validateTeam(dupName).reason, /Duplicate character/);
  const dupRare = [nft(VKIN, 1, "A", [1, 1, 1, 1, 1], "Gold"), nft(VKIN, 2, "B", [1, 1, 1, 1, 1], "gold"), nft(SCIONS, 3, "C", [1, 1, 1, 1, 1])];
  assert.match(validateTeam(dupRare).reason, /Rare background/);
  const nonRareRepeat = [nft(VKIN, 1, "A", [1, 1, 1, 1, 1], "Blue"), nft(VKIN, 2, "B", [1, 1, 1, 1, 1], "Blue"), nft(SCIONS, 3, "C", [1, 1, 1, 1, 1], "Blue")];
  assert.equal(validateTeam(nonRareRepeat).valid, true);
  assert.equal(validateTeam([{ contract: VKIN, tokenId: "1", metadata: null }, ...ok.slice(1)]).valid, false);
});

test("breaking a team rule forfeits; both breaking is a tie", () => {
  const good = [nft(VKIN, 1, "A", [1, 1, 1, 1, 1]), nft(VKIN, 2, "B", [1, 1, 1, 1, 1]), nft(SCIONS, 3, "C", [1, 1, 1, 1, 1])];
  const bad = [nft(VKIN, 4, "X #1", [99, 99, 99, 99, 99]), nft(VKIN, 5, "X #2", [99, 99, 99, 99, 99]), nft(SCIONS, 6, "Y", [99, 99, 99, 99, 99])];
  assert.equal(resolveBattle(good, bad).winner, "player1");
  assert.equal(resolveBattle(bad, good).winner, "player2");
  assert.equal(resolveBattle(bad, bad).winner, "tie");
});

test("EVG (compromised) is never a playable collection", () => {
  assert.equal(COLLECTION_BY_ADDRESS[EVG], undefined);
  assert.ok(COMPROMISED_COLLECTIONS[EVG]);
  const withEvg = [nft(VKIN, 1, "A", [1, 1, 1, 1, 1]), nft(VQLE, 2, "B", [1, 1, 1, 1, 1]), nft(EVG, 3, "C", [99, 99, 99, 99, 99])];
  assert.match(validateTeam(withEvg).reason, /compromised/);
  const good = [nft(VKIN, 4, "D", [1, 1, 1, 1, 1]), nft(VQLE, 5, "E", [1, 1, 1, 1, 1]), nft(SCIONS, 6, "F", [1, 1, 1, 1, 1])];
  assert.equal(resolveBattle(withEvg, good).winner, "player2"); // the EVG team forfeits, however strong
});

test("background with missing attribute is Unknown", () => {
  assert.equal(extractBackground({ attributes: [] }), "Unknown");
  assert.equal(extractBackground({ attributes: [{ trait_type: "background", value: " Gold " }] }), "Gold");
});

// ---- commit / sealing --------------------------------------------------------------------------------------

test("commit matches the contract's abi.encode layout and changes with every input", () => {
  const base = {
    chainId: 52014,
    gameAddress: "0x1111111111111111111111111111111111111111",
    player: "0x2222222222222222222222222222222222222222",
    salt: 123n,
    nftContracts: [VKIN, VQLE, SCIONS].map((a) => ethers.getAddress(a)),
    nftIds: [1n, 2n, 3n],
  };
  const expected = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "address", "uint256", "address[3]", "uint256[3]"],
      [base.chainId, base.gameAddress, base.player, base.salt, base.nftContracts, base.nftIds]
    )
  );
  assert.equal(computeCommit(base), expected);
  assert.notEqual(computeCommit({ ...base, salt: 124n }), expected);
  assert.notEqual(computeCommit({ ...base, chainId: 5201420 }), expected);
  assert.notEqual(computeCommit({ ...base, nftIds: [1n, 2n, 4n] }), expected);
  assert.equal(teamHash(base.nftContracts, base.nftIds), ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[3]", "uint256[3]"], [base.nftContracts, base.nftIds])));
});

test("salt is 256-bit random", () => {
  const a = randomSalt();
  const b = randomSalt();
  assert.notEqual(a, b);
  assert.ok(a < 2n ** 256n);
});

test("sealed secrets round-trip and reject a wrong key or tampering", () => {
  const key = "ab".repeat(32);
  const secret = { salt: 2n ** 255n + 7n, nftContracts: [VKIN, VQLE, SCIONS], nftIds: [1n, 22n, 333n] };
  const sealed = sealSecret(key, secret);
  assert.match(sealed, /^v1:/);
  assert.ok(!sealed.includes(String(secret.salt)));
  assert.deepEqual(openSecret(key, sealed), secret);
  assert.throws(() => openSecret("cd".repeat(32), sealed));
  const parts = sealed.split(":");
  const ct = Buffer.from(parts[3], "base64");
  ct[0] ^= 1;
  parts[3] = ct.toString("base64");
  assert.throws(() => openSecret(key, parts.join(":")));
  assert.throws(() => sealSecret("short", secret), /64 hex/);
});

// ---- oracle maths ------------------------------------------------------------------------------------------

test("toUsd18 scales exactly and rejects junk", () => {
  assert.equal(toUsd18(1), 10n ** 18n);
  assert.equal(toUsd18("0.0025"), 25n * 10n ** 14n);
  assert.equal(toUsd18(0), null);
  assert.equal(toUsd18(-1), null);
  assert.equal(toUsd18("nope"), null);
});

test("median ignores a single spike", () => {
  const p = 10n ** 18n;
  assert.equal(median([p, p, 50n * p, p, p]), p);
  assert.equal(median([1n, 3n]), 2n);
  assert.equal(median([]), null);
});

test("keeper clamp stays inside the contract's ±50%", () => {
  const p = 10n ** 18n;
  const up = clampToKeeperLimit(p, 3n * p);
  assert.equal(up.clamped, true);
  assert.ok(moveBps(p, up.price) < 5000);
  const down = clampToKeeperLimit(p, p / 10n);
  assert.equal(down.clamped, true);
  assert.ok(moveBps(p, down.price) < 5000);
  assert.deepEqual(clampToKeeperLimit(p, (p * 12n) / 10n), { price: (p * 12n) / 10n, clamped: false });
});

test("shouldPost: on a big enough move or an ageing price only", () => {
  const p = 10n ** 18n;
  const base = { onChainPrice: p, onChainUpdatedAtMs: 0, nowMs: 3600_000, maxIntervalMs: 8 * 3600_000, minMoveBps: 300 };
  assert.equal(shouldPost({ ...base, candidate: (p * 101n) / 100n }), false);
  assert.equal(shouldPost({ ...base, candidate: (p * 104n) / 100n }), true);
  assert.equal(shouldPost({ ...base, candidate: p, nowMs: 9 * 3600_000 }), true);
  assert.equal(shouldPost({ ...base, candidate: null }), false);
});

// ---- standings ---------------------------------------------------------------------------------------------

test("standings match the contract's ranking", () => {
  const A = "0xaaaa000000000000000000000000000000000000";
  const B = "0xbbbb000000000000000000000000000000000000";
  const C = "0xcccc000000000000000000000000000000000000";
  const D = "0xdddd000000000000000000000000000000000000";
  const t = (s) => new Date(Date.UTC(2027, 0, 4, 0, 0, s)).toISOString();
  const games = [
    { player1: A, player2: B, winner: A, league_win_counted: true, settled_at: t(1) },
    { player1: C, player2: D, winner: C, league_win_counted: true, settled_at: t(2) },
    { player1: A, player2: D, winner: null, league_win_counted: false, settled_at: t(3) }, // tie: A plays more
    { player1: B, player2: D, winner: B, league_win_counted: true, settled_at: t(4) },
    { player1: B, player2: A, winner: B, league_win_counted: false, settled_at: t(5) }, // capped: not counted
  ];
  const s = computeStandings(games);
  // C: 1 win, 1 game; A: 1 win, 3 games; B: 1 win (one uncounted), 3 games, later win than A; D: 0
  assert.deepEqual(s.map((x) => x.address), [C, A, B, D]);
  assert.deepEqual(s.map((x) => x.rank), [1, 2, 3, null]);
  assert.equal(s.find((x) => x.address === B).wins, 1);
});

test("league weeks start Monday 00:00 UTC", () => {
  const monday = Date.UTC(2027, 0, 4) / 1000; // Mon 4 Jan 2027
  const w = weekOf(monday);
  assert.equal(weekStart(w), monday);
  assert.equal(weekOf(monday - 1), w - 1);
  assert.equal(new Date(weekStart(w + 1) * 1000).getUTCDay(), 1);
});

// ---- API shape ---------------------------------------------------------------------------------------------

test("public game never shows player 1's team before the reveal", () => {
  const row = {
    game_id: "7",
    mode: "staked",
    status: "joined",
    player1: "0xa",
    team1: JSON.stringify({ contracts: [VKIN], ids: ["1"] }),
    team1_revealed: false,
    battle: JSON.stringify({ winner: "player1" }),
    team2: { contracts: [SCIONS], ids: ["2"] },
    amount1: "1",
  };
  const hidden = publicGame(row);
  assert.equal(hidden.team1, null);
  assert.equal(hidden.battle, null);
  const shown = publicGame({ ...row, team1_revealed: true });
  assert.deepEqual(shown.team1, { contracts: [VKIN], ids: ["1"] });
  assert.equal(shown.battle.winner, "player1");
});

// ---- battle card (Telegram image) ----
import { renderBattleCard, roundScore, CARD_W, CARD_H } from "../services/coreClash/battleCard.js";

test("battle card: renders a PNG of the right size even with no NFT images (placeholders)", async () => {
  const nfts = [{ name: "A" }, { name: "B" }, { name: "C" }];
  const png = await renderBattleCard({ title: "STAKED BATTLE #1", subtitle: "Prize: 192 CORE", left: { name: "a.etn", nfts }, right: { name: "b.etn", nfts: null }, winner: "left", score: "2 – 1", forfeit: "right" });
  assert.ok(Buffer.isBuffer(png));
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), CARD_W);
  assert.equal(png.readUInt32BE(20), CARD_H);
});

test("battle card: round score from the stored battle", () => {
  assert.equal(roundScore({ roundResults: [{ winner: "player1" }, { winner: "player2" }, { winner: "player1" }] }), "2 – 1");
  assert.equal(roundScore({ roundResults: [] }), null); // rule-break forfeit: no rounds
  assert.equal(roundScore(null), null);
});

test("created / joined cards: render PNGs (no NFT images involved)", async () => {
  const { renderCreatedCard, renderJoinedCard } = await import("../services/coreClash/battleCard.js");
  const a = await renderCreatedCard({ title: "LEAGUE BATTLE #2", subtitle: "Weekly league", player: "a.etn", stakes: { label: "ENTRY", text: "17.9 CORE" } });
  const b = await renderJoinedCard({ title: "LEAGUE BATTLE #2", left: "a.etn", right: "b.etn", leftStake: { text: "17.9 CORE" }, rightStake: { text: "4.55 CLUB" } });
  for (const png of [a, b]) {
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), CARD_W);
  }
});

test("league standings / final cards: render PNGs", async () => {
  const { renderStandingsCard, renderFinalCard } = await import("../services/coreClash/battleCard.js");
  const a = await renderStandingsCard({ title: "LEAGUE STANDINGS", subtitle: "Week of 4 Jan – 10 Jan 2027", rows: [{ rank: 1, name: "a.etn", wins: 3, games: 4 }], potLines: ["10 CORE"], endsIn: "2d 0h" });
  const b = await renderFinalCard({ title: "LEAGUE WEEK FINAL", places: [{ name: "a.etn", prize: "6 CORE" }, { name: null, prize: "" }, { name: null, prize: "" }], potLines: ["10 CORE"] });
  for (const png of [a, b]) assert.equal(png.subarray(1, 4).toString(), "PNG");
});

test("NFT thumbnails: shrinks to 256px JPEG, never upscales", async () => {
  const { createCanvas } = await import("canvas");
  const { makeThumbnail, THUMB_WIDTH } = await import("../services/coreClash/nftImages.js");
  const { loadImage } = await import("canvas");
  const big = createCanvas(1000, 1250);
  big.getContext("2d").fillRect(0, 0, 1000, 1250);
  const thumb = await makeThumbnail(big.toBuffer("image/png"));
  assert.equal(thumb[0], 0xff); // JPEG magic
  assert.equal(thumb[1], 0xd8);
  const img = await loadImage(thumb);
  assert.equal(img.width, THUMB_WIDTH);
  assert.equal(img.height, 320); // aspect kept
  const small = await loadImage(await makeThumbnail(createCanvas(100, 100).toBuffer("image/png")));
  assert.equal(small.width, 100);
});

test("league battle names: Week 1 = launch week (28 Dec 2026), named by join week", async () => {
  const { leagueWeekNumber, battleTag, LEAGUE_WEEK_ONE } = await import("../services/coreClash/battleLabels.js");
  const { weekOf } = await import("../services/coreClash/standings.js");
  assert.equal(LEAGUE_WEEK_ONE, weekOf(Date.UTC(2026, 11, 29, 21, 47) / 1000)); // V2 deploy block time
  assert.equal(leagueWeekNumber(LEAGUE_WEEK_ONE), 1);
  assert.equal(leagueWeekNumber(LEAGUE_WEEK_ONE + 3), 4);
  assert.equal(battleTag({ game_id: 12 }, { week: 2, battle: 3 }), "Wk2 Battle 3");
  assert.equal(battleTag({ game_id: 12 }, null), "#12");
  const { battleName } = await import("../../coreclash/src/lib/battleName.js");
  assert.equal(battleName({ id: 4, mode: "league", joinedAt: null, leagueLabel: null }), "Open");
  assert.equal(battleName({ id: 4, mode: "league", joinedAt: "x", leagueLabel: { week: 2, battle: 1 } }), "Wk2 Battle 1");
  assert.equal(battleName({ id: 3, mode: "staked" }), "#3");
});

test("round breakdown: matches the battle engine's round results, with damage and core left", async () => {
  const { roundBreakdown, getRoundResult } = await import("../services/coreClash/battle.js");
  // [Attack, Defense, Vitality, Agility, CORE]
  const b = roundBreakdown([53, 30, 22, 17, 40], [40, 35, 28, 20, 45]);
  assert.deepEqual([b.p1.damage, b.p1.coreLeft, b.p2.damage, b.p2.coreLeft], [8, 32, 7, 38]);
  assert.equal(b.winner, "player2");
  assert.equal(b.tiebreak, false);
  // equal core left -> decided on total stats
  const t = roundBreakdown([10, 50, 50, 10, 20], [12, 50, 50, 10, 20]);
  assert.equal(t.tiebreak, true);
  assert.equal(t.winner, "player2");
  // randomised agreement with getRoundResult
  for (let i = 0; i < 500; i++) {
    const r = () => Array.from({ length: 5 }, () => Math.floor(Math.random() * 60));
    const a = r(), c = r();
    const g = getRoundResult(a, c);
    const d = roundBreakdown(a, c);
    assert.equal(d.winner, g.p1_wins ? "player1" : g.p2_wins ? "player2" : "tie");
    assert.equal(d.diff, d.p1.coreLeft - d.p2.coreLeft);
  }
});

test("battle card: grows to show round-by-round stats", async () => {
  const { ROUNDS_H } = await import("../services/coreClash/battleCard.js");
  const side = { name: "A", traits: [1, 2, 3, 4, 5], coreLeft: 5, damage: 0 };
  const rounds = [0, 1, 2].map(() => ({ left: side, right: side, winner: "tie", tiebreak: true }));
  const png = await renderBattleCard({ title: "T", left: { name: "a", nfts: null }, right: { name: "b", nfts: null }, winner: "tie", rounds, bonus: { left: "KIN", right: null } });
  assert.equal(png.readUInt32BE(20), CARD_H + ROUNDS_H);
});
