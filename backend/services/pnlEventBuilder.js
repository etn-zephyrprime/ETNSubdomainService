// backend/services/pnlEventBuilder.js
//
// Turns raw ingested rows (ingestedTransfers.js, swapTrades.js, defiActivity.js) into
// fifoLotEngine.js's event shape, and values a set of FIFO lots at a point in time — extracted
// VERBATIM from pnlStatementGenerator.js (no logic changes) so pnlSnapshotService.js (the Core
// tier "live PnL" dashboard feature) can build the exact same events and read the exact same
// lots/valuation the PnL Statement product uses, without a second, divergence-prone
// reimplementation. Both callers must produce identical realized/unrealized figures for the same
// wallet/token/timestamp — this file is what makes that a property of sharing code, not of
// keeping two implementations in sync by hand.
//
// pnlStatementGenerator.js itself now imports these from here instead of defining them locally —
// see that file's own header comment.
import { ethers } from "ethers";
import Decimal from "decimal.js";
import { getHistoricalPriceUsd, getCachedHistoricalPriceUsd, getRecentCachedPriceUsd } from "./pnlPricing.js";
import { createRpcProvider } from "../utils/rpcProvider.js";
import { isIgnoredAsset } from "./ignoredAssets.js";
import { ELECTROSWAP_LOCKER_ADDRESS } from "../utils/electroSwapLocker.js";

// A fixed sentinel string (not an address) standing in for native ETN wherever an "asset" needs a
// single identifying key alongside real token addresses — see formatAssetLabel's exact-match
// check against it in pnlStatementGenerator.js.
export const NATIVE_SENTINEL = "NATIVE";

export function transferToEvent(t) {
  // Lowercased so the same real contract never splits into two different FIFO/aggregation
  // buckets over checksum-vs-lowercase casing inconsistency between data sources (confirmed live:
  // the exact same token showing as two separate rows in the Realized Gains & Losses "By Asset"
  // table, e.g. one bucket's disposals under "0x043faa1b..." and the rest under
  // "0x043fAa1b..."). Guarded so NATIVE_SENTINEL itself (a fixed sentinel string, not an address —
  // see formatAssetLabel's exact-match check against it) is never touched.
  const tokenAddress = t.token_address ? t.token_address.toLowerCase() : NATIVE_SENTINEL;
  const timestamp = new Date(t.timestamp);
  if (t.is_self_transfer) {
    return t.direction === "out"
      ? { kind: "self_out", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal }
      : { kind: "self_in", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal, unitCostUsd: t.price_usd_at_time ?? 0 };
  }
  // LP tokens locked in ElectroSwapLockerV2 are still the owner's — the same lock()/unlock() a farm
  // deposit gets, so cost basis carries through. Booked as a plain "out" they were disposed of at
  // $0 (an LP token has no price feed): a realized loss of their whole cost, and gone from Current
  // Value. Confirmed live on the demo wallets: 808k of 918k CORE/WETN LP tokens, ~$12k.
  if (tokenAddress !== NATIVE_SENTINEL && String(t.counterparty_address || "").toLowerCase() === ELECTROSWAP_LOCKER_ADDRESS) {
    return t.direction === "out"
      ? { kind: "lock", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal }
      : { kind: "unlock", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal, fallbackUnitCostUsd: t.price_usd_at_time ?? 0 };
  }
  return t.direction === "out"
    ? { kind: "out", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal, proceedsUsd: t.usd_value ?? 0 }
    : { kind: "in", tokenAddress, txHash: t.tx_hash, timestamp, quantity: t.amount_decimal, unitCostUsd: t.price_usd_at_time ?? 0 };
}

export const NFT_ASSET_TYPES = new Set(["erc721", "erc1155"]);

/** "collectionAddress:tokenId" — the lot key one specific NFT is tracked under everywhere in this
 * file (FIFO lots, formatAssetLabel, collectTokenMetadata). Distinct from a fungible token's plain
 * address specifically so fifoLotEngine.js — which has no NFT-specific code at all, it just keys
 * lots by whatever string it's given — never pools two different NFTs (or an NFT and a same-
 * collection fungible token, if that were ever possible) into one FIFO queue. */
export function nftAssetKey(t) {
  // Same lowercasing reasoning as transferToEvent — an NFT collection address is never native
  // ETN, so this can lowercase unconditionally.
  return `${t.token_address.toLowerCase()}:${t.token_id}`;
}

/** Detects NFT (ERC-721/1155) mint/purchase and sale/transfer-out events by correlating each NFT
 * leg with any other non-NFT leg in the SAME transaction that moved value the opposite direction —
 * the payment for a mint/purchase, or the proceeds of a sale. This is a heuristic, the same
 * category of caveat as ingestSwaps' own same-tx-leg correlation in pnlIngestion.js: it assumes
 * payment and NFT movement happen atomically in one transaction, which covers the common case (a
 * single mint()/buyNow() call) but won't catch a payment that lands in a separate transaction. No
 * same-tx match: cost basis / proceeds is 0 — correct for a genuine free mint/airdrop/gift, but
 * would understate cost basis (or overstate a sale's gain) for a genuinely unmatched paid
 * transaction, so `unmatchedCount` is surfaced on the returned object for the statement to flag.
 *
 * When multiple NFTs are disposed/acquired in ONE transaction against a single shared payment/
 * proceeds leg (e.g. a Seaport batch settlement paying one combined amount), that leg's value is
 * split evenly across every NFT leg sharing it rather than applied in full to each — see the
 * inNftQtyTotal/outNftQtyTotal comment below.
 *
 * Returns { events: FIFO events (kind 'in'/'out'/'self_in'/'self_out', tokenAddress = the NFT's
 * composite key) for every NFT leg, consumedRowIds: Set of row `id`s already turned into one of
 * those events — the caller excludes these from the generic transferToEvent mapping so an NFT leg
 * is never fed into FIFO twice, unmatchedCount }. */
