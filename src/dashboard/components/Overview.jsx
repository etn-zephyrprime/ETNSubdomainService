import React, { useEffect, useMemo, useState } from "react";
import { CheckCircle2, AlertTriangle } from "lucide-react";
import { green, orange, mutedLight, muted, panel2, border, error as errorColor, monoFont } from "../theme.js";
import TokenLogo from "./TokenLogo.jsx";
import { useBlockscout } from "../hooks/useBlockscout.js";
import { useDashboardStats, reconstructCumulativeTransactions, mergeDailyTransactionCounts } from "../hooks/useDashboardStats.js";
import { dailyTransactionSeries, dailyStatsLineSeries } from "../utils/transactionSeries.js";
import { useTvlHistory } from "../hooks/useTvlHistory.js";
import { toDailyTvlSeries, summarizeTvl, tvlChangeOverDays } from "../utils/tvlSeries.js";
import { snapshotChanges, validatorCountChange, formatChange } from "../utils/overviewChanges.js";
import { useDailyBlockStats } from "../hooks/useDailyBlockStats.js";
import { useHourlyActivity } from "../hooks/useHourlyActivity.js";
import { useValidatorRewards } from "../hooks/useValidatorRewards.js";
import { useCexAddresses } from "../hooks/useCexAddresses.js";
import { formatCompact, formatInt, formatUsdCompact, shortHash, timeAgo, formatEtnBalance, formatChartDate } from "../utils/format.js";
import { isTeamWallet } from "../utils/teamWallets.js";
import { EXPLORER_BASE_URL } from "../config.js";
import StatCard from "./StatCard.jsx";
import { usePnlStats } from "../hooks/usePnlStats.js";
import TileChart from "./TileChart.jsx";
import EtnPriceChart from "./EtnPriceChart.jsx";
import CalendarHeatmap from "./CalendarHeatmap.jsx";
import WeekHourHeatmap from "./WeekHourHeatmap.jsx";
import BlockTimeConstant from "./BlockTimeConstant.jsx";
import ValidatorLineChart from "./ValidatorLineChart.jsx";
import TeamWalletTag from "./TeamWalletTag.jsx";
import CexTag from "./CexTag.jsx";

// Dropped next to any address this tab renders — both checks are cheap/synchronous
// (isTeamWallet) or a plain Map lookup (cexMap, from useCexAddresses.js), so every call site just
// renders this unconditionally rather than duplicating the "which tag, if any" branching.
function AddressTags({ address, cexMap }) {
  if (!address) return null;
  const cexLabel = cexMap.get(address.toLowerCase());
  return (
    <>
      {isTeamWallet(address) && <TeamWalletTag style={{ fontSize: 8 }} />}
      {cexLabel && <CexTag label={cexLabel} style={{ fontSize: 8 }} />}
    </>
  );
}

function IndexingBadge({ status }) {
  if (!status) return null;
  const isCaughtUp = status.finished_indexing;
  return (
    <div style={{
      display: "inline-flex",
      alignItems: "center",
      gap: 8,
      padding: "8px 14px",
      borderRadius: 10,
      background: panel2,
      border: `1px solid ${isCaughtUp ? green : orange}`,
      fontSize: 12,
      fontWeight: 700,
      color: isCaughtUp ? green : orange,
    }}>
      {isCaughtUp ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
      {isCaughtUp
        ? "Fully indexed"
        : `Indexing — ${(Number(status.indexed_blocks_ratio) * 100).toFixed(1)}% of blocks`}
    </div>
  );
}

function TxRow({ tx, rank, cexMap }) {
  const fromLabel = tx.from?.ens_domain_name || shortHash(tx.from?.hash);
  const toLabel = tx.to?.ens_domain_name || (tx.to?.hash ? shortHash(tx.to.hash) : "contract creation");
  return (
    <a
      href={`${EXPLORER_BASE_URL}/tx/${tx.hash}`}
      target="_blank"
      rel="noreferrer"
      style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: `1px solid ${border}`, textDecoration: "none", gap: 10 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        {rank != null && (
          <span style={{ fontSize: 11, fontWeight: 700, color: muted, flexShrink: 0, minWidth: 16 }}>#{rank}</span>
        )}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 12, color: "#fff", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {shortHash(tx.hash)}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: mutedLight, minWidth: 0 }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
              {tx.method || "transfer"} · from {fromLabel} → to {toLabel}
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <AddressTags address={tx.from?.hash} cexMap={cexMap} />
              {tx.to?.hash && <AddressTags address={tx.to.hash} cexMap={cexMap} />}
            </span>
          </div>
        </div>
      </div>
      <div style={{ textAlign: "right", flexShrink: 0 }}>
        <div style={{ fontSize: 12, color: green, fontWeight: 700 }}><TokenLogo address="NATIVE" label="ETN" size={14} spacing={5} />{formatEtnBalance(tx.value)} ETN</div>
        <div style={{ fontSize: 10, color: muted }}>{timeAgo(tx.timestamp)}</div>
      </div>
    </a>
  );
}

