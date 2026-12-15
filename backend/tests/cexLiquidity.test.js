import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeBook } from "../utils/cexLiquidity.js";
import { parseMexcBook } from "../utils/mexcPublicBook.js";
import { parseGateBook } from "../utils/gatePublicBook.js";
import { parseBiconomyBook } from "../utils/biconomyPublicBook.js";

const book = {
  bids: [[0.99, 1000], [0.9, 5000]],
  asks: [[1.01, 300], [1.04, 700], [1.2, 9000]],
  ts: 123,
};

test("summarizeBook sums only the depth within the band of the mid price", () => {
  // mid = 1.00; ±5% band = 0.95..1.05
  const s = summarizeBook(book, 5);
  assert.equal(s.midPrice, 1.0);
  assert.equal(s.askEtn, 1000); // 300 + 700, the 1.20 level is outside the band
  assert.ok(Math.abs(s.askUsdt - (300 * 1.01 + 700 * 1.04)) < 1e-9);
  assert.equal(s.bidEtn, 1000); // the 0.90 bid is outside the band
  assert.equal(s.bookTs, 123);
});

test("summarizeBook at the tighter sellable band only counts asks within it", () => {
  // mid = 1.00; ±2% band = 0.98..1.02, so only the 1.01 level (300 ETN) is in
  const s = summarizeBook(book, 2);
  assert.equal(s.askEtn, 300);
});

test("summarizeBook returns null when either side of the book is empty", () => {
  assert.equal(summarizeBook({ bids: [], asks: [[1, 1]] }, 5), null);
  assert.equal(summarizeBook({ bids: [[1, 1]], asks: [] }, 5), null);
});

test("parseMexcBook and parseGateBook turn string levels into numbers", () => {
  const mexc = parseMexcBook({ bids: [["0.000972", "7957.85"]], asks: [["0.000975", "18818.68"]] });
  assert.deepEqual(mexc.bids, [[0.000972, 7957.85]]);
  assert.deepEqual(mexc.asks, [[0.000975, 18818.68]]);

  const gate = parseGateBook({ update: 1797100698112, bids: [["0.000973", "25741"]], asks: [["0.0009817", "11847"]] });
  assert.deepEqual(gate.asks, [[0.0009817, 11847]]);
  assert.equal(gate.ts, 1797100698112);
});

test("parseBiconomyBook unwraps the data envelope and rejects an empty book", () => {
  const b = parseBiconomyBook({ code: 0, data: { bids: [["0.000803", "249078.455"]], asks: [["0.000997", "8007.279"]] } });
  assert.deepEqual(b.bids, [[0.000803, 249078.455]]);
  assert.deepEqual(b.asks, [[0.000997, 8007.279]]);
  assert.throws(() => parseBiconomyBook({ code: 0, data: { bids: [], asks: [] } }));
});

test("the public book parsers reject an empty or missing book", () => {
  assert.throws(() => parseMexcBook({ bids: [], asks: [] }));
  assert.throws(() => parseGateBook({}));
});