export function buildNftEvents(transfers) {
  const byTx = new Map();
  for (const t of transfers) {
    if (!byTx.has(t.tx_hash)) byTx.set(t.tx_hash, []);
    byTx.get(t.tx_hash).push(t);
  }

  const events = [];
  const consumedRowIds = new Set();
  let unmatchedCount = 0;

  for (const rows of byTx.values()) {
    const nftLegs = rows.filter((r) => NFT_ASSET_TYPES.has(r.asset_type));
    if (nftLegs.length === 0) continue;

    // Multiple NFTs disposed/acquired in ONE transaction (e.g. a Seaport `fulfillAvailableAdvancedOrders`
    // batch settlement) commonly share a SINGLE payment/proceeds leg — the marketplace contract pays
    // out one combined amount (often as one internal transaction), not one per NFT. Both `rows.find()`
    // calls below always resolve to the same first-matching leg regardless of which NFT leg triggered
    // them, so without dividing here, that leg's FULL value would get credited/charged against EACH NFT
    // independently — confirmed live: an 8-NFT batch sale recorded the same proceeds figure against all
    // 8 NFTs instead of splitting the one shared leg across them (8x overstated proceeds). Since the
    // match is leg-independent, every non-self NFT leg in this tx is presumed to share whichever leg it
    // resolves to, so the shared quantity is just every non-self NFT leg's quantity summed per direction.
    const inNftQtyTotal = nftLegs
      .filter((r) => r.direction === "in" && !r.is_self_transfer)
      .reduce((sum, r) => sum + (Number(r.amount_decimal) || 1), 0);
    const outNftQtyTotal = nftLegs
      .filter((r) => r.direction === "out" && !r.is_self_transfer)
      .reduce((sum, r) => sum + (Number(r.amount_decimal) || 1), 0);

    for (const nftLeg of nftLegs) {
      consumedRowIds.add(nftLeg.id);
      const tokenAddress = nftAssetKey(nftLeg);
      const timestamp = new Date(nftLeg.timestamp);
      const quantity = Number(nftLeg.amount_decimal) || 1; // ERC-1155 batch quantity, or 1 for ERC-721

      if (nftLeg.direction === "in") {
        if (nftLeg.is_self_transfer) {
          // No fungible-market price feed exists for an NFT to "reset to" the way a regular
          // token's self_in does (see transferToEvent) — 0 cost basis on this side, same
          // reasoning fifoLotEngine.js's own removeForSelfTransfer comment already documents for
          // why cross-wallet cost-basis continuity is out of scope here.
          events.push({ kind: "self_in", tokenAddress, txHash: nftLeg.tx_hash, timestamp, quantity, unitCostUsd: 0 });
          continue;
        }
        const paymentLeg = rows.find(
          (r) => r !== nftLeg && r.direction === "out" && !NFT_ASSET_TYPES.has(r.asset_type) && Number(r.amount_raw) > 0
        );
        if (!paymentLeg) unmatchedCount++;
        // Divide by the TOTAL quantity across every NFT leg sharing this same matched leg (not just
        // this leg's own quantity) — see the comment above the totals. Reduces to the prior
        // single-NFT-per-tx behavior when inNftQtyTotal === quantity.
        const unitCostUsd = paymentLeg?.usd_value != null ? Number(paymentLeg.usd_value) / inNftQtyTotal : 0;
        events.push({ kind: "in", tokenAddress, txHash: nftLeg.tx_hash, timestamp, quantity, unitCostUsd });
      } else {
        if (nftLeg.is_self_transfer) {
          events.push({ kind: "self_out", tokenAddress, txHash: nftLeg.tx_hash, timestamp, quantity });
          continue;
        }
        const proceedsLeg = rows.find(
          (r) => r !== nftLeg && r.direction === "in" && !NFT_ASSET_TYPES.has(r.asset_type) && Number(r.amount_raw) > 0
        );
        if (!proceedsLeg) unmatchedCount++;
        // proceedsUsd is the TOTAL for this leg's own quantity (fifoLotEngine.js's dispose() divides
        // it internally by `quantity` to get a per-unit figure) — so this leg's fair share of the
        // shared proceeds leg is (this leg's quantity / total shared quantity) of that leg's value.
        // Reduces to the prior single-NFT-per-tx behavior when outNftQtyTotal === quantity.
        const proceedsUsd = proceedsLeg?.usd_value != null ? (Number(proceedsLeg.usd_value) * quantity) / outNftQtyTotal : 0;
        events.push({ kind: "out", tokenAddress, txHash: nftLeg.tx_hash, timestamp, quantity, proceedsUsd });
      }
    }
  }

  return { events, consumedRowIds, unmatchedCount };
}

/** Lowercases a swap leg's token address — same reasoning as transferToEvent — EXCEPT the native
 * leg, which swap_trades stores as the literal NATIVE_SENTINEL ("NATIVE", see swapTrades.js).
 * Confirmed live: lowercasing that too turned it into "native", a separate FIFO bucket from the
 * "NATIVE" one every plain ETN transfer feeds — so ETN spent in a swap was disposed from an empty
 * bucket (a shortfall) while the real ETN lots were never reduced, leaving millions of phantom ETN
 * in the ledger (a member's PnL showing $7.7k of ETN against $5 actually held). */
function normalizeSwapLegAddress(address) {
  if (!address || address.toUpperCase() === NATIVE_SENTINEL) return address ? NATIVE_SENTINEL : address;
  return address.toLowerCase();
}

export function swapToEvent(s) {
  return {
    kind: "swap",
    txHash: s.tx_hash,
    timestamp: new Date(s.timestamp),
    soldTokenAddress: normalizeSwapLegAddress(s.token_sold_address),
    soldQuantity: s.amount_sold,
    soldProceedsUsd: new Decimal(s.amount_sold).times(s.price_usd_sold_leg ?? 0).toString(),
    boughtTokenAddress: normalizeSwapLegAddress(s.token_bought_address),
    boughtQuantity: s.amount_bought,
    boughtUnitCostUsd: s.price_usd_bought_leg ?? 0,
  };
}

// ---- Ledger assembly: WETN is ETN ----------------------------------------------------------
//
// WETN is ETN wrapped 1:1 and redeemable 1:1 at any time, so the PnL ledger books both as ONE
// asset (NATIVE_SENTINEL). Every phantom-balance bug found so far was the same mistake in a new
// place — ETN booked as WETN or the other way round: router addLiquidityETH/removeLiquidityETH legs,
// V3 mints paid with msg.value, collect+unwrapWETH9, and a YieldFarm deposit/withdraw(_asNative)
// whose events report WETN while the wallet paid and received ETN. Treating them as one asset makes
// that whole class of error impossible rather than fixing each source in turn, and because it's
// applied here, when events are built, it corrects already-ingested history with no re-ingest.
const WETN_ADDRESS = "0x138dafbda0ccb3d8e39c19edb0510fc31b7c1c77";

/** The FIFO lot key for a token address: WETN folds into native ETN, everything else unchanged. */
export function canonicalTokenKey(tokenAddress) {
  return tokenAddress && String(tokenAddress).toLowerCase() === WETN_ADDRESS ? NATIVE_SENTINEL : tokenAddress;
}

function canonicalizeEvent(e) {
  if (e.kind === "swap") {
    return { ...e, soldTokenAddress: canonicalTokenKey(e.soldTokenAddress), boughtTokenAddress: canonicalTokenKey(e.boughtTokenAddress) };
  }
  return e.tokenAddress ? { ...e, tokenAddress: canonicalTokenKey(e.tokenAddress) } : e;
}

/** Nets native ETN flowing both ways inside ONE transaction down to the single net movement. With
 * WETN folded into ETN, wrapping (ETN out to the WETN contract, WETN minted back) or unwrapping is
 * an ETN-out plus an ETN-in of the same amount in one tx — without netting, FIFO would dispose the
 * ETN at market and reacquire it at market, realizing a gain/loss on what is economically nothing
 * and resetting its cost basis. The same netting is equally right for any other same-tx round trip
 * (ETN sent to a contract with part refunded): only the net ever left or arrived. Self-transfers,
 * locks/unlocks, swaps and zero-quantity rows (gas) are left untouched. */
