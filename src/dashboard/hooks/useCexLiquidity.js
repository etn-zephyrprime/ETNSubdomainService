import { useCallback } from "react";
import { r2ProxyUrl } from "../../config.js";

// backend/utils/cexLiquidity.js publishes, per CEX order book, how much ETN is for sale near the
// market price (see that file's header). Same no-fallback-on-failure pattern as the dashboard's other
// R2-backed hooks: a failed fetch resolves to null and the liquidity card just shows a message.
export function useCexLiquidity() {
  const getCexLiquidity = useCallback(async () => {
    try {
      const res = await fetch(r2ProxyUrl("cex-liquidity.json"));
      if (!res.ok) return null;
      const data = await res.json();
      return {
        venues: Array.isArray(data?.venues) ? data.venues : [],
        bandPct: data?.bandPct ?? null,
        sellableBandPct: data?.sellableBandPct ?? null,
        updatedAt: data?.updatedAt ?? null,
      };
    } catch (err) {
      console.warn("CEX liquidity fetch failed:", err.message);
      return null;
    }
  }, []);

  return { getCexLiquidity };
}
