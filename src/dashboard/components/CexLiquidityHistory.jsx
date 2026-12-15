import React, { useEffect, useMemo, useRef, useState } from "react";
import { green, orange, error as errorColor, mutedLight, muted, panel, panel2, border, monoFont } from "../theme.js";
import CornerBrackets from "./CornerBrackets.jsx";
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

const CHART_HEIGHT = 220;
const CHART_WIDTH = 1000;
const AXIS_GUTTER = 70;

function axisOf(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  return { min, max, toY: (v) => CHART_HEIGHT - ((v - min) / range) * CHART_HEIGHT };
}

// Sellable Now on the left axis and For Sale on the right, each scaled to its own range. Axis labels sit
// in HTML beside the SVG, as in SparklineChart.jsx, so they don't stretch with the non-uniform scaling.
// The RAG strip sits under the chart, inset by the same gutters so each hour lines up with its point.
function DualAxisChart({ series }) {
  const svgRef = useRef(null);
  const [hoverIndex, setHoverIndex] = useState(null);

  if (series.length < 2) {
    return (
      <div style={{ height: CHART_HEIGHT, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, color: muted }}>
        Not enough data
      </div>
    );
  }

  const left = axisOf(series.map((s) => s.sellable));
  const right = axisOf(series.map((s) => s.forSale));
  const stepX = CHART_WIDTH / (series.length - 1);
  const linePoints = (key, axis) => series.map((s, i) => `${i * stepX},${axis.toY(s[key])}`).join(" ");

  const updateHover = (clientX) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const fraction = (clientX - rect.left) / rect.width;
    setHoverIndex(Math.max(0, Math.min(series.length - 1, Math.round(fraction * (series.length - 1)))));
  };

  const hover = hoverIndex != null ? series[hoverIndex] : null;
  const hoverX = hoverIndex != null ? hoverIndex * stepX : null;
  const tooltipLeftSide = hoverX != null && hoverX > CHART_WIDTH / 2;
  const mid = series[Math.floor((series.length - 1) / 2)];
  const last = series[series.length - 1];

  return (
    <div>
      <div style={{ display: "flex" }}>
        <div style={{ width: AXIS_GUTTER, flexShrink: 0, height: CHART_HEIGHT, display: "flex", flexDirection: "column", justifyContent: "space-between", textAlign: "right", paddingRight: 8, fontSize: 10, color: green, fontFamily: monoFont }}>
          <div>{formatEtnAmount(left.max)}</div>
          <div>{formatEtnAmount(left.min)}</div>
        </div>

        <div style={{ flex: 1, minWidth: 0, position: "relative" }}>
          <svg
            ref={svgRef}
            viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
            width="100%"
            height={CHART_HEIGHT}
            preserveAspectRatio="none"
            onMouseMove={(e) => updateHover(e.clientX)}
            onMouseLeave={() => setHoverIndex(null)}
            style={{ cursor: "crosshair", display: "block" }}
          >
            <line x1={0} y1={CHART_HEIGHT / 2} x2={CHART_WIDTH} y2={CHART_HEIGHT / 2} stroke={border} strokeWidth={0.5} strokeDasharray="2,2" vectorEffect="non-scaling-stroke" />
            <polyline points={linePoints("sellable", left)} fill="none" stroke={green} strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            <polyline points={linePoints("forSale", right)} fill="none" stroke={orange} strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            {hoverX != null && (
              <line x1={hoverX} y1={0} x2={hoverX} y2={CHART_HEIGHT} stroke={mutedLight} strokeWidth={1} strokeDasharray="3,3" vectorEffect="non-scaling-stroke" />
            )}
          </svg>

          {hover && (
            <div
              style={{
                position: "absolute",
                top: 8,
                left: `${(hoverX / CHART_WIDTH) * 100}%`,
                transform: tooltipLeftSide ? "translateX(-100%)" : "none",
                marginLeft: tooltipLeftSide ? -8 : 8,
                background: panel,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "6px 10px",
                fontSize: 11,
                whiteSpace: "nowrap",
                pointerEvents: "none",
                boxShadow: "0 4px 12px rgba(0,0,0,0.5)",
                zIndex: 1,
              }}
            >
              <div style={{ color: mutedLight, marginBottom: 2 }}>{formatHour(hover.time)}</div>
              <div style={{ color: green }}>Sellable Now {formatEtnAmount(hover.sellable)} ETN</div>
              <div style={{ color: orange }}>For Sale {formatEtnAmount(hover.forSale)} ETN</div>
              {hover.rag && (
                <div style={{ color: hover.rag.color, fontWeight: 800 }}>
                  RAG {hover.rag.label} ({hover.ratingPct.toFixed(3)}%)
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ width: AXIS_GUTTER, flexShrink: 0, height: CHART_HEIGHT, display: "flex", flexDirection: "column", justifyContent: "space-between", textAlign: "left", paddingLeft: 8, fontSize: 10, color: orange, fontFamily: monoFont }}>
          <div>{formatEtnAmount(right.max)}</div>
          <div>{formatEtnAmount(right.min)}</div>
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", margin: `4px ${AXIS_GUTTER}px 0`, fontSize: 10, color: muted }}>
        <span>{formatHour(series[0].time)}</span>
        <span>{formatHour(mid.time)}</span>
        <span>{formatHour(last.time)}</span>
      </div>

      <div style={{ margin: `8px ${AXIS_GUTTER}px 0` }}>
        <RagStrip series={series} />
      </div>
    </div>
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
            <div style={{ fontSize: 12, color: "#fff", fontWeight: 700, marginBottom: 6 }}>
              <span style={{ color: green }}>Sellable Now (±2%)</span> on the left axis ·{" "}
              <span style={{ color: orange }}>For Sale (±5%)</span> on the right
              {latest?.rag && (
                <span style={{ marginLeft: 8, color: latest.rag.color, fontFamily: monoFont, fontWeight: 800 }}>
                  RAG now {latest.rag.label}
                </span>
              )}
            </div>
            <DualAxisChart series={series} />
          </div>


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
