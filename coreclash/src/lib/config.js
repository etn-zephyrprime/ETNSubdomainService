// Core Clash V2 frontend config. Contract addresses, tokens, collections and fees all come from the
// backend's GET /api/coreclash/config (which reads them live from the contract), so a redeploy or a
// config change on-chain never needs a frontend rebuild. Only chain plumbing lives here.
const env = import.meta.env || {}; // undefined outside Vite (node --test)

export const CHAIN_ID = env.VITE_CHAIN_ID ? parseInt(env.VITE_CHAIN_ID, 10) : 52014;
export const RPC_URL = env.VITE_RPC_URL || "https://rpc.ankr.com/electroneum";
export const EXPLORER_BASE_URL = env.VITE_EXPLORER_BASE_URL || "https://blockexplorer.electroneum.com";
export const REOWN_PROJECT_ID = env.VITE_REOWN_PROJECT_ID || "146ee334d324044083b6427d4bbf9202";
/** Same-origin: vercel.json (and vite's dev proxy) forward /api to the Planet Zephyros backend. */
export const API_BASE = env.VITE_API_BASE || "/api/coreclash";

export const AUTH_PURPOSE = "Core Clash"; // must match the backend's CORE_CLASH_AUTH_PURPOSE
export const RARE_BACKGROUNDS = ["Gold", "Silver", "Verdant Green", "Rose Gold", "Aether Purple"];

export const TOKEN_LOGOS = { CORE: "/img/CORE.png", CLUB: "/img/CLUB.png" };
export const COLLECTION_BANNERS = {
  VKIN: "/img/VerdantKinBanner.webp",
  VQLE: "/img/QueenBanner.webp",
  SCIONS: "/img/AetherScionsBanner.webp",
};

export const LINKS = {
  telegram: "https://t.me/PlanetZephyros",
  x: "https://x.com/PlanetZephyros",
  nameService: "https://nameservice.planetzephyros.xyz",
  dashboard: "https://dashboard.planetzephyros.xyz",
  horkos: "https://horkos.planetzephyros.xyz",
};
