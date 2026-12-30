// backend/services/coreClash/battleCard.js
//
// The picture posted to Telegram when a Core Clash battle finishes: both teams side by side, "VS" in the
// middle with the round score, and a gold WINNER banner under the winning team (DRAW for a tie, FORFEIT
// under a player 1 who never revealed). Same look as the game site / Argus: near-black green background,
// green + blue glow, Orbitron headings, green corner brackets.
//
// renderBattleCard() never throws for a missing/slow NFT image — that card is drawn as a placeholder — so
// one dead IPFS gateway can't cost the announcement. Images are cached in memory (small, capped).
import path from "path";
import { fileURLToPath } from "url";
import { createCanvas, loadImage, registerFont } from "canvas";
import { httpCandidates } from "./metadata.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FONTS = path.join(here, "..", "..", "fonts");
const ASSETS = path.join(here, "..", "..", "assets");
try {
  registerFont(path.join(FONTS, "Orbitron-Bold.ttf"), { family: "CC Orbitron", weight: "bold" });
  registerFont(path.join(FONTS, "Exo2-Bold.ttf"), { family: "CC Exo", weight: "bold" });
} catch (err) {
  console.warn("⚠️  [CoreClash V2] battle card fonts failed to load:", err.message);
}

export const CARD_W = 1280;
export const CARD_H = 620;
const GREEN = "#18bb1a";
const BLUE = "#3ea6ff";
const GOLD = "#e8bf4c";
const IMAGE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- images

const imageCache = new Map(); // url -> Image (insertion-ordered, capped)
const IMAGE_CACHE_MAX = 60;
let logoPromise = null;

async function fetchImage(uri) {
  if (!uri) return null;
  if (imageCache.has(uri)) return imageCache.get(uri);
  for (const url of httpCandidates(uri)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
      if (!res.ok) continue;
      const img = await loadImage(Buffer.from(await res.arrayBuffer()));
      imageCache.set(uri, img);
      if (imageCache.size > IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value);
      return img;
    } catch {
      /* next gateway */
    }
  }
  return null;
}

function coreClashLogo() {
  logoPromise ??= loadImage(path.join(ASSETS, "CoreClashLogo.png")).catch(() => null);
  return logoPromise;
}

// ---------------------------------------------------------------- drawing helpers

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function glow(ctx, x, y, r, color) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

function brackets(ctx, x, y, w, h, color = GREEN, len = 18) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x, y + len); ctx.lineTo(x, y); ctx.lineTo(x + len, y);
  ctx.moveTo(x + w - len, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - len);
  ctx.stroke();
}

function fitText(ctx, text, maxWidth) {
  let t = String(text ?? "");
  if (ctx.measureText(t).width <= maxWidth) return t;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxWidth) t = t.slice(0, -1);
  return t + "…";
}

function glowText(ctx, text, x, y, color, blur) {
  ctx.save();
  ctx.shadowColor = color;
  for (const b of blur) {
    ctx.shadowBlur = b;
    ctx.fillText(text, x, y);
  }
  ctx.restore();
}

// Draws a cover-cropped image into a rounded square.
function drawCover(ctx, img, x, y, size, radius) {
  ctx.save();
  roundRect(ctx, x, y, size, size, radius);
  ctx.clip();
  const s = Math.max(size / img.width, size / img.height);
  const w = img.width * s, h = img.height * s;
  ctx.drawImage(img, x + (size - w) / 2, y + (size - h) / 2, w, h);
  ctx.restore();
}

function drawCard(ctx, nft, img, x, y, size, { dim, hidden }) {
  ctx.save();
  if (dim) ctx.globalAlpha = 0.45;
  ctx.fillStyle = "#101512";
  roundRect(ctx, x, y, size, size, 10);
  ctx.fill();
  if (img && !hidden) {
    drawCover(ctx, img, x, y, size, 10);
  } else {
    ctx.fillStyle = "#3a4a3f";
    ctx.font = `bold ${hidden ? 72 : 44}px "CC Orbitron"`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(hidden ? "?" : "NFT", x + size / 2, y + size / 2 + 4);
  }
  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.lineWidth = 2;
  roundRect(ctx, x, y, size, size, 10);
  ctx.stroke();
  // name under the card
  ctx.fillStyle = "#cfd8d2";
  ctx.font = `bold 17px "CC Exo"`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const label = hidden ? "Hidden" : nft?.name || (nft?.tokenId != null ? `#${nft.tokenId}` : "");
  ctx.fillText(fitText(ctx, label, size + 6), x + size / 2, y + size + 10);
  ctx.restore();
}

function banner(ctx, text, cx, y, color, textColor = "#0a0d0b") {
  ctx.save();
  ctx.font = `bold 30px "CC Orbitron"`;
  const w = ctx.measureText(text).width + 64;
  ctx.shadowColor = color;
  ctx.shadowBlur = 28;
  ctx.fillStyle = color;
  roundRect(ctx, cx - w / 2, y, w, 52, 6);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.fillStyle = textColor;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, cx, y + 28);
  ctx.restore();
}

// ---------------------------------------------------------------- the card

/**
 * @param {object} p
 * @param {string} p.title         e.g. "LEAGUE BATTLE #12"
 * @param {string} p.subtitle      e.g. "100 CORE pot" / "+1 league win"
 * @param {{name:string, nfts:Array<{name?:string, image?:string, tokenId?:string}>|null}} p.left   player 1
 * @param {{name:string, nfts:Array<...>|null}} p.right  player 2
 * @param {"left"|"right"|"tie"} p.winner
 * @param {string|null} p.score    e.g. "2 – 1" (rounds), null to omit
 * @param {"left"|"right"|null} p.forfeit  side that forfeited (its team may be hidden)
 * @returns {Promise<Buffer>} PNG
 */
