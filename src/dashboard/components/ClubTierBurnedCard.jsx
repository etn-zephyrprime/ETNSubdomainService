import React, { useState, useEffect, useCallback } from "react";
import DashboardPanel from "../premium/components/DashboardPanel.jsx";
import { usePremiumSubscription } from "../../hooks/usePremiumSubscription.js";
import { formatEtnBalance } from "../utils/format.js";
import { green, greenGlow, mutedLight, error as errorColor } from "../theme.js";

const POLL_INTERVAL_MS = 30000;

// Lifetime CLUB burned through ArgusV2's own split (PnL statements and Core Tier revenue). CLUB
// burned anywhere else isn't counted. No supply figure is shown, since CLUB's total supply isn't
// read on-chain here.
export default function ClubTierBurnedCard() {
  const { getTotalClubBurned } = usePremiumSubscription();

  const [totalBurned, setTotalBurned] = useState(null);
  const [burnedError, setBurnedError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const value = await getTotalClubBurned();
      setTotalBurned(value);
      setBurnedError(null);
    } catch (err) {
      console.error("Failed to load ArgusV2 total CLUB burned:", err);
      setBurnedError("Couldn't load total CLUB burned");
    }
  }, [getTotalClubBurned]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  return (
    <DashboardPanel style={{ width: "100%", maxWidth: 600, margin: "16px auto 0", boxSizing: "border-box" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <img src="/token-logos/CLUB.png" alt="CLUB" style={{ width: 22, height: 22, objectFit: "contain" }} />
        <div style={{ fontSize: 13, fontWeight: 800, letterSpacing: 0.6, textTransform: "uppercase", color: "#fff" }}>
          Total CLUB Burned
        </div>
      </div>

      {burnedError ? (
        <div style={{ fontSize: 12, color: errorColor }}>{burnedError}</div>
      ) : (
        <div style={{ fontSize: 26, fontWeight: 900, color: green, textShadow: `0 0 12px ${greenGlow}` }}>
          {totalBurned === null ? "Loading…" : `${formatEtnBalance(totalBurned)} CLUB`}
        </div>
      )}
      <div style={{ fontSize: 11, color: mutedLight, marginTop: 6 }}>
        Lifetime CLUB burned through ArgusV2 (PnL statement and Core Tier revenue splits).
      </div>
    </DashboardPanel>
  );
}
