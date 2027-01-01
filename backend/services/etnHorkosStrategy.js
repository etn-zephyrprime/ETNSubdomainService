// backend/services/etnHorkosStrategy.js
//
// Horkos arbitrage for the ETN accumulator bot: fill mispriced offers on Horkos (the P2P escrow,
// contract ZephyrosTrustPay 0xaA9C…6c1c) and trade the other side on ElectroSwap, for ETN.
//
// A Horkos offer locks `sellAmount` of `sellToken` and asks `buyAmount` of `buyToken`. Anyone (when the
// offer names no taker) can accept it — whole, at its fixed price. The taker pays `buyAmount` in full
// and receives `sellAmount` less the offer's fee (feeBps, fixed at creation; the maker's side pays its
// own fee out of what the maker gets). Two kinds the bot fills, both with ETN on one side and a token
// that has an ElectroSwap V3 pool against ETN on the other (HORKOS_TOKENS):
//
//   payEtn    the offer ASKS ETN for a token: pay `buyAmount` ETN, receive the token, sell it on
//             ElectroSwap for more ETN than was paid.
//   payToken  the offer SELLS ETN for a token: buy exactly `buyAmount` of the token on ElectroSwap with
//             ETN, pay it, receive `sellAmount` less the fee in ETN — more than the token cost.
//
// Gain = ETN back − ETN in (gas included when it's booked). An offer is filled only when the gain clears
// minGainEtn AND minGainPct of the ETN put in, and the ETN put in stays under maxEtn.
//
// Not filled: offers made by the owner's wallets or the bot wallet (filling them only moves ETN between
// the owner's own wallets), offers reserved for another taker, expired or closed ones, tokens with no
// pool here or a transfer tax (CORE's buy/sell tax isn't in a DEX quote), token-for-token offers.
//
// The two steps are two transactions, not one: the leg between them is saved (state.horkosLeg) and
// finished on the next check if anything stops in between. The second step never sells at a loss
// unless the offer is gone (payToken: the token bought is then sold back, and the loss is booked).
import { WETN, DYNO, BOLT, CLUB } from "./etnTriangleStrategy.js";

export const HORKOS_ADDRESS = "0xaA9CC77b6FDA8419B23689f6d5776Be98d036c1c";
export const ETN_ZERO = "0x0000000000000000000000000000000000000000"; // how Horkos writes ETN
export const HORKOS_ABI = [
  "function offerCount() view returns (uint256)",
  "function getOffers(uint256[] offerIds) view returns ((address maker, uint40 createdAt, uint40 expiresAt, uint16 feeBps, address taker, uint8 status, address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount)[] out)",
  "function isAllowed(address token) view returns (bool)",
  "function acceptOffer(uint256 offerId) payable",
  "event OfferAccepted(uint256 indexed offerId, address indexed maker, address indexed taker, uint256 sellFee, uint256 buyFee)",
];
export const OFFER_STATUS = { Open: 0, Completed: 1, Cancelled: 2 };

// Tokens the bot trades against ETN on ElectroSwap (V3, 0.3% tier). wetnIs0: WETN is the pool's token0.
export const HORKOS_TOKENS = {
  USDT: { token: "0x48E722f1458b253c2FB0E573F939318D7Dbd54e7", decimals: 6, fee: 3000, pool: "0x0CC625331C9b22D94fEF29d462aB1c9B26dFF196", wetnIs0: true },
  USDC: { token: "0x3187deAd7A2Bd6770F5Fe81495D1B715926AAe6e", decimals: 6, fee: 3000, pool: "0x2cB2Af7aef7AB4cc3228F9c55EE8542Cb323Ad8A", wetnIs0: true },
  DYNO: { token: DYNO, decimals: 18, fee: 3000, pool: "0x806559d60869359cd4eb4ffd94ad8f9b668d919c", wetnIs0: true },
  CLUB: { token: CLUB, decimals: 18, fee: 3000, pool: "0x86566c3c78424e3c3c2adb274fab551b7262e0ca", wetnIs0: true },
  BOLT: { token: BOLT, decimals: 18, fee: 3000, pool: "0x2df6c494b5e96b781b5cb410c4889d4f079bad30", wetnIs0: false },
};
export { WETN };

export const HORKOS_DEFAULTS = {
  minGainEtn: 500,
  minGainPct: 2, // of the ETN put in
  maxEtn: 100000, // most ETN one fill may put in
  everyMs: 30000, // how often offers are read
  slippageBps: 100, // on the ElectroSwap step (never below break-even: see the bot)
  maxTradesPerDay: 10,
  stuckAlertMs: 30 * 60000,
};

const lc = (a) => String(a || "").toLowerCase();
export const symbolOf = (address) => Object.entries(HORKOS_TOKENS).find(([, t]) => lc(t.token) === lc(address))?.[0] || null;

/**
 * Whether an offer is one the bot may fill, and how: null (with no reason) or
 * { id, side: "payEtn"|"payToken", symbol, etnAmount, tokenAmount, feeBps } (raw bigint amounts), or
 * { skip: reason } for one worth logging why not.
 */
