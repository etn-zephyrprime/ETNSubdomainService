import { test } from "node:test";
import assert from "node:assert/strict";
import { combineTransactions, sumSeries } from "../utils/migrationWalletTracker.js";

test("combineTransactions dedupes a transfer seen by two watched wallets and sorts newest first", () => {
  const shared = { hash: "0xshared", value: "1", timestamp: "2026-12-01T10:00:00Z" };
  const older = { hash: "0xolder", value: "2", timestamp: "2026-11-01T10:00:00Z" };
  const newer = { hash: "0xnewer", value: "3", timestamp: "2026-12-10T10:00:00Z" };

  const combined = combineTransactions([[shared, older], [shared, newer]]);

  assert.deepEqual(combined.map((tx) => tx.hash), ["0xnewer", "0xshared", "0xolder"]);
});

test("combineTransactions honours the limit after merging", () => {
  const txs = [1, 2, 3].map((i) => ({ hash: `0x${i}`, timestamp: `2026-12-0${i}T00:00:00Z` }));

  assert.equal(combineTransactions([txs], 2).length, 2);
});

test("sumSeries adds per-wallet balances day by day", () => {
  const a = [{ date: "2026-12-01", balance: "5" }, { date: "2026-12-02", balance: "7" }];
  const b = [{ date: "2026-12-01", balance: "10" }, { date: "2026-12-02", balance: "0" }];

  assert.deepEqual(sumSeries([a, b]), [
    { date: "2026-12-01", balance: "15" },
    { date: "2026-12-02", balance: "7" },
  ]);
});
