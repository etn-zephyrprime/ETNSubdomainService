import React, { useEffect, useMemo, useState } from "react";
import { ethers } from "ethers";
import { green, orange, error as errorColor, mutedLight, muted, panel2, border, monoFont } from "../theme.js";
import StatCard from "./StatCard.jsx";
import CornerBrackets from "./CornerBrackets.jsx";
import { useCexLiquidity } from "../hooks/useCexLiquidity.js";
import { useTeamWallets } from "../hooks/useTeamWallets.js";
import { useEtnBridge } from "../hooks/useEtnBridge.js";
import { formatEtnAmount, formatUsdPrice, timeAgo } from "../utils/format.js";

const POLL_INTERVAL_MS = 60000;

// The live ETN bridge (backend/utils/etnBridge.js). Its balance is locked ETN, not liquidity, so it's
// excluded from the CEX total even if it's also tracked in cex_addresses.
const BRIDGE_PROXY_ADDRESS = "0xB7990022d3F22B6FB3afb626E05289ee3bf0AE62";

// ETN's total supply, from Gate.io's currency record for ETNM (total_supply 21,000,000,000).
const ETN_TOTAL_SUPPLY = 21_000_000_000;

// Our own thresholds for the sellable share of total supply. There's no published industry standard
// for this; the usual exchange depth benchmark is ±2%, and this card's rule is the wider ±5%.
const RAG_THRESHOLDS = { greenPct: 1, amberPct: 0.1 };

function ragOf(pct) {
  if (pct == null) return null;
  if (pct >= RAG_THRESHOLDS.greenPct) return { label: "GREEN", color: green };
  if (pct >= RAG_THRESHOLDS.amberPct) return { label: "AMBER", color: orange };
  return { label: "RED", color: errorColor };
}

const sectionLabelStyle = { fontFamily: monoFont, fontSize: 11, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: muted, marginBottom: 10 };

function etnOf(wei) {
  try {
    return parseFloat(ethers.formatEther(BigInt(wei || "0")));
  } catch {
    return 0;
  }
}

