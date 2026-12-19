// backend/services/flashArbReport.js
//
// The flash-arb bot's section of the ETN Bot tab (services/etnBotReport.js adds it as `flashArb`). Its
// profit is paid to the ZephyrosFlashArb contract's recipient, NOT into the accumulator bot's books, so
// it is reported on its own rather than folded into "ETN accumulated".
import { ethers } from "ethers";
import { createRpcProvider } from "../utils/rpcProvider.js";
import { getFlashArbState } from "../state/etnAccumulatorBotState.js";
import { readFlashArbConfig, FLASH_ARB_ABI } from "../utils/flashArbBot.js";

const CACHE_MS = 60 * 1000;
let cached = null;

export async function getFlashArbSection() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.section;
  const section = await buildFlashArbSection();
  cached = { at: Date.now(), section };
  return section;
}

async function buildFlashArbSection() {
  const cfg = readFlashArbConfig();
  const enabled = process.env.ETN_BOT_ARB_ENABLED === "true";
  if (!enabled && !ethers.isAddress(cfg.contract)) return { enabled: false };
  const provider = createRpcProvider();
  const key = process.env.ETN_BOT_ARB_PRIVATE_KEY;
  let executor = null;
  if (key) {
    try {
      const address = new ethers.Wallet(key).address;
      executor = { address, etn: Number(ethers.formatEther(await provider.getBalance(address).catch(() => 0n))) };
    } catch {
      executor = { address: null, etn: null };
    }
  }
  const recipient = ethers.isAddress(cfg.contract) ? await new ethers.Contract(cfg.contract, FLASH_ARB_ABI, provider).recipient().catch(() => null) : null;
  const book = await getFlashArbState(cfg.mode).catch(() => null);
  return flashArbSectionFrom({ cfg, enabled, book, executor, recipient });
}

/** The section from its inputs (exported for testing). */
export function flashArbSectionFrom({ cfg, enabled, book, executor, recipient, now = new Date() }) {
  const today = now.toISOString().slice(0, 10);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) - i * 86400000).toISOString().slice(0, 10);
    const d = book?.byDay?.[day] || {};
    days.push({ day, won: d.won || 0, lost: d.lost || 0, netEtn: d.netEtn || 0, gasEtn: d.gasEtn || 0, lossGasEtn: d.lossGasEtn || 0, paperEtn: d.paperEtn || 0, paperCount: d.paperCount || 0 });
  }
  const issues = [];
  if (!enabled) issues.push("Flash arb is switched off (ETN_BOT_ARB_ENABLED is not true).");
  else if (!ethers.isAddress(cfg.contract)) issues.push("ETN_BOT_ARB_CONTRACT isn't set to the deployed ZephyrosFlashArb address.");
  if (enabled && cfg.mode === "live" && !executor) issues.push("Live mode but no ETN_BOT_ARB_PRIVATE_KEY — nothing can be sent.");
  if (executor?.etn != null && cfg.mode === "live" && executor.etn < cfg.lowGasEtn) issues.push(`Executor wallet low on gas: ${Math.round(executor.etn).toLocaleString("en-US")} ETN (alert below ${cfg.lowGasEtn}).`);
  const lossToday = book?.byDay?.[today]?.lossGasEtn || 0;
  if (lossToday >= cfg.maxGasLossEtnPerDay) issues.push(`Daily gas-loss cap hit: ${lossToday.toFixed(1)} ETN lost on lost races today — no sends until 00:00 UTC.`);
  const firstDay = book?.startedAt ? Date.parse(book.startedAt) : null;
  const runDays = firstDay ? Math.max((now - firstDay) / 86400000, 1 / 24) : null;
  return {
    enabled,
    mode: cfg.mode,
    contract: cfg.contract || null,
    executor,
    recipient,
    startedAt: book?.startedAt || null,
    updatedAt: book?.updatedAt || null,
    totals: book?.totals || null,
    perDayEtn: book && runDays ? (cfg.mode === "live" ? book.totals.netEtn : book.totals.paperEtn) / runDays : null,
    days,
    settings: { bidSharePct: cfg.bidShare * 100, maxGasEtn: cfg.maxGasEtn, minProfitEtn: cfg.minProfitEtn, maxGasLossEtnPerDay: cfg.maxGasLossEtnPerDay, stateGuard: cfg.stateGuard },
    recent: (book?.trades || []).slice(0, 15).map((t) => ({
      at: t.at,
      outcome: t.outcome,
      route: t.route,
      sizeEtn: t.sizeEtn,
      profitEtn: t.profitEtn,
      gasEtn: t.gasEtn ?? null,
      netEtn: t.netEtn,
      priorityGwei: t.priorityGwei,
      txHash: t.txHash || null,
      position: t.position ?? null,
    })),
    issues,
  };
}
