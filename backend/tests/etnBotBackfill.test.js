import { test } from "node:test";
import assert from "node:assert/strict";
import { hourlyTimes, balancesBackward, pricesAt, buildRows, mergeRows, HOUR_MS } from "../services/etnBotBackfill.js";

test("balances replay backward from today: a change moves the earlier balance the other way", () => {
  const changes = [{ t: 1, d: 10 }, { t: 3, d: -5 }];
  assert.deepEqual(balancesBackward(100, changes, [4, 2, 0]), [100, 105, 95]);
});

test("a price is the last candle that had closed by each time, and none before the first", () => {
  const candles = [{ t: 10, close: 1 }, { t: 20, close: 2 }];
  assert.deepEqual(pricesAt(candles, [5, 10, 15, 25]), [null, 1, 1, 2]);
});

test("hours without a price are dropped, not filled", () => {
  const rows = buildRows({ times: [0, HOUR_MS], etn: [10, 20], usdt: [0, 0], usdc: [0, 0], prices: [null, 0.5] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].at, new Date(HOUR_MS).toISOString());
  assert.equal(rows[0].totalEtn, 20);
});

test("live rows win over backfilled rows with the same hour, and the result is sorted", () => {
  const b = [{ at: "2026-12-10T01:00:00.000Z", etn: 1 }, { at: "2026-12-10T00:00:00.000Z", etn: 2 }];
  const l = [{ at: "2026-12-10T01:00:00.000Z", etn: 9 }];
  const merged = mergeRows(b, l);
  assert.deepEqual(merged.map((r) => [r.at, r.etn]), [["2026-12-10T00:00:00.000Z", 2], ["2026-12-10T01:00:00.000Z", 9]]);
});

test("hourlyTimes covers each whole hour in the window, inclusive", () => {
  assert.deepEqual(hourlyTimes(HOUR_MS / 2, 2 * HOUR_MS), [HOUR_MS, 2 * HOUR_MS]);
});
