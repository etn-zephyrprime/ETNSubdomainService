import { test } from "node:test";
import assert from "node:assert/strict";
import { snapshotFromReport, appendSnapshot, SNAPSHOT_EVERY_MS, HISTORY_DAYS } from "../services/etnBotHistory.js";

const report = (over = {}) => ({
  emaPrice: 0.001,
  wallet: { etn: 1000, USDT: 10, USDC: 5 },
  exchanges: {
    kucoin: { ETN: 200, USDT: 20, main: { ETN: 50, USDT: 0 } },
    htx: { ETN: 300, USDT: 30 },
  },
  ...over,
});

test("snapshot sums ETN and USDT across the wallet and venues, and converts stables at the EMA price", () => {
  const s = snapshotFromReport(report(), "2026-12-12T00:00:00.000Z");
  assert.equal(s.etn, 1000 + 200 + 50 + 300);
  assert.equal(s.usdt, 10 + 20 + 30);
  assert.equal(s.usdc, 5);
  assert.ok(Math.abs(s.totalEtn - (1550 + 65 / 0.001)) < 1e-6);
});

test("snapshot is skipped when a venue's balance couldn't be read, so no false dip is recorded", () => {
  const r = report({ exchanges: { htx: { error: "timeout" } } });
  assert.equal(snapshotFromReport(r), null);
});

test("appendSnapshot skips a second snapshot within the hour", () => {
  const first = { at: "2026-12-12T00:00:00.000Z", etn: 1, usdt: 0, usdc: 0, totalEtn: 1 };
  const soon = { ...first, at: new Date(Date.parse(first.at) + SNAPSHOT_EVERY_MS - 1000).toISOString() };
  assert.equal(appendSnapshot([first], soon).length, 1);
  const later = { ...first, at: new Date(Date.parse(first.at) + SNAPSHOT_EVERY_MS).toISOString() };
  assert.equal(appendSnapshot([first], later).length, 2);
});

test("appendSnapshot drops rows older than the history window", () => {
  const now = Date.parse("2026-12-12T00:00:00.000Z");
  const old = { at: new Date(now - (HISTORY_DAYS + 1) * 86400000).toISOString(), etn: 1, usdt: 0, usdc: 0, totalEtn: 1 };
  const recent = { ...old, at: new Date(now - 86400000).toISOString() };
  const snap = { ...old, at: new Date(now).toISOString() };
  const rows = appendSnapshot([old, recent], snap);
  assert.deepEqual(rows.map((r) => r.at), [recent.at, snap.at]);
});
