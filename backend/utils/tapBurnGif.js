// backend/utils/tapBurnGif.js
//
// Builds the "burning" GIF shown while a tap is broadcasting: the finality/low-gas banner, a loading
// bar that fills over the ~5 second block finality, then flames at the end of the bar for the gas
// burn. Built once at startup and reused for every tap. The flames use a fixed seed so the loop is
// identical each time it's generated.
import { createCanvas, loadImage } from "canvas";
import gifenc from "gifenc";
import path from "path";
import { fileURLToPath } from "url";

const { GIFEncoder, quantize, applyPalette } = gifenc;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BANNER_PATH = path.join(__dirname, "..", "assets", "TapFinalityBanner.png");
const WIDTH = 640;
const HEIGHT = 260;
const BANNER_HEIGHT = 220;
// The banner's artwork sits in the middle of the source image; crop out its empty top and bottom.
const BANNER_CROP = { x: 0, y: 110, width: 1536, height: 540 };
const BAR = { x: 40, y: HEIGHT - 32, width: WIDTH - 80, height: 14 };
const FRAMES = 60;
const FRAME_DELAY_MS = 100;
// 50 frames × 100ms = the bar fills over 5 seconds; the last 10 frames (1s) are the gas burn.
const FILL_FRAMES = 50;
const PARTICLES = 90;
const FLAME_RISE_PX = 70;

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

function drawLoadingBar(ctx, progress) {
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "rgba(255,255,255,0.12)";
  ctx.fillRect(BAR.x, BAR.y, BAR.width, BAR.height);
  const grad = ctx.createLinearGradient(BAR.x, 0, BAR.x + BAR.width, 0);
  grad.addColorStop(0, "#ffd84d");
  grad.addColorStop(1, "#ffa200");
  ctx.fillStyle = grad;
  ctx.fillRect(BAR.x, BAR.y, BAR.width * progress, BAR.height);
}

export async function buildBurnGif() {
  const banner = await loadImage(BANNER_PATH);
  const rand = seededRandom(52014);
  const particles = Array.from({ length: PARTICLES }, () => ({
    x: BAR.x + BAR.width - 60 + rand() * 60,
    offset: rand(),
    size: 7 + rand() * 9,
    drift: (rand() - 0.5) * 0.6,
    rise: 0.6 + rand() * 0.4,
  }));

  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  const encoder = GIFEncoder();

  for (let frame = 0; frame < FRAMES; frame++) {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#0b0b14";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.drawImage(banner, BANNER_CROP.x, BANNER_CROP.y, BANNER_CROP.width, BANNER_CROP.height, 0, 0, WIDTH, BANNER_HEIGHT);

    const progress = Math.min(1, frame / FILL_FRAMES);
    drawLoadingBar(ctx, progress);

    // Gas burn: flames only once the bar has reached the end, ramping up over the last frames.
    const burn = Math.max(0, (frame - FILL_FRAMES) / (FRAMES - FILL_FRAMES));
    if (burn > 0) {
      ctx.globalCompositeOperation = "lighter";
      for (const p of particles) {
        const age = ((frame / FRAMES) + p.offset) % 1;
        const x = p.x + Math.sin(age * 6 + p.offset * 10) * 6 + p.drift * age * 20;
        const y = BAR.y - age * FLAME_RISE_PX * p.rise;
        const radius = p.size * (1 - age * 0.7);
        const color = age < 0.35 ? "255,230,90" : age < 0.7 ? "255,140,0" : "220,40,20";
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
        gradient.addColorStop(0, `rgba(${color},${(1 - age) * burn})`);
        gradient.addColorStop(1, `rgba(${color},0)`);
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalCompositeOperation = "source-over";

    const { data } = ctx.getImageData(0, 0, WIDTH, HEIGHT);
    const palette = quantize(data, 256);
    const index = applyPalette(data, palette);
    encoder.writeFrame(index, WIDTH, HEIGHT, { palette, delay: FRAME_DELAY_MS });
  }

  encoder.finish();
  return Buffer.from(encoder.bytes());
}
