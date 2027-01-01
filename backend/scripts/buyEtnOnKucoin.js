// backend/scripts/buyEtnOnKucoin.js
//
// One-off: turn --usd of the ETN bot wallet's FREE USDC into ETN on KuCoin quickly, withdraw that ETN to your
// holding wallet, and leave KuCoin's USDT about where it started. The steps, the resume rules and the
// bookkeeping are in services/etnManualBuy.js (read its header first). In short:
//   1. IOC limit buys with the USDT already in KuCoin's trading account (never above --max-price)
//   2. bridge --usd of USDC to KuCoin over Hyperlane/Base (the round trip's own route)
//   3. wait for it, move it Main -> Trade, convert USDC -> USDT
//   4. replace step 1's USDT, buy ETN with the rest (total spent on ETN stays under --usd)
//   5. ONE withdrawal of just the ETN this run bought, less KuCoin's fee, to --to on ETN-EVM
//
// Dry run by default: prints the free dollars, the book, the ETN to expect, every fee and each step, and
// changes nothing. --apply holds the bot's lease for the whole run (the bot stands by — the bridge wait
// included, up to --wait-min), backs the books up to R2 first, and saves every step before and after it
// happens, so running the same command again after any failure resumes without repeating an order, the
// bridge or the withdrawal.
//
// Usage (from backend/, in the Render shell):
//   node scripts/buyEtnOnKucoin.js --usd 250 --to 0xYOUR_HOLDING_WALLET --max-price 0.0012
//   node scripts/buyEtnOnKucoin.js --usd 250 --to 0xYOUR_HOLDING_WALLET --max-price 0.0012 --apply [--wait-min 45]
import dotenv from "dotenv";
import { ethers } from "ethers";
import { createRpcProvider } from "../utils/rpcProvider.js";
import { getBotState, setBotState, backupBotState, forceBotLease, claimBotLease, releaseBotLease } from "../state/etnAccumulatorBotState.js";
import { readConfig, POOLS, WETN, SWAP_ROUTER, QUOTER } from "../utils/etnAccumulatorBot.js";
import * as kc from "../utils/kucoinClient.js";
import { htxConfigured, getDepositAddress as htxDepositAddress } from "../utils/htxClient.js";
import { quoteBridgeFee, signBridge } from "../utils/etnKucoinBridge.js";
import { ownerWallets, exchangeDeposits, exchangeHotWallets } from "../services/etnBotHistory.js";
import { createLeaseKeeper, busyReason, LEASE_SETTLE_MS } from "../services/etnBotMaintenance.js";
import { owedToLots, freeStable, activeRun, newRun, runManualBuy, toAddressProblem, planCappedBuy, summary, MANUAL_BUY_DEFAULTS } from "../services/etnManualBuy.js";

dotenv.config();

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const APPLY = args.includes("--apply");
const USD = Number(arg("--usd"));
const TO = arg("--to");
const MAX_PRICE = Number(arg("--max-price"));
const WAIT_MIN = Number(arg("--wait-min") || 45);
const MODE = "live";
const ERC20 = ["function balanceOf(address) view returns (uint256)"];
const usd = (n) => `$${(n || 0).toFixed(2)}`;
const etn = (n) => Math.round(n || 0).toLocaleString("en-US");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// KuCoin's symbol rules in the shape the order helpers take (as services/cexVenues.js).
const orderRules = (r) => ({ sizeStep: r.baseIncrement, minSize: r.baseMinSize, priceStep: r.priceIncrement, minFunds: r.minFunds });

/** ETN an amount of USDT buys walking the asks up to maxPrice, after the taker fee: { etn, usd, capped }. */
function walkAsks(asks, budgetUsd, maxPrice, feePct) {
  let left = budgetUsd / (1 + feePct / 100);
  let got = 0;
  for (const [p, s] of asks) {
    if (p > maxPrice || left <= 0) break;
    const take = Math.min(s, left / p);
    got += take;
    left -= take * p;
  }
  return { etn: got, usd: budgetUsd - left * (1 + feePct / 100), capped: left > 0.01 };
}

