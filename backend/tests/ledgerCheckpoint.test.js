import test from "node:test";
import assert from "node:assert/strict";
import { createFifoLedger, applyFifoEvent, cloneFifoLedger } from "../services/fifoLotEngine.js";
import { createPooledLedger, applyPooledEvent, clonePooledLedger } from "../services/pooledCostEngine.js";
import { getLedgerCheckpoint, saveLedgerCheckpoint, invalidateLedgerCheckpointsForRows } from "../utils/ledgerCheckpointStore.js";

const T = (h) => new Date(Date.UTC(2026, 0, 1) + h * 3600000);

const events = [
  { kind: "in", tokenAddress: "0xa", txHash: "1", timestamp: T(1), quantity: "100", unitCostUsd: "1" },
  { kind: "lock", tokenAddress: "0xa", txHash: "2", timestamp: T(2), quantity: "40" },
  { kind: "in", tokenAddress: "0xa", txHash: "3", timestamp: T(3), quantity: "50", unitCostUsd: "2" },
  { kind: "out", tokenAddress: "0xa", txHash: "4", timestamp: T(4), quantity: "70", proceedsUsd: "120" },
  { kind: "unlock", tokenAddress: "0xa", txHash: "5", timestamp: T(5), quantity: "40", fallbackUnitCostUsd: "3" },
  { kind: "swap", txHash: "6", timestamp: T(6), soldTokenAddress: "0xa", soldQuantity: "20", soldProceedsUsd: "30", boughtTokenAddress: "0xb", boughtQuantity: "10", boughtUnitCostUsd: "3" },
  { kind: "self_out", tokenAddress: "0xb", txHash: "7", timestamp: T(7), quantity: "4" },
  { kind: "out", tokenAddress: "0xb", txHash: "8", timestamp: T(8), quantity: "3", proceedsUsd: "9" },
];

// Lot ids come from a process-wide counter, so compare the economically meaningful fields only.
const summarize = (c) => ({
  lots: c.lots.map((l) => [l.tokenAddress, l.quantityRemaining.toString(), l.unitCostUsd.toString(), l.openedTxHash]),
  locked: c.lockedLots.map((l) => [l.tokenAddress, l.quantityRemaining.toString(), l.unitCostUsd.toString(), l.openedTxHash]),
  realized: c.realizedEvents.map((e) => [e.tokenAddress, e.disposalTxHash, e.quantityConsumed.toString(), e.costBasisUsd.toString(), e.realizedPnlUsd.toString()]),
});

test("FIFO: resuming from a checkpoint at any cut matches the full replay", () => {
  const full = createFifoLedger();
  events.forEach((e) => applyFifoEvent(full, e));
  const expected = summarize(full.snapshot());

  for (let cut = 0; cut <= events.length; cut++) {
    const head = createFifoLedger();
    events.slice(0, cut).forEach((e) => applyFifoEvent(head, e));
    const saved = cloneFifoLedger(head);
    const savedBefore = summarize(saved.snapshot());

    const resumed = cloneFifoLedger(saved);
    events.slice(cut).forEach((e) => applyFifoEvent(resumed, e));

    assert.deepEqual(summarize(resumed.snapshot()), expected, `cut at ${cut}`);
    assert.deepEqual(summarize(saved.snapshot()), savedBefore, `checkpoint mutated by resume at ${cut}`);
  }
});

test("pooled cost: resuming from a checkpoint at any cut matches the full replay", () => {
  const full = createPooledLedger();
  events.forEach((e) => applyPooledEvent(full, e));
  const expected = summarize(full.snapshot());

  for (let cut = 0; cut <= events.length; cut++) {
    const head = createPooledLedger();
    events.slice(0, cut).forEach((e) => applyPooledEvent(head, e));
    const saved = clonePooledLedger(head);
    const savedBefore = summarize(saved.snapshot());

    const resumed = clonePooledLedger(saved);
    events.slice(cut).forEach((e) => applyPooledEvent(resumed, e));

    assert.deepEqual(summarize(resumed.snapshot()), expected, `cut at ${cut}`);
    assert.deepEqual(summarize(saved.snapshot()), savedBefore, `checkpoint mutated by resume at ${cut}`);
  }
});

test("a late-arriving row before a checkpoint cutoff drops it; a row after keeps it", () => {
  const now = Date.now();
  saveLedgerCheckpoint("0xABC", { cutoffMs: T(10).getTime(), ledgers: {}, gas: {} });

  invalidateLedgerCheckpointsForRows([{ trackedWallet: "0xabc", timestamp: T(12) }]);
  assert.ok(getLedgerCheckpoint("0xabc", now), "row after cutoff should keep the checkpoint");

  invalidateLedgerCheckpointsForRows([{ trackedWallet: "0xABC", timestamp: T(9) }]);
  assert.equal(getLedgerCheckpoint("0xabc", now), null);
});
