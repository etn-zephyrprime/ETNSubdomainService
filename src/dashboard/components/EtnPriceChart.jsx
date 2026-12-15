import React, { useEffect, useMemo, useState } from "react";
import { green, error as errorColor, mutedLight, muted, panel2, border } from "../theme.js";
import TokenLogo from "./TokenLogo.jsx";
import { useCoinGecko } from "../hooks/useCoinGecko.js";
import { useEtnPriceHistory } from "../hooks/useEtnPriceHistory.js";
import { formatUsdPrice, formatCompact, formatChartDate } from "../utils/format.js";
import SparklineChart from "./SparklineChart.jsx";
import CandlestickChart, { alignVolumeToCandles } from "./CandlestickChart.jsx";

// Price candles come from two places, by range:
//  - 7D / 90D / 1Y / All: this app's own /etn-candles (KuCoin ETN-USDT). 7D is 5-minute candles (drawn as
//    a close-price line, since 2,016 candlesticks would be sub-pixel), 90D is 12-hour, 1Y and All are daily.
//    If KuCoin is unavailable, these fall back to CoinGecko's own (coarser) candles.
//  - 30D: live CoinGecko OHLC (4-hour candles, 6 a day).
// Market Cap always comes from CoinGecko's market_chart.
const RANGES = [
  { id: "7", label: "7D", days: 7, fine: true, line: true },
  { id: "30", label: "30D", days: 30 },
  { id: "90", label: "90D", days: 90, fine: true },
  { id: "365", label: "1Y", days: 365, fine: true },
  { id: "all", label: "All", days: "max", fine: true },
];
const METRICS = [
  { id: "price", label: "Price" },
  { id: "marketCap", label: "Market Cap" },
];

