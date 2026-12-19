// backend/utils/flashArbBot.js
//
// Flash-arbitrage bot: watches eight ElectroSwap pools (V3 and V2) every block and, when a big swap
// knocks one out of line, closes the gap in the next block through the ZephyrosFlashArb contract
// (PlanetZephyros repo) — capital-free (the first hop is a flash swap), atomic (a loop that doesn't pay
// reverts), and first in the block when the profit justifies it (priority fee sized from the profit).
// The rules are pure and tested in services/flashArbStrategy.js; this file does the I/O.
//
// Each block (polled every ETN_BOT_ARB_POLL_MS, default 1s — one eth_call):
//   1. read every pool's state in ONE call (poolStates), at a fixed block number;
//   2. pre-screen only the routes through a pool that moved, on mid prices after fees (no RPC);
//   3. price the survivors at a grid of sizes in ONE call (quoteBatch runs the real loop and reverts),
//      then a finer pass around the best size — both pinned to the same block as step 1;
//   4. send the best one, with a state guard (the contract reverts cheaply if any pool on the route
//      moved before we landed) and a 2-block expiry, then book the result.
//
// Off unless ETN_BOT_ARB_ENABLED=true. ETN_BOT_ARB_MODE=paper (the default) does steps 1-3 for real and
// books what it WOULD have sent; live sends. It trades from its OWN wallet (ETN_BOT_ARB_PRIVATE_KEY —
// the contract's executor), which needs gas money only, so it never shares nonces with the accumulator
// bot. Profit goes to the contract's recipient, as native ETN.
//
// Money safety: a loop can only ever make WETN or revert (enforced on-chain), so what's at risk is gas
// on lost races. That is capped per day (ETN_BOT_ARB_MAX_GAS_LOSS_ETN_PER_DAY): once reached, it stops
// sending until the next UTC day. A cheap revert (pool moved / too late) costs ~30-50k gas.
import { ethers } from "ethers";
import os from "os";
import { createRpcProvider } from "./rpcProvider.js";
import { botStateConfigured, getFlashArbState, setFlashArbState, claimBotLease, releaseBotLease, FLASH_ARB_LEASE_KEY } from "../state/etnAccumulatorBotState.js";
import {
  ARB_POOLS,
  FLASH_DEFAULTS,
  enumerateRoutes,
  changedPools,
  screenRoutes,
  sizeGrid,
  refineSizes,
  decideFlashArb,
  contractHops,
  freshFlashBook,
  applyFlashTrade,
} from "../services/flashArbStrategy.js";
import { formatTrade, formatFailure, formatGasCap, formatLowGas, formatDailySummary } from "../services/flashArbNotifications.js";
import { etnBotAlertWallets } from "../services/etnBotNotifications.js";
import { getNotisLinkedChatId, sendNotisDirectMessage } from "./notisLinkRouter.js";

const HOP = "(address pool, address tokenIn, address tokenOut, uint8 kind, uint16 v2FeeBps)";
export const FLASH_ARB_ABI = [
  "function poolStates(address[] pools, uint8[] kinds) view returns (uint256 blockNumber, uint256[] states, uint256[] liquidity)",
  `function quoteBatch(${HOP}[][] routes, uint256[][] amounts) returns (uint256[][] profits, uint256[][] gasUsed)`,
  `function execute(${HOP}[] hops, uint256 amountIn, uint256 minProfit, uint256 maxBlock, bytes32 stateHash) returns (uint256 profit)`,
  "function executor() view returns (address)",
  "function recipient() view returns (address)",
  "event Arb(address indexed firstPool, uint256 hops, uint256 amountIn, uint256 profit)",
];
const arbIface = new ethers.Interface(FLASH_ARB_ABI);
const CHAIN_ID = 52014;
// A reverted send that used less gas than this died in the contract's up-front guard (a pool on the
// route moved first, or the block passed): a lost race, not a broken loop.
const CHEAP_REVERT_GAS = 80000;

const num = (name, dflt) => (process.env[name] != null && process.env[name] !== "" ? Number(process.env[name]) : dflt);
const lc = (a) => a.toLowerCase();
const fmt = (n, d = 2) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });

