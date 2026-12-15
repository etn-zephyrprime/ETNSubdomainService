// backend/scripts/trimEtnBotHistory.js
//
// One-off: drops the live balance history from before the bot's launch (the `startedAt` in its live state), so the
// chart shows only the bot's time, not the wallet's earlier holdings. Dry run by default; --write saves it.
// Usage (from backend/, where the bot's env is set):
//   node scripts/trimEtnBotHistory.js           print what would be dropped, write nothing
//   node scripts/trimEtnBotHistory.js --write   save the trimmed history
import dotenv from "dotenv";
import { getBotState, getBotHistory, setBotHistory } from "../state/etnAccumulatorBotState.js";

dotenv.config();

const WRITE = process.argv.includes("--write");

async function main() {
  const state = await getBotState("live");
  if (!state?.startedAt) throw new Error("No live bot state with a startedAt — nothing to trim against");
  const launch = Date.parse(state.startedAt);
  const rows = await getBotHistory("live");
  const keep = rows.filter((r) => Date.parse(r.at) >= launch);
  const drop = rows.length - keep.length;

  console.log(`Bot launch: ${state.startedAt}`);
  console.log(`Rows: ${rows.length} now, ${drop} before launch (dropped), ${keep.length} kept`);
  if (keep.length) console.log(`First kept: ${keep[0].at}  last kept: ${keep[keep.length - 1].at}`);

  if (drop === 0) {
    console.log("Nothing to trim.");
    return;
  }
  if (!WRITE) {
    console.log("\nDry run: nothing written. Re-run with --write to save.");
    return;
  }
  await setBotHistory("live", keep);
  console.log(`\nWrote ${keep.length} rows to the live history.`);
}

main().catch((err) => {
  console.error("Trim failed:", err.message);
  process.exitCode = 1;
});
