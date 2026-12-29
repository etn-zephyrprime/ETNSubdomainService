// backend/services/coreClash/commit.js
//
// Player 1's hidden-team commit, and the at-rest encryption of what the backend needs to reveal it.
//
// The V2 flow takes the salt away from players entirely (the old salt download/upload was the #1
// complaint and the main cause of unfinished games): the backend generates the salt, returns only the
// commit for player 1 to put in createGame, and reveals the team itself the moment player 2 joins. The
// salt + team are stored encrypted (AES-256-GCM, CORE_CLASH_SALT_KEY) so a database leak alone doesn't
// expose the hidden teams of open games.
import crypto from "crypto";
import { ethers } from "ethers";

const abi = ethers.AbiCoder.defaultAbiCoder();

/** Must match CoreClashGameV2.computeCommit: keccak256(abi.encode(chainid, this, player, salt, contracts, ids)). */
export function computeCommit({ chainId, gameAddress, player, salt, nftContracts, nftIds }) {
  return ethers.keccak256(
    abi.encode(
      ["uint256", "address", "address", "uint256", "address[3]", "uint256[3]"],
      [BigInt(chainId), gameAddress, player, BigInt(salt), nftContracts, nftIds.map((id) => BigInt(id))]
    )
  );
}

/** Matches CoreClashGameV2.teamHash (player 2's open team, bound into the signed result). */
export function teamHash(nftContracts, nftIds) {
  return ethers.keccak256(abi.encode(["address[3]", "uint256[3]"], [nftContracts, nftIds.map((id) => BigInt(id))]));
}

export function randomSalt() {
  return BigInt(ethers.hexlify(crypto.randomBytes(32)));
}

function keyFromHex(hex) {
  const clean = String(hex || "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error("CORE_CLASH_SALT_KEY must be 32 bytes of hex (64 hex characters)");
  return Buffer.from(clean, "hex");
}

/** Encrypts { salt, nftContracts, nftIds } -> "v1:<iv>:<tag>:<ciphertext>" (base64 parts). */
export function sealSecret(keyHex, { salt, nftContracts, nftIds }) {
  const key = keyFromHex(keyHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = JSON.stringify({ salt: String(salt), nftContracts, nftIds: nftIds.map(String) });
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function openSecret(keyHex, sealed) {
  const [v, ivB64, tagB64, ctB64] = String(sealed).split(":");
  if (v !== "v1") throw new Error("Unknown sealed-secret version");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyFromHex(keyHex), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain);
  return { salt: BigInt(parsed.salt), nftContracts: parsed.nftContracts, nftIds: parsed.nftIds.map((id) => BigInt(id)) };
}