export function readFlashArbConfig() {
  return {
    mode: process.env.ETN_BOT_ARB_MODE === "live" ? "live" : "paper",
    contract: process.env.ETN_BOT_ARB_CONTRACT || "",
    pollMs: num("ETN_BOT_ARB_POLL_MS", 1000),
    maxHops: num("ETN_BOT_ARB_MAX_HOPS", FLASH_DEFAULTS.maxHops),
    minEdgeBps: num("ETN_BOT_ARB_MIN_EDGE_BPS", FLASH_DEFAULTS.minEdgeBps),
    minSizeEtn: num("ETN_BOT_ARB_MIN_SIZE_ETN", FLASH_DEFAULTS.minSizeEtn),
    maxSizeEtn: num("ETN_BOT_ARB_MAX_SIZE_ETN", FLASH_DEFAULTS.maxSizeEtn),
    gridSteps: num("ETN_BOT_ARB_GRID_STEPS", FLASH_DEFAULTS.gridSteps),
    refineSteps: num("ETN_BOT_ARB_REFINE_STEPS", FLASH_DEFAULTS.refineSteps),
    maxRoutesPerBlock: num("ETN_BOT_ARB_MAX_ROUTES", FLASH_DEFAULTS.maxRoutesPerBlock),
    routesPerCall: num("ETN_BOT_ARB_ROUTES_PER_CALL", 2),
    minProfitEtn: num("ETN_BOT_ARB_MIN_PROFIT_ETN", FLASH_DEFAULTS.minProfitEtn),
    bidShare: num("ETN_BOT_ARB_BID_SHARE", FLASH_DEFAULTS.bidShare),
    minGwei: num("ETN_BOT_ARB_MIN_GWEI", FLASH_DEFAULTS.minGwei),
    maxGasEtn: num("ETN_BOT_ARB_MAX_GAS_ETN", FLASH_DEFAULTS.maxGasEtn),
    txOverheadGas: FLASH_DEFAULTS.txOverheadGas,
    gasLimitMargin: FLASH_DEFAULTS.gasLimitMargin,
    // Off = no state guard: the tx then only reverts if the loop no longer clears minProfit.
    stateGuard: process.env.ETN_BOT_ARB_STATE_GUARD !== "false",
    blocksAhead: num("ETN_BOT_ARB_BLOCKS_AHEAD", 2),
    maxGasLossEtnPerDay: num("ETN_BOT_ARB_MAX_GAS_LOSS_ETN_PER_DAY", 300),
    gasReserveEtn: num("ETN_BOT_ARB_GAS_RESERVE_ETN", 20),
    receiptTimeoutMs: num("ETN_BOT_ARB_RECEIPT_TIMEOUT_MS", 30000),
    // Telegram (DMs to the ETN bot's alert wallets, ETN_BOT_ALERT_WALLETS): wins / paper opportunities of at
    // least alertMinEtn net, a loop that reverted expensively, the daily gas-loss cap, the executor wallet
    // running low, and a daily summary just after 00:00 UTC. ETN_BOT_ARB_TELEGRAM=false turns them off.
    telegram: process.env.ETN_BOT_ARB_TELEGRAM !== "false",
    alertMinEtn: num("ETN_BOT_ARB_ALERT_MIN_ETN", 10),
    lowGasEtn: num("ETN_BOT_ARB_LOW_GAS_ETN", 100),
    lowGasEveryMs: num("ETN_BOT_ARB_LOW_GAS_EVERY_HOURS", 6) * 3600000,
    healthMs: num("ETN_BOT_ARB_HEALTH_MIN", 10) * 60000,
  };
}

/** keccak256 of (pool, state word) per hop — the same as the contract's stateHashOf. */
export function stateHashOf(hops, states) {
  return ethers.solidityPackedKeccak256(
    hops.flatMap(() => ["address", "uint256"]),
    hops.flatMap((h) => [h.pool, BigInt(states[lc(h.pool)])])
  );
}