async function knownAddresses(wallet) {
  const known = [
    { address: wallet.address, label: "the bot wallet" },
    { address: WETN, label: "the WETN contract" },
    { address: SWAP_ROUTER, label: "ElectroSwap's router" },
    { address: QUOTER, label: "ElectroSwap's quoter" },
    ...Object.entries(POOLS).flatMap(([k, p]) => [{ address: p.token, label: `the ${k} token contract` }, { address: p.pool, label: `the ETN/${k} pool` }]),
    ...exchangeDeposits().map((a) => ({ address: a, label: "an exchange deposit address" })),
    ...exchangeHotWallets().map((a) => ({ address: a, label: "an exchange hot wallet" })),
  ];
  const kd = await kc.getDepositAddress("ETN", "etnevm").catch(() => null);
  if (kd?.address) known.push({ address: kd.address, label: "KuCoin's ETN deposit address" });
  if (htxConfigured()) {
    const hd = await htxDepositAddress("ETN", "etn1").catch(() => null);
    if (hd?.address) known.push({ address: hd.address, label: "HTX's ETN deposit address" });
  }
  return known;
}

async function main() {
  if (!(USD > 0)) throw new Error("--usd must be a positive dollar amount");
  if (!(MAX_PRICE > 0)) throw new Error("--max-price (USDT per ETN) is required");
  if (!kc.kucoinConfigured()) throw new Error("KuCoin isn't configured (KUCOIN_API_KEY/SECRET/PASSPHRASE)");
  const key = process.env.ETN_BOT_PRIVATE_KEY || process.env.BACKEND_PRIVATE_KEY;
  if (!key) throw new Error("no ETN_BOT_PRIVATE_KEY / BACKEND_PRIVATE_KEY");
  const cfg = readConfig();
  const provider = createRpcProvider();
  const wallet = new ethers.Wallet(key, provider);
  let state = await getBotState(MODE);
  if (!state) throw new Error("no live books in R2");

  // --to
  const problem = toAddressProblem(TO, { isAddress: ethers.isAddress, botWallet: wallet.address, known: await knownAddresses(wallet), code: TO && ethers.isAddress(TO) ? await provider.getCode(TO) : "0x" });
  if (problem) throw new Error(problem);
  const toIsOwner = ownerWallets().some((a) => a.toLowerCase() === TO.toLowerCase());

  const open = activeRun(state);
  if (open && (open.to.toLowerCase() !== TO.toLowerCase() || open.usd !== USD)) throw new Error(`a manual buy is already open (run ${open.id}: $${open.usd} to ${open.to}) — re-run with those same --usd and --to to finish it first`);

  // Balances and prices
  const [usdcRaw, usdtRaw, trade, main, book, rules, feeReal, wRules, perms, bridgeFee, nativeBal] = await Promise.all([
    new ethers.Contract(POOLS.USDC.token, ERC20, provider).balanceOf(wallet.address),
    new ethers.Contract(POOLS.USDT.token, ERC20, provider).balanceOf(wallet.address),
    kc.getBalances("trade"),
    kc.getBalances("main"),
    kc.getBook(),
    kc.getSymbolRules().then(orderRules),
    kc.getTakerFeePct().catch(() => null),
    kc.getWithdrawRules("ETN", MANUAL_BUY_DEFAULTS.chain),
    kc.getApiKeyPermissions(),
    quoteBridgeFee(provider, "USDC"),
    provider.getBalance(wallet.address),
  ]);
  const walletUsdc = Number(ethers.formatUnits(usdcRaw, 6));
  const walletUsdt = Number(ethers.formatUnits(usdtRaw, 6));
  const feePct = Math.max(feeReal ?? 0, cfg.hedgeKucoinFeePct ?? 0.3);
  const free = { USDC: freeStable(state, "USDC", walletUsdc), USDT: freeStable(state, "USDT", walletUsdt) };
  const bridgeFeeEtn = Number(ethers.formatEther(bridgeFee));
  const bestAsk = book.asks[0]?.[0];
  const mid = (book.bids[0][0] + book.asks[0][0]) / 2;

  console.log(`Manual ETN buy — $${USD} of free USDC -> ETN on KuCoin -> ${TO}${toIsOwner ? " (one of your owner wallets)" : ""}`);
  console.log(`\nBot wallet ${wallet.address}:`);
  console.log(`  USDC ${usd(walletUsdc)} held, ${usd(owedToLots(state, "USDC"))} owed to open lots -> FREE ${usd(free.USDC)}`);
  console.log(`  USDT ${usd(walletUsdt)} held, ${usd(owedToLots(state, "USDT"))} owed to open lots -> free ${usd(free.USDT)} (shown only; USDT isn't bridged)`);
  console.log(`  ETN for gas ${etn(Number(ethers.formatEther(nativeBal)))}`);
  console.log(`KuCoin: trade ${usd(trade.USDT)} USDT, ${usd(trade.USDC)} USDC, ${etn(trade.ETN)} ETN · main ${usd(main.USDT)} USDT, ${usd(main.USDC)} USDC, ${etn(main.ETN)} ETN`);
  console.log(`  API key permissions: ${perms || "unknown"}${perms && !/withdraw/i.test(perms) ? " — NO Withdrawal permission: step 5 will ask you to withdraw by hand" : ""}`);
  console.log(`\nBook ETN-USDT: best bid ${book.bids[0][0]}, best ask ${bestAsk} (mid ${mid.toPrecision(5)}); your cap ${MAX_PRICE}${bestAsk > MAX_PRICE ? " — BELOW the best ask: nothing would be bought now" : ""}`);
  const asksUnderCap = book.asks.filter(([p]) => p <= MAX_PRICE);
  console.log(`  asks at or under the cap (top 20 levels): ${etn(asksUnderCap.reduce((s, [, q]) => s + q, 0))} ETN ($${asksUnderCap.reduce((s, [p, q]) => s + p * q, 0).toFixed(2)})`);

  const b1Budget = Math.max(0, Math.min(USD, trade.USDT - 0.01));
  const w1 = walkAsks(book.asks, b1Budget, MAX_PRICE, feePct);
  const convertFee = 0.001; // USDC-USDT taker, KuCoin standard class (estimate)
  const usdtBack = USD * (1 - convertFee);
  const b2Budget = Math.max(0, usdtBack - w1.usd);
  const w2 = walkAsks(book.asks.map(([p, q]) => [p, q]), b2Budget, MAX_PRICE, feePct); // ignores step 1 taking the top levels: an estimate
  const totalEtn = w1.etn + w2.etn;
  console.log(`\nFees: ETN-USDT taker ${feePct}% (paid in USDT, inside each step's budget) · bridge ${bridgeFeeEtn.toFixed(2)} ETN (Hyperlane gas, from the bot wallet) + tx gas · USDC->USDT ~${convertFee * 100}% · KuCoin ETN withdrawal ${wRules.fee} ETN (min ${wRules.min}${wRules.enabled ? "" : ", WITHDRAWALS OFF"})`);
  console.log(`\nSteps:`);
  console.log(`  1. buy with KuCoin's trading USDT: budget ${usd(b1Budget)} -> ~${etn(w1.etn)} ETN for ${usd(w1.usd)}${w1.capped ? " (the cap stops it short: then only what it spent is bridged)" : ""}`);
  console.log(`  2. bridge ${usd(USD)} USDC -> KuCoin (Base) via Hyperlane (fee ${bridgeFeeEtn.toFixed(2)} ETN); books: money taken out (gap book, then hedge dollars, then catch-up pot)`);
  console.log(`  3. wait for the deposit (up to ${WAIT_MIN} min this run), Main -> Trade, convert to ~${usd(usdtBack)} USDT`);
  console.log(`  4. replace step 1's ${usd(w1.usd)} USDT, buy with the rest (${usd(b2Budget)}) -> ~${etn(w2.etn)} ETN`);
  console.log(`  5. withdraw ~${etn(totalEtn - wRules.fee)} ETN (bought ${etn(totalEtn)} less the ${wRules.fee} fee) to ${TO} on ETN-EVM, in one withdrawal`);
  console.log(`  Expected: ~${etn(totalEtn - wRules.fee)} ETN arriving for ~${usd(w1.usd + w2.usd)} spent (avg ${((w1.usd + w2.usd) / Math.max(totalEtn, 1e-9)).toPrecision(4)} USDT/ETN incl. fees); KuCoin USDT ends ≈ where it started.`);
  const first = planCappedBuy({ asks: book.asks, budgetUsd: b1Budget, maxPrice: MAX_PRICE, feePct, rules });
  console.log(`  First order: ${first.size ? `IOC buy ${first.size} ETN at ≤ ${first.price}` : first.reason}`);

  if (!toIsOwner) console.log(`\n⚠️  ${TO} isn't in ETN_BOT_OWNER_WALLETS: the real-gain line won't see this ETN as taken out and will show it as a ~${etn(USD / mid)} ETN drop. Add it there (Render env) before the withdrawal lands.`);
  console.log(`ℹ️  The bridge's ${bridgeFeeEtn.toFixed(0)} ETN fee leaves the bot wallet but isn't in the bot's books — add it to ETN_BOT_PROFIT_TAKEN_ETN if you want "ETN held" exact.`);

  const busy = busyReason(state);
  if (busy) console.log(`\n⚠️  The bot is mid-trade: ${busy}. --apply will refuse until that's settled.`);
  if (!open && free.USDC + 1e-6 < USD) throw new Error(`free USDC ${usd(free.USDC)} is below --usd ${usd(USD)} — refusing`);
  if (open) console.log(`\nResuming open run ${open.id} (status: ${open.stopReason || open.status}).`);
  if (!APPLY) return console.log("\nDry run — nothing placed, moved or written. Add --apply to run it.");

  // ---- apply ----
  const lease = createLeaseKeeper({ owner: `maintenance:manual-buy:${process.pid}`, force: forceBotLease, claim: claimBotLease, release: releaseBotLease });
  await lease.take();
  try {
    console.log(`\nTook the bot's lease; waiting ${LEASE_SETTLE_MS / 1000}s for any check in progress to finish…`);
    await sleep(LEASE_SETTLE_MS);
    await lease.check();
    state = await getBotState(MODE);
    const again = busyReason(state);
    if (again) return console.log(`Stopped: ${again}. Nothing done.`);
    console.log(`Backup saved: ${await backupBotState(MODE, state, "manual-buy")}`);
    if (!activeRun(state)) {
      const usdcNow = Number(ethers.formatUnits(await new ethers.Contract(POOLS.USDC.token, ERC20, provider).balanceOf(wallet.address), 6));
      if (freeStable(state, "USDC", usdcNow) + 1e-6 < USD) return console.log(`Stopped: free USDC is now ${usd(freeStable(state, "USDC", usdcNow))}, below ${usd(USD)}. Nothing done.`);
      const t = await kc.getTradeBalances();
      state.manualBuys = state.manualBuys || { runs: [] };
      state.manualBuys.runs.push(newRun({ id: Date.now().toString(36), usd: USD, to: TO, maxPrice: MAX_PRICE, startKucoinUsdt: t.USDT, at: new Date().toISOString() }));
      await setBotState(MODE, state);
    }
    const usdcRules = await kc.getSymbolRules("USDC-USDT");
    const ctx = {
      state,
      save: (s) => setBotState(MODE, s),
      check: () => lease.check(),
      maxPrice: MAX_PRICE,
      etnPerUsd: 1 / mid,
      now: () => Date.now(),
      sleep,
      log: (t) => console.log(`  ${t}`),
      cfg: { arrivalTimeoutMs: WAIT_MIN * 60000 },
      kc: {
        feePct,
        tradeBalances: () => kc.getTradeBalances(),
        balances: (type) => kc.getBalances(type),
        book: () => kc.getBook(),
        rules: () => kc.getSymbolRules().then(orderRules),
        ioc: (o) => kc.iocOrder(o),
        orderByClientOid: (oid) => kc.getOrderByClientOid(oid).catch(() => undefined),
        deposits: (cur, since) => kc.getDeposits(cur, since),
        innerTransfer: (t) => kc.innerTransfer({ ...t, amount: t.currency === "ETN" ? t.amount : kc.floorToIncrement(t.amount, 0.000001) }),
        usdcSize: (amount) => kc.floorToIncrement(amount, usdcRules.baseIncrement),
        convertUsdc: (size, oid) => kc.marketSellOn("USDC-USDT", size, oid).then((f) => ({ ...f, done: true })),
        withdraw: (w) => kc.withdraw(w),
        withdrawals: (cur, since) => kc.getWithdrawalsAnyStatus(cur, since),
        withdrawRules: (cur, chain) => kc.getWithdrawRules(cur, chain),
        depositAddress: (cur, chain) => kc.getDepositAddress(cur, chain),
      },
      chain: {
        walletUsdc: async () => Number(ethers.formatUnits(await new ethers.Contract(POOLS.USDC.token, ERC20, provider).balanceOf(wallet.address), 6)),
        pendingNonce: () => provider.getTransactionCount(wallet.address, "pending"),
        latestNonce: () => provider.getTransactionCount(wallet.address, "latest"),
        signBridge: ({ amountUsd, depositAddress, nonce }) => signBridge(wallet, { currency: "USDC", amountUsd, depositAddress, nonce }),
        broadcast: (raw) => provider.broadcastTransaction(raw),
        receipt: (hash) => provider.getTransactionReceipt(hash),
      },
    };
    const r = await runManualBuy(ctx);
    const run = state.manualBuys.runs.find((x) => x.id === (activeRun(state)?.id || state.manualBuys.runs[state.manualBuys.runs.length - 1].id));
    if (r.status === "done") console.log(`\n✅ Done: ${r.message}`);
    else console.log(`\n${r.status === "waiting" ? "⏳" : "⏸️"} ${r.message}\n   So far: ${summary(run)}`);
  } finally {
    await lease.release();
    console.log("Lease released — the bot picks up on its next check (it leaves this run's KuCoin funds alone while it's open).");
  }
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exitCode = 1;
});