function netNativeWithinTx(events) {
  const groups = new Map(); // txHash -> indices of plain native in/out events with quantity > 0
  events.forEach((e, i) => {
    if ((e.kind !== "in" && e.kind !== "out") || e.tokenAddress !== NATIVE_SENTINEL) return;
    if (!(new Decimal(e.quantity || 0).gt(0))) return;
    const h = String(e.txHash).toLowerCase();
    if (!groups.has(h)) groups.set(h, []);
    groups.get(h).push(i);
  });

  const drop = new Set();
  const replacements = [];
  for (const indices of groups.values()) {
    const ins = indices.filter((i) => events[i].kind === "in");
    const outs = indices.filter((i) => events[i].kind === "out");
    if (ins.length === 0 || outs.length === 0) continue;
    const inQty = ins.reduce((a, i) => a.plus(events[i].quantity), new Decimal(0));
    const outQty = outs.reduce((a, i) => a.plus(events[i].quantity), new Decimal(0));
    indices.forEach((i) => drop.add(i));
    const first = events[indices[0]];
    if (inQty.gt(outQty)) {
      const inCost = ins.reduce((a, i) => a.plus(new Decimal(events[i].quantity).times(events[i].unitCostUsd ?? 0)), new Decimal(0));
      replacements.push({ kind: "in", tokenAddress: NATIVE_SENTINEL, txHash: first.txHash, timestamp: first.timestamp, quantity: inQty.minus(outQty).toString(), unitCostUsd: inCost.div(inQty).toNumber() });
    } else if (outQty.gt(inQty)) {
      const proceeds = outs.reduce((a, i) => a.plus(events[i].proceedsUsd ?? 0), new Decimal(0));
      const net = outQty.minus(inQty);
      replacements.push({ kind: "out", tokenAddress: NATIVE_SENTINEL, txHash: first.txHash, timestamp: first.timestamp, quantity: net.toString(), proceedsUsd: proceeds.times(net).div(outQty).toNumber() });
    }
  }
  return [...events.filter((_, i) => !drop.has(i)), ...replacements];
}

/** The one place a wallet's FIFO event list is assembled from its ingested rows — shared by the live
 * snapshot/history (pnlSnapshotService.js) and the PnL Statement (pnlStatementGenerator.js) so they
 * can never disagree. On top of the per-source builders it:
 *   - drops synthetic V2-liquidity/V3-position rows (log_index <= -2000) on any tx that is also a
 *     farm/stake tx: a YieldFarm drives its OWN V3 position, and that tx is already booked as a
 *     lock/unlock from the farm's events — confirmed live (burny.etn's farm #4 deposit) that keeping
 *     both credited the wallet the farm's fee collect and double-counted the withdrawal. Rows
 *     ingested before pnlIngestion.js started declining these are filtered here, so no re-ingest.
 *   - drops a tx's plain top-level ETN payment (log_index -2, tx.value) when that tx is a farm/stake tx
 *     and the ETN went to that same farm/stake contract: the farm's own deposit event already books it
 *     as a lock. The transaction walk runs concurrently with the DeFi scan, so it can't know a tx is a
 *     farm deposit yet. Confirmed live 2026-11-13: a 102,183 ETN farm #5 deposit was booked as both a
 *     plain disposal AND a lock (204,366 out). Filtered here, so existing rows need no re-ingest.
 *   - drops a farm/stake tx's plain token rows (log_index >= 0) and internal-ETN rows (-1000..-1999):
 *     ingestion's token and internal walks already skip every farm/stake tx (its farm events book those
 *     amounts), but only for txs ALREADY in defi_activity when the walk runs. Confirmed live 2026-11-13:
 *     during a reset, the server started its own DeFi scan of the same wallet alongside the script; the
 *     script's token walk stored a farm #3 withdraw's 106.12 BOLT + DYNO as plain transfers at 21:50, the
 *     farm_withdraw row landed at 22:05, and the ledger booked the payout twice (+452.87 BOLT across
 *     188 farm txs). Applying the same rule here makes it race-proof and fixes stored rows without a
 *     re-ingest. Gas (-1) and the tx value (-2, see the next rule) are not affected.
 *   - folds WETN into ETN, drops ETN<->WETN "swaps" (now same-asset no-ops), and nets same-tx ETN
 *     round trips (see the section comment above, and netNativeWithinTx). */
/** A row written by ingestion's token-transfer walk (log_index >= 0) or internal-transaction walk
 * (-1000..-1999) — the two walks that skip farm/stake txs. */
const isWalkedTransferRow = (t) => {
  const i = Number(t.log_index);
  return i >= 0 || (i <= -1000 && i > -2000);
};

export function assembleLedgerEvents({ transfers, swaps, nftEvents, nftConsumedRowIds, defiEvents, defiActivity }) {
  const defiTxHashes = new Set(defiActivity.map((d) => String(d.tx_hash).toLowerCase()));
  const defiTxContracts = new Set(defiActivity.map((d) => `${String(d.tx_hash).toLowerCase()}:${String(d.contract_address).toLowerCase()}`));
  const isFarmEtnPayment = (t) =>
    Number(t.log_index) === -2 &&
    t.direction === "out" &&
    defiTxContracts.has(`${String(t.tx_hash).toLowerCase()}:${String(t.counterparty_address).toLowerCase()}`);
  const transferEvents = transfers
    .filter((t) => !nftConsumedRowIds.has(t.id))
    .filter((t) => !(Number(t.log_index) <= -2000 && defiTxHashes.has(String(t.tx_hash).toLowerCase())))
    .filter((t) => !isFarmEtnPayment(t))
    .filter((t) => !(defiTxHashes.has(String(t.tx_hash).toLowerCase()) && isWalkedTransferRow(t)))
    .map(transferToEvent);
  const events = [...transferEvents, ...swaps.map(swapToEvent), ...nftEvents, ...defiEvents]
    .map(canonicalizeEvent)
    .filter((e) => !(e.kind === "swap" && e.soldTokenAddress === e.boughtTokenAddress));
  return netNativeWithinTx(events).sort((a, b) => a.timestamp - b.timestamp);
}

// ---- DeFi (yield farm / staking) activity -------------------------------------------------
//
// Raw events detected via topic-signature scanning in pnlIngestion.js's ingestDefiActivity — see
// that function's own header comment for why this is topic-based rather than a hardcoded contract
// address list, and defiActivity.js/005_defi_activity.sql's comments for why token identity is
// deliberately NOT stored on those rows. Resolved live here instead, via the exact view functions
// confirmed against the real deployed contracts (Blockscout-verified ABI, fetched and checked by
// hand against https://blockexplorer.electroneum.com/api/v2/smart-contracts/<address> for one
// YieldFarm instance and one CoreAscensionV2 instance before writing this):
//   - YieldFarm template: getFarmById(farmId) -> {token0, token1, name, ...}, rewardToken(),
//     getThirdPartyRewardConfigByFarmId(farmId) -> {token, ...}
//   - CoreAscensionV2 staking template: core() -> the single token that's both staked AND paid out
//     as rewards (confirmed live: this template has no separate reward-token concept at all — it
//     stakes CORE and pays rewards in CORE).
// Every result is cached indefinitely per (contractAddress[, farmId]) — none of this changes for an
// already-deployed farm/stake, same "resolve once, cache indefinitely" pattern as pnlIngestion.js's
// own tokenMetadataCache.
const DEFI_VIEW_IFACE = new ethers.Interface([
  "function getFarmById(uint256 _farmId) view returns (tuple(uint256 id, uint8 version, string name, address poolAddr, uint256 liquidity, uint256 allocPoint, uint256 lastCalcBlock, uint256 accRewardsPerShare, uint256 accThirdPartyRewardsPerShare, address[] farmers, uint256 farmerCount, address token0, address token1, uint256 tokenId, int24 tickLower, int24 tickUpper, uint24 fee, uint256 accFees0PerShare, uint256 accFees1PerShare, bool active))",
  "function rewardToken() view returns (address)",
  "function getThirdPartyRewardConfigByFarmId(uint256 _farmId) view returns (tuple(address token, address tokenManager, uint256 tokensPerBlock, uint256 endBlock))",
  "function core() view returns (address)",
]);
const ERC20_DECIMALS_IFACE = new ethers.Interface(["function decimals() view returns (uint8)"]);

