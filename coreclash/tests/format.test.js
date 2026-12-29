// Pure helpers used by the team picker and game cards (node --test, no browser needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { quickTeamCheck, factionOf, fmtAmount, timeLeft, isRare, sameAddr } from "../src/lib/format.js";

const n = (name, background = "Blue", collection = "0xa") => ({ name, background, collection });

test("team check: duplicate character, ignoring the #number", () => {
  assert.equal(quickTeamCheck([n("Lumora #1"), n("Lumora #2"), n("Thorn")]).ok, false);
  assert.equal(quickTeamCheck([n("Lumora #1"), n("Varkhul"), n("Thorn")]).ok, true);
});

test("team check: a rare background at most once, other backgrounds any number", () => {
  assert.match(quickTeamCheck([n("A", "Gold"), n("B", "gold"), n("C")]).reason, /Gold/);
  assert.equal(quickTeamCheck([n("A", "Gold"), n("B", "Silver"), n("C", "Rose Gold")]).ok, true);
  assert.equal(quickTeamCheck([n("A"), n("B"), n("C")]).ok, true);
  assert.equal(quickTeamCheck([n("A", "Gold"), null, null]).ok, true);
});

test("faction bonus only for a full single-faction team", () => {
  const cols = [
    { address: "0xa", faction: "KIN" },
    { address: "0xb", faction: "KIN" },
    { address: "0xc", faction: "SCIONS" },
  ];
  assert.equal(factionOf([n("A", "", "0xa"), n("B", "", "0xb"), n("C", "", "0xA")], cols), "KIN");
  assert.equal(factionOf([n("A", "", "0xa"), n("B", "", "0xc"), n("C", "", "0xa")], cols), null);
  assert.equal(factionOf([n("A", "", "0xa"), null, null], cols), null);
});

test("amounts and countdowns", () => {
  assert.equal(fmtAmount("1500000000000000000"), "1.5");
  assert.equal(fmtAmount("1234567000000000000000"), "1,234.567");
  assert.equal(fmtAmount("200000000000000000", 18, 2), "0.2");
  assert.equal(timeLeft(90 * 60_000, 0), "1h 30m");
  assert.equal(timeLeft(2 * 86400_000 + 3600_000, 0), "2d 1h");
  assert.equal(timeLeft(-5, 0), "0m 0s");
});

test("rare + address helpers", () => {
  assert.ok(isRare("aether purple"));
  assert.ok(!isRare("Blue"));
  assert.ok(sameAddr("0xAbC", "0xabc"));
  assert.ok(!sameAddr(null, "0xabc"));
});

test("USD values keep their $ sign", async () => {
  const { fmtUsd18 } = await import("../src/lib/format.js");
  assert.equal(fmtUsd18("100000000000000000"), "$0.10");
  assert.equal(fmtUsd18("2500000000000000000"), "$2.50");
  assert.equal(fmtUsd18("5000000000000000"), "$0.005");
});
