// backend/utils/tapHunt.js
//
// Phrase hunt. Taps occasionally drop one of the 24 words of TAP_PRIZE_MNEMONIC (env only, never
// logged). Each drop is shown as the plain word and recorded for the finder. The drop chance
// depends on the leading player's distinct word count, so the hunt runs in four stages.
import { randomInt } from "crypto";
import { ethers } from "ethers";
import { recordHuntFind, leaderDistinctCount } from "../db/tapHunt.js";

const WORD_COUNT = 24;

let huntWords;

/** The 24 hunt words from the env, or null if the hunt is not configured. Never logs the phrase. */
function loadHuntWords() {
  if (huntWords !== undefined) return huntWords;
  huntWords = null;
  const phrase = process.env.TAP_PRIZE_MNEMONIC;
  if (!phrase) return huntWords;
  try {
    const words = ethers.Mnemonic.fromPhrase(phrase).phrase.split(" ");
    if (words.length !== WORD_COUNT) throw new Error(`expected ${WORD_COUNT} words, got ${words.length}`);
    huntWords = words;
  } catch (err) {
    console.error("⚠️  TAP_PRIZE_MNEMONIC is invalid, phrase hunt disabled:", err.message);
  }
  return huntWords;
}

/** The prize wallet address: TAP_PRIZE_ADDRESS if set, otherwise derived from TAP_PRIZE_MNEMONIC. Null when neither is configured. */
export function prizeAddress() {
  if (process.env.TAP_PRIZE_ADDRESS) return process.env.TAP_PRIZE_ADDRESS;
  if (!loadHuntWords()) return null;
  return ethers.HDNodeWallet.fromPhrase(process.env.TAP_PRIZE_MNEMONIC).address;
}

/** The prize wallet balance as text, e.g. "12.34 ETN", or null if unavailable. Cached for a minute. */
let treasureCache = { at: 0, text: null };
const TREASURE_CACHE_MS = 60 * 1000;
export async function prizeTreasure(provider) {
  if (Date.now() - treasureCache.at < TREASURE_CACHE_MS) return treasureCache.text;
  let text = null;
  if (loadHuntWords()) {
    try {
      const balance = await provider.getBalance(prizeAddress());
      text = `${Number(ethers.formatEther(balance)).toFixed(2)} ETN`;
    } catch (err) {
      console.error("⚠️  Could not read treasure balance:", err.message);
    }
  }
  treasureCache = { at: Date.now(), text };
  return text;
}

/** Chance that any one tap drops a word, given how many words the leading player holds. */
export function dropChance(leaderDistinct) {
  if (leaderDistinct < 6) return 1 / 500;
  if (leaderDistinct < 12) return 1 / 750;
  if (leaderDistinct < 18) return 1 / 1000;
  return 1 / 1500;
}

/**
 * Rolls for a word drop on one successful tap. Returns { word, isNew, won } when a word
 * drops, otherwise null. `won` is true when this drop completed the player's set of 24.
 */
export async function rollHuntDrop(userId) {
  const words = loadHuntWords();
  if (!words) return null;

  const leader = await leaderDistinctCount();
  if (leader === null) return null;
  if (Math.random() >= dropChance(leader)) return null;

  const index = randomInt(WORD_COUNT);
  const found = await recordHuntFind(userId, index);
  if (!found) return null;

  return {
    word: words[index],
    isNew: found.isNew,
    won: found.isNew && found.distinct === WORD_COUNT,
  };
}