function ShowMoreButton({ onClick, loading, label }) {
  return (
    <button
      onClick={onClick}
      disabled={loading}
      style={{
        display: "block",
        width: "100%",
        margin: "10px auto 0",
        padding: "6px 16px",
        borderRadius: 8,
        border: `1px solid ${border}`,
        background: panel2,
        color: loading ? muted : green,
        fontSize: 12,
        fontWeight: 700,
        cursor: loading ? "default" : "pointer",
        boxSizing: "border-box",
      }}
    >
      {loading ? "Loading…" : label}
    </button>
  );
}

// Lazily fetches and sums the native ETN `value` field across every tx in this one block — no
// list/detail Blockscout endpoint publishes a block-level value total (confirmed live: a /blocks
// item's own fields are all gas/fee/reward related), so this is the only way to get it. Fetched
// once per row on mount, not up front for the whole list, so opening the Overview tab doesn't fire
// a burst of requests before the user has even scrolled to Recent Blocks. A block with zero
// value-carrying txs (all zero-value contract calls) legitimately shows "0.00 ETN moved", not an
// error — only a genuine fetch failure leaves the amount blank.
function useBlockValueMoved(height) {
  const { getBlockTransactions } = useBlockscout();
  const [totalWei, setTotalWei] = useState(null);
  useEffect(() => {
    let cancelled = false;
    setTotalWei(null);
    (async () => {
      try {
        let total = 0n;
        let cursor = null;
        for (;;) {
          const page = await getBlockTransactions(height, cursor);
          for (const tx of page.items || []) total += BigInt(tx.value || "0");
          if (!page.next_page_params) break;
          cursor = page.next_page_params;
        }
        if (!cancelled) setTotalWei(total);
      } catch {
        // Informational only — a failed lookup just leaves this block's row without an amount.
      }
    })();
    return () => { cancelled = true; };
  }, [height, getBlockTransactions]);
  return totalWei;
}

function BlockRow({ block, cexMap }) {
  const totalWei = useBlockValueMoved(block.height);
  return (
    <a
      href={`${EXPLORER_BASE_URL}/block/${block.height}`}
      target="_blank"
      rel="noreferrer"
      style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: `1px solid ${border}`, textDecoration: "none", gap: 10 }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, color: "#fff", fontWeight: 600 }}>#{formatInt(block.height)}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: mutedLight, flexWrap: "wrap" }}>
          {block.transaction_count} tx{block.transaction_count === 1 ? "" : "s"} · miner {shortHash(block.miner?.hash)}
          {totalWei != null && ` · ${formatEtnBalance(totalWei)} ETN moved`}
          <AddressTags address={block.miner?.hash} cexMap={cexMap} />
        </div>
      </div>
      <div style={{ fontSize: 10, color: muted, flexShrink: 0 }}>{timeAgo(block.timestamp)}</div>
    </a>
  );
}

// The 6 metrics the shared Overview chart can show, driven by clicking a tile, each with its own
// value formatter (chart Y-axis + tooltip) — "totalTx" is reconstructed from real existing daily
// data (rich immediately); the rest come from dashboardStatsCache.js's hourly snapshots (thin at
// first, growing an hour richer every hour — there's no Blockscout history to backfill from, see
// that file's header comment).
const METRICS = [
  { id: "totalTx", label: "Total Transactions", formatValue: formatCompact },
  { id: "totalAddresses", label: "Total Addresses", formatValue: formatCompact },
  { id: "totalBlocks", label: "Total Blocks", formatValue: formatCompact },
  { id: "avgBlockTime", label: "Avg Block Time", formatValue: (v) => `${v.toFixed(1)}s` },
  { id: "gasPrice", label: "Gas Price", formatValue: (v) => `${v.toFixed(2)} gwei` },
  { id: "txsToday", label: "Txs (Last 7 Days)", formatValue: formatInt },
  { id: "validators", label: "Validators", formatValue: formatInt },
  { id: "tvl", label: "TVL", formatValue: formatUsdCompact },
];