/** The real chain behind the bot: everything it reads or sends, so tests can swap it for a fake. */
export function ethersChain({ provider, wallet, contract }) {
  const reader = new ethers.Contract(contract, FLASH_ARB_ABI, provider);
  let nonce = null;
  return {
    async readStates() {
      const r = await reader.poolStates(
        ARB_POOLS.map((p) => p.pool),
        ARB_POOLS.map((p) => p.kind)
      );
      const states = {};
      ARB_POOLS.forEach((p, i) => (states[lc(p.pool)] = r.states[i]));
      return { blockNumber: Number(r.blockNumber), states };
    },
    async quote(routes, amounts, blockTag) {
      const r = await reader.quoteBatch.staticCall(routes, amounts, { blockTag });
      return { profits: r.profits.map((a) => [...a]), gas: r.gasUsed.map((a) => [...a]) };
    },
    executorAddress: wallet?.address || null,
    async balanceEtn() {
      return wallet ? Number(ethers.formatEther(await provider.getBalance(wallet.address))) : 0;
    },
    async send({ hops, amountIn, minProfit, maxBlock, stateHash, gasLimit, priorityGwei }) {
      if (nonce == null) nonce = await provider.getTransactionCount(wallet.address, "pending");
      const tip = ethers.parseUnits(String(priorityGwei), "gwei");
      try {
        const tx = await wallet.sendTransaction({
          to: contract,
          data: arbIface.encodeFunctionData("execute", [hops, amountIn, minProfit, maxBlock, stateHash]),
          gasLimit,
          maxPriorityFeePerGas: tip,
          maxFeePerGas: tip + ethers.parseUnits("10", "gwei"), // base fee is ~7 wei
          nonce,
          chainId: CHAIN_ID,
          type: 2,
        });
        nonce++;
        return { hash: tx.hash, nonce: tx.nonce };
      } catch (err) {
        nonce = null; // re-read it next time
        throw err;
      }
    },
    async receipt(hash, timeoutMs) {
      const rc = await provider.waitForTransaction(hash, 1, timeoutMs).catch(() => null);
      if (!rc) return null;
      let profit = 0n;
      for (const log of rc.logs) {
        if (lc(log.address) !== lc(contract)) continue;
        try {
          const ev = arbIface.parseLog(log);
          if (ev?.name === "Arb") profit = ev.args.profit;
        } catch {
          // not ours
        }
      }
      return { status: rc.status, gasUsed: rc.gasUsed, gasPrice: rc.gasPrice ?? rc.effectiveGasPrice ?? 0n, blockNumber: rc.blockNumber, index: rc.index, profit };
    },
  };
}

const DEFAULT_ALERT = { wallets: () => etnBotAlertWallets(), chatIdFor: getNotisLinkedChatId, send: sendNotisDirectMessage };

const DEFAULT_STORE = {
  get: getFlashArbState,
  set: setFlashArbState,
  claimLease: (owner) => claimBotLease(owner, Date.now(), FLASH_ARB_LEASE_KEY),
  releaseLease: (owner) => releaseBotLease(owner, FLASH_ARB_LEASE_KEY),
};

