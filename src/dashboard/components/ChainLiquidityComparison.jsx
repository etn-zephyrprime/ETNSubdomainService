import React, { useEffect, useMemo, useState } from "react";
import { green, mutedLight, muted, panel2, border, monoFont } from "../theme.js";
import CornerBrackets from "./CornerBrackets.jsx";
import { useCexLiquidity } from "../hooks/useCexLiquidity.js";
import { useCompetitorLiquidity } from "../hooks/useCompetitorLiquidity.js";
import { useEtnPrice } from "../../hooks/useEtnPrice.js";
import { formatUsdPrice } from "../utils/format.js";
import { ragOf } from "../utils/liquidityRating.js";

const POLL_INTERVAL_MS = 60000;

// ETN's total supply, from Gate.io's currency record for ETNM (total_supply 21,000,000,000).
const ETN_TOTAL_SUPPLY = 21_000_000_000;

const sectionLabelStyle = { fontFamily: monoFont, fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: muted, marginBottom: 10 };
const headerStyle = { fontFamily: monoFont, fontSize: 10, letterSpacing: 0.8, textTransform: "uppercase", color: muted };
const COLUMNS = "1.1fr 1fr 1fr 1fr 1fr 0.9fr 0.9fr";

function RatingBadge({ pct }) {
  const rag = ragOf(pct);
  if (!rag) return <span style={{ color: muted }}>—</span>;
  return (
    <span style={{ fontFamily: monoFont, fontWeight: 800, fontSize: 11, letterSpacing: 1, color: rag.color, border: `1px solid ${rag.color}`, borderRadius: 4, padding: "3px 8px" }}>
      {rag.label}
    </span>
  );
}

const pctText = (pct) => (pct != null ? `${pct.toFixed(3)}%` : "—");

// Same breakpoint CexBalancesTab.jsx uses for its own isMobile flag.
const MOBILE_MAX_WIDTH = 768;

function Stat({ label, value }) {
  return (
    <div>
      <div style={{ fontSize: 10, color: muted, textTransform: "uppercase", letterSpacing: 0.6 }}>{label}</div>
      <div>{value}</div>
    </div>
  );
}

