import { getMigrationWalletCache, setMigrationWalletCache } from "../state/migrationWalletState.js";

// Dedicated watch on a fixed set of wallets, led by 0xC25CfD4901aA9b43ab81A57b423fd5D17ace9545, flagged live
// after a ~2.19 BILLION ETN balance appeared on it in a single event (confirmed via Blockscout: its
// own coin-balance-history has exactly one entry, `transaction_hash: null`, block 16034825,
// 2026-09-24T20:34:07Z — a balance-level credit outside normal transaction accounting, consistent
// with a chain-level migration credit rather than an ordinary transfer; this wallet had ZERO regular
// transactions before or since). Powers the ETN Bridge tab's own dedicated section for it — same
// event-walk + forward-fill technique as teamWalletsBalanceHistory.js/cexBalanceHistory.js (its
// closest siblings), scoped to MIGRATION_WALLET_ADDRESSES: their balances are summed into one
// combined series and their recent transactions merged into one feed.
//
// Deliberately its own file rather than folded into cexBalanceHistory.js/teamWalletsBalanceHistory.js
// — these are addresses of interest, not members of either of those maintained
// lists (not known exchanges; only the first is known to have received the migration credit), and giving them their own tracker means
// it can poll far more often than either (see POLL_INTERVAL_MS below) without changing either of
// those files' own daily cadence.
const EXPLORER_BASE_URL = process.env.EXPLORER_BASE_URL || "https://blockexplorer.electroneum.com";
export const MIGRATION_WALLET_ADDRESSES = [
  "0xC25CfD4901aA9b43ab81A57b423fd5D17ace9545", // flagged after the ~2.19B ETN credit
  "0xabb956edE41EfacBC86f5709962e6fC3F6D63d2f", // suspected team wallet, not yet verified
  "0x0e8519D89947f2a6113Ae3bbaB88A7679BA42932", // suspected team wallet, not yet verified
  "0xaeB81b6F7DDd5C6071c44B29D406FA087FcdEa42", // suspected team wallet, not yet verified
];
// Far more frequent than the CEX/team-wallet balance-history caches (daily) — the entire point of
// this tracker is noticing quickly if this specific, unusually large balance ever starts moving,
// not just eventually reflecting it in a once-a-day chart.
const POLL_INTERVAL_MS = process.env.MIGRATION_WALLET_INTERVAL_MS
  ? parseInt(process.env.MIGRATION_WALLET_INTERVAL_MS, 10)
  : 15 * 60 * 1000; // 15 minutes
// How far before this wallet's own first-ever balance-changing event the chart starts — NOT a
// fixed lookback window like cexBalanceHistory.js/teamWalletsBalanceHistory.js use (365 days):
// this wallet's whole history is one credit event, so a year-long mostly-flat-at-zero chart with a
// single jump near the very end wastes the entire chart on nothing happening. The walk below finds
// this wallet's own real first event (paginating to genesis, not a cutoff date) and the chart
// starts CONFIRMED_LEAD_DAYS before it instead — a short, honest "here's the moment right before
// anything happened" lead-in, not an arbitrary year.
const CONFIRMED_LEAD_DAYS = 7;
// Safety net against a runaway address (an API change breaking pagination termination, or this
// wallet someday acquiring a genuinely long real history) — walking all the way to genesis is fine
// for a wallet this quiet; this just bounds the worst case, not an expected limit.
const MAX_PAGES = 100;
const MAX_TRANSACTIONS_SHOWN = 100; // combined across every watched wallet, newest first

function dateKey(isoTimestamp) {
  return isoTimestamp.slice(0, 10);
}

function addDays(dateStr, delta) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

async function fetchJson(path) {
  const res = await fetch(`${EXPLORER_BASE_URL}/api/v2${path}`);
  if (!res.ok) throw new Error(`Blockscout ${path} returned ${res.status}`);
  return res.json();
}

// Walks this wallet's ENTIRE coin-balance-history back to genesis (bounded by MAX_PAGES, not a
// cutoff date — see CONFIRMED_LEAD_DAYS's own comment on why this wallet specifically wants its
// real first event, not a fixed window) — real per-event balances from Blockscout's own ledger, not
// day-bucketed/estimated. Also returns the single event with the LARGEST positive delta seen across
// the whole walk — for a wallet whose balance was set once and hasn't moved since, that's
// unambiguously "the" migration event; for one with ordinary activity it's just informational
// (biggest single credit), never asserted as anything more specific than what the raw event itself
// shows. `earliestDate` is this wallet's own real first balance-changing event's date — null if it
// has never had one (a freshly-created address with zero history).
async function fetchBalanceEventsAndBiggestCredit(address) {
  const perDate = new Map();
  let biggestCredit = null; // { date, blockNumber, timestamp, deltaWei }
  let earliestDate = null;
  let params = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const query = params ? `?${new URLSearchParams(params).toString()}` : "";
    const res = await fetchJson(`/addresses/${address}/coin-balance-history${query}`);
    const items = res.items || [];
    if (items.length === 0) break;

    for (const item of items) {
      const date = dateKey(item.block_timestamp);
      if (!perDate.has(date)) perDate.set(date, item.value);
      if (earliestDate === null || date < earliestDate) earliestDate = date;

      try {
        const delta = BigInt(item.delta ?? "0");
        if (delta > 0n && (biggestCredit === null || delta > BigInt(biggestCredit.deltaWei))) {
          biggestCredit = { address, date, blockNumber: item.block_number, timestamp: item.block_timestamp, deltaWei: delta.toString() };
        }
      } catch {
        // malformed delta — skip, doesn't affect the balance series itself
      }
    }

    if (!res.next_page_params) break; // reached genesis — items arrive newest-first, so this is the true end
    params = res.next_page_params;
  }

  return { perDate, biggestCredit, earliestDate };
}