export function createFlashArbBot({ chain, cfg, store = DEFAULT_STORE, owner = `${process.env.RENDER_INSTANCE_ID || os.hostname()}:${process.pid}`, log = console.log, alert = DEFAULT_ALERT }) {
  const routes = enumerateRoutes(ARB_POOLS, { maxHops: cfg.maxHops });
  const grid = sizeGrid(cfg.minSizeEtn, cfg.maxSizeEtn, cfg.gridSteps);
  let book = null;
  let prevStates = null;
  let lastBlock = 0;
  let busy = false;
  let stopped = false;
  let haveLease = false;
  let leaseAt = 0;

  async function loadBook() {
    if (!book) book = (await store.get(cfg.mode)) || freshFlashBook();
    return book;
  }
  async function save() {
    try {
      await store.set(cfg.mode, book);
    } catch (err) {
      log(`⚠️  Flash arb: couldn't save the books: ${err.message}`);
    }
  }
  /** Renewed at most every 30s (R2 round trips stay out of the hot path); sends only while held. */
  async function holdLease() {
    if (Date.now() - leaseAt < 30000) return haveLease;
    leaseAt = Date.now();
    try {
      const r = await store.claimLease(owner);
      if (r.ok && !haveLease) log(`⚡ Flash arb: lease taken (${owner})`);
      if (!r.ok && haveLease) log(`⚡ Flash arb: lease lost to ${r.holder} — standing by`);
      haveLease = r.ok;
    } catch (err) {
      haveLease = false;
      log(`⚠️  Flash arb: lease check failed (${err.message}) — not sending until it works`);
    }
    return haveLease;
  }

  // Telegram: only the lease holder sends (two instances overlap during a deploy), one message at a time.
  let alertQueue = Promise.resolve();
  let lowGasAlertAt = 0;
  let capAlertDay = null;
  function notify(text) {
    if (!cfg.telegram) return alertQueue;
    alertQueue = alertQueue
      .then(async () => {
        if (!(await holdLease())) return;
        for (const address of alert.wallets()) {
          const chatId = await alert.chatIdFor(address).catch(() => null);
          if (chatId != null) await alert.send(chatId, text).catch((err) => log(`⚠️  Flash arb: Telegram to ${address} failed: ${err.message}`));
        }
      })
      .catch((err) => log(`⚠️  Flash arb: Telegram alert failed: ${err.message}`));
    return alertQueue;
  }
  async function lowGas(balanceEtn) {
    if (Date.now() - lowGasAlertAt < cfg.lowGasEveryMs || !chain.executorAddress) return;
    lowGasAlertAt = Date.now();
    await notify(formatLowGas(chain.executorAddress, balanceEtn, cfg.lowGasEtn, cfg.mode));
  }

  const toWei = (etn) => ethers.parseEther(String(etn));
  const toEtn = (wei) => Number(ethers.formatEther(wei));

  /** Prices `screened` routes at `sizesFor(i)` in parallel calls of cfg.routesPerCall routes each. */
  async function price(screened, sizesFor, blockNumber) {
    const out = [];
    const chunks = [];
    for (let i = 0; i < screened.length; i += cfg.routesPerCall) chunks.push(screened.slice(i, i + cfg.routesPerCall));
    await Promise.all(
      chunks.map(async (chunk) => {
        const sizes = chunk.map((s) => sizesFor(s));
        try {
          const r = await chain.quote(
            chunk.map((s) => contractHops(s.route)),
            sizes.map((list) => list.map(toWei)),
            blockNumber
          );
          chunk.forEach((s, i) => sizes[i].forEach((sizeEtn, j) => out.push({ route: s.route, edgeBps: s.edgeBps, sizeEtn, profitEtn: toEtn(r.profits[i][j]), profitWei: r.profits[i][j], gasUsed: Number(r.gas[i][j]) })));
        } catch (err) {
          log(`⚠️  Flash arb: quote failed (${err.shortMessage || err.message})`);
        }
      })
    );
    return out;
  }

  /** One poll. Returns what happened, for tests and logs. */
  async function poll() {
    if (busy || stopped) return { skipped: "busy" };
    busy = true;
    try {
      const { blockNumber, states } = await chain.readStates();
      if (blockNumber <= lastBlock) return { skipped: "same block" };
      lastBlock = blockNumber;
      const changed = changedPools(prevStates, states);
      prevStates = states;
      if (changed.size === 0) return { skipped: "no pool moved" };

      const screened = screenRoutes(routes, states, changed, cfg);
      if (screened.length === 0) return { skipped: "no edge" };

      // Grid, then a finer pass around the best size of the best route — same block both times.
      let priced = await price(screened, () => grid, blockNumber);
      const top = priced.reduce((a, c) => (c.profitEtn > (a?.profitEtn ?? 0) ? c : a), null);
      if (top && cfg.refineSteps > 0) {
        const extra = refineSizes(grid, grid.indexOf(top.sizeEtn), cfg.refineSteps);
        if (extra.length) priced = priced.concat(await price([{ route: top.route, edgeBps: top.edgeBps }], () => extra, blockNumber));
      }

      const pick = decideFlashArb(priced, cfg);
      if (!pick) {
        const bestNote = top ? `best ${top.route.name} ${fmt(top.profitEtn)} ETN at ${fmt(top.sizeEtn, 0)}` : "nothing priced";
        return { skipped: "below minimum", blockNumber, note: bestNote };
      }

      await loadBook();
      const at = new Date().toISOString();
      const base = { at, block: blockNumber, route: pick.route.name, sizeEtn: pick.sizeEtn, profitEtn: pick.profitEtn, priorityGwei: pick.priorityGwei, netEtn: pick.netEtn };
      if (cfg.mode === "paper") {
        applyFlashTrade(book, { ...base, outcome: "paper" });
        log(`⚡ Flash arb (paper) block ${blockNumber}: ${pick.route.name} ${fmt(pick.sizeEtn, 0)} ETN -> +${fmt(pick.profitEtn)} ETN, bid ${fmt(pick.priorityGwei, 0)} gwei (~${fmt(pick.gasCostEtn)} ETN gas), net +${fmt(pick.netEtn)}`);
        await save();
        if (pick.netEtn >= cfg.alertMinEtn) notify(formatTrade(base, book.totals, "paper"));
        return { action: "paper", pick };
      }

      // Live.
      const day = at.slice(0, 10);
      const lostToday = book.byDay[day]?.lossGasEtn || 0;
      if (lostToday >= cfg.maxGasLossEtnPerDay) {
        if (capAlertDay !== day) {
          capAlertDay = day;
          notify(formatGasCap(lostToday, cfg.maxGasLossEtnPerDay, cfg.mode));
        }
        return { skipped: "daily gas-loss cap", lostToday };
      }
      if (!(await holdLease())) return { skipped: "no lease" };
      const balance = await chain.balanceEtn();
      if (balance < pick.gasCostEtn * cfg.gasLimitMargin + cfg.gasReserveEtn) {
        log(`⚠️  Flash arb: executor wallet too low on ETN for a ${fmt(pick.gasCostEtn)} ETN gas bid — top it up`);
        lowGas(balance);
        return { skipped: "low gas balance" };
      }

      const hops = contractHops(pick.route);
      const minProfitEtn = cfg.stateGuard ? pick.gasCostEtn + cfg.minProfitEtn : Math.max(pick.gasCostEtn + cfg.minProfitEtn, pick.profitEtn * 0.5);
      let sent;
      try {
        sent = await chain.send({
          hops,
          amountIn: toWei(pick.sizeEtn),
          minProfit: toWei(minProfitEtn.toFixed(18)),
          maxBlock: blockNumber + cfg.blocksAhead,
          stateHash: cfg.stateGuard ? stateHashOf(hops, states) : ethers.ZeroHash,
          gasLimit: pick.gasLimit,
          priorityGwei: pick.priorityGwei,
        });
      } catch (err) {
        log(`⚠️  Flash arb: send failed (${err.shortMessage || err.message})`);
        return { skipped: "send failed" };
      }
      const rc = await chain.receipt(sent.hash, cfg.receiptTimeoutMs);
      if (!rc) {
        log(`⚠️  Flash arb: no receipt for ${sent.hash} after ${cfg.receiptTimeoutMs / 1000}s — not booked`);
        return { action: "sent", hash: sent.hash, outcome: "unknown" };
      }
      const gasEtn = toEtn(rc.gasUsed * rc.gasPrice);
      const outcome = rc.status === 1 ? "won" : Number(rc.gasUsed) < CHEAP_REVERT_GAS ? "stale" : "failed";
      const profitEtn = rc.status === 1 ? toEtn(rc.profit) : 0;
      const trade = { ...base, outcome, txHash: sent.hash, profitEtn, gasEtn, netEtn: profitEtn - gasEtn, landedBlock: rc.blockNumber, position: rc.index };
      applyFlashTrade(book, trade);
      await save();
      if (outcome === "won" && trade.netEtn >= cfg.alertMinEtn) notify(formatTrade(trade, book.totals, "live"));
      if (outcome === "failed") notify(formatFailure(trade, "live"));
      const icon = outcome === "won" ? "✅" : outcome === "stale" ? "🏁" : "❌";
      log(`${icon} Flash arb ${outcome} ${pick.route.name} ${fmt(pick.sizeEtn, 0)} ETN: ${outcome === "won" ? `+${fmt(profitEtn)} ETN` : "reverted"}, gas ${fmt(gasEtn, 3)} ETN (block ${rc.blockNumber}, position ${rc.index}) — total net ${fmt(book.totals.netEtn)} ETN over ${book.totals.won}/${book.totals.sent} wins ${sent.hash}`);
      return { action: "sent", hash: sent.hash, outcome, profitEtn, gasEtn };
    } finally {
      busy = false;
    }
  }

  /** Every cfg.healthMs: yesterday's summary once (just after 00:00 UTC), and the executor's gas balance (live). */
  async function health(now = new Date()) {
    await loadBook();
    const today = now.toISOString().slice(0, 10);
    if (!book.lastSummaryDay) {
      book.lastSummaryDay = today; // first run: start summarising from tomorrow
      await save();
    } else if (book.lastSummaryDay < today && (await holdLease())) {
      const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
      book.lastSummaryDay = today;
      await save();
      await notify(formatDailySummary(yesterday, book.byDay[yesterday], book.totals, cfg.mode));
    }
    if (cfg.mode === "live") {
      const balance = await chain.balanceEtn().catch(() => null);
      if (balance != null && balance < cfg.lowGasEtn) await lowGas(balance);
    }
  }

  async function stop() {
    stopped = true;
    for (let i = 0; i < 100 && busy; i++) await new Promise((r) => setTimeout(r, 100));
    if (haveLease) await store.releaseLease(owner).catch(() => {});
  }

  return { poll, health, stop, routes, grid, book: () => book, alerts: () => alertQueue };
}