let defiRpcProvider = null;
function getDefiRpcProvider() {
  if (!defiRpcProvider) defiRpcProvider = createRpcProvider({ batchMaxCount: 1 });
  return defiRpcProvider;
}

// Every getter below returns address(es) straight out of a live ethers.Contract call — ethers
// ABI-decodes addresses in their CHECKSUMMED (mixed-case) form, never pre-lowercased. Lowercased
// here, at the source, before caching or returning: transferToEvent's own tokenAddress is always
// lowercased (see its own comment — this exact class of bug already bit that path once, confirmed
// live as the same real token splitting into two separate FIFO/holdings rows over checksum-vs-
// lowercase casing), and every one of these tokens ALSO shows up via regular transfers/swaps
// elsewhere in a member's history — a farm/staking event whose own tokenAddress came back
// checksummed would silently reopen that exact bug for every farm/staking token.
const farmTokensCache = new Map(); // `${contract}:${farmId}` -> { token0, token1, name }
export async function getFarmTokens(contractAddress, farmId) {
  const key = `${contractAddress.toLowerCase()}:${farmId}`;
  if (farmTokensCache.has(key)) return farmTokensCache.get(key);
  const contract = new ethers.Contract(contractAddress, DEFI_VIEW_IFACE, getDefiRpcProvider());
  const farm = await contract.getFarmById(farmId);
  const result = { token0: farm.token0.toLowerCase(), token1: farm.token1.toLowerCase(), name: farm.name || null };
  farmTokensCache.set(key, result);
  return result;
}

const rewardTokenCache = new Map(); // contractAddress -> address
export async function getFarmRewardToken(contractAddress) {
  const key = contractAddress.toLowerCase();
  if (rewardTokenCache.has(key)) return rewardTokenCache.get(key);
  const contract = new ethers.Contract(contractAddress, DEFI_VIEW_IFACE, getDefiRpcProvider());
  const token = (await contract.rewardToken()).toLowerCase();
  rewardTokenCache.set(key, token);
  return token;
}

const thirdPartyRewardCache = new Map(); // `${contract}:${farmId}` -> address | null
export async function getThirdPartyRewardToken(contractAddress, farmId) {
  const key = `${contractAddress.toLowerCase()}:${farmId}`;
  if (thirdPartyRewardCache.has(key)) return thirdPartyRewardCache.get(key);
  const contract = new ethers.Contract(contractAddress, DEFI_VIEW_IFACE, getDefiRpcProvider());
  const config = await contract.getThirdPartyRewardConfigByFarmId(farmId);
  const token = config.token && config.token !== ethers.ZeroAddress ? config.token.toLowerCase() : null;
  thirdPartyRewardCache.set(key, token);
  return token;
}

const stakingTokenCache = new Map(); // contractAddress -> address (also the reward token — see header comment)
async function getStakingToken(contractAddress) {
  const key = contractAddress.toLowerCase();
  if (stakingTokenCache.has(key)) return stakingTokenCache.get(key);
  const contract = new ethers.Contract(contractAddress, DEFI_VIEW_IFACE, getDefiRpcProvider());
  const token = (await contract.core()).toLowerCase();
  stakingTokenCache.set(key, token);
  return token;
}

// Token decimals aren't part of getTokenMetadata's cache (see pnlIngestion.js — that one only ever
// needed name/symbol), and DeFi event amounts are raw uint256s straight off the chain, same as
// pnlIngestion.js's own token-transfer ingestion (see weiToDecimal there) — so this needs its own
// live decimals() read per token, cached indefinitely (an ERC-20's decimals never changes post-
// deploy). Falls back to 18 (the overwhelmingly common case, and what every token seen live in this
// integration — CLUB, DYNO, CORE — actually uses) only if the call itself fails.
const tokenDecimalsCache = new Map();
async function getTokenDecimals(tokenAddress) {
  const key = tokenAddress.toLowerCase();
  if (tokenDecimalsCache.has(key)) return tokenDecimalsCache.get(key);
  let decimals = 18;
  try {
    const contract = new ethers.Contract(tokenAddress, ERC20_DECIMALS_IFACE, getDefiRpcProvider());
    decimals = Number(await contract.decimals());
  } catch (err) {
    console.warn(`⚠️  Statement generator: could not read decimals() for ${tokenAddress}, assuming 18:`, err.message);
  }
  tokenDecimalsCache.set(key, decimals);
  return decimals;
}

async function formatTokenAmount(tokenAddress, rawAmount) {
  const decimals = await getTokenDecimals(tokenAddress);
  return ethers.formatUnits(rawAmount, decimals);
}

// Same BOLT token address pnlIngestion.js's enrichFarmRowsWithBolt uses to correlate a farm
// deposit/withdrawal's optional BOLT leg — confirmed live from YieldFarm.sol's own verified
// constructor args on Blockscout, not assumed. See that function's own comment for why the amount
// never appears in the farm's own events and has to be enriched in via a same-tx Transfer log at
// ingestion time instead (raw_args.amountBoltAdded/amountBoltReturned below).
const BOLT_TOKEN_ADDRESS = "0x043faa1b5c5fc9a7dc35171f290c29ecde0ccff1";

/** Turns raw defi_activity rows into FIFO events, per the confirmed tax treatment:
 *   - Farm/stake DEPOSIT (including an optional BOLT co-deposit for the rewards multiplier — see
 *     BOLT_TOKEN_ADDRESS above) = a LOT TRANSFER ('lock'), not a disposal — the wallet still
 *     economically owns these tokens, just "location" changes (locked in the farm/stake contract
 *     instead of held directly), same as a self-transfer between the member's own wallets never
 *     being a taxable event. Cost basis carries through unchanged; see fifoLotEngine.js's own
 *     comment on lock()/unlock() for the full reasoning. This DELIBERATELY REVERSES this file's
 *     earlier treatment (a disposal at FMV) — that treatment is what shipped originally, was
 *     confirmed to be the wrong call, and is being corrected here; anyone whose PnL Statement
 *     already included farm/staking activity under the old treatment needs it regenerated.
 *   - Farm/stake WITHDRAWAL of principal (and any returned BOLT) = the reverse ('unlock') — lots
 *     restored to open with their ORIGINAL cost basis, not revalued at withdrawal-day price. The
 *     live price fetched here is used ONLY as unlock()'s fallbackUnitCostUsd, for the rare
 *     shortfall case (ingestion started mid-position, so this ledger never saw the original lock).
 *   - Every reward/fee amount (a farm's own reward token, its third-party reward token, LP fees on
 *     withdrawal, staking rewards) = a FIFO "in" acquisition at ZERO cost basis — UNCHANGED,
 *     confirmed design: rewards are typically non-ETN tokens (DYNO/CORE) and shouldn't register as
 *     income at receipt, only affect Net P&L later if/when actually disposed of (sold, swapped,
 *     sent to a CEX).
 * A row whose contract/farm view-function calls all fail (e.g. a genuinely unknown future contract
 * template reusing one of the five topic signatures by coincidence) is skipped with a warning
 * rather than failing the whole statement — same "never let one enrichment failure take down
 * generation" posture as getBlockByTimestamp/buildPriceCoverageDisclaimer elsewhere in this file.
 * Returns { events, perLabel } — perLabel is the labeled per-farm/per-stake breakdown Map for the
 * PDF section (see buildDefiActivitySummary below), keyed by a human label (the farm's own on-chain
 * name, or the staking template's fixed label) rather than a raw contract address, so nothing in
 * this file ever hardcodes one of the specific addresses the user originally supplied.
 * depositedUsd/withdrawnUsd in that breakdown are still the FMV of what moved at the time — purely
 * informational context for the PDF now that neither one is a realized-PnL event on its own. */