export function offerCandidate(id, o, { nowSec, botWallet, excludeMakers = [] }) {
  if (Number(o.status) !== OFFER_STATUS.Open) return null;
  if (Number(o.expiresAt) !== 0 && nowSec > Number(o.expiresAt)) return null;
  if (lc(o.taker) !== lc(ETN_ZERO) && lc(o.taker) !== lc(botWallet)) return null;
  if (lc(o.maker) === lc(botWallet) || excludeMakers.some((m) => lc(m) === lc(o.maker))) return { skip: "made by the owner's or the bot's own wallet" };
  const sellEtn = lc(o.sellToken) === lc(ETN_ZERO);
  const buyEtn = lc(o.buyToken) === lc(ETN_ZERO);
  if (sellEtn === buyEtn) return { skip: "not an ETN offer (token for token)" };
  const symbol = symbolOf(sellEtn ? o.buyToken : o.sellToken);
  if (!symbol) return { skip: "token without an ElectroSwap pool the bot trades (or taxed, like CORE)" };
  return sellEtn
    ? { id, side: "payToken", symbol, etnAmount: BigInt(o.sellAmount), tokenAmount: BigInt(o.buyAmount), feeBps: Number(o.feeBps) }
    : { id, side: "payEtn", symbol, etnAmount: BigInt(o.buyAmount), tokenAmount: BigInt(o.sellAmount), feeBps: Number(o.feeBps) };
}

/** What the taker receives of the offer's sellAmount (the contract's own rounding). */
export const afterFee = (amount, feeBps) => amount - (amount * BigInt(feeBps)) / 10000n;

/**
 * The fill's numbers from a quote (ETN as numbers, human units). `quoteEtn`:
 *   payEtn    ETN the received tokens sell for on ElectroSwap
 *   payToken  ETN it takes to buy exactly `tokenAmount` of the token on ElectroSwap
 * Returns { etnIn, etnOut, gainEtn, gainPct }.
 */
export function fillNumbers(c, quoteEtn, fmtEtn) {
  if (c.side === "payEtn") {
    const etnIn = fmtEtn(c.etnAmount);
    return withGain(etnIn, quoteEtn);
  }
  const etnOut = fmtEtn(afterFee(c.etnAmount, c.feeBps));
  return withGain(quoteEtn, etnOut);
}
const withGain = (etnIn, etnOut) => ({ etnIn, etnOut, gainEtn: etnOut - etnIn, gainPct: etnIn > 0 ? ((etnOut - etnIn) / etnIn) * 100 : 0 });

/** Whether the fill is worth doing: null, or the reason it isn't. `canSpend(etn)` — the bot's limits. */
export function fillBlocked(n, cfg, canSpend = () => true) {
  if (!(n.etnIn > 0) || !(n.etnOut > 0)) return "no quote";
  if (n.gainEtn < cfg.minGainEtn) return `gain ${Math.round(n.gainEtn)} ETN is under ${cfg.minGainEtn}`;
  if (n.gainPct < cfg.minGainPct) return `gain ${n.gainPct.toFixed(2)}% is under ${cfg.minGainPct}%`;
  if (n.etnIn > cfg.maxEtn) return `needs ${Math.round(n.etnIn)} ETN, over the ${cfg.maxEtn} ETN limit`;
  if (!canSpend(n.etnIn)) return `the wallet / the bot's books can't spare ${Math.round(n.etnIn)} ETN`;
  return null;
}

/** The best fill of the candidates with numbers: the largest gain not blocked. */
export function bestFill(evaluated, cfg, canSpend) {
  let best = null;
  for (const e of evaluated) {
    if (!e.n || fillBlocked(e.n, cfg, canSpend)) continue;
    if (!best || e.n.gainEtn > best.n.gainEtn) best = e;
  }
  return best;
}

export function freshHorkosBook() {
  return { fills: 0, gainEtn: 0, gasEtn: 0, lastOfferId: 0, openIds: [], skipped: {}, recent: [], since: new Date().toISOString() };
}

/** A finished fill: gain booked net of gas. */
export function applyHorkosFill(book, { offerId, side, symbol, etnIn, etnOut, gasEtn = 0, at, txs = [], unwound = false }) {
  const gain = etnOut - etnIn - gasEtn;
  book.fills += 1;
  book.gainEtn += gain;
  book.gasEtn += gasEtn;
  book.recent = [...(book.recent || []), { at, offerId, side, symbol, etnIn, etnOut, gasEtn, gainEtn: gain, unwound, txs }].slice(-50);
  return gain;
}

/** New offer ids to read: from the last one seen up to offerCount, at most `max` at a time. */
export function newOfferIds(book, offerCount, max = 50) {
  const from = (book.lastOfferId || 0) + 1;
  const to = Math.min(Number(offerCount), from + max - 1);
  return to >= from ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : [];
}