function Pill({ active, onClick, children }) {
  return (
    <button
      onClick={onClick}
      style={{
        padding: "6px 14px",
        borderRadius: 8,
        border: `1px solid ${active ? green : border}`,
        background: active ? "rgba(24,187,26,0.12)" : panel2,
        color: active ? green : mutedLight,
        fontSize: 12,
        fontWeight: 700,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}

// ETN price + basic "chart analysis" (current/high/low/change over the shown range) — via
// CoinGecko directly (useCoinGecko.js), not Blockscout's own /stats/charts/market, whose
// closing_price field is mostly empty on this deployment (confirmed: only the most recent day is
// ever non-null). Price is real green/red OHLC candles (CandlestickChart.jsx) with volume bars
// underneath (CoinGecko's total_volumes, aligned to each candle's own time window — a different,
// finer granularity than the candles themselves, see alignVolumeToCandles()); Market Cap has no
// meaningful "candle" concept (nothing trades market cap directly), so that toggle stays a plain
// line/area chart.
export default function EtnPriceChart() {
  const { getMarketChart, getOhlc } = useCoinGecko();
  const { getEtnCandles } = useEtnPriceHistory();

  const [range, setRange] = useState("30");
  const [metric, setMetric] = useState("price");
  const [chartData, setChartData] = useState(null);
  const [ohlc, setOhlc] = useState(null);
  const [fineCandles, setFineCandles] = useState(null); // /etn-candles rows for a `fine` range, when available
  const [error, setError] = useState(null);

  const rangeConfig = RANGES.find((r) => r.id === range);

  useEffect(() => {
    let cancelled = false;
    setChartData(null);
    setOhlc(null);
    setFineCandles(null);
    setError(null);

    const days = rangeConfig.days;
    // A `fine` range wants the KuCoin candles; if that fails it quietly falls back to CoinGecko's own
    // (coarser) candles rather than showing nothing. A non-fine range just uses CoinGecko's, fetched
    // in parallel with the market chart as before.
    const finePromise = rangeConfig.fine
      ? getEtnCandles(range).catch((err) => {
          console.warn("ETN fine candles unavailable, falling back to CoinGecko:", err.message);
          return null;
        })
      : Promise.resolve(null);
    const ohlcPromise = rangeConfig.fine ? null : getOhlc(days);
    Promise.all([getMarketChart(days), finePromise, ohlcPromise])
      .then(async ([marketRes, fineRes, ohlcRes]) => {
        const fallbackOhlc = rangeConfig.fine && !fineRes?.candles?.length ? await getOhlc(days) : null;
        if (cancelled) return;
        setChartData(marketRes);
        if (fineRes?.candles?.length) {
          setFineCandles(fineRes.candles);
        } else {
          setOhlc(ohlcRes ?? fallbackOhlc);
        }
      })
      .catch((err) => {
        console.error("Failed to load ETN price history:", err);
        if (!cancelled) setError("Couldn't load ETN price history — try again shortly.");
      });
    return () => { cancelled = true; };
  }, [range, rangeConfig, getMarketChart, getOhlc, getEtnCandles]);

  const candles = useMemo(() => {
    if (fineCandles) {
      return fineCandles.map((c) => ({ label: new Date(c.time).toISOString(), timeMs: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
    }
    if (!Array.isArray(ohlc)) return null;
    return ohlc.map(([ms, open, high, low, close]) => ({
      label: new Date(ms).toISOString(),
      timeMs: ms,
      open,
      high,
      low,
      close,
    }));
  }, [ohlc, fineCandles]);

  // KuCoin candles carry their own volume (KuCoin's ETN-USDT market only — smaller than the
  // all-exchange volume CoinGecko reports for 30D); CoinGecko candles get CoinGecko's total_volumes.
  const volume = useMemo(() => {
    if (fineCandles && candles) return fineCandles.map((c, i) => ({ label: candles[i].label, value: c.volume }));
    if (!candles || !chartData?.total_volumes) return null;
    return alignVolumeToCandles(candles, chartData.total_volumes);
  }, [candles, chartData, fineCandles]);

  // 7D's 5-minute candles as a plain close-price line (see RANGES for why not candlesticks).
  const candleLineSeries = useMemo(() => (candles ? candles.map((c) => ({ label: c.label, value: c.close })) : []), [candles]);

  const marketCapSeries = useMemo(() => {
    if (!chartData?.market_caps) return [];
    return chartData.market_caps.map(([ms, value]) => ({ label: new Date(ms).toISOString(), value }));
  }, [chartData]);

  const stats = useMemo(() => {
    if (metric === "price") {
      if (!candles || candles.length === 0) return null;
      const current = candles[candles.length - 1].close;
      const first = candles[0].open;
      // Drawn as a close-price line (7D): High/Low describe that line, not the candles' intraday wicks
      // (a thin-market wick can sit ~10% beyond anything the line shows, which read as a wrong stat).
      const drawnAsLine = rangeConfig.line && fineCandles;
      const high = Math.max(...candles.map((c) => (drawnAsLine ? c.close : c.high)));
      const low = Math.min(...candles.map((c) => (drawnAsLine ? c.close : c.low)));
      const changePct = first ? ((current - first) / first) * 100 : 0;
      return { current, high, low, changePct };
    }
    if (marketCapSeries.length === 0) return null;
    const values = marketCapSeries.map((p) => p.value);
    const current = values[values.length - 1];
    const first = values[0];
    return { current, high: Math.max(...values), low: Math.min(...values), changePct: first ? ((current - first) / first) * 100 : 0 };
  }, [metric, candles, marketCapSeries, rangeConfig, fineCandles]);

  const formatValue = metric === "price" ? formatUsdPrice : (v) => `$${formatCompact(v)}`;

  return (
    <div style={{ padding: 16, borderRadius: 12, background: panel2, border: `1px solid ${border}`, marginBottom: 24 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 14 }}>
        <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: muted }}>
          <TokenLogo address="NATIVE" label="ETN" size={16} spacing={7} />ETN {metric === "price" ? "Price" : "Market Cap"}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 12px", maxWidth: "100%" }}>
          <div style={{ display: "flex", gap: 6 }}>
            {METRICS.map((m) => (
              <Pill key={m.id} active={m.id === metric} onClick={() => setMetric(m.id)}>{m.label}</Pill>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {RANGES.map((r) => (
              <Pill key={r.id} active={r.id === range} onClick={() => setRange(r.id)}>{r.label}</Pill>
            ))}
          </div>
        </div>
      </div>

      {error ? (
        <div style={{ fontSize: 12, color: errorColor, textAlign: "center", padding: 24 }}>{error}</div>
      ) : !stats ? (
        <div style={{ height: 140, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: muted }}>
          Loading…
        </div>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(100px, 1fr))", gap: 10, marginBottom: 14 }}>
            <div>
              <div style={{ fontSize: 10, color: muted, textTransform: "uppercase" }}>Current</div>
              <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>{formatValue(stats.current)}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, color: muted, textTransform: "uppercase" }}>{rangeConfig.label} High</div>
              <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>{formatValue(stats.high)}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, color: muted, textTransform: "uppercase" }}>{rangeConfig.label} Low</div>
              <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>{formatValue(stats.low)}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, color: muted, textTransform: "uppercase" }}>{rangeConfig.label} Change</div>
              <div style={{ fontSize: 15, fontWeight: 800, color: stats.changePct >= 0 ? green : errorColor }}>
                {stats.changePct >= 0 ? "+" : ""}{stats.changePct.toFixed(2)}%
              </div>
            </div>
          </div>

          {metric === "price" ? (
            rangeConfig.line && fineCandles ? (
              <SparklineChart data={candleLineSeries} height={140} formatValue={formatValue} formatLabel={formatChartDate} strokeWidth={1.25} nonScalingStroke />
            ) : (
              <CandlestickChart candles={candles} volume={volume} height={140} formatValue={formatValue} formatLabel={formatChartDate} />
            )
          ) : (
            <SparklineChart data={marketCapSeries} height={140} formatValue={formatValue} formatLabel={formatChartDate} />
          )}
        </>
      )}
    </div>
  );
}
