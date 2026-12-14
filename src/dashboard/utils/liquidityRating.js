import { green, orange, error as errorColor } from "../theme.js";

// Our own thresholds for a token's for-sale depth as a share of total supply. There's no published
// industry standard for this, so these are a judgement call and are labelled as such wherever shown.
export const RAG_THRESHOLDS = { greenPct: 1, amberPct: 0.1 };

export function ragOf(pct) {
  if (pct == null || !Number.isFinite(pct)) return null;
  if (pct >= RAG_THRESHOLDS.greenPct) return { label: "GREEN", color: green };
  if (pct >= RAG_THRESHOLDS.amberPct) return { label: "AMBER", color: orange };
  return { label: "RED", color: errorColor };
}

// The rating bar runs on a log scale from 0.001% to 10% of supply, so 0.1% and 1% sit at fixed points.
const GAUGE_MIN_PCT = 0.001;
const GAUGE_MAX_PCT = 10;
export function gaugePosition(pct) {
  const x = (Math.log10(Math.max(pct, GAUGE_MIN_PCT)) - Math.log10(GAUGE_MIN_PCT)) / (Math.log10(GAUGE_MAX_PCT) - Math.log10(GAUGE_MIN_PCT));
  return Math.min(Math.max(x, 0), 1) * 100;
}
