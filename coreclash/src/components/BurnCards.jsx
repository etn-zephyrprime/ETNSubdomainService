import { ethers } from "ethers";
import { api } from "../lib/api.js";
import { usePolling } from "../lib/hooks.js";
import { TOKEN_LOGOS } from "../lib/config.js";
import { fmtAmount } from "../lib/format.js";

// CORE's fixed starting supply (the same constant Argus's burn card uses — not exposed on-chain).
const CORE_START_SUPPLY = 1_000_000;

/** "Total CORE / CLUB burned by Core Clash" — staked-game fees plus the league's weekly 5%, like Argus's cards. */
export function BurnCards() {
  const [data, error] = usePolling(() => api.burns(), 60_000, []);
  if (error && !data) return null; // a nice-to-have; never block the page
  const tokens = data?.tokens || [{ symbol: "CORE" }, { symbol: "CLUB" }];
  return (
    <div className="burn-cards">
      {tokens.map((t) => {
        const total = t.total != null ? BigInt(t.total) : null;
        const pct = t.symbol === "CORE" && total != null ? (Number(ethers.formatUnits(total, 18)) / CORE_START_SUPPLY) * 100 : null;
        return (
          <div key={t.symbol} className="burn-card">
            <div className="burn-head">
              {TOKEN_LOGOS[t.symbol] && <img src={TOKEN_LOGOS[t.symbol]} alt="" />}
              <span>Total {t.symbol} burned</span>
              <span className="burn-fire" aria-hidden="true">🔥</span>
            </div>
            <div className="burn-amount">
              {total == null ? "…" : `${fmtAmount(total, 18, 4)} ${t.symbol}`}
              {pct != null && <span className="muted small"> ({pct.toFixed(4)}% of supply)</span>}
            </div>
            <div className="muted small">
              {total == null
                ? "Loading…"
                : [
                    `${fmtAmount(t.staked, 18, 4)} from staked-game fees`,
                    `${fmtAmount(t.league, 18, 4)} from the weekly league`,
                    t.legacy && BigInt(t.legacy) > 0n ? `${fmtAmount(t.legacy, 18, 4)} from the original game` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </div>
            <div className="burn-foot muted small">
              {t.symbol === "CORE" ? "Destroyed for good — CORE's total supply goes down." : "Sent to the dead address — out of circulation for good."}
              {t.legacy && BigInt(t.legacy) > 0n ? " Includes the original Core Clash game." : " Since Core Clash relaunched."}
            </div>
          </div>
        );
      })}
    </div>
  );
}
