// backend/utils/horkosAlertsScheduler.js
//
// Posts Horkos alerts (services/horkosAlerts.js: new offers, completed trades, daily open offers) with the
// Horkos logo, by the "Zephyros" bot (@PlanetZephyrosNotisBot). Off until a destination is set:
//   HORKOS_TELEGRAM_THREAD_ID  a topic in the Planet Zephyros group, and/or
//   HORKOS_TELEGRAM_CHAT_ID    a separate channel or group (the bot must be able to post there)
// Reads the chain directly: one block number + one event query per check. State is kept in R2.
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { ethers } from "ethers";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createRpcProvider } from "./rpcProvider.js";
import { sendZephyrosMessage, sendZephyrosPhoto, zephyrosBotConfigured } from "./coreClashTelegram.js";
import { createPrimaryNameResolver } from "./primaryNameResolver.js";
import { REVERSE_REGISTRAR_ADDRESS } from "./coreClashConfig.js";
import { runHorkosAlerts } from "../services/horkosAlerts.js";

const env = process.env;
const num = (name, dflt) => (env[name] ? Number(env[name]) : dflt);
const CONTRACT = env.HORKOS_CONTRACT_ADDRESS || "0xaA9CC77b6FDA8419B23689f6d5776Be98d036c1c";
const CHAT_ID = env.HORKOS_TELEGRAM_CHAT_ID || null; // null = the Planet Zephyros group
const THREAD_ID = num("HORKOS_TELEGRAM_THREAD_ID", null);
const INTERVAL_MS = num("HORKOS_ALERTS_INTERVAL_MS", 2 * 60 * 1000);
const DIGEST_HOUR_UTC = num("HORKOS_ALERTS_DIGEST_HOUR_UTC", 10);
const STATE_KEY = "horkos-alerts-state.json";
const CONFIRMATIONS = 2;
// The logo from the Horkos repo's brand/ folder on the site's background.
const LOGO_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "HorkosLogo.png");

const OFFER =
  "tuple(address maker, uint40 createdAt, uint40 expiresAt, uint16 feeBps, address taker, uint8 status, address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount)";
const ABI = [
  "function offerCount() view returns (uint256)",
  "function getTokens() view returns (address[] tokens, bool[] allowed)",
  `function getOffers(uint256[] offerIds) view returns (${OFFER}[])`,
  "event OfferCreated(uint256 indexed offerId, address indexed maker, address indexed taker, address sellToken, uint256 sellAmount, address buyToken, uint256 buyAmount, uint40 expiresAt, uint16 feeBps)",
  "event OfferAccepted(uint256 indexed offerId, address indexed maker, address indexed taker, uint256 sellFee, uint256 buyFee)",
];
const ERC20_ABI = ["function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const KINDS = { OfferCreated: "created", OfferAccepted: "completed" };

/** Everything the alerts read from the contract. */
export function createHorkosChain(provider, address = CONTRACT) {
  const contract = new ethers.Contract(address, ABI, provider);
  const topics = [Object.keys(KINDS).map((name) => contract.interface.getEvent(name).topicHash)];
  const tokenInfo = new Map([[ethers.ZeroAddress, { symbol: "ETN", decimals: 18 }]]);

  async function info(token) {
    if (!tokenInfo.has(token)) {
      const c = new ethers.Contract(token, ERC20_ABI, provider);
      const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()]);
      tokenInfo.set(token, { symbol, decimals: Number(decimals) });
    }
    return tokenInfo.get(token);
  }

  async function offers(ids) {
    const [rows, list] = await Promise.all([contract.getOffers(ids), contract.getTokens()]);
    const allowed = new Map([...list.tokens].map((t, i) => [t, list.allowed[i]]));
    const token = async (t) => ({ ...(await info(t)), allowed: allowed.get(t) === true });
    const out = [];
    for (const [i, o] of [...rows].entries()) {
      out.push({
        id: ids[i],
        maker: o.maker,
        taker: o.taker === ethers.ZeroAddress ? null : o.taker,
        expiresAt: Number(o.expiresAt),
        status: Number(o.status),
        sellAmount: o.sellAmount,
        buyAmount: o.buyAmount,
        sell: await token(o.sellToken),
        buy: await token(o.buyToken),
      });
    }
    return out;
  }

  return {
    head: async () => (await provider.getBlockNumber()) - CONFIRMATIONS,
    async events(fromBlock, toBlock) {
      const logs = await provider.getLogs({ address, topics, fromBlock, toBlock });
      return logs
        .map((log) => {
          const parsed = contract.interface.parseLog(log);
          return { kind: KINDS[parsed.name], offerId: Number(parsed.args.offerId), block: log.blockNumber, index: log.index, txHash: log.transactionHash };
        })
        .sort((a, b) => a.block - b.block || a.index - b.index);
    },
    offer: async (id) => (await offers([id]))[0],
    async allOffers() {
      const ids = Array.from({ length: Number(await contract.offerCount()) }, (_, i) => i + 1);
      const out = [];
      for (let i = 0; i < ids.length; i += 100) out.push(...(await offers(ids.slice(i, i + 100))));
      return out;
    },
  };
}

