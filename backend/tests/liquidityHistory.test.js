import { test } from "node:test";
import assert from "node:assert/strict";
import { addHourlyPoint, buildLiquidityPoint } from "../utils/cexLiquidity.js";

test("addHourlyPoint keeps the first reading recorded for an hour", () => {
  const points = [buildLiquidityPoint({ time: "2026-12-13T10:00:00.000Z", cexEtn: 100, near2Etn: 6, forSale5Etn: 9 })];
  const next = addHourlyPoint(points, buildLiquidityPoint({ time: "2026-12-13T10:00:00.000Z", cexEtn: 120, near2Etn: 7, forSale5Etn: 10 }));
  assert.equal(next.length, 1);
  assert.equal(next[0].near2Etn, 6);
});

test("addHourlyPoint keeps only the most recent maxPoints hours, oldest first", () => {
  let points = [];
  for (let h = 0; h < 5; h++) {
    const time = new Date(Date.UTC(2026, 11, 13, h)).toISOString();
    points = addHourlyPoint(points, buildLiquidityPoint({ time, cexEtn: 1, near2Etn: 1, forSale5Etn: 1 }), 3);
  }
  assert.deepEqual(points.map((p) => p.time.slice(11, 13)), ["02", "03", "04"]);
});
