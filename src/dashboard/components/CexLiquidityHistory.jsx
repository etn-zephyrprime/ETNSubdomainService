import React, { useEffect, useMemo, useState } from "react";
import { green, orange, error as errorColor, mutedLight, muted, panel2, border, monoFont } from "../theme.js";
import CornerBrackets from "./CornerBrackets.jsx";
import SparklineChart from "./SparklineChart.jsx";
import { useCexLiquidityHistory } from "../hooks/useCexLiquidityHistory.js";
import { formatEtnAmount } from "../utils/format.js";
import { ragOf } from "../utils/liquidityRating.js";

const POLL_INTERVAL_MS = 60000;

// ETN's total supply, from Gate.io's currency record for ETNM (total_supply 21,000,000,000).
const ETN_TOTAL_SUPPLY = 21_000_000_000;

const sectionLabelStyle = { fontFamily: monoFont, fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: muted, marginBottom: 10 };
const RAG_STRIP_HEIGHT = 14;

// Hourly readings in the same terms as the liquidity card: Sellable Now (±2%) is capped by CEX balances,
// For Sale (±5%) is not, and the rating is the ±5% figure capped by CEX balances.
function toSeries(points) {
  return points.map((p) => {
    const ratingPct = (Math.min(p.cexEtn, p.forSale5Etn) / ETN_TOTAL_SUPPLY) * 100;
    return {
      time: p.time,
      sellable: Math.min(p.cexEtn, p.near2Etn),
      forSale: p.forSale5Etn,
      ratingPct,
      rag: ragOf(ratingPct),
    };
  });
}

const formatHour = (iso) =>
  new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" });

function RagStrip({ series }) {
  const width = 1000;
  const cell = width / series.length;
  return (
    <svg viewBox={`0 0 ${width} ${RAG_STRIP_HEIGHT}`} width="100%" height={RAG_STRIP_HEIGHT} preserveAspectRatio="none" style={{ display: "block" }}>
      {series.map((s, i) => (
        <rect key={s.time} x={i * cell} y={0} width={Math.max(cell, 1)} height={RAG_STRIP_HEIGHT} fill={s.rag?.color ?? muted}>
          <title>{`${formatHour(s.time)}: ${s.rag?.label ?? "—"} (${s.ratingPct.toFixed(3)}%)`}</title>
        </rect>
      ))}
    </svg>
  );
}

// Hourly history of the liquidity card's figures over a rolling 12 months. Recorded from the first hour
// the publisher ran with this code, so it starts there rather than backfilling exchange history.
export default function CexLiquidityHistory() {
  const { getCexLiquidityHistory } = useCexLiquidityHistory();
  const [points, setPoints] = useState(null); // null = loading or unavailable

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      getCexLiquidityHistory().then((res) => { if (!cancelled && res) setPoints(res); });
    };
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [getCexLiquidityHistory]);

  const series = useMemo(() => toSeries(points || []), [points]);
  const latest = series[series.length - 1];

  return (
    <div style={{ position: "relative", padding: 16, borderRadius: 4, background: panel2, border: `1px solid ${border}`, marginBottom: 24 }}>
      <CornerBrackets color={green} />
      <div style={sectionLabelStyle}>Liquidity History (Hourly, 12 Months)</div>

      {points === null ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>Loading…</div>
      ) : series.length === 0 ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>No hourly readings recorded yet.</div>
      ) : (
        <>
          <div style={{ fontSize: 12, color: mutedLight, marginBottom: 14, lineHeight: 1.5 }}>
            One reading at the top of each UTC hour, from {formatHour(series[0].time)}. Exchange order book depth isn't
            available retrospectively, so the history starts from the first recorded hour.
          </div>

          <div style={{ marginBottom: 18 }}>
            <div style={{ fontSize: 12, color: "#fff", fontWeight: 700, marginBottom: 6 }}>Sellable Now (±2%)</div>
            <SparklineChart
              data={series.map((s) => ({ label: s.time, value: s.sellable }))}
              height={120}
              formatValue={(v) => `${formatEtnAmount(v)} ETN`}
              formatLabel={formatHour}
            />
          </div>

          <div style={{ marginBottom: 18 }}>
            <div style={{ fontSize: 12, color: "#fff", fontWeight: 700, marginBottom: 6 }}>For Sale (±5%)</div>
            <SparklineChart
              data={series.map((s) => ({ label: s.time, value: s.forSale }))}
              height={120}
              formatValue={(v) => `${formatEtnAmount(v)} ETN`}
              formatLabel={formatHour}
            />
          </div>

          <div style={{ fontSize: 12, color: "#fff", fontWeight: 700, marginBottom: 6 }}>
            RAG rating, hourly
            {latest?.rag && (
              <span style={{ marginLeft: 8, color: latest.rag.color, fontFamily: monoFont, fontWeight: 800 }}>
                now {latest.rag.label}
              </span>
            )}
          </div>
          <RagStrip series={series} />
          <div style={{ display: "flex", gap: 12, marginTop: 6, fontSize: 10, color: muted, fontFamily: monoFont }}>
            <span style={{ color: errorColor }}>■ RED below 0.1%</span>
            <span style={{ color: orange }}>■ AMBER 0.1% to 1%</span>
            <span style={{ color: green }}>■ GREEN 1% or more</span>
          </div>
          <div style={{ fontSize: 11, color: mutedLight, marginTop: 6 }}>
            Rating is the ±5% figure capped by CEX balances, as a share of 21B total supply. Our thresholds, not an industry standard.
          </div>
        </>
      )}
    </div>
  );
}
