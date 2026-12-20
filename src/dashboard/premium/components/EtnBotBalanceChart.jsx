import React, { useEffect, useMemo, useState } from "react";
import { useEtnBot } from "../../hooks/useEtnBot.js";
import { green, gold, orange, blue, error as errorColor, muted, mutedLight, border, panel2, monoFont } from "../../theme.js";

const AUTH_PURPOSE = "Premium Dashboard";
const REFRESH_MS = 5 * 60 * 1000;
const WINDOW_MS = 90 * 86400000;
const W = 960;
const H = 440;
const GAIN_H = 260;
const PAD = { top: 20, right: 80, bottom: 36, left: 88 };
const SERIES = [
  { key: "etn", label: "ETN", color: green, axis: "left" },
  { key: "totalEtn", label: "Total in ETN", color: gold, axis: "left" },
  { key: "usdt", label: "USDT", color: blue, axis: "right" },
  { key: "usdc", label: "USDC", color: orange, axis: "right" },
];

// A [min, max] range for one axis, padded so the line doesn't touch the frame.
function axisDomain(values, { floorZero = true } = {}) {
  if (values.length === 0) return [0, 1];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.08;
  return [floorZero ? Math.max(0, lo - pad) : lo - pad, hi + pad];
}

const label = { fontFamily: monoFont, fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: muted };
const etn = (n) => Math.round(n).toLocaleString("en-US");
const signedEtn = (n) => `${n >= 0 ? "+" : "−"}${etn(Math.abs(n))}`;
const usd = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (iso) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const shortDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** The index of the row nearest the pointer, from a pointer event over an SVG drawn at width W. */
function nearestIndex(e, rows, xOf) {
  const box = e.currentTarget.getBoundingClientRect();
  const svgX = ((e.clientX - box.left) / box.width) * W;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < rows.length; i++) {
    const d = Math.abs(xOf(rows[i].t) - svgX);
    if (d < bestDist) {
      best = i;
      bestDist = d;
    }
  }
  return best;
}

/** A floating box of values, placed beside the hovered point and kept inside the chart. */
function Tooltip({ x, height, children }) {
  const leftPct = (x / W) * 100;
  const flip = leftPct > 60;
  return (
    <div
      style={{
        position: "absolute",
        top: 8,
        ...(flip ? { right: `${100 - leftPct + 1}%` } : { left: `${leftPct + 1}%` }),
        maxHeight: height,
        background: panel2,
        border: `1px solid ${border}`,
        borderRadius: 6,
        padding: "6px 9px",
        fontSize: 11,
        fontFamily: monoFont,
        lineHeight: 1.6,
        pointerEvents: "none",
        whiteSpace: "nowrap",
        zIndex: 2,
      }}
    >
      {children}
    </div>
  );
}

