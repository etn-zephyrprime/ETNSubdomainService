import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLeaseKeeper, busyReason, LeaseLostError, LEASE_RENEW_MS } from "../services/etnBotMaintenance.js";

function keeper({ claim }) {
  let t = 0;
  const k = createLeaseKeeper({ owner: "me", force: async () => ({ ok: true }), claim, release: async () => {}, now: () => t, setTimer: () => null, clearTimer: () => {}, log: () => {} });
  return { k, tick: (ms) => (t += ms) };
}

test("lease: renewed when due, fine while held", async () => {
  let claims = 0;
  const { k, tick } = keeper({ claim: async () => (claims++, { ok: true }) });
  await k.take();
  await k.check();
  assert.equal(claims, 0);
  tick(LEASE_RENEW_MS);
  await k.check();
  assert.equal(claims, 1);
});

test("lease: someone else holding it stops the run", async () => {
  const { k, tick } = keeper({ claim: async () => ({ ok: false, holder: "bot:web-1" }) });
  await k.take();
  tick(LEASE_RENEW_MS);
  await assert.rejects(k.check(), LeaseLostError);
  assert.match(k.isLost(), /bot:web-1/);
});

test("lease: renewals failing for too long stops the run; one blip doesn't", async () => {
  const { k, tick } = keeper({ claim: async () => { throw new Error("R2 503"); } });
  await k.take();
  tick(LEASE_RENEW_MS);
  await k.check(); // one failed renewal: still inside the lease
  tick(LEASE_RENEW_MS + 20000);
  await assert.rejects(k.check(), LeaseLostError);
});

test("busyReason: any trade or leg in flight blocks editing", () => {
  assert.equal(busyReason({}), null);
  for (const f of ["hedgeLeg", "arbLeg", "gapLeg", "gapRebalancePending"]) assert.ok(busyReason({ [f]: {} }), f);
  assert.match(busyReason({ pending: { kind: "sell", txHash: "0x1" } }), /sell/);
  assert.ok(busyReason(null));
});

test("dry runs write nothing: every write, backup and lease call comes after the --apply gate", () => {
  for (const f of ["scripts/resetOldEtnBotLedger.js", "scripts/buyEtnOnKucoin.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const main = src.slice(src.indexOf("async function main()"));
    const gate = main.indexOf("if (!APPLY) return");
    assert.ok(gate > 0, `${f}: no --apply gate`);
    for (const call of ["setBotState(", "setBotHistory(", "backupBotState(", "lease.take(", "runManualBuy(", "kc.iocOrder", "kc.withdraw(", "innerTransfer(", "broadcastTransaction", "setGainAnchor("]) {
      const at = main.indexOf(call);
      if (at >= 0) assert.ok(at > gate, `${f}: ${call} before the --apply gate`);
    }
  }
});

test("--keep-history: every trim (closed lots, recents, balance history) is skipped, in the dry run and with --apply", () => {
  const src = readFileSync(new URL("../scripts/resetOldEtnBotLedger.js", import.meta.url), "utf8");
  const main = src.slice(src.indexOf("async function main()"));
  const calls = [...main.matchAll(/trimBooks\(|historyPlan\(|setBotHistory\(/g)];
  assert.ok(calls.length >= 4);
  for (const c of calls) {
    const before = main.slice(0, c.index);
    const guard = Math.max(before.lastIndexOf("if (KEEP_HISTORY)"), before.lastIndexOf("if (!KEEP_HISTORY)"));
    assert.ok(guard >= 0, `${c[0]} at ${c.index} isn't behind a --keep-history check`);
  }
  // the apply path returns before the history is re-planned or written
  const apply = main.slice(main.indexOf("if (!APPLY) return"));
  assert.ok(apply.indexOf('if (KEEP_HISTORY) return') < apply.indexOf("historyPlan("));
  assert.ok(apply.indexOf("if (!KEEP_HISTORY) trimBooks(") >= 0);
});