// Where Electroneum's liquidity actually stands: ETN the team could sell near market vs. ETN parked on
// exchanges as deposits, the bridge's locked ETN, and the team's own holdings. Built from the same
// published caches the CEX Balances and Team Wallets tabs already read, plus the live order book depth.
export default function CexLiquidityCard({ addresses, etnUsdPrice }) {
  const { getCexLiquidity } = useCexLiquidity();
  const { getTeamWallets } = useTeamWallets();
  const { getEtnBridge } = useEtnBridge();

  const [liquidity, setLiquidity] = useState(undefined); // undefined = loading, null = unavailable
  const [teamWallets, setTeamWallets] = useState(null);
  const [bridge, setBridge] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      getCexLiquidity().then((res) => { if (!cancelled) setLiquidity(res); });
      getTeamWallets().then((res) => { if (!cancelled) setTeamWallets(res.wallets); }).catch(() => {});
      getEtnBridge().then((res) => { if (!cancelled) setBridge(res); });
    };
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [getCexLiquidity, getTeamWallets, getEtnBridge]);

  const figures = useMemo(() => {
    const cexEtn = addresses
      .filter((a) => a.address.toLowerCase() !== BRIDGE_PROXY_ADDRESS.toLowerCase())
      .reduce((sum, a) => sum + etnOf(a.balance), 0);
    const venues = liquidity?.venues || [];
    const forSaleEtn = venues.reduce((sum, v) => sum + v.askEtn, 0);
    const forSaleUsdt = venues.reduce((sum, v) => sum + v.askUsdt, 0);
    const sellableEtn = venues.length ? Math.min(cexEtn, forSaleEtn) : null;
    const idleEtn = sellableEtn == null ? null : Math.max(cexEtn - sellableEtn, 0);
    const teamEtn = teamWallets ? teamWallets.reduce((sum, w) => sum + etnOf(w.balance), 0) : null;
    return {
      cexEtn,
      forSaleEtn: venues.length ? forSaleEtn : null,
      forSaleUsdt: venues.length ? forSaleUsdt : null,
      sellableEtn,
      sellablePct: sellableEtn == null ? null : (sellableEtn / ETN_TOTAL_SUPPLY) * 100,
      forSalePct: venues.length ? (forSaleEtn / ETN_TOTAL_SUPPLY) * 100 : null,
      idleEtn,
      teamEtn,
      coverage: sellableEtn > 0 && teamEtn != null ? teamEtn / sellableEtn : null,
    };
  }, [addresses, liquidity, teamWallets]);

  const usd = (etn) => (etnUsdPrice != null && etn != null ? formatUsdPrice(etn * etnUsdPrice) : undefined);
  const rag = ragOf(figures.sellablePct);
  const bandPct = liquidity?.bandPct ?? 5;
  const cur = bridge?.current;

  return (
    <div style={{ position: "relative", padding: 16, borderRadius: 4, background: panel2, border: `1px solid ${border}`, marginBottom: 24 }}>
      <CornerBrackets color={green} />
      <div style={sectionLabelStyle}>Liquidity Position</div>
      <div style={{ fontSize: 12, color: mutedLight, marginBottom: 14, lineHeight: 1.5 }}>
        Sellable now is the smaller of ETN on tracked exchange addresses and ETN for sale within ±{bandPct}% of the
        market price on the order books we read. The rest of an exchange balance is treated as idle deposits.
      </div>

      {rag && liquidity && (
        <div style={{ fontSize: 12, color: mutedLight, marginBottom: 14, lineHeight: 1.5 }}>
          Liquidity rating: <span style={{ color: rag.color, fontWeight: 800 }}>{rag.label}</span> — {figures.sellablePct.toFixed(3)}% of total supply sellable within ±{bandPct}%.
          Our thresholds (not an industry standard): green at 1% or more, amber 0.1% to 1%, red below 0.1%.
        </div>
      )}

      {liquidity === undefined ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>Loading…</div>
      ) : liquidity === null ? (
        <div style={{ fontSize: 12, color: muted, padding: "10px 0" }}>Order book data isn't available yet.</div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14 }}>
          <StatCard
            label="Sellable Now"
            value={`${formatEtnAmount(figures.sellableEtn)} ETN`}
            sub={[usd(figures.sellableEtn), figures.sellablePct != null ? `${figures.sellablePct.toFixed(3)}% of supply` : null].filter(Boolean).join(" · ") || undefined}
          />
          <StatCard
            label="For Sale Near Market"
            value={`${formatEtnAmount(figures.forSaleEtn)} ETN`}
            sub={[figures.forSaleUsdt != null ? `${formatUsdPrice(figures.forSaleUsdt)} on the books` : null, figures.forSalePct != null ? `${figures.forSalePct.toFixed(3)}% of supply` : null].filter(Boolean).join(" · ") || undefined}
          />
          <StatCard
            label="Idle on Exchanges"
            value={`${formatEtnAmount(figures.idleEtn)} ETN`}
            sub={figures.cexEtn > 0 && figures.idleEtn != null ? `${((figures.idleEtn / figures.cexEtn) * 100).toFixed(1)}% of CEX balances` : undefined}
          />
          <StatCard
            label="Team Wallets"
            value={figures.teamEtn == null ? "Loading…" : `${formatEtnAmount(figures.teamEtn)} ETN`}
            sub={figures.coverage != null ? `${figures.coverage.toFixed(1)}× the sellable depth` : undefined}
          />
        </div>
      )}

      {cur && (
        <div style={{ fontSize: 12, color: mutedLight, lineHeight: 1.6 }}>
          Bridge: <span style={{ color: "#fff", fontWeight: 700 }}>{formatEtnAmount(cur.migratedEtn)} ETN</span> migrated in total,{" "}
          <span style={{ color: "#fff", fontWeight: 700 }}>{formatEtnAmount(cur.balanceEtn)} ETN</span> still locked in the bridge (not counted as liquidity).
        </div>
      )}

      {liquidity && (
        <div style={{ fontSize: 11, color: mutedLight, marginTop: 10 }}>
          {liquidity.venues.map((v) => (
            <div key={v.id}>
              {v.name}: {formatEtnAmount(v.askEtn)} ETN for sale · mid {formatUsdPrice(v.midPrice)}
            </div>
          ))}
          {liquidity.updatedAt && <div style={{ marginTop: 4 }}>Order books updated {timeAgo(liquidity.updatedAt)}</div>}
        </div>
      )}
    </div>
  );
}
