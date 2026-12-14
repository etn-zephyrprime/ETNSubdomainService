import { useCallback } from "react";
import { r2ProxyUrl } from "../../config.js";

// backend/utils/competitorLiquidity.js publishes, for each competitor chain token, its for-sale depth
// on the same exchanges ETN is read on, as a share of its total supply. Same no-fallback-on-failure
// pattern as the dashboard's other R2-backed hooks: a failed fetch resolves to null.
export function useCompetitorLiquidity() {
  const getCompetitorLiquidity = useCallback(async () => {
    try {
      const res = await fetch(r2ProxyUrl("competitor-liquidity.json"));
      if (!res.ok) return null;
      const data = await res.json();
      return {
        bandPct: data?.bandPct ?? null,
        competitors: Array.isArray(data?.competitors) ? data.competitors : [],
        updatedAt: data?.updatedAt ?? null,
      };
    } catch (err) {
      console.warn("Competitor liquidity fetch failed:", err.message);
      return null;
    }
  }, []);

  return { getCompetitorLiquidity };
}
