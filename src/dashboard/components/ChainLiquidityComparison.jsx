import React, { useEffect, useMemo, useState } from "react";
import { green, mutedLight, muted, panel2, border, monoFont } from "../theme.js";
import CornerBrackets from "./CornerBrackets.jsx";
import { useCexLiquidity } from "../hooks/useCexLiquidity.js";
import { useCompetitorLiquidity } from "../hooks/useCompetitorLiquidity.js";
import { useEtnPrice } from "../../hooks/useEtnPrice.js";
import { formatEtnAmount, formatUsdPrice } from "../utils/format.js";
import { ragOf } from "../utils/liquidityRating.js";

const POLL_INTERVAL_MS = 60000;

// ETN's total supply, from Gate.io's currency record for ETNM (total_supply 21,000,000,000).
const ETN_TOTAL_SUPPLY = 21_000_000_000;

const sectionLabelStyle = { fontFamily: monoFont, fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: muted, marginBottom: 10 };
const headerStyle = { fontFamily: monoFont, fontSize: 10, letterSpacing: 0.8, textTransform: "uppercase", color: muted };
const COLUMNS = "1.2fr 1fr 1.2fr 0.9fr 0.8fr 0.9fr";

function RatingBadge({ pct }) {
  const rag = ragOf(pct);
  if (!rag) return <span style={{ color: muted }}>—</span>;
  return (
    <span style={{ fontFamily: monoFont, fontWeight: 800, fontSize: 11, letterSpacing: 1, color: rag.color, border: `1px solid ${rag.color}`, borderRadius: 4, padding: "3px 8px" }}>
      {rag.label}
    </span>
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
      out.push({
        key: "ETN",
        symbol: "ETN",
        name: "Electroneum",
        marketCapUsd: etnUsdPrice != null ? etnUsdPrice * ETN_TOTAL_SUPPLY : null,
        forSaleEtn,
        forSalePct: (forSaleEtn / ETN_TOTAL_SUPPLY) * 100,
        venueCount: etn.venues.length,
      });
    }
    for (const c of competitors?.competitors || []) {
      out.push({
        key: c.symbol,
        symbol: c.symbol,
        name: c.name,
        marketCapUsd: c.marketCapUsd,
        forSaleEtn: c.forSaleEtn,
        forSalePct: c.forSalePct,
        venueCount: c.venues.length,
      });
    }
    return out;
  }, [etn, competitors, etnUsdPrice]);

  return (
    <div style={{ position: "relative", padding: 16, borderRadius: 4, background: panel2, border: `1px solid ${border}`, marginBottom: 24 }}>
      <CornerBrackets color={green} />
      <div style={sectionLabelStyle}>Chain Liquidity Comparison</div>
      <div style={{ fontSize: 12, color: mutedLight, marginBottom: 14, lineHeight: 1.5 }}>
        Each token's for-sale depth within ±{bandPct}% of mid, as a share of its total supply, read on the same five
        exchanges ETN is listed on (a token counts only the exchanges it's listed on). Our thresholds, not an industry
        standard: green at 1% or more, amber 0.1% to 1%, red below 0.1%.
      </div>

      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>
          {etn === undefined || competitors === null ? "Loading…" : "Comparison data isn't available yet."}
        </div>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: COLUMNS, gap: 8, paddingBottom: 8 }}>
            <div style={headerStyle}>Token</div>
            <div style={headerStyle}>Market cap</div>
            <div style={headerStyle}>For sale ±{bandPct}%</div>
            <div style={headerStyle}>% of supply</div>
            <div style={headerStyle}>Exchanges</div>
            <div style={headerStyle}>Rating</div>
          </div>
          {rows.map((r) => (
            <div key={r.key} style={{ display: "grid", gridTemplateColumns: COLUMNS, gap: 8, alignItems: "center", padding: "10px 0", borderTop: `1px solid ${border}`, fontSize: 12, color: "#fff" }}>
              <div>
                <div style={{ fontFamily: monoFont, fontWeight: 800 }}>{r.symbol}</div>
                <div style={{ fontSize: 10, color: muted }}>{r.name}</div>
              </div>
              <div>{r.marketCapUsd != null ? formatUsdPrice(r.marketCapUsd) : "—"}</div>
              <div>{r.forSaleEtn != null ? `${formatEtnAmount(r.forSaleEtn)} ${r.symbol}` : "—"}</div>
              <div>{r.forSalePct != null ? `${r.forSalePct.toFixed(3)}%` : "—"}</div>
              <div>{r.venueCount}</div>
              <div><RatingBadge pct={r.forSalePct} /></div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
