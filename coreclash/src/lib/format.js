import { ethers } from "ethers";
import { RARE_BACKGROUNDS } from "./config.js";

export const shortAddr = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const sameAddr = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isZero = (a) => !a || /^0x0{40}$/i.test(a);

/** "12.5" from a raw amount, trimmed to a sensible number of decimals. */
export function fmtAmount(raw, decimals = 18, maxDp = 4) {
  if (raw == null) return "—";
  const v = ethers.formatUnits(BigInt(String(raw).split(".")[0]), decimals);
  const [w, f = ""] = v.split(".");
  const frac = f.slice(0, maxDp).replace(/0+$/, "");
  return `${Number(w).toLocaleString("en-GB")}${frac ? `.${frac}` : ""}`;
}

export function fmtUsd18(raw) {
  if (raw == null) return "—";
  const n = Number(ethers.formatUnits(BigInt(String(raw)), 18));
  return n >= 0.01 ? `$${n.toFixed(2)}` : `$${Number(n.toPrecision(2))}`;
}

export function timeLeft(toMs, nowMs = Date.now()) {
  const s = Math.max(0, Math.floor((toMs - nowMs) / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function timeAgo(iso) {
  if (!iso) return "";
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const isRare = (bg) => RARE_BACKGROUNDS.some((r) => r.toLowerCase() === String(bg || "").toLowerCase());

export function trait(nft, name) {
  const a = (nft?.attributes || []).find((x) => String(x.trait_type || "").toLowerCase() === name.toLowerCase());
  return a ? Number(a.value) || 0 : 0;
}

/** Instant client-side version of the backend's team rules, for live feedback while picking. */
export function quickTeamCheck(team) {
  const picked = team.filter(Boolean);
  const names = new Map();
  const rares = new Map();
  for (const n of picked) {
    const base = String(n.name || "").replace(/\s*#\d+$/i, "").trim().toLowerCase();
    if (base) {
      if (names.has(base)) return { ok: false, reason: `Duplicate character: ${n.name}. Each character can only be used once.` };
      names.set(base, true);
    }
    const rare = RARE_BACKGROUNDS.find((r) => r.toLowerCase() === String(n.background || "").trim().toLowerCase());
    if (rare) {
      if (rares.has(rare)) return { ok: false, reason: `${rare} background used twice. Each rare background can only be used once.` };
      rares.set(rare, true);
    }
  }
  return { ok: true, reason: null };
}

export function factionOf(team, collections) {
  if (team.length !== 3 || team.some((n) => !n)) return null;
  const factions = team.map((n) => collections.find((c) => sameAddr(c.address, n.collection))?.faction);
  return factions.every((f) => f && f === factions[0]) ? factions[0] : null;
}