export async function renderBattleCard({ title, subtitle, left, right, winner, score = null, forfeit = null }) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");

  // background: the Argus near-black green with green (left) and blue (right) glow pools
  const bg = ctx.createRadialGradient(CARD_W / 2, -80, 50, CARD_W / 2, -80, CARD_W);
  bg.addColorStop(0, "#0c1512");
  bg.addColorStop(0.5, "#070d0a");
  bg.addColorStop(1, "#050908");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  glow(ctx, 160, 140, 420, "rgba(24,187,26,0.22)");
  glow(ctx, CARD_W - 160, 140, 400, "rgba(0,198,255,0.16)");
  const winX = winner === "left" ? 290 : winner === "right" ? CARD_W - 290 : null;
  if (winX) glow(ctx, winX, 360, 340, "rgba(232,191,76,0.14)");

  // header: logo + title + subtitle
  const logo = await coreClashLogo();
  if (logo) ctx.drawImage(logo, 36, 22, 76, 76);
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold 34px "CC Orbitron"`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  glowText(ctx, title, 128, 50, "rgba(24,187,26,0.9)", [4, 14]);
  if (subtitle) {
    ctx.font = `bold 22px "CC Exo"`;
    ctx.fillStyle = "#9a9a9a";
    ctx.fillText(subtitle, 130, 86);
  }
  ctx.textAlign = "right";
  ctx.font = `bold 16px "CC Orbitron"`;
  ctx.fillStyle = GREEN;
  ctx.fillText("CORE CLASH", CARD_W - 40, 50);
  ctx.fillStyle = "#6f7a73";
  ctx.font = `bold 15px "CC Exo"`;
  ctx.fillText("coreclash.planetzephyros.xyz", CARD_W - 40, 76);

  // team panels
  const panelY = 128, panelH = 452, panelW = 500; // 200px gap in the middle for VS
  const sides = [
    { key: "left", x: 40, player: left, accent: GREEN },
    { key: "right", x: CARD_W - 40 - panelW, player: right, accent: BLUE },
  ];
  const images = await Promise.all(
    sides.map((s) => Promise.all((s.player?.nfts || [null, null, null]).slice(0, 3).map((n) => fetchImage(n?.image))))
  );

  sides.forEach((s, si) => {
    const isWinner = winner === s.key;
    const isLoser = winner !== "tie" && !isWinner;
    ctx.save();
    ctx.fillStyle = "rgba(15,15,15,0.82)";
    roundRect(ctx, s.x, panelY, panelW, panelH, 6);
    ctx.fill();
    ctx.strokeStyle = isWinner ? GOLD : "#2b2f2c";
    ctx.lineWidth = isWinner ? 3 : 1.5;
    if (isWinner) { ctx.shadowColor = GOLD; ctx.shadowBlur = 22; }
    roundRect(ctx, s.x, panelY, panelW, panelH, 6);
    ctx.stroke();
    ctx.restore();
    brackets(ctx, s.x - 1, panelY - 1, panelW + 2, panelH + 2, isWinner ? GOLD : s.accent);

    // player label + name
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `bold 14px "CC Orbitron"`;
    ctx.fillStyle = s.accent;
    ctx.fillText(s.key === "left" ? "PLAYER 1" : "PLAYER 2", s.x + panelW / 2, panelY + 40);
    ctx.font = `bold 32px "CC Exo"`;
    ctx.fillStyle = isLoser ? "#8a918c" : "#ffffff";
    ctx.fillText(fitText(ctx, s.player?.name || "Unknown", panelW - 40), s.x + panelW / 2, panelY + 82);

    // three cards
    const size = 142, gap = 14;
    const startX = s.x + (panelW - (size * 3 + gap * 2)) / 2;
    const hidden = !s.player?.nfts;
    for (let i = 0; i < 3; i++) {
      drawCard(ctx, s.player?.nfts?.[i], images[si][i], startX + i * (size + gap), panelY + 112, size, { dim: isLoser, hidden });
    }

    // result banner under the team
    const by = panelY + panelH - 84;
    if (isWinner) banner(ctx, "WINNER", s.x + panelW / 2, by, GOLD);
    else if (forfeit === s.key) banner(ctx, "FORFEIT", s.x + panelW / 2, by, "#3a2020", "#ff6b6b");
    else if (winner === "tie") banner(ctx, "DRAW", s.x + panelW / 2, by, "#1d2a22", "#cfd8d2");
  });

  // VS in the middle
  const cx = CARD_W / 2, cy = panelY + 190;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `bold 84px "CC Orbitron"`;
  ctx.fillStyle = "#ffffff";
  glowText(ctx, "VS", cx, cy, "rgba(24,187,26,0.95)", [6, 22, 48]);
  if (score) {
    ctx.font = `bold 26px "CC Orbitron"`;
    ctx.fillStyle = "#cfd8d2";
    ctx.fillText(score, cx, cy + 82);
    ctx.font = `bold 13px "CC Orbitron"`;
    ctx.fillStyle = "#6f7a73";
    ctx.fillText("ROUNDS", cx, cy + 112);
  }

  return canvas.toBuffer("image/png");
}

// ---------------------------------------------------------------- from a game row

/** "2 – 1" from the resolver's stored battle, or null when there were no rounds (forfeit / rule break). */
export function roundScore(battle) {
  const rounds = battle?.roundResults;
  if (!Array.isArray(rounds) || rounds.length === 0) return null;
  const p1 = rounds.filter((r) => r.winner === "player1").length;
  const p2 = rounds.filter((r) => r.winner === "player2").length;
  return `${p1} – ${p2}`;
}
