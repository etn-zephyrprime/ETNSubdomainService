// On-chain actions against CoreClashGameV2. Every write: make sure the token allowance is enough, send,
// wait for it to be mined, and turn a revert into a message a player can act on.
import { ethers } from "ethers";
import GAME_ABI from "./CoreClashGameV2.abi.json";
import { readProvider } from "./wallet.jsx";

export const gameInterface = new ethers.Interface(GAME_ABI);
const ERC20_ABI = [
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
];

// League entry fees are computed from the oracle price at the moment the transaction runs, so approve a
// little more than the fee shown (any unused allowance just stays unused).
const LEAGUE_ALLOWANCE_BUFFER_BPS = 300n;

const FRIENDLY = {
  TokenNotAllowed: "That token can't be staked right now.",
  StakeTooLow: "The stake is below the minimum for that token.",
  CollectionNotAllowed: "One of those NFTs is from a collection that isn't allowed in Core Clash.",
  DuplicateNft: "The same NFT can't be used twice in a team.",
  NotNftOwner: "You don't own one of those NFTs (any more?). Refresh your NFTs and pick again.",
  CannotJoinOwnGame: "You can't join your own game.",
  BadStatus: "That game has already been joined, settled or cancelled. Refresh the list.",
  LeaguePriceStale: "League prices are being updated — try again in a few minutes.",
  LeagueClosed: "League play in that token is closed right now.",
  NotLeagueGame: "That's a staked game, not a league game.",
  NotLeagueToken: "That token isn't a league token.",
  EnforcedPause: "Core Clash is paused for maintenance — new games and joins are disabled for now.",
  NotPlayer1: "Only the player who created the game can do that.",
  TooEarly: "It's too early for that yet.",
  NothingToClaim: "There's nothing to claim.",
  SharedNft: "An NFT appears in both teams.",
  FeeOnTransferToken: "That token takes a fee on transfer, which Core Clash can't accept.",
  EmptyCommit: "Your team wasn't prepared correctly — please try again.",
  BadReveal: "That team doesn't match the one committed.",
  RevealClosed: "The reveal window has closed.",
  SafeERC20FailedOperation: "The token transfer failed — check your balance and approval.",
};

export function friendlyError(err) {
  if (err?.code === "ACTION_REJECTED" || err?.code === 4001 || /user (rejected|denied)/i.test(err?.message || "")) {
    return "You cancelled the request in your wallet.";
  }
  const data = err?.data || err?.info?.error?.data || err?.error?.data || err?.revert?.data;
  const name = err?.revert?.name || (() => {
    try {
      return data ? gameInterface.parseError(typeof data === "string" ? data : data.data)?.name : null;
    } catch {
      return null;
    }
  })();
  if (name && FRIENDLY[name]) return FRIENDLY[name];
  if (/insufficient funds/i.test(err?.message || "")) return "Not enough ETN for gas.";
  return err?.shortMessage || err?.reason || err?.message || "Something went wrong.";
}

async function ensureAllowance(signer, gameAddress, token, amount, onStatus) {
  const owner = await signer.getAddress();
  const read = new ethers.Contract(token, ERC20_ABI, readProvider);
  const [allowance, balance] = await Promise.all([read.allowance(owner, gameAddress), read.balanceOf(owner)]);
  if (balance < amount) throw new Error("Your token balance is too low for this.");
  if (allowance >= amount) return;
  onStatus?.("Approve the token in your wallet…");
  const tx = await new ethers.Contract(token, ERC20_ABI, signer).approve(gameAddress, amount);
  onStatus?.("Waiting for the approval to confirm…");
  await tx.wait();
}

async function send(onStatus, label, fn) {
  onStatus?.(`Confirm ${label} in your wallet…`);
  const tx = await fn();
  onStatus?.(`Waiting for ${label} to confirm…`);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`${label} failed on-chain`);
  return receipt;
}

function gameIdFromReceipt(receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = gameInterface.parseLog(log);
      if (parsed?.name === "GameCreated") return Number(parsed.args.gameId);
    } catch {
      /* not ours */
    }
  }
  return null;
}

const game = (address, signer) => new ethers.Contract(address, GAME_ABI, signer);
const withBuffer = (amount) => amount + (amount * LEAGUE_ALLOWANCE_BUFFER_BPS) / 10_000n;

export async function createStakedGame({ signer, gameAddress, token, amount, commit, onStatus }) {
  await ensureAllowance(signer, gameAddress, token, amount, onStatus);
  const receipt = await send(onStatus, "the new game", () => game(gameAddress, signer).createGame(token, amount, commit));
  return gameIdFromReceipt(receipt);
}

export async function createLeagueGame({ signer, gameAddress, token, entryFee, commit, onStatus }) {
  await ensureAllowance(signer, gameAddress, token, withBuffer(entryFee), onStatus);
  const receipt = await send(onStatus, "the league game", () => game(gameAddress, signer).createLeagueGame(token, commit));
  return gameIdFromReceipt(receipt);
}

export async function joinStakedGame({ signer, gameAddress, gameId, token, amount, nftContracts, nftIds, onStatus }) {
  await ensureAllowance(signer, gameAddress, token, amount, onStatus);
  await send(onStatus, "joining", () => game(gameAddress, signer).joinGame(gameId, nftContracts, nftIds));
}

export async function joinLeagueGame({ signer, gameAddress, gameId, token, entryFee, nftContracts, nftIds, onStatus }) {
  await ensureAllowance(signer, gameAddress, token, withBuffer(entryFee), onStatus);
  await send(onStatus, "joining", () => game(gameAddress, signer).joinLeagueGame(gameId, token, nftContracts, nftIds));
}

export const cancelGame = ({ signer, gameAddress, gameId, onStatus }) =>
  send(onStatus, "the cancellation", () => game(gameAddress, signer).cancelUnjoinedGame(gameId));

// Fallbacks — the backend does all of these automatically; offered only if it ever falls behind.
export const revealTeam = ({ signer, gameAddress, gameId, secret, onStatus }) =>
  send(onStatus, "the reveal", () => game(gameAddress, signer).revealTeam1(gameId, BigInt(secret.salt), secret.nftContracts, secret.nftIds));
export const settleGame = ({ signer, gameAddress, gameId, winner, signature, onStatus }) =>
  send(onStatus, "the result", () => game(gameAddress, signer).settle(gameId, winner, signature));
export const claimTimeout = ({ signer, gameAddress, gameId, onStatus }) =>
  send(onStatus, "the timeout claim", () => game(gameAddress, signer).claimTimeout(gameId));
export const claimPrize = ({ signer, gameAddress, account, token, onStatus }) =>
  send(onStatus, "the prize claim", () => game(gameAddress, signer).claimPrize(account, token));

export async function readClaimable(gameAddress, account, tokens) {
  const c = new ethers.Contract(gameAddress, GAME_ABI, readProvider);
  const out = {};
  for (const t of tokens) out[t.toLowerCase()] = await c.claimable(account, t);
  return out;
}

export async function readTokenBalance(token, owner) {
  return new ethers.Contract(token, ERC20_ABI, readProvider).balanceOf(owner);
}