export async function buildDefiFarmEvents(defiActivity, priorityAssets = null) {
  const events = [];
  // Rows whose contract lookups failed (RPC down) — their lock/unlock events are MISSING from
  // `events`, so a caller must not cache a ledger built from this (getLedgerState checks it).
  let unresolvedCount = 0;
  const perLabel = new Map(); // label -> { depositedUsd, withdrawnUsd, rewardsUsd (Decimal), unpriced count }
  const bumpLabel = (label) => {
    if (!perLabel.has(label)) perLabel.set(label, { depositedUsd: new Decimal(0), withdrawnUsd: new Decimal(0), rewardsUsd: new Decimal(0), unpriced: 0 });
    return perLabel.get(label);
  };
  // Same priorityAssets scoping as pnlIngestion.js's priceOrNull — a non-priority token here still
  // gets priced for free if already cached, and never triggers a fresh bulk backfill on the
  // critical path. generateStatement never passes priorityAssets, so a Statement's DeFi pricing is
  // always full and complete, unaffected by this.
  let earliestUnpricedMs = null; // earliest row priced as null — the unlock fallback for it isn't final, so the ledger built here isn't either
  const priceAt = async (tokenAddress, timestamp) => {
    const priceUsd = await (priorityAssets && !priorityAssets.has(tokenAddress.toLowerCase())
      ? getCachedHistoricalPriceUsd(tokenAddress, timestamp)
      : getHistoricalPriceUsd(tokenAddress, timestamp).catch(() => null));
    if (priceUsd == null) {
      const ms = timestamp.getTime();
      if (earliestUnpricedMs == null || ms < earliestUnpricedMs) earliestUnpricedMs = ms;
    }
    return priceUsd;
  };

  for (const row of defiActivity) {
    const timestamp = new Date(row.timestamp);
    const raw = row.raw_args || {};
    const txHash = row.tx_hash;
    try {
      if (row.event_type === "farm_deposit") {
        const { token0, token1, name } = await getFarmTokens(row.contract_address, row.farm_id);
        const agg = bumpLabel(name || `Yield Farm #${row.farm_id}`);
        const legs = [[token0, raw.amount0Added], [token1, raw.amount1Added]];
        if (raw.amountBoltAdded && BigInt(raw.amountBoltAdded) > 0n) legs.push([BOLT_TOKEN_ADDRESS, raw.amountBoltAdded]);
        for (const [tokenAddress, rawAmount] of legs) {
          if (!tokenAddress || tokenAddress === ethers.ZeroAddress || !rawAmount || BigInt(rawAmount) === 0n) continue;
          const quantity = await formatTokenAmount(tokenAddress, rawAmount);
          // FMV here is informational only now (the PDF's own "deposited" figure) — lock() itself
          // needs no price at all, cost basis carries through from whatever lot(s) it consumes.
          const priceUsd = await priceAt(tokenAddress, timestamp);
          if (priceUsd != null) agg.depositedUsd = agg.depositedUsd.plus(new Decimal(quantity).times(priceUsd)); else agg.unpriced++;
          events.push({ kind: "lock", tokenAddress, txHash, timestamp, quantity });
        }
      } else if (row.event_type === "farm_withdraw") {
        const { token0, token1, name } = await getFarmTokens(row.contract_address, row.farm_id);
        const agg = bumpLabel(name || `Yield Farm #${row.farm_id}`);
        const legs = [[token0, raw.amount0Withdrawn], [token1, raw.amount1Withdrawn]];
        if (raw.amountBoltReturned && BigInt(raw.amountBoltReturned) > 0n) legs.push([BOLT_TOKEN_ADDRESS, raw.amountBoltReturned]);
        for (const [tokenAddress, rawAmount] of legs) {
          if (!tokenAddress || tokenAddress === ethers.ZeroAddress || !rawAmount || BigInt(rawAmount) === 0n) continue;
          const quantity = await formatTokenAmount(tokenAddress, rawAmount);
          const priceUsd = await priceAt(tokenAddress, timestamp);
          if (priceUsd != null) agg.withdrawnUsd = agg.withdrawnUsd.plus(new Decimal(quantity).times(priceUsd)); else agg.unpriced++;
          // fallbackUnitCostUsd only ever applies to an unlock SHORTFALL (see fifoLotEngine.js's
          // own comment) — the common case restores each lot's real original cost basis untouched,
          // this live price is never used for it.
          events.push({ kind: "unlock", tokenAddress, txHash, timestamp, quantity, fallbackUnitCostUsd: priceUsd ?? 0 });
        }
        // Farm's own reward token, LP fees (fees0/fees1 — the same tokens as token0/token1, but
        // acquired at zero cost basis, so tracked as separate "in" events rather than folded into
        // the principal reacquisition above), and the third-party reward token — all zero-cost-
        // basis acquisitions (see this function's header comment).
        const rewardLegs = [];
        if (raw.amountRewards && BigInt(raw.amountRewards) > 0n) {
          const rewardToken = await getFarmRewardToken(row.contract_address).catch(() => null);
          if (rewardToken) rewardLegs.push([rewardToken, raw.amountRewards]);
        }
        if (raw.fees0Collected && BigInt(raw.fees0Collected) > 0n && token0) rewardLegs.push([token0, raw.fees0Collected]);
        if (raw.fees1Collected && BigInt(raw.fees1Collected) > 0n && token1) rewardLegs.push([token1, raw.fees1Collected]);
        if (raw.thirdPartyRewardsCollected && BigInt(raw.thirdPartyRewardsCollected) > 0n) {
          const tpToken = await getThirdPartyRewardToken(row.contract_address, row.farm_id).catch(() => null);
          if (tpToken) rewardLegs.push([tpToken, raw.thirdPartyRewardsCollected]);
        }
        for (const [tokenAddress, rawAmount] of rewardLegs) {
          const quantity = await formatTokenAmount(tokenAddress, rawAmount);
          events.push({ kind: "in", tokenAddress, txHash, timestamp, quantity, unitCostUsd: 0 });
          // The labeled breakdown still shows rewards at their real FMV (informational) even
          // though the FIFO math above records them at $0 cost basis — otherwise the PDF's
          // "Rewards Earned" figure would misleadingly read as $0 for a farm that's actually paying out.
          const priceUsd = await priceAt(tokenAddress, timestamp);
          if (priceUsd != null) agg.rewardsUsd = agg.rewardsUsd.plus(new Decimal(quantity).times(priceUsd)); else agg.unpriced++;
        }
      } else if (row.event_type === "core_staked") {
        const tokenAddress = await getStakingToken(row.contract_address);
        const agg = bumpLabel("Core Ascension Staking");
        if (raw.amount && BigInt(raw.amount) > 0n) {
          const quantity = await formatTokenAmount(tokenAddress, raw.amount);
          const priceUsd = await priceAt(tokenAddress, timestamp);
          if (priceUsd != null) agg.depositedUsd = agg.depositedUsd.plus(new Decimal(quantity).times(priceUsd)); else agg.unpriced++;
          events.push({ kind: "lock", tokenAddress, txHash, timestamp, quantity });
        }
      } else if (row.event_type === "core_withdrawn") {
        const tokenAddress = await getStakingToken(row.contract_address);
        const agg = bumpLabel("Core Ascension Staking");
        // CoreWithdrawn distinguishes requestedAmount from returnedAmount — an early-withdrawal
        // penalty (penaltyToPool/penaltyBurned) can slash part of the position, and that forfeited
        // slice is GONE, not still-locked: unlocking only returnedAmount (what the older, disposal-
        // based treatment effectively did — see this function's own header comment) would leave it
        // orphaned in the locked queue forever instead of recording the real, permanent loss it is.
        // So the FULL requestedAmount is unlocked first (restoring every bit of its original cost
        // basis to open lots), then the forfeited slice, if any, is disposed of at $0 proceeds —
        // same "genuinely gone, not fake-realized-later" honesty as any other zero-proceeds loss.
        const requested = BigInt(raw.requestedAmount || raw.returnedAmount || 0);
        const returned = BigInt(raw.returnedAmount || 0);
        const forfeited = requested > returned ? requested - returned : 0n;
        const priceUsd = requested > 0n ? await priceAt(tokenAddress, timestamp) : null;
        // withdrawnUsd (the PDF's own "how much came back to you" figure) reflects only what was
        // actually RETURNED — the forfeited slice never came back, so it must not inflate this.
        if (returned > 0n) {
          if (priceUsd != null) agg.withdrawnUsd = agg.withdrawnUsd.plus(new Decimal(await formatTokenAmount(tokenAddress, returned)).times(priceUsd));
          else agg.unpriced++;
        }
        if (requested > 0n) {
          const quantity = await formatTokenAmount(tokenAddress, requested);
          events.push({ kind: "unlock", tokenAddress, txHash, timestamp, quantity, fallbackUnitCostUsd: priceUsd ?? 0 });
        }
        if (forfeited > 0n) {
          const quantity = await formatTokenAmount(tokenAddress, forfeited);
          events.push({ kind: "out", tokenAddress, txHash, timestamp, quantity, proceedsUsd: 0 });
        }
      } else if (row.event_type === "reward_paid") {
        const tokenAddress = await getStakingToken(row.contract_address);
        const agg = bumpLabel("Core Ascension Staking");
        // Confirmed live via a real RewardPaid event where paidAmount === slashedAmount (the
        // entire reward clawed back by an early-withdrawal penalty): the actual net amount
        // received is paidAmount - slashedAmount, never paidAmount alone.
        const paid = BigInt(raw.paidAmount || 0);
        const slashed = BigInt(raw.slashedAmount || 0);
        const net = paid > slashed ? paid - slashed : 0n;
        if (net > 0n) {
          const quantity = await formatTokenAmount(tokenAddress, net);
          events.push({ kind: "in", tokenAddress, txHash, timestamp, quantity, unitCostUsd: 0 });
          const priceUsd = await priceAt(tokenAddress, timestamp);
          if (priceUsd != null) agg.rewardsUsd = agg.rewardsUsd.plus(new Decimal(quantity).times(priceUsd)); else agg.unpriced++;
        }
      }
    } catch (err) {
      unresolvedCount++;
      // ethers RPC errors often have an empty .message — fall back to what does say something.
      console.warn(
        `⚠️  Statement generator: could not resolve DeFi event ${row.event_type} for tx ${txHash} (contract ${row.contract_address}):`,
        err?.shortMessage || err?.message || err?.code || String(err)
      );
    }
  }

  return { events, perLabel, unresolvedCount, earliestUnpricedMs };
}

