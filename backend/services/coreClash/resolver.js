// backend/services/coreClash/resolver.js
//
// The automatic half of the V2 flow — what removed the salt hurdle for players. For every joined game:
//   1. reveal player 1's hidden team (revealTeam1) from the sealed secret the commit endpoint stored,
//   2. decide the battle (battle.js) and sign the result as the contract's `resolver` (EIP-712),
//   3. settle on-chain with that signature.
// And the safety nets, so nothing waits on a human:
//   - player 1 not revealed by the deadline (e.g. they created with their own client and never revealed)
//     -> claimTimeout = player 2 wins by forfeit,
//   - revealed but somehow unsettleable until deadline + 7 days -> claimTimeout = both refunded.
//
// Every action re-reads the game from the CHAIN first (readGame), so a stale DB row can never cause a
// wrong transaction — at worst a wasted read. One action at a time, awaited, so nonces never collide.
import { ethers } from "ethers";
import { getGameContract, getResolverWallet, readGame, resultDomain, RESULT_TYPES, ONCHAIN_STATUS, RESULT_GRACE_SECONDS, getProvider } from "./chain.js";
import { SALT_KEY_HEX } from "./config.js";
import { openSecret } from "./commit.js";
import { resolveBattle } from "./battle.js";
import { loadTeam } from "./metadata.js";
import * as db from "../../db/coreClash.js";

const ERROR_BACKOFF_MS = 2 * 60_000;
const LOW_GAS_WEI = ethers.parseEther(process.env.CORE_CLASH_RESOLVER_LOW_GAS_ETN || "50");
let lastLowGasWarnAt = 0;

async function send(label, gameId, txPromiseFactory) {
  const tx = await txPromiseFactory();
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`${label} reverted (${tx.hash})`);
  console.log(`✅ [CoreClash V2] ${label} game #${gameId}: ${tx.hash}`);
  return receipt;
}

function errMessage(err) {
  return err?.shortMessage || err?.reason || err?.message || String(err);
}

/** Decides + signs the result for a revealed game. Stored so a restart re-uses the same decision. */
async function decideAndSign(gameId, row, onchain, team1) {
  if (row.result_signature && row.result_winner != null) {
    return { winner: row.result_winner || ethers.ZeroAddress, signature: row.result_signature };
  }
  const team1Nfts = await loadTeam(team1.contracts, team1.ids);
  const team2Nfts = await loadTeam(onchain.team2Contracts, onchain.team2Ids);
  const battle = resolveBattle(team1Nfts, team2Nfts);
  const winner = battle.winner === "player1" ? onchain.player1 : battle.winner === "player2" ? onchain.player2 : ethers.ZeroAddress;
  const signature = await getResolverWallet().signTypedData(resultDomain(), RESULT_TYPES, {
    gameId,
    winner,
    commit1: onchain.commit1,
    team2Hash: onchain.team2Hash,
  });
  await db.setGameResult(gameId, {
    battle: {
      ...battle,
      team1: team1Nfts.map((n) => ({ contract: n.contract, tokenId: n.tokenId, name: n.metadata?.name || null })),
      team2: team2Nfts.map((n) => ({ contract: n.contract, tokenId: n.tokenId, name: n.metadata?.name || null })),
    },
    resultWinner: winner === ethers.ZeroAddress ? "" : winner.toLowerCase(),
    signature,
  });
  return { winner, signature };
}

async function processGame(row, nowS) {
  const gameId = Number(row.game_id);
  if (row.last_action_error && row.last_action_at && Date.now() - new Date(row.last_action_at).getTime() < ERROR_BACKOFF_MS) return "backoff";

  const onchain = await readGame(gameId);
  if (onchain.status !== ONCHAIN_STATUS.Joined) return; // settled/cancelled already — indexer will catch up

  const wallet = getResolverWallet();
  const game = getGameContract(wallet);

  if (!onchain.team1Revealed) {
    if (nowS > onchain.revealDeadline) {
      await send("forfeit timeout", gameId, () => game.claimTimeout(gameId));
      return;
    }
    const commitRow = await db.getCommit(onchain.commit1);
    if (!commitRow) return; // not a backend-made commit: player 1 reveals themselves or forfeits at the deadline
    const secret = openSecret(SALT_KEY_HEX, commitRow.sealed);
    const receipt = await send("reveal", gameId, () => game.revealTeam1(gameId, secret.salt, secret.nftContracts, secret.nftIds));
    const team1 = { contracts: secret.nftContracts.map((c) => c.toLowerCase()), ids: secret.nftIds.map(String) };
    await db.applyTeamRevealed({ gameId, nftContracts: team1.contracts, nftIds: team1.ids, at: new Date(), txHash: receipt.hash });
    onchain.team1Revealed = true;
    row = { ...row, team1, team1_revealed: true };
  }

  // Revealed: decide, sign, settle.
  const team1 = typeof row.team1 === "string" ? JSON.parse(row.team1) : row.team1;
  if (!team1) return; // revealed on-chain by the player themselves, indexer hasn't recorded the team yet

  try {
    const { winner, signature } = await decideAndSign(gameId, row, onchain, team1);
    await send("settle", gameId, () => game.settle(gameId, winner, signature));
  } catch (err) {
    // If it's still failing well past the deadline + grace, take the refund path rather than leave stakes waiting.
    if (nowS > onchain.revealDeadline + RESULT_GRACE_SECONDS) {
      await send("refund timeout", gameId, () => game.claimTimeout(gameId));
      return;
    }
    throw err;
  }
}

async function warnIfLowGas() {
  const wallet = getResolverWallet();
  const bal = await getProvider().getBalance(wallet.address);
  if (bal < LOW_GAS_WEI && Date.now() - lastLowGasWarnAt > 6 * 3600_000) {
    lastLowGasWarnAt = Date.now();
    console.warn(`⚠️  [CoreClash V2] resolver ${wallet.address} is low on gas: ${ethers.formatEther(bal)} ETN`);
  }
}

/** One pass over every joined game. Returns how many games were looked at. */
export async function resolveOnce() {
  if (!getResolverWallet()) return 0;
  const rows = await db.listJoinedGames();
  if (!rows.length) return 0;
  await warnIfLowGas().catch(() => {});
  const nowS = Number((await getProvider().getBlock("latest")).timestamp);
  for (const row of rows) {
    try {
      const result = await processGame(row, nowS);
      if (result !== "backoff" && row.last_action_error) await db.setGameActionError(Number(row.game_id), null);
    } catch (err) {
      console.warn(`⚠️  [CoreClash V2] game #${row.game_id}: ${errMessage(err)}`);
      await db.setGameActionError(Number(row.game_id), errMessage(err));
    }
  }
  return rows.length;
}
