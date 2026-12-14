import { useCallback } from "react";
import { r2ProxyUrl } from "../../config.js";

// backend/utils/cexLiquidity.js records one ETN liquidity reading per UTC hour (see that file's
// recordHourlyPoint). Same no-fallback-on-failure pattern as the dashboard's other R2-backed hooks:
// a failed fetch resolves to null and the history chart just shows a message.
export function useCexLiquidityHistory() {
  const getCexLiquidityHistory = useCallback(async () => {
    try {
      const res = await fetch(r2ProxyUrl("cex-liquidity-history.json"));
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data?.points) ? data.points : [];
    } catch (err) {
      console.warn("CEX liquidity history fetch failed:", err.message);
      return null;
    }
  }, []);

  return { getCexLiquidityHistory };
}