/** Every token address that's ever been part of a wallet's farm/staking activity — the "Staking /
 * Yield Farms" category filter for categoryPnlService.js's history chart. Derives its own
 * candidate contracts DIRECTLY from `defiActivity` rows (the same array buildDefiFarmEvents
 * already takes) rather than re-querying defi_activity, since a caller building category history
 * already has these rows loaded for event-building anyway.
 *
 * Reuses the exact same getFarmTokens/getStakingToken/getFarmRewardToken/getThirdPartyRewardToken
 * getters (and their module-level caches) buildDefiFarmEvents itself calls — a farm/stake contract
 * already resolved for one wallet's events is free for every other wallet's category classification
 * from then on. A contract whose view-function reads fail is skipped with a warning, same "one bad
 * read shouldn't blank the rest" posture as buildDefiFarmEvents' own catch block — this just means
 * that one farm/stake's tokens are momentarily missing from the category filter, not that the whole
 * history computation fails. */
export async function resolveFarmStakingTokenKeys(defiActivity) {
  const tokenKeys = new Set();
  const farmPositions = new Map(); // `${contract}:${farmId}` -> {contractAddress, farmId}
  const stakingContracts = new Set();
  for (const row of defiActivity) {
    if (row.event_type === "farm_deposit" && row.farm_id != null) {
      farmPositions.set(`${row.contract_address}:${row.farm_id}`, { contractAddress: row.contract_address, farmId: row.farm_id });
    } else if (row.event_type === "core_staked") {
      stakingContracts.add(row.contract_address);
    }
  }

  await Promise.all(
    [...farmPositions.values()].map(async ({ contractAddress, farmId }) => {
      try {
        const { token0, token1 } = await getFarmTokens(contractAddress, farmId);
        if (token0) tokenKeys.add(token0);
        if (token1) tokenKeys.add(token1);
        tokenKeys.add(BOLT_TOKEN_ADDRESS); // a farm deposit can optionally include BOLT — see this file's own BOLT_TOKEN_ADDRESS comment
        const rewardToken = await getFarmRewardToken(contractAddress).catch(() => null);
        if (rewardToken) tokenKeys.add(rewardToken);
        const tpToken = await getThirdPartyRewardToken(contractAddress, farmId).catch(() => null);
        if (tpToken) tokenKeys.add(tpToken);
      } catch (err) {
        console.warn(`⚠️  Category PnL: could not resolve farm tokens for ${contractAddress}#${farmId}:`, err.message);
      }
    })
  );
  await Promise.all(
    [...stakingContracts].map(async (contractAddress) => {
      try {
        tokenKeys.add(await getStakingToken(contractAddress));
      } catch (err) {
        console.warn(`⚠️  Category PnL: could not resolve staking token for ${contractAddress}:`, err.message);
      }
    })
  );
  return tokenKeys;
}

// Shared by pnlStatementGenerator.js, pnlSnapshotService.js (Core Tier's live snapshot AND its
// history backfill — including the Core Tier demo's own backfill), and, via that, the demo's own
// generateDemoSnapshot.js — NOT Statement-specific despite the log line below's original wording
// (fixed; used to say "Statement generator", which was only ever accurate for its first caller and
// caused real confusion once the others started sharing it).
export async function computeGasFeesUsd(transfersInPeriod) {
  const gasRows = transfersInPeriod.filter((t) => t.gas_fee_wei != null);
  const priceForDay = makeDailyEtnPriceLookup();
  let totalGasWei = 0n;
  let totalGasUsd = new Decimal(0);
  let earliestUnpricedGasMs = null; // a gas row that couldn't be priced is left out of the total — a ledger built on that total isn't final
  for (const row of gasRows) {
    totalGasWei += BigInt(row.gas_fee_wei);
    const usd = await gasRowUsd(row, priceForDay);
    if (usd) totalGasUsd = totalGasUsd.plus(usd);
    else {
      const ms = new Date(row.timestamp).getTime();
      if (earliestUnpricedGasMs == null || ms < earliestUnpricedGasMs) earliestUnpricedGasMs = ms;
    }
  }
  return { totalGasEtn: ethers.formatEther(totalGasWei), totalGasWei, totalGasUsd, earliestUnpricedGasMs };
}