// ETN beside the competitor tokens, each as for-sale depth within the same band, as a share of total
// supply, so the rating reads the same way for every token. ETN is read on the same five exchanges.
export default function ChainLiquidityComparison() {
  const { getCexLiquidity } = useCexLiquidity();
  const { getCompetitorLiquidity } = useCompetitorLiquidity();
  const etnUsdPrice = useEtnPrice();

  const [etn, setEtn] = useState(undefined); // undefined = loading, null = unavailable
  const [competitors, setCompetitors] = useState(null);
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= MOBILE_MAX_WIDTH);
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= MOBILE_MAX_WIDTH);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      getCexLiquidity().then((res) => { if (!cancelled) setEtn(res); });
      getCompetitorLiquidity().then((res) => { if (!cancelled) setCompetitors(res); });
    };
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [getCexLiquidity, getCompetitorLiquidity]);

  const bandPct = etn?.bandPct ?? competitors?.bandPct ?? 5;

  const rows = useMemo(() => {
    const out = [];
    if (etn?.venues?.length) {
      const forSaleEtn = etn.venues.reduce((sum, v) => sum + v.askEtn, 0);
      const forSaleUsdt = etn.venues.reduce((sum, v) => sum + v.askUsdt, 0);
      // ETN is only listed on the five exchanges, so its five-exchange and all-exchange figures are the same.
      const figures = { venueCount: etn.venues.length, forSaleEtn, forSaleUsdt, forSalePct: (forSaleEtn / ETN_TOTAL_SUPPLY) * 100 };
      out.push({
        key: "ETN",
        symbol: "ETN",
        name: "Electroneum",
        marketCapUsd: etnUsdPrice != null ? etnUsdPrice * ETN_TOTAL_SUPPLY : null,
        five: figures,
        all: figures,
      });
    }
    for (const c of competitors?.competitors || []) {
      out.push({ key: c.symbol, symbol: c.symbol, name: c.name, marketCapUsd: c.marketCapUsd, five: c.five, all: c.all });
    }
    return out;
  }, [etn, competitors, etnUsdPrice]);

  return (
    <div style={{ position: "relative", padding: 16, borderRadius: 4, background: panel2, border: `1px solid ${border}`, marginBottom: 24 }}>
      <CornerBrackets color={green} />
      <div style={sectionLabelStyle}>Chain Liquidity Comparison</div>
      <div style={{ fontSize: 12, color: mutedLight, marginBottom: 14, lineHeight: 1.5 }}>
        Depth is for-sale within ±{bandPct}% of mid, as a share of each token's total supply. The rating uses the five
        exchanges ETN is listed on, so it compares like with like. The all-exchange columns add Binance, OKX and Bybit
        where a token is listed; ETN isn't on those, so its two columns match. Our thresholds, not an industry standard:
        green at 1% or more, amber 0.1% to 1%, red below 0.1%.
      </div>

      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>
          {etn === undefined || competitors === null ? "Loading…" : "Comparison data isn't available yet."}
        </div>
      ) : (
        <>
          {isMobile ? (
            rows.map((r) => (
              <div key={r.key} style={{ padding: "12px 0", borderTop: `1px solid ${border}`, fontSize: 12, color: "#fff" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <div>
                    <div style={{ fontFamily: monoFont, fontWeight: 800 }}>{r.symbol}</div>
                    <div style={{ fontSize: 10, color: muted }}>{r.name}</div>
                  </div>
                  <RatingBadge pct={r.five.forSalePct} />
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px 12px" }}>
                  <Stat label="Market cap" value={r.marketCapUsd != null ? formatUsdPrice(r.marketCapUsd) : "—"} />
                  <Stat label={`Depth ±${bandPct}% (USD)`} value={r.all.forSaleUsdt != null ? formatUsdPrice(r.all.forSaleUsdt) : "—"} />
                  <Stat label="% supply, 5 exch." value={pctText(r.five.forSalePct)} />
                  <Stat label="% supply, all exch." value={pctText(r.all.forSalePct)} />
                  <Stat label="Exchanges (5 / all)" value={`${r.five.venueCount} / ${r.all.venueCount}`} />
                </div>
              </div>
            ))
          ) : (
            <>
              <div style={{ display: "grid", gridTemplateColumns: COLUMNS, gap: 8, paddingBottom: 8 }}>
                <div style={headerStyle}>Token</div>
                <div style={headerStyle}>Market cap</div>
                <div style={headerStyle}>Depth ±{bandPct}% (USD)</div>
                <div style={headerStyle}>% supply, 5 exch.</div>
                <div style={headerStyle}>% supply, all exch.</div>
                <div style={headerStyle}>Exchanges (5 / all)</div>
                <div style={headerStyle}>Rating (5 exch.)</div>
              </div>
              {rows.map((r) => (
                <div key={r.key} style={{ display: "grid", gridTemplateColumns: COLUMNS, gap: 8, alignItems: "center", padding: "10px 0", borderTop: `1px solid ${border}`, fontSize: 12, color: "#fff" }}>
                  <div>
                    <div style={{ fontFamily: monoFont, fontWeight: 800 }}>{r.symbol}</div>
                    <div style={{ fontSize: 10, color: muted }}>{r.name}</div>
                  </div>
                  <div>{r.marketCapUsd != null ? formatUsdPrice(r.marketCapUsd) : "—"}</div>
                  <div>{r.all.forSaleUsdt != null ? formatUsdPrice(r.all.forSaleUsdt) : "—"}</div>
                  <div>{pctText(r.five.forSalePct)}</div>
                  <div>{pctText(r.all.forSalePct)}</div>
                  <div>{r.five.venueCount} / {r.all.venueCount}</div>
                  <div><RatingBadge pct={r.five.forSalePct} /></div>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
