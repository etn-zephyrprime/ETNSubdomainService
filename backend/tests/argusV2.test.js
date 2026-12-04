import test from "node:test";
import assert from "node:assert/strict";
import { computeSplitSlices, tokenSymbol, formatTokenAmount } from "../utils/argusV2.js";

const CORE = "0x309B916b3A90cb3E071697Ea9680e9217A30066f";
const CLUB = "0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131";
const ETN = "0x0000000000000000000000000000000000000000";
const eth = (n) => BigInt(n) * 10n ** 18n;

test("split matches the contract: dev share first, then bps, last token takes the remainder", () => {
  const { devAmount, pool, slices } = computeSplitSlices(eth(10000), 5000, [5000, 5000]);
  assert.equal(devAmount, eth(5000));
  assert.equal(pool, eth(5000));
  assert.deepEqual(slices, [eth(2500), eth(2500)]);
});

test("no dust: slices always sum to the pool, including odd remainders", () => {
  const amount = 10001n;
  const { devAmount, pool, slices } = computeSplitSlices(amount, 5000, [3333, 3333, 3334]);
  assert.equal(devAmount + pool, amount);
  assert.equal(slices.reduce((a, b) => a + b, 0n), pool);
  assert.equal(slices.length, 3);
});

test("token symbols: native is ETN, the configured CORE is CORE, anything else is shortened", () => {
  assert.equal(tokenSymbol(ETN, CORE), "ETN");
  assert.equal(tokenSymbol(CORE, CORE), "CORE");
  assert.equal(tokenSymbol(CORE.toLowerCase(), CORE), "CORE");
  assert.equal(tokenSymbol(CLUB, CORE), "0xc9fc…4131");
});

test("formatTokenAmount labels amounts with the token they were paid in", () => {
  assert.equal(formatTokenAmount(eth(10000), ETN, CORE), "10000.00 ETN");
  assert.equal(formatTokenAmount(eth(381), CORE, CORE), "381.00 CORE");
});