/** getHistoricalPriceUsd(ETN) memoized per UTC day for one caller's run. ETN's historical price is
 * per day anyway (pnlPricing.js buckets every lookup to the day), but each call still costs a
 * backfill-state and a price_points query — for a wallet with thousands of gas rows that was
 * thousands of identical queries per computation. A failed day is remembered as null. */
function makeDailyEtnPriceLookup() {
  const byDay = new Map(); // "YYYY-MM-DD" -> Promise<number | null>
  return (timestamp) => {
    const day = new Date(timestamp).toISOString().slice(0, 10);
    if (!byDay.has(day)) {
      byDay.set(
        day,
        getHistoricalPriceUsd(NATIVE_SENTINEL, new Date(timestamp)).catch((err) => {
          console.warn(`⚠️  computeGasFeesUsd: could not price gas on ${day}:`, err.message);
          return null;
        })
      );
    }
    return byDay.get(day);
  };
}

async function gasRowUsd(row, priceForDay) {
  const priceUsd = await priceForDay(row.timestamp);
  return priceUsd == null ? null : new Decimal(ethers.formatEther(row.gas_fee_wei)).times(priceUsd);
}

/** Cumulative gas USD paid up to (exclusive) each checkpoint, in the order `checkpointsMs` is given
 * — the same figure computeGasFeesUsd(transfers before checkpoint).totalGasUsd gives, but pricing
 * every gas row once in total instead of once per checkpoint. backfillPnlHistory used to call
 * computeGasFeesUsd on the whole history-so-far for each of up to 365 days: O(days × gas rows)
 * price lookups, the bulk of a backfill's run time for an active wallet. */
export async function computeCumulativeGasUsdAtCheckpoints(transfers, checkpointsMs) {
  const gasRows = transfers.filter((t) => t.gas_fee_wei != null).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const priceForDay = makeDailyEtnPriceLookup();
  const order = checkpointsMs.map((ms, i) => [ms, i]).sort((a, b) => a[0] - b[0]);
  const result = new Array(checkpointsMs.length);
  let running = new Decimal(0);
  let next = 0;
  for (const [ms, i] of order) {
    while (next < gasRows.length && new Date(gasRows[next].timestamp).getTime() < ms) {
      const usd = await gasRowUsd(gasRows[next], priceForDay);
      if (usd) running = running.plus(usd);
      next++;
    }
    result[i] = running;
  }
  return result;
}

/** Values a set of lots (opening or closing inventory) at a given point in time — quantity, cost
 * basis, and market value per token, plus (for closing inventory specifically) the unrealized P&L
 * that comparing market value against cost basis gives. Shared by both Opening and Closing
 * Inventory: opening only ever uses quantity/marketValueUsd (there's no "opening unrealized P&L"
 * concept), closing uses everything including totalUnrealizedUsd for the Summary section.
 * totalUnrealizedUsd only ever includes a token if ITS OWN price resolved — a token with an
 * unresolved price contributes to neither side of that delta, rather than only being subtracted as
 * cost basis with no offsetting market value (which would wrongly read as a full loss on that
 * token instead of "unknown").
 *
 * Called from pnlStatementGenerator.js, pnlSnapshotService.js (live snapshot, history backfill),
 * and categoryPnlService.js (category history backfill) — same "shared, not Statement-only" note
 * as computeGasFeesUsd above; its own log line below no longer says "Statement generator" either. */
//
// `livePricesUsd` (optional `{ [lowercased token address | "NATIVE"]: usdPrice }`) — spot prices to use
// INSTEAD of getHistoricalPriceUsd for any token it covers; anything it doesn't cover (or covers
// with a non-positive price) still falls back to the historical lookup exactly as before. Only the
// live "right now" snapshot passes it: getHistoricalPriceUsd resolves to a per-UTC-day price that is
// frozen for the rest of that day once first looked up, which is fine for a period-end Statement or
// a past day's history point but made "Current Value" trail the live market (and disagree with the
// Portfolio panel's live-priced total) whenever prices moved intraday.
export async function valueInventoryAtTimestamp(lots, timestamp, livePricesUsd = null) {
  const byToken = new Map();
  for (const lot of lots) {
    if (!byToken.has(lot.tokenAddress)) byToken.set(lot.tokenAddress, []);
    byToken.get(lot.tokenAddress).push(lot);
  }

  let totalMarketValueUsd = new Decimal(0);
  let totalUnrealizedUsd = new Decimal(0);
  const perToken = [];
  for (const [tokenAddress, tokenLots] of byToken) {
    const quantity = tokenLots.reduce((sum, l) => sum.plus(l.quantityRemaining), new Decimal(0));
    const costBasis = tokenLots.reduce((sum, l) => sum.plus(l.quantityRemaining.times(l.unitCostUsd)), new Decimal(0));
    let marketValue = null;
    const live = livePricesUsd ? livePricesUsd[tokenAddress] ?? livePricesUsd[tokenAddress.toLowerCase()] : null;
    const hasLivePrice = Number.isFinite(live) && live > 0;
    // Junk (see ignoredAssets.js) contributes nothing, and is left out of perToken entirely. An NFT
    // lot with no live price has no market price feed at all (getHistoricalPriceUsd would only throw)
    // — skipped quietly instead of a warning per NFT per valued day.
    if (await isIgnoredAsset(tokenAddress, { hasLivePrice })) continue;
    if (!hasLivePrice && String(tokenAddress).includes(":")) {
      perToken.push({ tokenAddress, quantity: quantity.toString(), costBasisUsd: costBasis.toString(), marketValueUsd: null });
      continue;
    }
    let priceUsd = null;
    try {
      priceUsd = hasLivePrice ? live : await getHistoricalPriceUsd(tokenAddress, timestamp);
    } catch (err) {
      // That day's price couldn't be fetched — carry the latest cached price from the week before
      // forward (see getRecentCachedPriceUsd) rather than valuing the holding at nothing.
      priceUsd = await getRecentCachedPriceUsd(tokenAddress, timestamp).catch(() => null);
      if (priceUsd == null) console.warn(`⚠️  valueInventoryAtTimestamp: could not price ${tokenAddress} at ${timestamp.toISOString()}:`, err.message);
    }
    if (priceUsd != null) {
      marketValue = quantity.times(priceUsd);
      totalMarketValueUsd = totalMarketValueUsd.plus(marketValue);
      totalUnrealizedUsd = totalUnrealizedUsd.plus(marketValue.minus(costBasis));
    }
    perToken.push({ tokenAddress, quantity: quantity.toString(), costBasisUsd: costBasis.toString(), marketValueUsd: marketValue?.toString() ?? null });
  }
  return { totalMarketValueUsd, totalUnrealizedUsd, perToken };
}

