import test from "node:test";
import assert from "node:assert/strict";
import { computeSplitSlices, tokenSymbol, formatTokenAmount, quoteSliceMinOut, quoteMinOuts } from "../utils/argusV2.js";
import { sellTaxBpsForSupply } from "../services/coreTaxScheduleService.js";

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

// ---- V3-route quoting (PlanetZephyros PR #35) ----

const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77";
const V2_ROUTER = "0x072D4706f9A383D5608BD14B09b41683cb95fFd7";
const callException = () => Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });

/** Fake ArgusV2: returns frozen arrays like ethers Results do, so a missing copy throws as in production. */
function fakeV2({ route, path, upgraded = true, burns = [[CORE, 5000], [CLUB, 5000]], devShareBps = 5000 }) {
  return {
    coreToken: async () => CORE,
    swapRouter: async () => V2_ROUTER,
    devShareBps: async () => BigInt(devShareBps),
    burnTokenList: async (i) => {
      if (i >= burns.length) throw callException();
      return burns[i][0];
    },
    burnTokens: async (t) => ({ bps: BigInt(burns.find((b) => b[0] === t)[1]), method: 0n }),
    getSwapRoute: async () => {
      if (!upgraded) throw callException();
      return Object.freeze([Object.freeze([...route.v2Path]), BigInt(route.v3Fee), route.v3TokenIn]);
    },
    getSwapPath: async () => Object.freeze([...path]),
  };
}

/** Fake chain: V2 pays 2x per hop-pair, V3 pays 3x. Records the calls and writes into the path it is
 * given, which throws on a frozen array, just like the real ethers encoder did. */
function fakeDeps(taxBps = 680n) {
  const calls = { v2: [], v3: [] };
  return {
    calls,
    async v2AmountsOut(router, amountIn, path) {
      path[0] = path[0];
      calls.v2.push({ router, amountIn, path });
      return [amountIn, amountIn * 2n];
    },
    async v3AmountOut(p) {
      calls.v3.push(p);
      return p.amountIn * 3n;
    },
    async coreSellTaxBps() {
      return taxBps;
    },
  };
}

test("CORE sell tax follows the published schedule tiers", () => {
  assert.equal(sellTaxBpsForSupply(1_000_000), 1000n);
  assert.equal(sellTaxBpsForSupply(1_000_001), 1000n);
  assert.equal(sellTaxBpsForSupply(800_000), 680n);
  assert.equal(sellTaxBpsForSupply(790_123), 680n);
  assert.equal(sellTaxBpsForSupply(775_000), 640n);
  assert.equal(sellTaxBpsForSupply(400_000), 200n);
});

test("V2 prefix + V3 hop: CORE input is taxed, V3 sells the V2 output, slippage applied once", async () => {
  const v2 = fakeV2({ route: { v2Path: [CORE, WETN], v3Fee: 3000, v3TokenIn: WETN } });
  const deps = fakeDeps(680n);
  const minOut = await quoteSliceMinOut(v2, null, CORE, CLUB, eth(1000), 500n, deps);

  assert.equal(deps.calls.v2[0].amountIn, eth(932)); // 1000 - 6.8%
  assert.deepEqual(deps.calls.v2[0].path, [CORE, WETN]);
  assert.equal(deps.calls.v2[0].router, V2_ROUTER);
  assert.deepEqual(deps.calls.v3[0], { tokenIn: WETN, tokenOut: CLUB, amountIn: eth(1864), fee: 3000 });
  assert.equal(minOut, (eth(5592) * 9500n) / 10000n);
});

test("pre-upgrade contract: falls back to getSwapPath and copies the frozen path", async () => {
  const v2 = fakeV2({ upgraded: false, path: [CORE, WETN] });
  const deps = fakeDeps(0n);
  const minOut = await quoteSliceMinOut(v2, null, CORE, WETN, eth(100), 0n, deps);
  assert.equal(minOut, eth(200));
  assert.equal(deps.calls.v3.length, 0);
});

test("V2 routes that don't sell CORE are not taxed; V3-only routes skip V2", async () => {
  const etnRoute = fakeV2({ route: { v2Path: [WETN, CORE], v3Fee: 0, v3TokenIn: ETH_ZERO() } });
  const deps = fakeDeps(680n);
  assert.equal(await quoteSliceMinOut(etnRoute, null, ETN, CORE, eth(100), 0n, deps), eth(200));
  assert.equal(deps.calls.v2[0].amountIn, eth(100));

  const v3Only = fakeV2({ route: { v2Path: [], v3Fee: 3000, v3TokenIn: WETN } });
  const deps2 = fakeDeps();
  assert.equal(await quoteSliceMinOut(v3Only, null, ETN, CLUB, eth(10), 0n, deps2), eth(30));
  assert.equal(deps2.calls.v2.length, 0);
});

test("no route configured returns null", async () => {
  const v2 = fakeV2({ route: { v2Path: [], v3Fee: 0, v3TokenIn: ETH_ZERO() } });
  assert.equal(await quoteSliceMinOut(v2, null, CORE, CLUB, eth(10), 0n, fakeDeps()), null);
});

test("quoteMinOuts for the live config: CORE slice burned directly (1), CLUB slice quoted through V2+V3", async () => {
  const v2 = fakeV2({ route: { v2Path: [CORE, WETN], v3Fee: 3000, v3TokenIn: WETN } });
  const deps = fakeDeps(680n);
  // 1822.04 CORE: dev 911.02, CORE slice 455.51, CLUB slice 455.51
  const minOuts = await quoteMinOuts(v2, null, CORE, 182204n * 10n ** 16n, 500n, deps);
  assert.equal(minOuts.length, 2);
  assert.equal(minOuts[0], 1n);
  assert.equal(deps.calls.v2[0].amountIn, (45551n * 10n ** 16n * 9320n) / 10000n);
  assert.ok(minOuts[1] > 1n);
});

function ETH_ZERO() {
  return "0x0000000000000000000000000000000000000000";
}