// Identical forward-fill to cexBalanceHistory.js's own — see that file's own comment for why the
// pre-window opening balance matters.
function forwardFill(perDate, startDate, endDate) {
  const filled = new Map();

  let current = 0n;
  let openingDate = null;
  for (const date of perDate.keys()) {
    if (date <= startDate && (openingDate === null || date > openingDate)) openingDate = date;
  }
  if (openingDate !== null) current = BigInt(perDate.get(openingDate));

  for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
    if (perDate.has(d)) current = BigInt(perDate.get(d));
    filled.set(d, current);
  }

  return filled;
}

let isRunning = false;

/** Merges every wallet's transaction list into one feed, newest first. A transfer between two watched
 * wallets appears in both lists, so dedupe by hash. Pure. Exported for tests. */
export function combineTransactions(lists, limit = MAX_TRANSACTIONS_SHOWN) {
  const byHash = new Map();
  for (const tx of lists.flat()) if (!byHash.has(tx.hash)) byHash.set(tx.hash, tx);
  return [...byHash.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, limit);
}

/** Adds several per-wallet `{date, balance}` series (same date range) into one combined series. Pure.
 * Exported for tests. */
export function sumSeries(seriesList) {
  const totals = new Map();
  for (const series of seriesList) for (const p of series) totals.set(p.date, (totals.get(p.date) ?? 0n) + BigInt(p.balance));
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([date, balance]) => ({ date, balance: balance.toString() }));
}

function largestCredit(credits) {
  return credits.reduce((best, c) => (c && (best === null || BigInt(c.deltaWei) > BigInt(best.deltaWei)) ? c : best), null);
}

async function refreshAndPublish() {
  if (isRunning) return;
  isRunning = true;
  try {
    const today = new Date().toISOString().slice(0, 10);

    // One wallet at a time: each walks its whole balance history, and Blockscout rate-limits bursts.
    const wallets = [];
    for (const address of MIGRATION_WALLET_ADDRESSES) {
      const [history, txRes] = await Promise.all([
        fetchBalanceEventsAndBiggestCredit(address),
        fetchJson(`/addresses/${address}/transactions`),
      ]);
      wallets.push({ ...history, txItems: txRes.items || [] });
    }

    // Start CONFIRMED_LEAD_DAYS before the earliest real first event across the watched wallets, not a
    // fixed lookback — see that constant's own comment. Falls back to a window ending today if none of
    // them has any balance history yet.
    const earliestDates = wallets.map((w) => w.earliestDate).filter(Boolean);
    const earliest = earliestDates.length ? earliestDates.reduce((a, b) => (b < a ? b : a)) : null;
    const startDate = addDays(earliest ?? today, -CONFIRMED_LEAD_DAYS);

    const perWalletSeries = wallets.map(({ perDate }) => {
      const filled = forwardFill(perDate, startDate, today);
      const out = [];
      for (let d = startDate; d <= today; d = addDays(d, 1)) out.push({ date: d, balance: (filled.get(d) ?? 0n).toString() });
      return out;
    });
    const series = sumSeries(perWalletSeries);
    const balance = series.length ? series[series.length - 1].balance : "0";

    // Every real transaction these wallets have sent or received — no minimum-value filter (see this
    // file's own header comment: for these wallets, any activity at all is the signal being watched for).
    const transactions = combineTransactions(
      wallets.map((w) =>
        w.txItems
          .filter((tx) => tx.value && tx.status !== "error")
          .map((tx) => ({
            hash: tx.hash,
            from: tx.from?.hash || null,
            to: tx.to?.hash || null,
            value: tx.value,
            timestamp: tx.timestamp,
          }))
      )
    );

    await setMigrationWalletCache({
      balance,
      series,
      migrationEvent: largestCredit(wallets.map((w) => w.biggestCredit)),
      transactions,
    });
    console.log(`🔎 Migration wallet tracker updated — combined balance ${balance} across ${wallets.length} wallet(s), ${transactions.length} transaction(s) on record`);
  } catch (err) {
    console.error("⚠️  Migration wallet tracker refresh failed:", err.message);
  } finally {
    isRunning = false;
  }
}

/** Starts the background refresher. No-op if R2 isn't configured, same as this backend's other caches. */
export function startMigrationWalletTracker() {
  if (!process.env.R2_ENDPOINT || !process.env.R2_BUCKET_NAME || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    console.log("ℹ️  R2 not configured — migration wallet tracker disabled");
    return;
  }

  console.log(`🔎 Migration wallet tracker started (watching ${MIGRATION_WALLET_ADDRESSES.length} wallets, refreshing every ${POLL_INTERVAL_MS / 1000}s)`);
  refreshAndPublish();
  setInterval(refreshAndPublish, POLL_INTERVAL_MS);
}