/** Combines every NFT tokenId's own row in a `perToken`-shaped array (see
 * valueInventoryAtTimestamp) into ONE row per collection — a wallet's live holdings list is a
 * per-asset money view, not an item-by-item inventory, so surfacing this app's own per-lot
 * `nftAssetKey` detail ("collectionAddress:tokenId") there is internal bookkeeping leaking into a
 * summary that has nowhere sane to show it (no NFT price feed exists to give any one tokenId its
 * own $ figure anyway — see marketValueUsd's own comment above). Detects an NFT row purely by key
 * shape (`isNftAssetKey`-style — contains ":"), same convention as pnlStatementGenerator.js's own
 * isNftAssetKey/formatAssetLabel for the PDF Statement, just not sharing that function directly
 * since this returns a different shape (more rows to merge, not one formatted label).
 *
 * `excludeCollectionAddresses` (lowercased) lets a caller opt specific "address:id"-shaped keys out
 * of this grouping entirely — needed because this app also tracks V3 concentrated-liquidity
 * positions under the EXACT same key shape (see pnlIngestion.js's own V3 header comment), and a
 * position isn't a collectible a member wants combined away; passing the V3 position manager's own
 * address here leaves those rows passed through untouched, one per position, same as any regular
 * fungible-token row.
 *
 * The combined row's quantity is the sum of every tokenId's own quantity (not a count of distinct
 * tokenIds — an ERC-1155 lot can hold more than one copy of the same tokenId), its costBasisUsd is
 * the sum across every tokenId, and its marketValueUsd follows the same "omit rather than
 * fabricate" rule as everywhere else in this file: null unless every single tokenId's own price
 * resolved (in practice this always stays null today, since no NFT price feed exists — this
 * doesn't hardcode that assumption, so it degrades correctly if one ever does). */
export function groupNftHoldingsByCollection(perToken, excludeCollectionAddresses = new Set()) {
  const grouped = new Map(); // collection address (lowercase) -> { tokenAddress, quantity, costBasisUsd, marketValueUsd }
  const rows = [];
  for (const row of perToken) {
    const key = row.tokenAddress;
    const colonIndex = typeof key === "string" ? key.indexOf(":") : -1;
    if (colonIndex === -1 || excludeCollectionAddresses.has(key.slice(0, colonIndex))) {
      rows.push(row);
      continue;
    }
    const collectionAddress = key.slice(0, colonIndex);
    const quantity = new Decimal(row.quantity);
    const costBasisUsd = new Decimal(row.costBasisUsd);
    const marketValueUsd = row.marketValueUsd != null ? new Decimal(row.marketValueUsd) : null;
    const existing = grouped.get(collectionAddress);
    if (!existing) {
      grouped.set(collectionAddress, { tokenAddress: collectionAddress, quantity, costBasisUsd, marketValueUsd });
    } else {
      existing.quantity = existing.quantity.plus(quantity);
      existing.costBasisUsd = existing.costBasisUsd.plus(costBasisUsd);
      existing.marketValueUsd = existing.marketValueUsd != null && marketValueUsd != null ? existing.marketValueUsd.plus(marketValueUsd) : null;
    }
  }
  for (const g of grouped.values()) {
    rows.push({ tokenAddress: g.tokenAddress, quantity: g.quantity.toString(), costBasisUsd: g.costBasisUsd.toString(), marketValueUsd: g.marketValueUsd?.toString() ?? null });
  }
  return rows;
}

/** Same collection-grouping as groupNftHoldingsByCollection, for the `[{ tokenAddress,
 * realizedPnlUsd }]` shape realizedByToken uses instead — a separate function rather than one
 * trying to handle both row shapes, since summing "realizedPnlUsd" and summing "costBasisUsd" +
 * combining "marketValueUsd" are different enough operations that sharing one function would need
 * more branching than just having two. Both must group NFT tokenIds the same way and stay in sync —
 * a dashboard token filter built from one and applied to the other (see pnlSnapshotService.js's own
 * computeLivePnlSnapshot) needs matching keys on both sides, or a selected collection's realized P&L
 * silently reads as zero instead of what it actually is.
 *
 * `field` (default "realizedPnlUsd", matching every pre-existing caller) lets the SAME grouping
 * logic also serve the ETN-denominated figure (convertRealizedEventsToEtn below) via field
 * "realizedPnlEtn" — added for "is my trading increasing the ETN I hold, not just the USD value"
 * (a real member request), without duplicating this function for one field-name difference. */
export function groupNftRealizedByCollection(realizedByToken, excludeCollectionAddresses = new Set(), field = "realizedPnlUsd") {
  const grouped = new Map(); // collection address (lowercase) -> Decimal
  const rows = [];
  for (const row of realizedByToken) {
    const key = row.tokenAddress;
    const colonIndex = typeof key === "string" ? key.indexOf(":") : -1;
    if (colonIndex === -1 || excludeCollectionAddresses.has(key.slice(0, colonIndex))) {
      rows.push(row);
      continue;
    }
    const collectionAddress = key.slice(0, colonIndex);
    const running = grouped.get(collectionAddress) || new Decimal(0);
    grouped.set(collectionAddress, running.plus(new Decimal(row[field])));
  }
  for (const [tokenAddress, value] of grouped) {
    rows.push({ tokenAddress, [field]: value.toString() });
  }
  return rows;
}

/** Converts each realized event's USD cost basis/proceeds into their ETN-equivalent AT THE
 * RESPECTIVE MOMENT each leg actually happened — cost basis divided by ETN's own historical price
 * at ACQUISITION time, proceeds divided by ETN's price at DISPOSAL time — not today's rate applied
 * retroactively. Same convention avgCostBasisService.js already established for average cost
 * basis, extended to realized P&L: "did this trade actually grow how much ETN purchasing power I
 * have, not just its USD value" (a real member request — USD P&L alone doesn't answer that, since
 * ETN's own price moving between acquisition and disposal changes the USD figure independently of
 * whether the trade itself was ETN-accretive).
 *
 * Returns a NEW array, same length/order as `realizedEvents` (events whose price lookup failed are
 * simply omitted, never a fabricated/partial number — same "omit rather than fake" convention as
 * the rest of this app's pricing code), each entry `{ tokenAddress, realizedPnlEtn: Decimal }` —
 * callers reduce/group this exactly like they already do for each event's own realizedPnlUsd. An
 * event whose cost basis or proceeds is already exactly 0 (a shortfall lot with no real
 * originating lot, or a genuine $0 disposal) skips the price lookup for that side entirely — 0 USD
 * is 0 ETN regardless of ETN's own price that day, and this also means the shortfall case's null
 * acquisitionTimestamp is never actually dereferenced. */
export async function convertRealizedEventsToEtn(realizedEvents) {
  const out = [];
  for (const e of realizedEvents) {
    try {
      const costBasisUsd = new Decimal(e.costBasisUsd);
      const proceedsUsd = new Decimal(e.proceedsUsd);
      const costBasisEtn = costBasisUsd.isZero()
        ? new Decimal(0)
        : costBasisUsd.dividedBy(await getHistoricalPriceUsd(NATIVE_SENTINEL, e.acquisitionTimestamp));
      const proceedsEtn = proceedsUsd.isZero()
        ? new Decimal(0)
        : proceedsUsd.dividedBy(await getHistoricalPriceUsd(NATIVE_SENTINEL, e.timestamp));
      out.push({ tokenAddress: e.tokenAddress, realizedPnlEtn: proceedsEtn.minus(costBasisEtn) });
    } catch (err) {
      console.warn(
        `⚠️  Realized P&L (ETN): couldn't price a leg for ${e.tokenAddress} disposed ${e.timestamp?.toISOString?.() || e.timestamp}:`,
        err.message
      );
    }
  }
  return out;
}