// Cumulative / Daily switch shown above the chart for Total Transactions and Total Addresses.
function ChartModeToggle({ value, onChange }) {
  const options = [
    { id: "cumulative", label: "Cumulative" },
    { id: "daily", label: "Daily" },
  ];
  return (
    <div role="group" aria-label="Chart view" style={{ display: "inline-flex", border: `1px solid ${border}`, borderRadius: 4, overflow: "hidden", flexShrink: 0 }}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.id)}
            style={{
              padding: "4px 10px",
              fontFamily: monoFont,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: 1,
              textTransform: "uppercase",
              border: "none",
              background: active ? green : "transparent",
              color: active ? "#000" : muted,
              cursor: "pointer",
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

const ONE_HOUR_MS = 60 * 60 * 1000;
const SEVEN_DAYS_HOURS = 7 * 24;
// Require most of the 7-day window's hourly buckets to be present before showing the tile's
// headline total — hourlyActivityCache.js typically catches up well under an hour after a fresh
// deploy, but showing a partial sum as if it were the real 7-day total during that window would
// read as a wrong number, not an honestly-thin one. Same "null until there's enough real data"
// discipline the old 24h tile already used.
const MIN_HOURS_FOR_7D_TOTAL = Math.round(SEVEN_DAYS_HOURS * 0.85);

const RECENT_TX_STEP = 8;
const RECENT_BLOCKS_STEP = 8;
const TOP_TX_DEFAULT = 10;
const TOP_TX_STEP = 10;

export default function Overview({ onSelectAddress }) {
  const { getStats, getTransactionsChart, getIndexingStatus, getTransactions, getBlocks, getStatsLine } = useBlockscout();
  const { getSnapshots } = useDashboardStats();
  const { getStats: getPnlStats } = usePnlStats();
  const [coreBurned, setCoreBurned] = useState(null); // PnL Statements + Core Tier, from /api/pnl/stats
  useEffect(() => {
    let cancelled = false;
    getPnlStats()
      .then((d) => { if (!cancelled) setCoreBurned(d.combinedCoreBurned ?? d.totalCoreBurned); })
      .catch((err) => console.error("Failed to load CORE burned:", err));
    return () => { cancelled = true; };
  }, [getPnlStats]);
  const { getTvlHistory } = useTvlHistory();
  const { getDailyBlockStats } = useDailyBlockStats();
  const { getHourlyActivity } = useHourlyActivity();
  const { getValidatorRewards } = useValidatorRewards();
  const cexMap = useCexAddresses();

  const [stats, setStats] = useState(null);
  const [txChart, setTxChart] = useState(null);
  const [snapshots, setSnapshots] = useState([]);
  const [tvlPoints, setTvlPoints] = useState([]);
  const [dailyBlockStats, setDailyBlockStats] = useState(null);
  const [hourlyActivity, setHourlyActivity] = useState(null);
  const [validatorRewards, setValidatorRewards] = useState(null);
  const [indexingStatus, setIndexingStatus] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [activeMetric, setActiveMetric] = useState("totalTx");
  // Total Transactions and Total Addresses can show either the running total or per-day counts.
  const [chartMode, setChartMode] = useState("cumulative"); // "cumulative" | "daily"
  // Per-day lines from Blockscout's stats service (real history, a full 90 days): new addresses
  // and transactions. Loaded on their own so a failure here never blanks the rest of the page.
  // null = not loaded, [] = unavailable.
  const [newAccountsLine, setNewAccountsLine] = useState(null);
  const [newTxnsLine, setNewTxnsLine] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const to = new Date();
    const from = new Date(to);
    from.setUTCDate(from.getUTCDate() - 91);
    const range = [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)];
    const load = (name, set) =>
      getStatsLine(name, ...range)
        .then((d) => { if (!cancelled) set(Array.isArray(d?.chart) ? d.chart : []); })
        .catch((err) => {
          console.error(`Failed to load daily ${name}:`, err);
          if (!cancelled) set([]);
        });
    load("newAccounts", setNewAccountsLine);
    load("newTxns", setNewTxnsLine);
    return () => { cancelled = true; };
  }, [getStatsLine]);

  // Recent Transactions paginates its own live, chronological view straight from Blockscout.
  const [transactions, setTransactions] = useState([]);
  const [txNextParams, setTxNextParams] = useState(null);
  const [txShowCount, setTxShowCount] = useState(RECENT_TX_STEP);
  const [txLoadingMore, setTxLoadingMore] = useState(false);

  // Top Transactions by Volume is a *different* dataset, not a re-ranking of the pool above —
  // Blockscout has no sortable/rankable endpoint for "biggest transactions" (not a cheap query
  // for any chain explorer to offer), and a live client-side scan deep enough to genuinely cover
  // 7 real days would mean millions of transactions, nowhere near feasible on demand. This is
  // hourlyActivityCache.js's own real rolling-7-day leaderboard instead — it already fetches every
  // full transaction in that window for its ETN-volume sums, so tracking the highest-value ones
  // alongside costs it zero extra RPC calls. Already sorted + capped server-side, so "show more"
  // here just reveals more of what's already loaded, no fetch needed.
  const [topTxByVolume, setTopTxByVolume] = useState(null); // null = not loaded yet, distinct from a loaded-but-currently-empty (still collecting) list
  const [topTxSinceMs, setTopTxSinceMs] = useState(null);
  const [topTxShowCount, setTopTxShowCount] = useState(TOP_TX_DEFAULT);

  const [blocks, setBlocks] = useState([]);
  const [blocksNextParams, setBlocksNextParams] = useState(null);
  const [blocksShowCount, setBlocksShowCount] = useState(RECENT_BLOCKS_STEP);
  const [blocksLoadingMore, setBlocksLoadingMore] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [statsRes, txChartRes, indexingRes, txRes, blocksRes, snapshotsRes, dailyBlockStatsRes, hourlyActivityRes, validatorRewardsRes, tvlRes] = await Promise.all([
          getStats(),
          getTransactionsChart(),
          getIndexingStatus(),
          getTransactions(),
          getBlocks(),
          getSnapshots(),
          getDailyBlockStats(),
          getHourlyActivity(),
          getValidatorRewards(),
          getTvlHistory(), // never rejects — a failed fetch is just an empty list
        ]);
        if (cancelled) return;
        setStats(statsRes);
        setTxChart(txChartRes);
        setIndexingStatus(indexingRes);
        setTransactions(Array.isArray(txRes?.items) ? txRes.items : []);
        setTxNextParams(txRes?.next_page_params || null);
        setBlocks(Array.isArray(blocksRes?.items) ? blocksRes.items : []);
        setBlocksNextParams(blocksRes?.next_page_params || null);
        setSnapshots(snapshotsRes);
        setDailyBlockStats(dailyBlockStatsRes?.days || {});
        setHourlyActivity(hourlyActivityRes?.hours || {});
        setTopTxByVolume(Array.isArray(hourlyActivityRes?.topTransactions) ? hourlyActivityRes.topTransactions : []);
        setTopTxSinceMs(hourlyActivityRes?.topTransactionsSinceMs ?? null);
        setValidatorRewards(validatorRewardsRes?.days || {});
        setTvlPoints(tvlRes || []);
      } catch (err) {
        console.error("Failed to load network overview:", err);
        if (!cancelled) setLoadError("Couldn't load network data — try refreshing shortly.");
      }
    })();
    return () => { cancelled = true; };
  }, [getStats, getTransactionsChart, getIndexingStatus, getTransactions, getBlocks, getSnapshots, getDailyBlockStats, getHourlyActivity, getValidatorRewards, getTvlHistory]);

  // Fetches one more page into the shared transactions pool if `count` isn't already covered by
  // what's loaded — a single page (50 items) comfortably covers RECENT_TX_STEP/TOP_TX_STEP-sized
  // "show more" clicks almost every time, so this doesn't need AddressLookup.jsx's fetch-until-
  // window loop, just one fetch.
  const ensureTransactionsLoaded = async (count, setLoading) => {
    if (transactions.length >= count || !txNextParams) return;
    setLoading(true);
    try {
      const res = await getTransactions(txNextParams);
      setTransactions((prev) => [...prev, ...(res?.items || [])]);
      setTxNextParams(res?.next_page_params || null);
    } catch (err) {
      console.error("Failed to load more transactions:", err);
    } finally {
      setLoading(false);
    }
  };

  const handleShowMoreTransactions = async () => {
    const target = txShowCount + RECENT_TX_STEP;
    await ensureTransactionsLoaded(target, setTxLoadingMore);
    setTxShowCount(target);
  };

  const handleShowMoreTopTx = () => {
    setTopTxShowCount((c) => Math.min(c + TOP_TX_STEP, topTxByVolume?.length || 0));
  };

  const handleShowMoreBlocks = async () => {
    const target = blocksShowCount + RECENT_BLOCKS_STEP;
    if (blocks.length < target && blocksNextParams) {
      setBlocksLoadingMore(true);
      try {
        const res = await getBlocks(blocksNextParams);
        setBlocks((prev) => [...prev, ...(res?.items || [])]);
        setBlocksNextParams(res?.next_page_params || null);
      } catch (err) {
        console.error("Failed to load more blocks:", err);
      } finally {
        setBlocksLoadingMore(false);
      }
    }
    setBlocksShowCount(target);
  };

  // hourlyActivityCache.js publishes topTxByVolume already sorted and capped — just adapted here
  // into the same shape TxRow already renders for Recent Transactions (Blockscout's `from: {
  // hash, ens_domain_name }` / `to: { hash, ens_domain_name }` objects, an ISO `timestamp`,
  // `value`), since this is RPC-sourced and genuinely doesn't have Blockscout's richer shape (no
  // ENS resolution, no decoded method name — "transfer" is accurate regardless, every entry here
  // is a real value transfer by definition). `to` included (not just `from`) so TxRow can show
  // both sides — useHourlyActivity.js's own documented cache shape already carries it
  // (`{ hash, from, to, valueWei, timestampMs }`), this was just never read out until now.
  const visibleTopTxByVolume = useMemo(() => {
    return (topTxByVolume || []).slice(0, topTxShowCount).map((tx) => ({
      hash: tx.hash,
      from: { hash: tx.from, ens_domain_name: null },
      to: tx.to ? { hash: tx.to, ens_domain_name: null } : null,
      value: tx.valueWei,
      timestamp: new Date(tx.timestampMs).toISOString(),
    }));
  }, [topTxByVolume, topTxShowCount]);

  // How much of a genuine rolling 7 days topTxByVolume actually covers right now — this cache
  // deliberately doesn't backfill retroactively (see its own header comment for why), so a fresh
  // deploy starts this at 0 and it grows to a real 7 over the following 7 real days.
  const topTxCoverageDays = topTxSinceMs != null ? Math.min(7, (Date.now() - topTxSinceMs) / 86400000) : null;

  // Each series is `{ label, value }[]` — label is a real date/timestamp from whichever source
  // backs that metric, threaded through to SparklineChart for its axis labels + hover tooltip.
  const series = useMemo(() => {
    // Real daily counts, merged from Blockscout's own 31-day chart plus dailyBlockStatsCache.js's
    // independently-scanned extension further back — see mergeDailyTransactionCounts's own
    // comment. Grows from 31 real days toward a full 90 as that cache's backfill progresses.
    const mergedDaily = txChart ? mergeDailyTransactionCounts(txChart.chart_data, dailyBlockStats) : [];
    const totalTx = stats && txChart
      ? reconstructCumulativeTransactions(mergedDaily, Number(stats.total_transactions))
      : [];
    // Per-day counts so single-day spikes stand out: Blockscout's stats service has a full 90 days;
    // if it's unavailable, fall back to the same daily counts the cumulative line is built from.
    const statsTxDaily = dailyStatsLineSeries(newTxnsLine, 90);
    const totalTxDaily = statsTxDaily.length > 0 ? statsTxDaily : dailyTransactionSeries(mergedDaily);
    const totalAddressesDaily = dailyStatsLineSeries(newAccountsLine, 90);
    const totalAddresses = snapshots.map((s) => ({ label: s.timestamp, value: s.totalAddresses }));
    const avgBlockTime = snapshots.map((s) => ({ label: s.timestamp, value: s.averageBlockTimeMs / 1000 }));
    const gasPrice = snapshots.map((s) => ({ label: s.timestamp, value: s.gasPriceAverage }));

    // One point per UTC day, so the chart's evenly spaced x-axis is an honest time axis (see
    // toDailyTvlSeries).
    const tvl = toDailyTvlSeries(tvlPoints);

    return { totalTx, totalTxDaily, totalAddresses, totalAddressesDaily, avgBlockTime, gasPrice, tvl };
  }, [stats, txChart, snapshots, dailyBlockStats, tvlPoints, newAccountsLine, newTxnsLine]);

  const tvlSummary = useMemo(() => summarizeTvl(tvlPoints), [tvlPoints]);

  // 7-day headline total for the Txs tile — sums hourlyActivityCache.js's real per-hour counts
  // across the trailing 168 hours. null (tile shows "…") until most of that window is actually
  // backfilled, same "don't show a partial sum as if it were the real total" discipline the old
  // 24h tile used against dashboardStatsCache.js's snapshots.
  const txsLast7d = useMemo(() => {
    if (!hourlyActivity) return null;
    const today = new Date();
    let sum = 0;
    let covered = 0;
    for (let i = 0; i < SEVEN_DAYS_HOURS; i++) {
      const d = new Date(today.getTime() - i * ONE_HOUR_MS);
      const key = `${d.toISOString().slice(0, 10)}T${String(d.getUTCHours()).padStart(2, "0")}`;
      const entry = hourlyActivity[key];
      if (entry) {
        sum += entry.txCount;
        covered++;
      }
    }
    return covered >= MIN_HOURS_FOR_7D_TOTAL ? sum : null;
  }, [hourlyActivity]);

  // Whether Avg Block Time has shown any real variation yet — checked against every real value
  // this app actually has: dashboardStatsCache.js's hourly snapshots (each one reads Blockscout's
  // own average_block_time live) plus this page's own fresh /stats call. Currently always true
  // (5.000s in every real value seen), but this is a live check against live Blockscout data every
  // time it runs, not a hardcoded assumption — if the network's block time ever actually changes,
  // this flips false the next hour a snapshot picks it up, and the tile switches to a real trend
  // line automatically instead of continuing to claim it's constant.
  const blockTimeIsConstant = useMemo(() => {
    if (!stats) return true; // unknown yet — default to the clean view; re-checked once stats loads
    const values = new Set(snapshots.map((s) => s.averageBlockTimeMs));
    values.add(Number(stats.average_block_time));
    return values.size <= 1;
  }, [stats, snapshots]);

  if (loadError) {
    return <div style={{ fontSize: 13, color: errorColor, textAlign: "center", padding: 24 }}>{loadError}</div>;
  }

  // Distinct validator addresses seen across every real day validatorRewardsCache.js has
  // published so far — same "grows as backfill grows" honesty as this app's other real-history
  // tiles, not a live "currently active validator set" query (nothing here claims to know which
  // of these are still active vs. rotated out).
  const totalValidatorsCount = validatorRewards
    ? new Set(Object.values(validatorRewards).flatMap((d) => Object.keys(d.validators || {}))).size
    : 0;

  // The small "7D +5.2%" marker on each tile — real readings about a week apart, or null (shown as "7D —") while
  // there isn't a genuine reading that far back yet. Network stats come from the hourly snapshots, TVL from its
  // own history, validators from the per-day validator data.
  const changes7d = {
    ...snapshotChanges(snapshots, {
      totalTransactions: Number(stats?.total_transactions),
      totalAddresses: Number(stats?.total_addresses),
      totalBlocks: Number(stats?.total_blocks),
      averageBlockTimeMs: Number(stats?.average_block_time),
      gasPriceAverage: Number(stats?.gas_prices?.average),
    }),
    validators: validatorCountChange(validatorRewards),
    tvl: tvlChangeOverDays(tvlPoints, 7),
  };
  const CHANGE_KEYS = { totalTx: "totalTx", totalAddresses: "totalAddresses", totalBlocks: "totalBlocks", avgBlockTime: "avgBlockTime", gasPrice: "gasPrice", txsToday: "txsLast7d", validators: "validators", tvl: "tvl" };
  // Block time and gas price moving up or down isn't inherently good or bad, so those two aren't coloured.
  const NEUTRAL_CHANGES = new Set(["avgBlockTime", "gasPrice"]);

  const tiles = METRICS.map((m) => {
    const value = (() => {
      if (!stats) return "…";
      switch (m.id) {
        case "totalTx": return formatCompact(stats.total_transactions);
        case "totalAddresses": return formatCompact(stats.total_addresses);
        case "totalBlocks": return formatCompact(stats.total_blocks);
        case "avgBlockTime": return `${(stats.average_block_time / 1000).toFixed(1)}s`;
        case "gasPrice": return `${stats.gas_prices?.average} gwei`;
        case "txsToday": return txsLast7d != null ? formatInt(txsLast7d) : "…";
        case "validators": return totalValidatorsCount > 0 ? formatInt(totalValidatorsCount) : "…";
        case "tvl": return tvlSummary.latest != null ? formatUsdCompact(tvlSummary.latest) : "…";
        default: return "…";
      }
    })();
    const change = changes7d[CHANGE_KEYS[m.id]] ?? null;
    return { id: m.id, label: m.label, value, change7d: change, changeText: formatChange(change), changeNeutral: NEUTRAL_CHANGES.has(m.id) };
  });

  const dailyCoverageDays = series.totalTx.length;
  const validatorDaysTracked = dailyBlockStats ? Object.keys(dailyBlockStats).length : 0;
  const hourlyCoverageHours = hourlyActivity ? Object.keys(hourlyActivity).length : 0;
  const validatorRewardDaysTracked = validatorRewards ? Object.keys(validatorRewards).length : 0;

  const captions = {
    // Real daily counts throughout, no reconstruction-window guessing — see
    // mergeDailyTransactionCounts's comment for why this starts at 31 real days (Blockscout's own
    // cap) and grows toward 90 as dailyBlockStatsCache.js's independent scan backfills further back.
    totalTx: `Total transactions, real daily counts — last ${dailyCoverageDays} day${dailyCoverageDays === 1 ? "" : "s"}${dailyCoverageDays < 90 ? " (extending toward 90 as history backfills)" : ""}`,
    // No real historical source exists for this anywhere (not Blockscout, not reconstructable
    // from raw blocks — see the PR that added this caption for the full explanation) — it can
    // only ever be "however many hourly snapshots this backend has collected so far", growing by
    // one real hour every hour, same as the day it was first built.
    totalAddresses: snapshots.length > 0 ? `Total addresses — ${snapshots.length} hourly snapshot(s) collected so far` : "Collecting hourly snapshots — check back soon",
    totalBlocks: `Daily tx-count heatmap, last 120 days (darker = fewer, brighter = more) — ${validatorDaysTracked} day(s) of real data so far. Hover a day for its validator breakdown.`,
    avgBlockTime: blockTimeIsConstant
      ? "Block time — every real hourly reading from Blockscout has been identical so far (see below)"
      : `Average block time (seconds) — ${snapshots.length} hourly snapshot(s) collected so far`,
    gasPrice: snapshots.length > 0 ? `Average gas price (gwei) — ${snapshots.length} hourly snapshot(s) collected so far` : "Collecting hourly snapshots — check back soon",
    txsToday: `Transactions per hour, last 7 days (darker = fewer, brighter = more) — ${hourlyCoverageHours} hour(s) of real data so far. Hover a cell for ETN transferred.`,
    // What TVL means, and where each part of the line comes from: a backfill from DefiLlama's
    // ElectroSwap V2 + V3 series, then this dashboard's own hourly measurement (see backend
    // tvlHistory.js). The two methodologies differ slightly, so the caption says where they meet.
    tvl: series.tvl.length > 0
      ? `Total value locked in ElectroSwap V2 + V3 pools, daily — ${series.tvl.length} day(s)` +
        `${tvlSummary.change24hPct != null ? ` · ${tvlSummary.change24hPct >= 0 ? "+" : ""}${tvlSummary.change24hPct.toFixed(2)}% over 24h` : ""}` +
        `${tvlSummary.liveSinceDay ? `. Measured hourly by this dashboard since ${tvlSummary.liveSinceDay}; earlier days are from DefiLlama.` : ". From DefiLlama; this dashboard's own hourly tracking is starting."}`
      : "Collecting TVL data — check back soon",
    validators: `Blocks produced per day, last 90 days — one line per validator, top 4 by blocks shown by default (toggle more below) — ${validatorRewardDaysTracked} day(s) of real data so far.`,
  };

  // Metrics with a Cumulative / Daily toggle, and the series + caption used in daily mode.
  const DAILY_VIEWS = {
    totalTx: {
      seriesKey: "totalTxDaily",
      caption: newTxnsLine === null
        ? "Loading daily transactions…"
        : `Transactions per day — last ${series.totalTxDaily.length} complete day${series.totalTxDaily.length === 1 ? "" : "s"}`,
    },
    totalAddresses: {
      seriesKey: "totalAddressesDaily",
      caption: newAccountsLine === null
        ? "Loading daily new addresses…"
        : series.totalAddressesDaily.length > 0
        ? `New addresses per day — last ${series.totalAddressesDaily.length} complete days, from Blockscout's stats service`
        : "Daily new addresses are unavailable right now — Blockscout's stats service didn't respond",
    },
  };
  const dailyView = chartMode === "daily" ? DAILY_VIEWS[activeMetric] : null;
  const activeSeriesKey = dailyView ? dailyView.seriesKey : activeMetric;
  const activeFormatValue = dailyView ? formatInt : METRICS.find((m) => m.id === activeMetric).formatValue;
  const chartControls = DAILY_VIEWS[activeMetric] ? (
    <ChartModeToggle value={chartMode} onChange={setChartMode} />
  ) : null;
  const renderChart = activeMetric === "totalBlocks"
    ? () => <CalendarHeatmap days={dailyBlockStats} cexMap={cexMap} />
    : activeMetric === "txsToday"
    ? () => <WeekHourHeatmap hours={hourlyActivity} />
    : activeMetric === "avgBlockTime" && stats && blockTimeIsConstant
    ? () => <BlockTimeConstant blockTimeSeconds={stats.average_block_time / 1000} />
    : activeMetric === "validators"
    ? () => <ValidatorLineChart days={validatorRewards} onSelectAddress={onSelectAddress} cexMap={cexMap} />
    : null;

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <IndexingBadge status={indexingStatus} />
      </div>

      <EtnPriceChart />

      <TileChart
        tiles={tiles}
        activeId={activeMetric}
        onSelect={setActiveMetric}
        data={series[activeSeriesKey] || []}
        formatValue={activeFormatValue}
        // The TVL series spans two years, so its axis/tooltip labels need the year ("Sep 14, 2024"); every
        // other tile is at most ~90 days and reads fine without it. It's also ~740 points, so a thinner line.
        formatLabel={activeMetric === "tvl" ? (label) => formatChartDate(label, true) : formatChartDate}
        strokeWidth={activeMetric === "tvl" ? 1.25 : undefined}
        nonScalingStroke={activeMetric === "tvl"}
        chartCaption={dailyView ? dailyView.caption : captions[activeMetric]}
        chartControls={chartControls}
        loading={!stats}
        renderChart={renderChart}
      />

      <div style={{ marginTop: 24 }}>
        <StatCard
          label="CORE Burned"
          value={coreBurned == null ? "…" : `${Number(coreBurned).toLocaleString(undefined, { maximumFractionDigits: 2 })} CORE`}
          sub="PnL Statements + Core Tier combined, via this contract's own buy-and-burn — not other burn sources on Electroneum."
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16, marginTop: 24 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: mutedLight, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.6 }}>
            Recent Transactions
          </div>
          {transactions.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>Loading…</div>
          ) : (
            <>
              {transactions.slice(0, txShowCount).map((tx) => <TxRow key={tx.hash} tx={tx} cexMap={cexMap} />)}
              <ShowMoreButton onClick={handleShowMoreTransactions} loading={txLoadingMore} label={`Show ${RECENT_TX_STEP} more`} />
            </>
          )}
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: mutedLight, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.6 }}>
            Recent Blocks
          </div>
          {blocks.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>Loading…</div>
          ) : (
            <>
              {blocks.slice(0, blocksShowCount).map((block) => <BlockRow key={block.hash} block={block} cexMap={cexMap} />)}
              <ShowMoreButton onClick={handleShowMoreBlocks} loading={blocksLoadingMore} label={`Show ${RECENT_BLOCKS_STEP} more`} />
            </>
          )}
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: mutedLight, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.6 }}>
            Top Transactions by ETN Volume
          </div>
          {topTxByVolume === null ? (
            <div style={{ fontSize: 12, color: muted }}>Loading…</div>
          ) : topTxByVolume.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>
              Collecting real transaction data — check back shortly.
            </div>
          ) : (
            <>
              <div style={{ fontSize: 10, color: muted, marginBottom: 6 }}>
                {topTxCoverageDays != null && topTxCoverageDays < 6.9
                  ? `Real rolling window, ${topTxCoverageDays.toFixed(1)} of 7 days covered so far (growing daily).`
                  : "Real rolling last 7 days, by ETN value."}
              </div>
              {visibleTopTxByVolume.map((tx, i) => <TxRow key={tx.hash} tx={tx} rank={i + 1} cexMap={cexMap} />)}
              {topTxShowCount < topTxByVolume.length && (
                <ShowMoreButton onClick={handleShowMoreTopTx} label={`Show ${TOP_TX_STEP} more`} />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
