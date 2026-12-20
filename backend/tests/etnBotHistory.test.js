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

import { fetchOwnerFlows, withRealGain, pickAnchor } from "../services/etnBotHistory.js";

const BOT = "0xb0b0000000000000000000000000000000000001";
const OWNER = "0x0a0a000000000000000000000000000000000002";
const OTHER = "0x0c0c000000000000000000000000000000000003";
const USDT = "0x48E722f1458b253c2FB0E573F939318D7Dbd54e7";

test("fetchOwnerFlows keeps only owner <-> bot moves since the start, across pages", async () => {
  const pages = {
    [`/addresses/${BOT}/transactions`]: {
      items: [
        { timestamp: "2026-12-15T11:00:00Z", status: "ok", value: "90000000000000000000000", from: { hash: BOT }, to: { hash: OWNER } },
        { timestamp: "2026-12-14T11:00:00Z", status: "ok", value: "50000000000000000000000", from: { hash: BOT }, to: { hash: OTHER } },
        { timestamp: "2026-12-13T11:00:00Z", status: "error", value: "1000000000000000000000", from: { hash: OWNER }, to: { hash: BOT } },
      ],
      next_page_params: { block_number: 5, index: 1 },
    },
    [`/addresses/${BOT}/transactions?block_number=5&index=1`]: {
      items: [
        { timestamp: "2026-10-23T16:00:00Z", status: "ok", value: "100000000000000000000000", from: { hash: OWNER }, to: { hash: BOT } },
        { timestamp: "2026-06-28T00:00:00Z", status: "ok", value: "100000000000000000000", from: { hash: OWNER }, to: { hash: BOT } },
      ],
      next_page_params: null,
    },
    [`/addresses/${BOT}/token-transfers`]: {
      items: [
        { timestamp: "2026-10-25T09:00:00Z", token: { address_hash: USDT }, total: { value: "44860000" }, from: { hash: OWNER }, to: { hash: BOT } },
        { timestamp: "2026-10-25T08:00:00Z", token: { address_hash: "0xdead" }, total: { value: "5" }, from: { hash: OWNER }, to: { hash: BOT } },
      ],
      next_page_params: null,
    },
  };
  const fetchJson = async (path) => pages[path] || { items: [] };
  const flows = await fetchOwnerFlows({ fetchJson, wallet: BOT, owners: [OWNER], deposits: [], hotWallets: [], since: "2026-10-23T00:00:00Z" });
  assert.deepEqual(flows.map((f) => [f.asset, f.amount]), [["ETN", 100000], ["USDT", 44.86], ["ETN", -90000]]);
});

test("withRealGain measures from the start balance, less money put in, plus money taken out", () => {
  const rows = [
    { at: "2026-10-22T23:00:00Z", etn: 1, usdt: 0, usdc: 0, totalEtn: 1 },
    // The exchange accounts already held 300k at the start.
    { at: "2026-10-23T01:00:00Z", etn: 300000, usdt: 0, usdc: 0, totalEtn: 300000 },
    { at: "2026-10-25T10:00:00Z", etn: 400500, usdt: 45, usdc: 0, totalEtn: 400500 + 45 / 0.0015, emaPrice: 0.0015 },
    { at: "2026-11-04T00:00:00Z", etn: 651000, usdt: 45, usdc: 0, totalEtn: 651000 + 45 / 0.0015, emaPrice: 0.0015 },
    { at: "2026-12-15T12:00:00Z", etn: 571000, usdt: 45, usdc: 0, totalEtn: 571000 + 45 / 0.0015, emaPrice: 0.0015 },
  ];
  const flows = [
    { at: "2026-10-23T16:00:00Z", asset: "ETN", amount: 100000 },
    { at: "2026-10-25T09:00:00Z", asset: "USDT", amount: 45 },
    { at: "2026-11-03T22:00:00Z", asset: "ETN", amount: 250000, via: "exchange deposit" },
    { at: "2026-12-15T11:00:00Z", asset: "ETN", amount: -90000 },
  ];
  const anchor = pickAnchor(rows, "2026-10-23T00:00:00Z");
  assert.equal(anchor.at, "2026-10-23T01:00:00Z");
  const g = withRealGain(rows, flows, anchor);
  assert.equal(g.rows[0].gainEtn, null);
  assert.equal(g.rows[1].gainEtn, 0);
  assert.equal(Math.round(g.rows[2].gainEtn), 500);
  assert.equal(Math.round(g.rows[3].gainEtn), 1000);
  // 601k now - 300k at the start - 380k put in + 90k taken out: 11k gained.
  assert.equal(Math.round(g.rows[4].gainEtn), 11000);
  assert.equal(Math.round(g.putInEtn), 380000);
  assert.equal(g.takenOutEtn, 90000);
});

test("fetchOwnerFlows counts deposits into the exchange accounts (not the bot's) and exchange withdrawals to the owner", async () => {
  const DEP = "0xd0d0000000000000000000000000000000000004";
  const HOT = "0xe0e0000000000000000000000000000000000005";
  const pages = {
    [`/addresses/${DEP}/transactions?filter=to`]: {
      items: [
        { timestamp: "2026-11-04T09:00:00Z", status: "ok", value: "50000000000000000000000", from: { hash: BOT }, to: { hash: DEP } },
        { timestamp: "2026-11-03T22:00:00Z", status: "ok", value: "100000000000000000000000", from: { hash: OWNER }, to: { hash: DEP } },
        { timestamp: "2026-09-23T20:00:00Z", status: "ok", value: "200000000000000000000000", from: { hash: OWNER }, to: { hash: DEP } },
      ],
    },
    [`/addresses/${OWNER}/transactions?filter=to`]: {
      items: [
        { timestamp: "2026-12-01T00:00:00Z", status: "ok", value: "7000000000000000000000", from: { hash: HOT }, to: { hash: OWNER } },
        { timestamp: "2026-11-30T00:00:00Z", status: "ok", value: "1000000000000000000000", from: { hash: OTHER }, to: { hash: OWNER } },
      ],
    },
  };
  const fetchJson = async (path) => pages[path] || { items: [] };
  const flows = await fetchOwnerFlows({ fetchJson, wallet: BOT, owners: [OWNER], deposits: [DEP], hotWallets: [HOT], since: "2026-10-23T00:00:00Z" });
  assert.deepEqual(flows.map((f) => [f.via, f.amount]), [["exchange deposit", 100000], ["exchange withdrawal", -7000]]);
});

test("snapshot stores the EMA price it used", () => {
  assert.equal(snapshotFromReport(report(), "2026-12-12T00:00:00.000Z").emaPrice, 0.001);
});