export async function startFlashArbBot() {
  if (process.env.ETN_BOT_ARB_ENABLED !== "true") {
    console.log("ℹ️  ETN_BOT_ARB_ENABLED not true — flash-arb bot disabled");
    return;
  }
  if (!botStateConfigured()) {
    console.log("ℹ️  R2 not configured — flash-arb bot disabled (it keeps its books there)");
    return;
  }
  const cfg = readFlashArbConfig();
  if (!ethers.isAddress(cfg.contract)) {
    console.log("ℹ️  ETN_BOT_ARB_CONTRACT not set to the ZephyrosFlashArb address — flash-arb bot disabled");
    return;
  }
  const key = process.env.ETN_BOT_ARB_PRIVATE_KEY;
  if (cfg.mode === "live" && !key) {
    console.log("ℹ️  ETN_BOT_ARB_MODE=live but no ETN_BOT_ARB_PRIVATE_KEY — flash-arb bot disabled");
    return;
  }
  // A dedicated endpoint (ideally a node close to the validators) is faster than the shared failover one.
  const provider = process.env.ETN_BOT_ARB_RPC_URL
    ? new ethers.JsonRpcProvider(process.env.ETN_BOT_ARB_RPC_URL, CHAIN_ID, { staticNetwork: ethers.Network.from(CHAIN_ID) })
    : createRpcProvider();
  const wallet = key ? new ethers.Wallet(key, provider) : null;
  if (wallet) {
    const executor = await new ethers.Contract(cfg.contract, FLASH_ARB_ABI, provider).executor().catch(() => null);
    if (executor && lc(executor) !== lc(wallet.address)) {
      console.log(`⚠️  Flash arb: ETN_BOT_ARB_PRIVATE_KEY is ${wallet.address} but the contract's executor is ${executor} — every send would revert. Disabled.`);
      return;
    }
  }
  const bot = createFlashArbBot({ chain: ethersChain({ provider, wallet, contract: cfg.contract }), cfg });
  console.log(
    `⚡ Flash-arb bot started — ${cfg.mode.toUpperCase()}, contract ${cfg.contract}, executor ${wallet?.address ?? "(none, paper)"}, ${bot.routes.length} routes over ${ARB_POOLS.length} pools, polling every ${cfg.pollMs}ms, sizes ${bot.grid[0]}-${bot.grid[bot.grid.length - 1]} ETN, min profit ${cfg.minProfitEtn} ETN after gas, bid ${cfg.bidShare * 100}% of profit (max ${cfg.maxGasEtn} ETN), state guard ${cfg.stateGuard ? "on" : "off"}`
  );
  let errors = 0;
  const timer = setInterval(() => {
    bot
      .poll()
      .then(() => (errors = 0))
      .catch((err) => {
        // A failed read just waits for the next poll; only say so now and then.
        if (errors++ % 60 === 0) console.log(`⚠️  Flash arb poll failed (${err.shortMessage || err.message})`);
      });
  }, cfg.pollMs);
  const healthTimer = setInterval(() => bot.health().catch((err) => console.log(`⚠️  Flash arb health check failed (${err.message})`)), cfg.healthMs);
  bot.health().catch(() => {});
  let stopping = false;
  const onStop = (sig) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearInterval(healthTimer);
    bot.stop().then(() => {
      console.log(`⚡ Flash-arb bot stopped (${sig})`);
      // Listening replaced Node's default exit. The accumulator bot (when on) exits once ITS lease is
      // released — exiting here first could cut that short, so only exit when it isn't running.
      if (process.env.ETN_BOT_ENABLED !== "true" && process.listenerCount(sig) === 0) process.exit(0);
    });
  };
  process.once("SIGTERM", () => onStop("SIGTERM"));
  process.once("SIGINT", () => onStop("SIGINT"));
}
