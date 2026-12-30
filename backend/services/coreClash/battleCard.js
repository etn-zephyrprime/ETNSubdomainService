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

// ---------------------------------------------------------------- shared layout

/** The Argus near-black green with green (left) and blue (right) glow pools, plus an optional extra glow. */
function drawBackdrop(ctx, extraGlow = null) {
  const bg = ctx.createRadialGradient(CARD_W / 2, -80, 50, CARD_W / 2, -80, CARD_W);
  bg.addColorStop(0, "#0c1512");
  bg.addColorStop(0.5, "#070d0a");
  bg.addColorStop(1, "#050908");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_W, ctx.canvas.height); // the result card grows when it shows round stats
  glow(ctx, 160, 140, 420, "rgba(24,187,26,0.22)");
  glow(ctx, CARD_W - 160, 140, 400, "rgba(0,198,255,0.16)");
  if (extraGlow) glow(ctx, extraGlow.x, extraGlow.y ?? 360, 340, extraGlow.color);
}

/** Logo + glowing title + subtitle on the left, CORE CLASH + site on the right. */
async function drawHeader(ctx, title, subtitle) {
  const logo = await coreClashLogo();
  if (logo) ctx.drawImage(logo, 30, 22, 114, 76); // the logo is 3:2 — keep its shape
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold 34px "CC Orbitron"`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  glowText(ctx, title, 158, 50, "rgba(24,187,26,0.9)", [4, 14]);
  if (subtitle) {
    ctx.font = `bold 22px "CC Exo"`;
    ctx.fillStyle = "#9a9a9a";
    ctx.fillText(fitText(ctx, subtitle, 740), 160, 86);
  }
  ctx.textAlign = "right";
  ctx.font = `bold 16px "CC Orbitron"`;
  ctx.fillStyle = GREEN;
  ctx.fillText("CORE CLASH", CARD_W - 40, 50);
  ctx.fillStyle = "#6f7a73";
  ctx.font = `bold 15px "CC Exo"`;
  ctx.fillText("coreclash.planetzephyros.xyz", CARD_W - 40, 76);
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
export async function renderBattleCard({ title, subtitle, left, right, winner, score = null, forfeit = null, rounds = null, bonus = null }) {
  const showRounds = Array.isArray(rounds) && rounds.length > 0;
  const canvas = createCanvas(CARD_W, showRounds ? CARD_H + ROUNDS_H : CARD_H);
  const ctx = canvas.getContext("2d");
  const winX = winner === "left" ? 290 : winner === "right" ? CARD_W - 290 : null;
  drawBackdrop(ctx, winX ? { x: winX, color: "rgba(232,191,76,0.14)" } : null);
  await drawHeader(ctx, title, subtitle);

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

  if (showRounds) drawRounds(ctx, CARD_H, rounds, bonus);
  return canvas.toBuffer("image/png");
}

// ---------------------------------------------------------------- round-by-round stats (result card)

const ROUND_ROW_H = 96, ROUND_GAP = 12;
export const ROUNDS_H = 64 + 3 * ROUND_ROW_H + 2 * ROUND_GAP + 36;
const STAT_KEYS = [["ATK", 0], ["DEF", 1], ["VIT", 2], ["AGI", 3], ["CORE", 4]];

/** One side of a round row: NFT name, its five stats, and the CORE it had left (nearest the centre). */
function drawRoundSide(ctx, x, y, w, side, mirror, { won, dim }) {
  ctx.save();
  ctx.fillStyle = won ? "rgba(232,191,76,0.08)" : "rgba(15,15,15,0.82)";
  roundRect(ctx, x, y, w, ROUND_ROW_H, 6);
  ctx.fill();
  ctx.strokeStyle = won ? GOLD : "#2b2f2c";
  ctx.lineWidth = won ? 2 : 1.5;
  roundRect(ctx, x, y, w, ROUND_ROW_H, 6);
  ctx.stroke();
  ctx.restore();

  const coreW = 128;
  const coreX = mirror ? x : x + w - coreW; // the CORE-left box sits on the inner edge
  const statsX = mirror ? x + coreW : x;
  const statsW = w - coreW;

  // name
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = mirror ? "right" : "left";
  ctx.font = `bold 20px "CC Exo"`;
  ctx.fillStyle = dim ? "#8a918c" : "#ffffff";
  const nameX = mirror ? statsX + statsW - 20 : statsX + 20;
  ctx.fillText(fitText(ctx, side.name || "Unknown", statsW - 40), nameX, y + 30);

  // five stats
  const cellW = (statsW - 40) / 5;
  STAT_KEYS.forEach(([label, idx], i) => {
    const col = i; // same stat order on both sides, so rounds compare column by column
    const cx = statsX + 20 + col * cellW + cellW / 2;
    ctx.textAlign = "center";
    ctx.font = `bold 11px "CC Orbitron"`;
    ctx.fillStyle = "#6f7a73";
    ctx.fillText(label, cx, y + 56);
    ctx.font = `bold 22px "CC Orbitron"`;
    ctx.fillStyle = label === "CORE" ? GREEN : dim ? "#9aa39d" : "#ffffff";
    ctx.fillText(String(side.traits?.[idx] ?? "–"), cx, y + 84);
  });

  // core left after damage
  ctx.strokeStyle = "#2b2f2c";
  ctx.lineWidth = 1;
  ctx.beginPath();
  const lineX = mirror ? coreX + coreW : coreX;
  ctx.moveTo(lineX, y + 14);
  ctx.lineTo(lineX, y + ROUND_ROW_H - 14);
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.font = `bold 11px "CC Orbitron"`;
  ctx.fillStyle = "#6f7a73";
  ctx.fillText("CORE LEFT", coreX + coreW / 2, y + 30);
  ctx.font = `bold 34px "CC Orbitron"`;
  ctx.fillStyle = won ? GOLD : dim ? "#9aa39d" : "#ffffff";
  ctx.fillText(String(side.coreLeft), coreX + coreW / 2, y + 68);
  ctx.font = `bold 12px "CC Exo"`;
  ctx.fillStyle = "#6f7a73";
  ctx.fillText(`took ${side.damage} dmg`, coreX + coreW / 2, y + 86);
}

/**
 * rounds: [{ left: { name, traits:[atk,def,vit,agi,core], coreLeft, damage }, right: {…}, winner: "left"|"right"|"tie", tiebreak }]
 * bonus: { left: "KIN" | null, right: "SCIONS" | null } — faction bonus (+10% Attack, already in the stats)
 */
function drawRounds(ctx, top, rounds, bonus) {
  const x = 40, w = CARD_W - 80, centerW = 160;
  const sideW = (w - centerW) / 2;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.font = `bold 15px "CC Orbitron"`;
  ctx.fillStyle = GREEN;
  ctx.fillText("ROUND BY ROUND", x, top + 26);
  ctx.font = `bold 15px "CC Exo"`;
  ctx.fillStyle = "#9aa39d";
  ctx.fillText("Damage = their ATK + AGI − your DEF + VIT.  Most CORE left wins the round.", x + 190, top + 26);
  const bonusText = (b) => (b ? `${b} faction bonus: +10% ATK` : "");
  ctx.font = `bold 13px "CC Exo"`;
  ctx.fillStyle = GOLD;
  if (bonus?.left) ctx.fillText(bonusText(bonus.left), x, top + 50);
  ctx.textAlign = "right";
  if (bonus?.right) ctx.fillText(bonusText(bonus.right), x + w, top + 50);

  rounds.slice(0, 3).forEach((r, i) => {
    const y = top + 64 + i * (ROUND_ROW_H + ROUND_GAP);
    drawRoundSide(ctx, x, y, sideW, r.left, false, { won: r.winner === "left", dim: r.winner === "right" });
    drawRoundSide(ctx, x + sideW + centerW, y, sideW, r.right, true, { won: r.winner === "right", dim: r.winner === "left" });
    const cx = x + sideW + centerW / 2;
    ctx.textAlign = "center";
    ctx.font = `bold 13px "CC Orbitron"`;
    ctx.fillStyle = "#6f7a73";
    ctx.fillText(`ROUND ${i + 1}`, cx, y + 28);
    const label = r.winner === "left" ? "P1 WINS" : r.winner === "right" ? "P2 WINS" : "DRAW";
    ctx.font = `bold 20px "CC Orbitron"`;
    ctx.fillStyle = r.winner === "tie" ? "#cfd8d2" : GOLD;
    ctx.fillText(label, cx, y + 60);
    if (r.tiebreak && r.winner !== "tie") {
      ctx.font = `bold 12px "CC Exo"`;
      ctx.fillStyle = "#9aa39d";
      ctx.fillText("on total stats", cx, y + 82);
    }
  });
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

// ---------------------------------------------------------------- created / joined (no NFT artwork)

const PANEL_Y = 128, PANEL_H = 452, PANEL_W = 500;
const SIDE_X = { left: 40, right: CARD_W - 40 - PANEL_W };

/** A team panel with three locked "?" slots — never any NFT art (teams stay private on these cards). */
function drawHiddenPanel(ctx, key, { label, name, accent, note, dashed = false, highlight = null }) {
  const x = SIDE_X[key];
  ctx.save();
  ctx.fillStyle = "rgba(15,15,15,0.82)";
  roundRect(ctx, x, PANEL_Y, PANEL_W, PANEL_H, 6);
  ctx.fill();
  ctx.strokeStyle = highlight || "#2b2f2c";
  ctx.lineWidth = highlight ? 3 : 1.5;
  if (dashed) ctx.setLineDash([12, 10]);
  if (highlight) { ctx.shadowColor = highlight; ctx.shadowBlur = 22; }
  roundRect(ctx, x, PANEL_Y, PANEL_W, PANEL_H, 6);
  ctx.stroke();
  ctx.restore();
  if (!dashed) brackets(ctx, x - 1, PANEL_Y - 1, PANEL_W + 2, PANEL_H + 2, highlight || accent);

  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.font = `bold 14px "CC Orbitron"`;
  ctx.fillStyle = accent;
  ctx.fillText(label, x + PANEL_W / 2, PANEL_Y + 40);
  ctx.font = `bold 32px "CC Exo"`;
  ctx.fillStyle = dashed ? "#8a918c" : "#ffffff";
  ctx.fillText(fitText(ctx, name, PANEL_W - 40), x + PANEL_W / 2, PANEL_Y + 82);

  const size = 142, gap = 14;
  const startX = x + (PANEL_W - (size * 3 + gap * 2)) / 2;
  for (let i = 0; i < 3; i++) {
    const cx = startX + i * (size + gap), cy = PANEL_Y + 112;
    ctx.save();
    ctx.fillStyle = "#101512";
    roundRect(ctx, cx, cy, size, size, 10);
    ctx.fill();
    ctx.strokeStyle = dashed ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.14)";
    ctx.lineWidth = 2;
    if (dashed) ctx.setLineDash([8, 8]);
    roundRect(ctx, cx, cy, size, size, 10);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = dashed ? "#26302a" : "#3a4a3f";
    ctx.font = `bold ${dashed ? 64 : 72}px "CC Orbitron"`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(dashed ? "+" : "?", cx + size / 2, cy + size / 2 + 4);
  }
  if (note) {
    ctx.fillStyle = "#9aa39d";
    ctx.font = `bold 19px "CC Exo"`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(fitText(ctx, note, PANEL_W - 40), x + PANEL_W / 2, PANEL_Y + 274);
  }
}

/** Stake / entry amount, centred at (cx, y). Text only — no token logos (the CLUB logo is a character
 *  portrait, and these cards carry no character art at all). */
async function drawStake(ctx, { label = "STAKE", text }, cx, y, size = 34) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `bold 13px "CC Orbitron"`;
  ctx.fillStyle = "#6f7a73";
  ctx.fillText(label, cx, y - size / 2 - 14);
  ctx.font = `bold ${size}px "CC Orbitron"`;
  ctx.fillStyle = "#ffffff";
  glowText(ctx, text, cx, y + 6, "rgba(24,187,26,0.6)", [8]);
}

function drawVs(ctx, under = null) {
  const cx = CARD_W / 2, cy = PANEL_Y + 190;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `bold 84px "CC Orbitron"`;
  ctx.fillStyle = "#ffffff";
  glowText(ctx, "VS", cx, cy, "rgba(24,187,26,0.95)", [6, 22, 48]);
  if (under) {
    ctx.font = `bold 13px "CC Orbitron"`;
    ctx.fillStyle = "#6f7a73";
    ctx.fillText(under, cx, cy + 82);
  }
}

/**
 * New game: player 1's hidden team on the left, an open "your team here" slot on the right.
 * @param {{title:string, subtitle?:string, player:string, stakes:{label?:string,text:string}, cta?:string}} p
 * @returns {Promise<Buffer>} PNG
 */
export async function renderCreatedCard({ title, subtitle, player, stakes, cta = "JOIN THE BATTLE" }) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  drawBackdrop(ctx);
  await drawHeader(ctx, title, subtitle);
  drawHiddenPanel(ctx, "left", { label: "CHALLENGER", name: player, accent: GREEN, note: "Team locked in and hidden" });
  drawHiddenPanel(ctx, "right", { label: "OPPONENT", name: "Waiting for a challenger…", accent: BLUE, dashed: true, note: "Pick your 3 and take them on" });
  drawVs(ctx);
  await drawStake(ctx, stakes, SIDE_X.left + PANEL_W / 2, PANEL_Y + PANEL_H - 58);
  banner(ctx, cta, SIDE_X.right + PANEL_W / 2, PANEL_Y + PANEL_H - 84, GREEN);
  return canvas.toBuffer("image/png");
}

/**
 * Game joined: both players, both teams hidden on the card (no NFT art), battle under way.
 * @param {{title:string, subtitle?:string, left:string, right:string, leftStake:{label?,text}, rightStake:{label?,text}}} p
 * @returns {Promise<Buffer>} PNG
 */
export async function renderJoinedCard({ title, subtitle, left, right, leftStake, rightStake }) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  drawBackdrop(ctx, { x: CARD_W / 2, y: 320, color: "rgba(24,187,26,0.12)" });
  await drawHeader(ctx, title, subtitle);
  drawHiddenPanel(ctx, "left", { label: "PLAYER 1", name: left, accent: GREEN, note: "Team locked in" });
  drawHiddenPanel(ctx, "right", { label: "PLAYER 2", name: right, accent: BLUE, note: "Team locked in" });
  drawVs(ctx, "BATTLE UNDER WAY");
  await drawStake(ctx, leftStake, SIDE_X.left + PANEL_W / 2, PANEL_Y + PANEL_H - 58);
  await drawStake(ctx, rightStake, SIDE_X.right + PANEL_W / 2, PANEL_Y + PANEL_H - 58);
  return canvas.toBuffer("image/png");
}

// ---------------------------------------------------------------- league standings (text + shapes only)

const MEDAL_COLORS = ["#e8bf4c", "#c9d1d9", "#cd7f45"]; // gold, silver, bronze

function medal(ctx, rank, cx, cy, r = 20) {
  const color = MEDAL_COLORS[rank - 1];
  ctx.save();
  if (color) {
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.fillStyle = color;
  } else {
    ctx.fillStyle = "#1d2420";
  }
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.fillStyle = color ? "#0a0d0b" : "#9aa39d";
  ctx.font = `bold ${Math.round(r * 0.95)}px "CC Orbitron"`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(rank), cx, cy + 1);
  ctx.restore();
}

function sidePanel(ctx, x, y, w, h, accent = GREEN) {
  ctx.save();
  ctx.fillStyle = "rgba(15,15,15,0.82)";
  roundRect(ctx, x, y, w, h, 6);
  ctx.fill();
  ctx.strokeStyle = "#2b2f2c";
  ctx.lineWidth = 1.5;
  roundRect(ctx, x, y, w, h, 6);
  ctx.stroke();
  ctx.restore();
  brackets(ctx, x - 1, y - 1, w + 2, h + 2, accent);
}

function label(ctx, text, x, y, align = "left", color = "#6f7a73") {
  ctx.font = `bold 13px "CC Orbitron"`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, x, y);
}

/** Right-hand info column: pot lines, prize split, and a footer (countdown or "prizes sent"). */
function drawLeagueInfo(ctx, { potLines, footerLabel, footerText }) {
  const x = 860, y = 128, w = 380, h = 452;
  sidePanel(ctx, x, y, w, h, GOLD);
  label(ctx, "PRIZE POT", x + 28, y + 44);
  ctx.font = `bold 30px "CC Orbitron"`;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const lines = potLines.length ? potLines : ["Empty"];
  lines.slice(0, 3).forEach((t, i) => glowText(ctx, fitText(ctx, t, w - 56), x + 28, y + 88 + i * 42, "rgba(24,187,26,0.6)", [8]));
  const sy = y + 88 + Math.min(lines.length, 3) * 42 + 18;
  label(ctx, "PRIZE SPLIT", x + 28, sy);
  ["60%", "20%", "10%"].forEach((pct, i) => {
    const cx = x + 48 + i * 112;
    medal(ctx, i + 1, cx, sy + 36, 16);
    ctx.font = `bold 22px "CC Orbitron"`;
    ctx.fillStyle = MEDAL_COLORS[i];
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(pct, cx + 24, sy + 37);
  });
  ctx.font = `bold 16px "CC Exo"`;
  ctx.fillStyle = "#9aa39d";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("5% burned · 5% marketing", x + 28, sy + 88);
  label(ctx, footerLabel, x + 28, y + h - 70);
  ctx.font = `bold 30px "CC Orbitron"`;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  glowText(ctx, fitText(ctx, footerText, w - 56), x + 28, y + h - 30, "rgba(24,187,26,0.7)", [10]);
}

/**
 * Daily standings: a league table (top 8) + pot / split / countdown column.
 * @param {{title:string, subtitle?:string, rows:Array<{rank:number|null, name:string, wins:number, games:number}>, potLines:string[], endsIn:string}} p
 * @returns {Promise<Buffer>} PNG
 */
export async function renderStandingsCard({ title, subtitle, rows, potLines, endsIn }) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  drawBackdrop(ctx, { x: 1050, y: 300, color: "rgba(232,191,76,0.10)" });
  await drawHeader(ctx, title, subtitle);

  const x = 40, y = 128, w = 796, h = 452;
  sidePanel(ctx, x, y, w, h);
  const colWins = x + w - 210, colGames = x + w - 70;
  label(ctx, "#", x + 46, y + 40, "center");
  label(ctx, "PLAYER", x + 92, y + 40);
  label(ctx, "WINS", colWins, y + 40, "center");
  label(ctx, "PLAYED", colGames, y + 40, "center");
  const shown = rows.filter((r) => r.rank).slice(0, 8);
  if (shown.length === 0) {
    ctx.font = `bold 26px "CC Exo"`;
    ctx.fillStyle = "#9aa39d";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("No wins yet — the top 3 spots are wide open!", x + w / 2, y + h / 2);
  }
  const rowH = 48;
  shown.forEach((r, i) => {
    const ry = y + 62 + i * rowH;
    if (r.rank <= 3) {
      ctx.save();
      ctx.fillStyle = "rgba(232,191,76,0.06)";
      roundRect(ctx, x + 14, ry, w - 28, rowH - 6, 4);
      ctx.fill();
      ctx.restore();
    } else if (i % 2 === 1) {
      ctx.fillStyle = "rgba(255,255,255,0.02)";
      ctx.fillRect(x + 14, ry, w - 28, rowH - 6);
    }
    const cy = ry + (rowH - 6) / 2;
    medal(ctx, r.rank, x + 46, cy, 17);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `bold 24px "CC Exo"`;
    ctx.fillStyle = r.rank <= 3 ? "#ffffff" : "#cfd8d2";
    ctx.fillText(fitText(ctx, r.name, colWins - x - 160), x + 92, cy + 1);
    ctx.textAlign = "center";
    ctx.font = `bold 24px "CC Orbitron"`;
    ctx.fillStyle = r.rank <= 3 ? MEDAL_COLORS[r.rank - 1] : "#ffffff";
    ctx.fillText(String(r.wins), colWins, cy + 1);
    ctx.font = `bold 20px "CC Orbitron"`;
    ctx.fillStyle = "#9aa39d";
    ctx.fillText(String(r.games), colGames, cy + 1);
  });

  drawLeagueInfo(ctx, { potLines, footerLabel: "WEEK ENDS IN", footerText: endsIn });
  return canvas.toBuffer("image/png");
}

/**
 * Final result of a week: podium (2nd · 1st · 3rd) with each place's prize, + the pot column.
 * @param {{title:string, subtitle?:string, places:Array<{name:string|null, prize:string}>, potLines:string[]}} p
 *   places[i] = 1st/2nd/3rd; name null = unfilled (rolled over)
 * @returns {Promise<Buffer>} PNG
 */
export async function renderFinalCard({ title, subtitle, places, potLines }) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  drawBackdrop(ctx, { x: 438, y: 330, color: "rgba(232,191,76,0.16)" });
  await drawHeader(ctx, title, subtitle);

  const x = 40, y = 128, w = 796, h = 452;
  sidePanel(ctx, x, y, w, h, GOLD);
  const order = [1, 0, 2]; // 2nd, 1st, 3rd left to right
  const colW = 236, gap = 18, baseY = y + h - 34;
  const heights = [300, 230, 190]; // by place: 1st tallest, then 2nd, then 3rd
  order.forEach((place, col) => {
    const px = x + (w - (colW * 3 + gap * 2)) / 2 + col * (colW + gap);
    const ph = heights[place];
    const top = baseY - ph;
    const p = places[place] || { name: null, prize: "" };
    const color = MEDAL_COLORS[place];
    ctx.save();
    const g = ctx.createLinearGradient(0, top, 0, baseY);
    g.addColorStop(0, place === 0 ? "rgba(232,191,76,0.22)" : "rgba(255,255,255,0.06)");
    g.addColorStop(1, "rgba(255,255,255,0.01)");
    ctx.fillStyle = g;
    roundRect(ctx, px, top, colW, ph, 6);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = place === 0 ? 3 : 2;
    if (place === 0) { ctx.shadowColor = color; ctx.shadowBlur = 20; }
    roundRect(ctx, px, top, colW, ph, 6);
    ctx.stroke();
    ctx.restore();
    medal(ctx, place + 1, px + colW / 2, top, place === 0 ? 30 : 24);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `bold ${place === 0 ? 28 : 24}px "CC Exo"`;
    ctx.fillStyle = p.name ? "#ffffff" : "#6f7a73";
    ctx.fillText(fitText(ctx, p.name || "Unfilled", colW - 24), px + colW / 2, top + 72);
    ctx.font = `bold 16px "CC Exo"`;
    ctx.fillStyle = "#9aa39d";
    const prizeLines = p.name ? String(p.prize || "").split(" + ").filter(Boolean) : ["Rolled into next week"];
    prizeLines.slice(0, 3).forEach((t, i) => {
      ctx.font = p.name ? `bold 19px "CC Orbitron"` : `bold 16px "CC Exo"`;
      ctx.fillStyle = p.name ? color : "#6f7a73";
      ctx.fillText(fitText(ctx, t, colW - 24), px + colW / 2, top + 110 + i * 28);
    });
  });

  drawLeagueInfo(ctx, { potLines, footerLabel: "STATUS", footerText: "Prizes sent" });
  return canvas.toBuffer("image/png");
}
