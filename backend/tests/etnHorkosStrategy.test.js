import { test } from "node:test";
import assert from "node:assert/strict";
import { offerCandidate, afterFee, fillNumbers, fillBlocked, bestFill, newOfferIds, freshHorkosBook, applyHorkosFill, HORKOS_TOKENS, HORKOS_DEFAULTS } from "../services/etnHorkosStrategy.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const BOT = "0x000000000000000000000000000000000000bEEF";
const CORE = "0x309B916b3A90cb3E071697Ea9680e9217A30066f";
const e18 = (n) => BigInt(n) * 10n ** 18n;
const o = (over) => ({ maker: "0x1111111111111111111111111111111111111111", expiresAt: 0, feeBps: 30, taker: ZERO, status: 0, sellToken: HORKOS_TOKENS.BOLT.token, buyToken: ZERO, sellAmount: e18(100), buyAmount: e18(150), ...over });
const ctx = { nowSec: 1000, botWallet: BOT, excludeMakers: ["0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099"] };

test("which offers qualify, and which side the bot takes", () => {
  assert.deepEqual(offerCandidate(1, o({}), ctx), { id: 1, side: "payEtn", symbol: "BOLT", etnAmount: e18(150), tokenAmount: e18(100), feeBps: 30 });
  assert.equal(offerCandidate(2, o({ sellToken: ZERO, buyToken: HORKOS_TOKENS.CLUB.token }), ctx).side, "payToken");
  assert.equal(offerCandidate(3, o({ status: 1 }), ctx), null);
  assert.equal(offerCandidate(4, o({ expiresAt: 999 }), ctx), null);
  assert.equal(offerCandidate(5, o({ taker: "0x2222222222222222222222222222222222222222" }), ctx), null);
  assert.ok(offerCandidate(6, o({ taker: BOT }), ctx).side, "reserved for the bot: fine");
  assert.match(offerCandidate(7, o({ maker: "0x3fd2e5b4ac0eff6dfdf2446abddab3f66b425099" }), ctx).skip, /owner/);
  assert.match(offerCandidate(8, o({ maker: BOT }), ctx).skip, /owner|bot/);
  assert.match(offerCandidate(9, o({ sellToken: CORE }), ctx).skip, /CORE/);
  assert.match(offerCandidate(10, o({ buyToken: HORKOS_TOKENS.USDC.token }), ctx).skip, /token for token/);
});

test("the fee and the gain, as the contract and the pools work them out", () => {
  assert.equal(afterFee(e18(100), 30), e18(100) - (e18(100) * 30n) / 10000n);
  const fmt = (x) => Number(x) / 1e18;
  const pay = fillNumbers(offerCandidate(1, o({}), ctx), 199.4, fmt);
  assert.deepEqual([pay.etnIn, pay.etnOut], [150, 199.4]);
  const tok = fillNumbers(offerCandidate(2, o({ sellToken: ZERO, buyToken: HORKOS_TOKENS.CLUB.token, sellAmount: e18(1000) }), ctx), 900, fmt);
  assert.equal(tok.etnIn, 900);
  assert.equal(tok.etnOut, 997);
});

test("thresholds: minimum gain in ETN and %, size limit, the bot's spend limits", () => {
  const cfg = { ...HORKOS_DEFAULTS, minGainEtn: 500, minGainPct: 2, maxEtn: 100000 };
  assert.equal(fillBlocked({ etnIn: 30000, etnOut: 39880, gainEtn: 9880, gainPct: 32.9 }, cfg), null);
  assert.match(fillBlocked({ etnIn: 30000, etnOut: 30400, gainEtn: 400, gainPct: 1.3 }, cfg), /under 500/);
  assert.match(fillBlocked({ etnIn: 50000, etnOut: 50900, gainEtn: 900, gainPct: 1.8 }, cfg), /under 2%/);
  assert.match(fillBlocked({ etnIn: 200000, etnOut: 230000, gainEtn: 30000, gainPct: 15 }, cfg), /limit/);
  assert.match(fillBlocked({ etnIn: 30000, etnOut: 39880, gainEtn: 9880, gainPct: 32.9 }, cfg, () => false), /can't spare/);
  const best = bestFill([{ c: { id: 1 }, n: { etnIn: 1000, etnOut: 2000, gainEtn: 1000, gainPct: 100 } }, { c: { id: 2 }, n: { etnIn: 30000, etnOut: 39880, gainEtn: 9880, gainPct: 32.9 } }], cfg);
  assert.equal(best.c.id, 2);
});

test("reads new offers in batches and books fills net of gas", () => {
  const b = freshHorkosBook();
  assert.deepEqual(newOfferIds(b, 3), [1, 2, 3]);
  b.lastOfferId = 3;
  assert.deepEqual(newOfferIds(b, 3), []);
  assert.equal(newOfferIds({ lastOfferId: 0 }, 120).length, 50);
  assert.equal(applyHorkosFill(b, { offerId: 1, side: "payEtn", symbol: "BOLT", etnIn: 100, etnOut: 130, gasEtn: 0.5, at: "x" }), 29.5);
  assert.equal(b.gainEtn, 29.5);
  assert.equal(b.fills, 1);
});
