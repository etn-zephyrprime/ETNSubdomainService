import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCompetitorRow } from "../utils/competitorLiquidity.js";

const token = { symbol: "BERA", name: "Berachain", totalSupply: 1_000_000, marketCapUsd: 50_000_000 };

test("buildCompetitorRow rates on the five ETN exchanges and reports every listed exchange separately", () => {
  const row = buildCompetitorRow(token, [
    { id: "kucoin", name: "KuCoin", askEtn: 3000, askUsdt: 200 },
    { id: "htx", name: "HTX", askEtn: 2000, askUsdt: 130 },
    { id: "binance", name: "Binance", askEtn: 10000, askUsdt: 660 },
  ]);
  assert.equal(row.five.venueCount, 2);
  assert.equal(row.five.forSaleEtn, 5000);
  assert.equal(row.five.forSalePct, 0.5);
  assert.equal(row.all.venueCount, 3);
  assert.equal(row.all.forSaleEtn, 15000);
  assert.equal(row.all.forSaleUsdt, 990);
  assert.equal(row.all.forSalePct, 1.5);
});

test("buildCompetitorRow leaves the figures empty when no venue returned a book", () => {
  const row = buildCompetitorRow(token, []);
  assert.equal(row.five.forSaleEtn, null);
  assert.equal(row.all.forSalePct, null);
});
