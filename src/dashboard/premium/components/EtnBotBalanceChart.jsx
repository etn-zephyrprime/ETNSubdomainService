import React, { useEffect, useMemo, useState } from "react";
import { useEtnBot } from "../../hooks/useEtnBot.js";
import { green, gold, orange, blue, error as errorColor, muted, mutedLight, border, monoFont } from "../../theme.js";

const AUTH_PURPOSE = "Premium Dashboard";
const REFRESH_MS = 5 * 60 * 1000;
const WINDOW_MS = 90 * 86400000;
const W = 960;
const H = 440;
const PAD = { top: 20, right: 80, bottom: 36, left: 88 };
const SERIES = [
  { key: "etn", label: "ETN", color: green, axis: "left" },
  { key: "totalEtn", label: "Total in ETN", color: gold, axis: "left" },
  { key: "usdt", label: "USDT", color: blue, axis: "right" },
  { key: "usdc", label: "USDC", color: orange, axis: "right" },
];

// A [min, max] range for one axis, padded so the line doesn't touch the frame.
function axisDomain(values) {
  if (values.length === 0) return [0, 1];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.08;
  return [Math.max(0, lo - pad), hi + pad];
}

const label = { fontFamily: monoFont, fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: muted };

// Rolling 90-day line chart of the bot's ETN, USDT, USDC and total-in-ETN balances. ETN series share the
// left axis (ETN); the dollar series share the right axis. Snapshots start when recording began.
export default function EtnBotBalanceChart({ wallet, getAuthParams }) {
  const { getEtnBotHistory } = useEtnBot();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [shown, setShown] = useState(() => new Set(SERIES.map((s) => s.key)));

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const { signature, timestamp } = await getAuthParams(AUTH_PURPOSE);
        const data = await getEtnBotHistory(wallet.account, signature, timestamp);
        if (!live) return;
        setRows(data.rows);
        setError(null);
      } catch (err) {
        if (live) setError(err.message || "Couldn't load the balance history");
      }
    };
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
    // Once per wallet, then on a timer — getAuthParams is rebuilt each render (same as CoreTierEtnBot).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet.account]);

  const toggle = (key) =>
    setShown((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const chart = useMemo(() => {
    if (!rows || rows.length === 0) return null;
    const now = Date.now();
    const start = now - WINDOW_MS;
    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const x = (t) => PAD.left + ((t - start) / WINDOW_MS) * innerW;
    const enabled = SERIES.filter((s) => shown.has(s.key));
    const leftSeries = enabled.filter((s) => s.axis === "left");
    const rightSeries = enabled.filter((s) => s.axis === "right");
    const [lLo, lHi] = axisDomain(leftSeries.flatMap((s) => rows.map((r) => r[s.key])));
    const [rLo, rHi] = axisDomain(rightSeries.flatMap((s) => rows.map((r) => r[s.key])));
    const yL = (v) => PAD.top + innerH - ((v - lLo) / (lHi - lLo)) * innerH;
    const yR = (v) => PAD.top + innerH - ((v - rLo) / (rHi - rLo)) * innerH;
    const lines = enabled.map((s) => ({
      ...s,
      points: rows.map((r) => `${x(Date.parse(r.at)).toFixed(1)},${(s.axis === "left" ? yL(r[s.key]) : yR(r[s.key])).toFixed(1)}`).join(" "),
    }));
    return { lines, lLo, lHi, rLo, rHi, yL, yR, start, now, leftOn: leftSeries.length > 0, rightOn: rightSeries.length > 0, innerH };
  }, [rows, shown]);

  const latest = rows && rows.length ? rows[rows.length - 1] : null;
  const etn = (n) => Math.round(n).toLocaleString("en-US");
  const usd = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
        <div style={label}>Balance history (rolling 3 months)</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {SERIES.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => toggle(s.key)}
              style={{
                padding: "3px 10px",
                borderRadius: 20,
                border: `1px solid ${shown.has(s.key) ? s.color : border}`,
                background: "transparent",
                color: shown.has(s.key) ? s.color : muted,
                fontFamily: monoFont,
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <div style={{ fontSize: 12, color: errorColor }}>{error}</div>
      ) : !rows ? (
        <div style={{ fontSize: 12, color: mutedLight }}>Loading balance history…</div>
      ) : !chart ? (
        <div style={{ fontSize: 12, color: mutedLight }}>No snapshots yet. Recording runs hourly while the live bot is on, so the chart fills in from there.</div>
      ) : (
        <>
          <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} role="img" aria-label="Bot balance history">
            <line x1={PAD.left} x2={W - PAD.right} y1={PAD.top + chart.innerH} y2={PAD.top + chart.innerH} stroke={border} />
            {chart.leftOn && (
              <>
                <text x={PAD.left - 6} y={PAD.top + 8} textAnchor="end" fontSize="10" fill={muted}>{etn(chart.lHi)}</text>
                <text x={PAD.left - 6} y={PAD.top + chart.innerH} textAnchor="end" fontSize="10" fill={muted}>{etn(chart.lLo)}</text>
                <text x={PAD.left - 6} y={PAD.top + chart.innerH / 2} textAnchor="end" fontSize="9" fill={muted}>ETN</text>
              </>
            )}
            {chart.rightOn && (
              <>
                <text x={W - PAD.right + 6} y={PAD.top + 8} fontSize="10" fill={muted}>{usd(chart.rHi)}</text>
                <text x={W - PAD.right + 6} y={PAD.top + chart.innerH} fontSize="10" fill={muted}>{usd(chart.rLo)}</text>
                <text x={W - PAD.right + 6} y={PAD.top + chart.innerH / 2} fontSize="9" fill={muted}>USD</text>
              </>
            )}
            <text x={PAD.left} y={H - 6} fontSize="10" fill={muted}>{new Date(chart.start).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</text>
            <text x={W - PAD.right} y={H - 6} textAnchor="end" fontSize="10" fill={muted}>{new Date(chart.now).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</text>
            {chart.lines.map((s) => (
              <polyline key={s.key} points={s.points} fill="none" stroke={s.color} strokeWidth="1.8" strokeLinejoin="round" />
            ))}
          </svg>
          {latest && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 6, fontSize: 11, color: mutedLight }}>
              {SERIES.filter((s) => shown.has(s.key)).map((s) => (
                <span key={s.key} style={{ color: s.color }}>
                  {s.label}: {s.axis === "left" ? `${etn(latest[s.key])}` : usd(latest[s.key])}
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
