import React from "react";
import { Zap, AlertTriangle } from "lucide-react";
import { EXPLORER_BASE_URL } from "../../../config.js";
import { green, gold, orange, blue, error as errorColor, muted, mutedLight, border, panel2, monoFont } from "../../theme.js";

// The flash-arb bot's section of the ETN Bot tab (backend/services/flashArbReport.js). Its profit goes to
// the ZephyrosFlashArb contract's recipient, not into the accumulator's books — so it has its own totals
// here instead of a row in "By strategy".
const label = { fontFamily: monoFont, fontSize: 10, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: muted };
const th = { textAlign: "left", padding: "6px 4px", borderBottom: `1px solid ${border}`, ...label };
const td = { padding: "6px 4px", fontSize: 12, borderBottom: `1px solid rgba(255,255,255,0.04)` };
const num = (n, d = 0) => (Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
const dp = (n) => (Math.abs(n) < 10 ? 2 : 0);
const signed = (n) => (Number.isFinite(n) ? `${n >= 0 ? "+" : "−"}${num(Math.abs(n), dp(n))}` : "—");
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const OUTCOME = { won: ["won", green], stale: ["lost race", orange], failed: ["reverted", errorColor], paper: ["paper", gold] };

function Card({ title, value, sub, color = "#fff" }) {
  return (
    <div style={{ padding: "12px 14px", borderRadius: 6, border: `1px solid ${border}`, background: panel2, minWidth: 0 }}>
      <div style={label}>{title}</div>
      <div style={{ fontSize: 20, fontWeight: 900, color, marginTop: 4, overflowWrap: "anywhere" }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: mutedLight, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

const addr = (a) =>
  a ? (
    <a href={`${EXPLORER_BASE_URL}/address/${a}`} target="_blank" rel="noopener noreferrer" style={{ color: mutedLight }}>
      {short(a)}
    </a>
  ) : (
    "—"
  );

export default function EtnBotFlashArb({ f }) {
  if (!f) return null;
  const paper = f.mode !== "live";
  const t = f.totals;
  const maxDay = Math.max(1, ...f.days.map((d) => Math.abs(paper ? d.paperEtn : d.netEtn)));

  return (
    <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 14, display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Zap size={16} color={gold} />
        <span style={{ fontWeight: 800, fontSize: 14 }}>Flash arbitrage</span>
        <span style={{ padding: "2px 10px", borderRadius: 20, border: `1px solid ${paper ? gold : green}`, color: paper ? gold : green, fontFamily: monoFont, fontSize: 11, fontWeight: 700 }}>
          {f.enabled ? f.mode : "off"}
        </span>
        <span style={{ fontSize: 11, color: muted }}>
          capital-free V2/V3 loops · bid {num(f.settings?.bidSharePct)}% of profit (max {num(f.settings?.maxGasEtn)} ETN)
        </span>
      </div>

      {f.error && <div style={{ fontSize: 12, color: errorColor }}>Couldn't read the flash-arb books: {f.error}</div>}

      {f.issues?.length > 0 &&
        f.issues.map((m) => (
          <div key={m} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, color: orange }}>
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} /> {m}
          </div>
        ))}

      {t ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
            {paper ? (
              <Card
                title="Would have made (paper)"
                value={`${signed(t.paperEtn)} ETN`}
                color={gold}
                sub={`${t.paperOpportunities} opportunit${t.paperOpportunities === 1 ? "y" : "ies"} · ${signed(f.perDayEtn)}/day, net of gas`}
              />
            ) : (
              <Card title="Net ETN made" value={`${signed(t.netEtn)} ETN`} color={t.netEtn >= 0 ? green : errorColor} sub={`${signed(t.grossEtn)} gross − ${num(t.gasEtn, 2)} gas · ${signed(f.perDayEtn)}/day`} />
            )}
            {!paper && <Card title="Races" value={`${t.won} / ${t.sent} won`} sub={`${t.stale} lost race${t.stale === 1 ? "" : "s"} · ${t.failed} other revert${t.failed === 1 ? "" : "s"}`} />}
            <Card
              title="Executor gas"
              value={f.executor?.etn != null ? `${num(f.executor.etn)} ETN` : "—"}
              color={f.executor?.etn != null && !paper && f.issues?.some((i) => i.startsWith("Executor wallet low")) ? errorColor : "#fff"}
              sub={f.executor?.address ? <>wallet {addr(f.executor.address)}</> : "no executor key set"}
            />
            <Card title="Profit goes to" value={short(f.recipient)} sub={<>contract {addr(f.contract)}</>} />
          </div>

          <div>
            <div style={{ ...label, marginBottom: 6 }}>Last 7 days{paper ? " (paper, net of gas)" : " (net of gas)"}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6, alignItems: "end" }}>
              {f.days.map((d) => {
                const v = paper ? d.paperEtn : d.netEtn;
                const count = paper ? d.paperCount : d.won + d.lost;
                return (
                  <div key={d.day} style={{ textAlign: "center", minWidth: 0 }} title={paper ? `${d.paperCount} opportunities` : `${d.won} won, ${d.lost} lost, gas ${num(d.gasEtn, 2)} ETN`}>
                    <div style={{ height: 50, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
                      <div style={{ width: "60%", height: `${Math.max(2, (Math.abs(v) / maxDay) * 50)}px`, background: v > 0 ? (paper ? gold : green) : v < 0 ? errorColor : border, borderRadius: 2 }} />
                    </div>
                    <div style={{ fontFamily: monoFont, fontSize: 11, fontWeight: 700, color: v > 0 ? (paper ? gold : green) : v < 0 ? errorColor : muted, marginTop: 4 }}>{v ? signed(v) : "0"}</div>
                    <div style={{ fontSize: 10, color: muted }}>
                      {d.day.slice(5)}
                      {count ? ` · ${count}` : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <div style={{ ...label, marginBottom: 6 }}>Recent</div>
            {f.recent.length === 0 ? (
              <div style={{ fontSize: 12, color: mutedLight }}>Nothing yet — waiting for a gap worth closing.</div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      <th style={th}>When</th>
                      <th style={th}>Result</th>
                      <th style={th}>Route</th>
                      <th style={{ ...th, textAlign: "right" }}>Borrowed</th>
                      <th style={{ ...th, textAlign: "right" }}>Bid</th>
                      <th style={{ ...th, textAlign: "right" }}>Net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {f.recent.map((r, i) => {
                      const [word, color] = OUTCOME[r.outcome] || [r.outcome, muted];
                      return (
                        <tr key={i}>
                          <td style={{ ...td, color: muted, whiteSpace: "nowrap" }}>{ago(r.at)}</td>
                          <td style={{ ...td, color, fontFamily: monoFont, fontSize: 11, whiteSpace: "nowrap" }}>
                            {r.txHash ? (
                              <a href={`${EXPLORER_BASE_URL}/tx/${r.txHash}`} target="_blank" rel="noopener noreferrer" style={{ color }}>
                                {word}
                              </a>
                            ) : (
                              word
                            )}
                            {r.position != null && r.outcome === "won" ? <span style={{ color: muted }}> #{r.position}</span> : null}
                          </td>
                          <td style={{ ...td, fontFamily: monoFont, fontSize: 11, color: blue }}>{r.route}</td>
                          <td style={{ ...td, textAlign: "right", fontFamily: monoFont }}>{num(r.sizeEtn)}</td>
                          <td style={{ ...td, textAlign: "right", fontFamily: monoFont, color: muted }}>{num(r.priorityGwei)} gwei</td>
                          <td style={{ ...td, textAlign: "right", fontFamily: monoFont, fontWeight: 700, color: r.netEtn > 0 ? (r.outcome === "paper" ? gold : green) : r.netEtn < 0 ? errorColor : muted }}>{signed(r.netEtn)} ETN</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div style={{ fontSize: 10, color: muted }}>
            {f.mode.toUpperCase()} since {f.startedAt?.slice(0, 10)}
            {f.updatedAt ? ` · books updated ${ago(f.updatedAt)}` : ""} · min profit {num(f.settings?.minProfitEtn)} ETN after gas · gas-loss cap {num(f.settings?.maxGasLossEtnPerDay)} ETN/day
          </div>
        </>
      ) : (
        !f.error && <div style={{ fontSize: 12, color: mutedLight }}>No {f.mode} books yet — the flash-arb bot hasn't run in {f.mode} mode.</div>
      )}
    </div>
  );
}
