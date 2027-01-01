// backend/services/horkosAlerts.js
//
// Telegram alerts for Horkos (horkos.planetzephyros.xyz, the ZephyrosTrustPay contract): new offers,
// completed trades, and a daily list of the offers anyone can still accept.
//
// Offers reserved for one wallet are left out of the new-offer alert and the daily list: nobody else can
// accept them. Their trades are announced once completed, like the site's public Completed tab.
//
// No Telegram, RPC or storage in here — utils/horkosAlertsScheduler.js passes those in.
import { ethers } from "ethers";
import { escapeHtml, visibleLength, footerVisibleLength } from "../utils/coreClashTelegram.js";

const SITE = "https://horkos.planetzephyros.xyz";
const EXPLORER = process.env.EXPLORER_BASE_URL || "https://blockexplorer.electroneum.com";
const CAPTION_LIMIT = 1024; // Telegram's limit for a photo caption
const MAX_ATTEMPTS = 30; // then an alert that can't be sent is dropped, so it can't block the ones behind it

export const STATUS = { Open: 1, Completed: 2, Cancelled: 3 };

const offerUrl = (id) => `${SITE}/#/offer/${id}`;
const link = (url, text) => `<a href="${url}">${escapeHtml(text)}</a>`;

/** Exact amount with thousands separators and no trailing zeros, as on the site. */
export function formatAmount(raw, token) {
  const [whole, fraction] = ethers.formatUnits(raw, token.decimals).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${grouped}${fraction && fraction !== "0" ? `.${fraction}` : ""} ${token.symbol}`;
}

function formatRate(offer) {
  const per = Number(ethers.formatUnits(offer.buyAmount, offer.buy.decimals)) / Number(ethers.formatUnits(offer.sellAmount, offer.sell.decimals));
  const shown = per.toLocaleString("en-US", { maximumSignificantDigits: 6 });
  return `1 ${offer.sell.symbol} = ${shown} ${offer.buy.symbol}`;
}

export function timeLeft(expiresAt, nowS) {
  if (!expiresAt) return "no expiry";
  const s = expiresAt - nowS;
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h left`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h left`;
  return `${Math.max(1, Math.floor(s / 60))}m left`;
}

/** Can anyone accept this offer right now? */
export const isAvailable = (o, nowS) => o.status === STATUS.Open && !o.taker && (!o.expiresAt || o.expiresAt > nowS) && o.sell.allowed && o.buy.allowed;

export function newOfferMessage(offer, seller, txHash, nowS) {
  return [
    `🆕 <b>New offer #${offer.id}</b>`,
    `Selling: <b>${escapeHtml(formatAmount(offer.sellAmount, offer.sell))}</b>`,
    `For: <b>${escapeHtml(formatAmount(offer.buyAmount, offer.buy))}</b>`,
    `Rate: ${escapeHtml(formatRate(offer))}`,
    `Seller: <b>${escapeHtml(seller)}</b>`,
    `⏳ ${timeLeft(offer.expiresAt, nowS)}`,
    "",
    `🤝 ${link(offerUrl(offer.id), "View and accept")} · ${link(`${EXPLORER}/tx/${txHash}`, "Transaction")}`,
  ].join("\n");
}

export function completedMessage(offer, seller, buyer, txHash) {
  return [
    `✅ <b>Trade #${offer.id} completed</b>`,
    `Sold: <b>${escapeHtml(formatAmount(offer.sellAmount, offer.sell))}</b>`,
    `For: <b>${escapeHtml(formatAmount(offer.buyAmount, offer.buy))}</b>`,
    `Seller: <b>${escapeHtml(seller)}</b>`,
    `Buyer: <b>${escapeHtml(buyer)}</b>`,
    "",
    `${link(offerUrl(offer.id), "View trade")} · ${link(`${EXPLORER}/tx/${txHash}`, "Transaction")}`,
  ].join("\n");
}

/** The daily list, newest first, cut to what fits under the logo. */
export function openOffersMessage(offers, nowS) {
  const title = `📋 <b>${offers.length} open offer${offers.length === 1 ? "" : "s"} on Horkos</b>\n`;
  const rows = offers.map(
    (o) => `• ${link(offerUrl(o.id), `#${o.id}`)} <b>${escapeHtml(formatAmount(o.sellAmount, o.sell))}</b> for <b>${escapeHtml(formatAmount(o.buyAmount, o.buy))}</b> (${timeLeft(o.expiresAt, nowS)})`
  );
  const build = (n) => [title, ...rows.slice(0, n), ...(n < rows.length ? [`…and ${rows.length - n} more`] : []), "", `🤝 ${link(`${SITE}/#/offers`, "See all open offers")}`].join("\n");
  let n = rows.length;
  while (n > 0 && visibleLength(build(n)) + footerVisibleLength() > CAPTION_LIMIT) n--;
  return build(n);
}

/**
 * One check: announces new events in order, then the daily list if it's due. State is saved after every
 * message, so a restart neither repeats nor skips one. A failed send stops the check and is retried next time.
 *
 * @param {object} d
 * @param {{head():Promise<number>, events(from:number,to:number):Promise<Array<{kind:"created"|"completed",offerId:number,block:number,index:number,txHash:string}>>, offer(id:number):Promise<object>, allOffers():Promise<object[]>}} d.chain
 * @param {(html:string)=>Promise<void>} d.send
 * @param {(address:string)=>Promise<string>} d.nameOf
 */
export async function runHorkosAlerts({ chain, send, nameOf, loadState, saveState, nowMs, digestHourUtc, maxRange = 500 }) {
  const state = await loadState();
  const nowS = Math.floor(nowMs / 1000);
  let sent = 0;

  const head = await chain.head();
  if (state.block == null) {
    state.block = head; // first run: start from now, don't replay history
    await saveState(state);
  }
  while (state.block < head) {
    const to = Math.min(state.block + maxRange, head);
    for (const e of await chain.events(state.block + 1, to)) {
      const key = `${e.block}:${e.index}`;
      if (state.done?.includes(key)) continue; // sent before an interruption part-way through this range
      const offer = await chain.offer(e.offerId);
      let html = null;
      if (e.kind === "completed") html = completedMessage(offer, await nameOf(offer.maker), await nameOf(offer.taker), e.txHash);
      // Already accepted, cancelled or expired (e.g. after downtime): a "new offer" post would mislead.
      else if (isAvailable(offer, nowS)) html = newOfferMessage(offer, await nameOf(offer.maker), e.txHash, nowS);
      if (html) {
        try {
          await send(html);
          sent++;
        } catch (err) {
          state.attempts = (state.attempts || 0) + 1;
          if (state.attempts < MAX_ATTEMPTS) {
            await saveState(state);
            throw err;
          }
          console.warn(`⚠️  Horkos alerts: gave up on offer #${e.offerId} (${e.kind}) after ${state.attempts} tries:`, err.message);
        }
      }
      state.attempts = 0;
      state.done = [...(state.done || []), key];
      await saveState(state);
    }
    state.block = to;
    state.done = [];
    await saveState(state);
  }

  const now = new Date(nowMs);
  const today = now.toISOString().slice(0, 10);
  if (now.getUTCHours() >= digestHourUtc && state.digestDay !== today) {
    const open = (await chain.allOffers()).filter((o) => isAvailable(o, nowS)).sort((a, b) => b.id - a.id);
    if (open.length) {
      await send(openOffersMessage(open, nowS));
      sent++;
    }
    state.digestDay = today;
    await saveState(state);
  }
  return sent;
}
