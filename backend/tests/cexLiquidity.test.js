import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeBook } from "../utils/cexLiquidity.js";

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

test("summarizeBook returns null when either side of the book is empty", () => {
  assert.equal(summarizeBook({ bids: [], asks: [[1, 1]] }, 5), null);
  assert.equal(summarizeBook({ bids: [[1, 1]], asks: [] }, 5), null);
});