/** Sends a message under the Horkos logo. The logo is uploaded once, then reused by its Telegram id. */
export function createHorkosSender({ sendPhoto = sendZephyrosPhoto, sendMessage = sendZephyrosMessage, destination = { chatId: CHAT_ID, threadId: THREAD_ID } } = {}) {
  let logoId = null;
  return async function send(html) {
    try {
      const result = await sendPhoto(logoId || readFileSync(LOGO_PATH), html, { ...destination, filename: "HorkosLogo.png" });
      logoId = result?.photo?.at(-1)?.file_id || logoId;
    } catch (err) {
      console.warn("⚠️  Horkos alerts: photo send failed, sending as text:", err.message);
      logoId = null;
      await sendMessage(html, destination);
    }
  };
}

function r2State() {
  const r2 = new S3Client({ region: "auto", endpoint: env.R2_ENDPOINT, credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY } });
  return {
    async loadState() {
      try {
        const res = await r2.send(new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: STATE_KEY }));
        return JSON.parse(await res.Body.transformToString());
      } catch (err) {
        if (err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey") return {};
        throw err; // skip this check rather than start over
      }
    },
    saveState: (state) =>
      r2.send(new PutObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: STATE_KEY, Body: JSON.stringify(state), ContentType: "application/json", CacheControl: "no-store" })),
  };
}

export function startHorkosAlertsScheduler() {
  if (!CHAT_ID && THREAD_ID == null) {
    console.log("ℹ️  HORKOS_TELEGRAM_THREAD_ID / HORKOS_TELEGRAM_CHAT_ID not set — Horkos alerts disabled");
    return;
  }
  if (!zephyrosBotConfigured()) {
    console.log("ℹ️  Zephyros group bot not configured (COREBOT_ZEPHYROS_BOT_TOKEN / COREBOT_TELEGRAM_CHAT_ID) — Horkos alerts disabled");
    return;
  }
  if (!env.R2_ENDPOINT || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    console.log("ℹ️  R2 not configured — Horkos alerts disabled");
    return;
  }
  const provider = createRpcProvider();
  const deps = { chain: createHorkosChain(provider), send: createHorkosSender(), nameOf: createPrimaryNameResolver(provider, REVERSE_REGISTRAR_ADDRESS), ...r2State(), digestHourUtc: DIGEST_HOUR_UTC };
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const sent = await runHorkosAlerts({ ...deps, nowMs: Date.now() });
      if (sent) console.log(`📣 Horkos alerts: sent ${sent} alert(s)`);
    } catch (err) {
      console.warn("⚠️  Horkos alerts check failed, retrying next time:", err.message);
    } finally {
      running = false;
    }
  }
  console.log(`📣 Horkos alerts started (every ${INTERVAL_MS / 60000} min; open offers daily at ${DIGEST_HOUR_UTC}:00 UTC)`);
  tick();
  setInterval(tick, INTERVAL_MS);
}