// Rolling 90-day charts of the bot. Top: its ETN, USDT, USDC and total-in-ETN balances (ETN series on the
// left axis, dollar series on the right). Bottom: the real gain — the total less what the owner put in,
// plus what they took out — which is the line that says whether the bot is growing the ETN.
export default function EtnBotBalanceChart({ wallet, getAuthParams }) {
  const { getEtnBotHistory } = useEtnBot();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [shown, setShown] = useState(() => new Set(SERIES.map((s) => s.key)));
  const [hover, setHover] = useState(null); // row index under the pointer, shared by both charts

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const { signature, timestamp } = await getAuthParams(AUTH_PURPOSE);
        const res = await getEtnBotHistory(wallet.account, signature, timestamp);
        if (!live) return;
        setData(res);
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

  const rows = useMemo(() => (data?.rows || []).map((r) => ({ ...r, t: Date.parse(r.at) })), [data]);
  // Rows from the start balance on carry a gain; earlier ones (before the start) don't.
  const gainRows = useMemo(() => rows.filter((r) => Number.isFinite(r.gainEtn)), [rows]);
  const hasGain = gainRows.length > 0;

  const chart = useMemo(() => {
    if (rows.length === 0) return null;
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
    const y = (s, v) => (s.axis === "left" ? yL(v) : yR(v));
    const lines = enabled.map((s) => ({
      ...s,
      points: rows.map((r) => `${x(r.t).toFixed(1)},${y(s, r[s.key]).toFixed(1)}`).join(" "),
    }));
    return { x, y, lines, enabled, lLo, lHi, rLo, rHi, start, now, leftOn: leftSeries.length > 0, rightOn: rightSeries.length > 0, innerH };
  }, [rows, shown]);

  const gainChart = useMemo(() => {
    if (!chart || !hasGain) return null;
    const innerH = GAIN_H - PAD.top - PAD.bottom;
    const values = gainRows.map((r) => r.gainEtn);
    // Always keep zero in view: above it the bot has made ETN, below it it has lost some.
    let [lo, hi] = axisDomain([...values, 0], { floorZero: false });
    const y = (v) => PAD.top + innerH - ((v - lo) / (hi - lo)) * innerH;
    const pts = gainRows.map((r) => [chart.x(r.t), y(r.gainEtn)]);
    const line = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
    const zeroY = y(0);
    const area = `M${pts[0][0].toFixed(1)},${zeroY.toFixed(1)} ${pts.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join(" ")} L${pts[pts.length - 1][0].toFixed(1)},${zeroY.toFixed(1)} Z`;
    return { y, line, area, zeroY, lo, hi, innerH };
  }, [chart, gainRows, hasGain]);

  const onMove = (e) => {
    if (!chart) return;
    const i = nearestIndex(e, rows, chart.x);
    setHover(i >= 0 ? i : null);
  };
  const onLeave = () => setHover(null);
  const hRow = hover != null ? rows[hover] : null;

  const latest = rows.length ? rows[rows.length - 1] : null;
  const hGain = hRow && Number.isFinite(hRow.gainEtn);
  const gain = data?.gain;

  const hoverLine = (innerH) =>
    hRow && <line x1={chart.x(hRow.t)} x2={chart.x(hRow.t)} y1={PAD.top} y2={PAD.top + innerH} stroke={mutedLight} strokeDasharray="3 3" />;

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
      ) : !data ? (
        <div style={{ fontSize: 12, color: mutedLight }}>Loading balance history…</div>
      ) : !chart ? (
        <div style={{ fontSize: 12, color: mutedLight }}>No snapshots yet. Recording runs hourly while the live bot is on, so the chart fills in from there.</div>
      ) : (
        <>
          <div style={{ position: "relative" }}>
            <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block", touchAction: "pan-y" }} role="img" aria-label="Bot balance history" onPointerMove={onMove} onPointerLeave={onLeave}>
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
              <text x={PAD.left} y={H - 6} fontSize="10" fill={muted}>{shortDate(chart.start)}</text>
              <text x={W - PAD.right} y={H - 6} textAnchor="end" fontSize="10" fill={muted}>{shortDate(chart.now)}</text>
              {chart.lines.map((s) => (
                <polyline key={s.key} points={s.points} fill="none" stroke={s.color} strokeWidth="1.8" strokeLinejoin="round" />
              ))}
              {hoverLine(chart.innerH)}
              {hRow && chart.enabled.map((s) => <circle key={s.key} cx={chart.x(hRow.t)} cy={chart.y(s, hRow[s.key])} r="3.5" fill={s.color} />)}
              {/* Catches the pointer over the whole plot, including gaps between lines. */}
              <rect x={PAD.left} y={PAD.top} width={W - PAD.left - PAD.right} height={chart.innerH} fill="transparent" />
            </svg>
            {hRow && (
              <Tooltip x={chart.x(hRow.t)} height={H}>
                <div style={{ color: mutedLight }}>{when(hRow.at)}</div>
                {chart.enabled.map((s) => (
                  <div key={s.key} style={{ color: s.color }}>
                    {s.label}: {s.axis === "left" ? `${etn(hRow[s.key])} ETN` : usd(hRow[s.key])}
                  </div>
                ))}
                {hGain && <div style={{ color: hRow.gainEtn >= 0 ? green : errorColor }}>Real gain: {signedEtn(hRow.gainEtn)} ETN</div>}
              </Tooltip>
            )}
          </div>
          {latest && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 6, fontSize: 11, color: mutedLight }}>
              {SERIES.filter((s) => shown.has(s.key)).map((s) => (
                <span key={s.key} style={{ color: s.color }}>
                  {s.label}: {s.axis === "left" ? `${etn(latest[s.key])}` : usd(latest[s.key])}
                </span>
              ))}
            </div>
          )}
          <div style={{ fontSize: 11, color: muted, marginTop: 4 }}>
            These are balances, so they jump whenever money is put in or taken out. The real gain below takes that out.
          </div>

          <div style={{ marginTop: 18 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
              <div style={label}>Real gain since {gain?.since ? shortDate(Date.parse(gain.since)) : "the start"}</div>
              {hasGain && latest && Number.isFinite(latest.gainEtn) && (
                <div style={{ fontFamily: monoFont, fontSize: 18, fontWeight: 700, color: latest.gainEtn >= 0 ? green : errorColor }}>
                  {signedEtn(latest.gainEtn)} ETN
                </div>
              )}
            </div>
            {!gainChart ? (
              <div style={{ fontSize: 12, color: mutedLight }}>Couldn't read your deposits and withdrawals from the explorer just now, so the real gain can't be shown. It will retry on the next refresh.</div>
            ) : (
              <>
                <div style={{ position: "relative" }}>
                  <svg viewBox={`0 0 ${W} ${GAIN_H}`} style={{ width: "100%", height: "auto", display: "block", touchAction: "pan-y" }} role="img" aria-label="Bot real gain in ETN" onPointerMove={onMove} onPointerLeave={onLeave}>
                    <defs>
                      <clipPath id="etnbot-gain-above">
                        <rect x={0} y={0} width={W} height={gainChart.zeroY} />
                      </clipPath>
                      <clipPath id="etnbot-gain-below">
                        <rect x={0} y={gainChart.zeroY} width={W} height={GAIN_H - gainChart.zeroY} />
                      </clipPath>
                    </defs>
                    <path d={gainChart.area} fill={green} opacity="0.15" clipPath="url(#etnbot-gain-above)" />
                    <path d={gainChart.area} fill={errorColor} opacity="0.15" clipPath="url(#etnbot-gain-below)" />
                    <polyline points={gainChart.line} fill="none" stroke={green} strokeWidth="1.8" strokeLinejoin="round" clipPath="url(#etnbot-gain-above)" />
                    <polyline points={gainChart.line} fill="none" stroke={errorColor} strokeWidth="1.8" strokeLinejoin="round" clipPath="url(#etnbot-gain-below)" />
                    <line x1={PAD.left} x2={W - PAD.right} y1={gainChart.zeroY} y2={gainChart.zeroY} stroke={mutedLight} strokeDasharray="4 4" />
                    <text x={PAD.left - 6} y={gainChart.zeroY + 3} textAnchor="end" fontSize="10" fill={muted}>0</text>
                    <text x={PAD.left - 6} y={PAD.top + 8} textAnchor="end" fontSize="10" fill={muted}>{signedEtn(gainChart.hi)}</text>
                    <text x={PAD.left - 6} y={PAD.top + gainChart.innerH} textAnchor="end" fontSize="10" fill={muted}>{signedEtn(gainChart.lo)}</text>
                    <text x={PAD.left} y={GAIN_H - 6} fontSize="10" fill={muted}>{shortDate(chart.start)}</text>
                    <text x={W - PAD.right} y={GAIN_H - 6} textAnchor="end" fontSize="10" fill={muted}>{shortDate(chart.now)}</text>
                    {hoverLine(gainChart.innerH)}
                    {hGain && <circle cx={chart.x(hRow.t)} cy={gainChart.y(hRow.gainEtn)} r="3.5" fill={hRow.gainEtn >= 0 ? green : errorColor} />}
                    <rect x={PAD.left} y={PAD.top} width={W - PAD.left - PAD.right} height={gainChart.innerH} fill="transparent" />
                  </svg>
                  {hGain && (
                    <Tooltip x={chart.x(hRow.t)} height={GAIN_H}>
                      <div style={{ color: mutedLight }}>{when(hRow.at)}</div>
                      <div style={{ color: hRow.gainEtn >= 0 ? green : errorColor }}>Real gain: {signedEtn(hRow.gainEtn)} ETN</div>
                      <div style={{ color: gold }}>Total in ETN: {etn(hRow.totalEtn)}</div>
                    </Tooltip>
                  )}
                </div>
                {gain && latest && Number.isFinite(latest.gainEtn) && (
                  <div style={{ fontSize: 11, color: mutedLight, marginTop: 6, lineHeight: 1.6 }}>
                    {etn(latest.totalEtn)} ETN in the bot now − {etn(gain.startEtn)} ETN at the start ({when(gain.since)}) − {etn(gain.putInEtn)} ETN put in since + {etn(gain.takenOutEtn)} ETN taken out ={" "}
                    <span style={{ color: latest.gainEtn >= 0 ? green : errorColor, fontWeight: 700 }}>{signedEtn(latest.gainEtn)} ETN</span>.
                    <div style={{ color: muted }}>
                      The start includes what your exchange accounts already held, since the bot trades on them. Put in and taken out: ETN, USDT and USDC moved between the bot wallet and your wallets, ETN sent into the exchange accounts from anywhere but the bot, and exchange withdrawals to your wallets. Stablecoins are valued in ETN at the price when they moved. Not seen: stablecoins moved straight to or from an exchange, and withdrawals to other wallets. The total uses the bot's average price, so it moves a little with ETN's price.
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
