import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCompetitorRow } from "../utils/competitorLiquidity.js";

const token = { symbol: "BERA", name: "Berachain", totalSupply: 1_000_000, marketCapUsd: 50_000_000 };

test("buildCompetitorRow sums the for-sale depth across venues and expresses it as a share of total supply", () => {
  const row = buildCompetitorRow(token, [
    { id: "kucoin", name: "KuCoin", askEtn: 3000, askUsdt: 200 },
    { id: "htx", name: "HTX", askEtn: 2000, askUsdt: 130 },
  ]);
  assert.equal(row.forSaleEtn, 5000);
  assert.equal(row.forSaleUsdt, 330);
  assert.equal(row.forSalePct, 0.5);
});

test("buildCompetitorRow leaves the figures empty when no venue returned a book", () => {
  const row = buildCompetitorRow(token, []);
  assert.equal(row.forSaleEtn, null);
  assert.equal(row.forSalePct, null);
});
