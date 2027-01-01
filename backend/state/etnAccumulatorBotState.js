import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

// The ETN accumulator bot's own books (utils/etnAccumulatorBot.js): budget, open/closed lots, the
// price EMA. Same bucket/credentials as every other state/*.js file. Paper and live runs keep
// separate objects, so switching ETN_BOT_MODE to live starts from a clean ledger.
//
// Unlike most state files here, a READ FAILURE THROWS instead of returning null: these books are
// what stop the bot treating the wallet's other ETN as its own, or forgetting stablecoin it's
// holding for a buyback. "Never written" (404) is the only case that returns null (a genuine first
// run); anything else makes the bot skip the tick.
const keyFor = (mode) => (mode === "live" ? "etn-accumulator-bot-live.json" : "etn-accumulator-bot-paper.json");

let cachedR2Client = null;
function getR2Client() {
  if (cachedR2Client) return cachedR2Client;
  if (!process.env.R2_ENDPOINT || !process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    return null;
  }
  cachedR2Client = new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  return cachedR2Client;
}

export function botStateConfigured() {
  return Boolean(getR2Client());
}

/** The saved books for `mode`, or null if never written. Throws on any other failure. */
export async function getBotState(mode) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: keyFor(mode) }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return null;
    throw err;
  }
}

const historyKeyFor = (mode) => `etn-bot-history-${mode}.json`;

/** The balance snapshots for `mode`, oldest first, or [] if never written. Throws on any other failure. */
export async function getBotHistory(mode) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: historyKeyFor(mode) }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return [];
    throw err;
  }
}

export async function setBotHistory(mode, rows) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  await r2.send(
    new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: historyKeyFor(mode), Body: JSON.stringify(rows), ContentType: "application/json", CacheControl: "no-store" })
  );
}

const gainAnchorKeyFor = (mode) => `etn-bot-gain-anchor-${mode}.json`;

/** The real-gain start balance for `mode` ({ since, at, totalEtn }), or null if never saved. */
export async function getGainAnchor(mode) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: gainAnchorKeyFor(mode) }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return null;
    throw err;
  }
}

export async function setGainAnchor(mode, anchor) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  await r2.send(
    new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: gainAnchorKeyFor(mode), Body: JSON.stringify(anchor), ContentType: "application/json", CacheControl: "no-store" })
  );
}

export async function setBotState(mode, state) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: keyFor(mode),
      Body: JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
      ContentType: "application/json",
      CacheControl: "no-store",
    })
  );
}

/** Saves a copy of `state` under etn-accumulator-bot-backups/ (never read by the bot), before a maintenance
 * script edits the books. Returns the key. */
export async function backupBotState(mode, state, tag = "backup", now = new Date()) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  const key = `etn-accumulator-bot-backups/${mode}-${now.toISOString().replace(/[:.]/g, "-")}-${String(tag).replace(/[^a-z0-9-]/gi, "")}.json`;
  await r2.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, Body: JSON.stringify(state, null, 2), ContentType: "application/json", CacheControl: "no-store" }));
  return key;
}

// ── Single ownership ─────────────────────────────────────────────────────────────────────────────
// During a Render deploy the old and new instances run side by side for a while; two bots trading the
// same wallet and the same books (each saving over the other's) is how a bridged $89 got "reduced"
// out of the books. Whichever instance holds this lease is the only one allowed to tick; it renews it
// every tick and releases it on shutdown, so the new instance takes over as soon as the old one stops
// (or LEASE_MS after it dies without releasing).
const LEASE_KEY = "etn-accumulator-bot-lease.json";
export const LEASE_MS = 150000;

async function readLease(r2, key = LEASE_KEY) {
  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return null;
    throw err;
  }
}

async function writeLease(r2, lease, key = LEASE_KEY) {
  await r2.send(
    new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, Body: JSON.stringify(lease), ContentType: "application/json", CacheControl: "no-store" })
  );
}

/** Takes or renews the lease for `owner`. Returns { ok: true } when this instance may tick, or
 * { ok: false, holder } when another instance holds a live one. Throws on R2 failures (skip the tick). */
export async function claimBotLease(owner, now = Date.now(), key = LEASE_KEY) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  const cur = await readLease(r2, key);
  if (cur && cur.owner !== owner && !cur.released && now - cur.at < LEASE_MS) return { ok: false, holder: cur.owner };
  await writeLease(r2, { owner, at: now }, key);
  if (cur?.owner === owner) return { ok: true };
  // Taking it over: read back, in case another instance claimed it in the same moment (last write wins).
  await new Promise((r) => setTimeout(r, 1000));
  const check = await readLease(r2, key);
  return check?.owner === owner ? { ok: true, took: cur?.owner || null } : { ok: false, holder: check?.owner };
}

/** Gives the lease up (shutdown), if this instance still holds it. */
export async function releaseBotLease(owner, key = LEASE_KEY) {
  const r2 = getR2Client();
  if (!r2) return;
  const cur = await readLease(r2, key);
  if (cur?.owner === owner) await writeLease(r2, { owner, at: cur.at, released: true }, key);
}

// ── The flash-arb bot (utils/flashArbBot.js) ─────────────────────────────────────────────────────
// Its own books and its own lease: it trades from its own wallet, so it never contends with this bot.
export const FLASH_ARB_LEASE_KEY = "etn-flash-arb-lease.json";
const flashKeyFor = (mode) => (mode === "live" ? "etn-flash-arb-live.json" : "etn-flash-arb-paper.json");

/** The flash-arb books for `mode`, or null if never written. Throws on any other failure. */
export async function getFlashArbState(mode) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  try {
    const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: flashKeyFor(mode) }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return null;
    throw err;
  }
}

export async function setFlashArbState(mode, state) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: flashKeyFor(mode),
      Body: JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
      ContentType: "application/json",
      CacheControl: "no-store",
    })
  );
}

/** Takes the lease regardless of who holds it — for one-off maintenance scripts that must edit the books
 * while the bot stands by. Release it with releaseBotLease(owner) afterwards. */
export async function forceBotLease(owner) {
  const r2 = getR2Client();
  if (!r2) throw new Error("R2 not configured");
  await writeLease(r2, { owner, at: Date.now() });
}
