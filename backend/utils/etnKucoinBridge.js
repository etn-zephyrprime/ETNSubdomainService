// backend/utils/etnKucoinBridge.js
//
// Sending the ETN bot wallet's USDC (or USDT) to KuCoin over Hyperlane — shared by the bot's round trip
// (utils/etnAccumulatorBot.js rebalanceHedge) and scripts/buyEtnOnKucoin.js. USDT and USDC on Electroneum
// are Hyperlane warp-route tokens (see utils/hyperlaneBridge.js): transferRemote burns them here and
// releases the native token on the destination chain, straight into KuCoin's deposit address there.
// USDC -> Base (domain 8453, ~64 ETN fee), USDT -> Ethereum (domain 1, its only route, ~391 ETN).
import { ethers } from "ethers";
import { POOLS } from "./etnAccumulatorBot.js";

export const HYP_ABI = ["function transferRemote(uint32 _destination, bytes32 _recipient, uint256 _amountOrId) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"];
export const BRIDGE = { USDC: { domain: 8453, chain: "base" }, USDT: { domain: 1, chain: "eth" } };

const floor6 = (n) => (Math.floor(n * 1e6) / 1e6).toFixed(6);

/** The interchain gas fee (wei of native ETN) for one transfer of `currency`. */
export async function quoteBridgeFee(runner, currency) {
  return new ethers.Contract(POOLS[currency].token, HYP_ABI, runner).quoteGasPayment(BRIDGE[currency].domain);
}

function args(currency, amountUsd, depositAddress) {
  return [BRIDGE[currency].domain, ethers.zeroPadValue(depositAddress, 32), ethers.parseUnits(floor6(amountUsd), 6)];
}

/** Sends the transfer now; returns { tx, fee } (the caller waits on tx). */
export async function sendBridge(wallet, { currency, amountUsd, depositAddress }) {
  const token = new ethers.Contract(POOLS[currency].token, HYP_ABI, wallet);
  const fee = await token.quoteGasPayment(BRIDGE[currency].domain);
  const tx = await token.transferRemote(...args(currency, amountUsd, depositAddress), { value: fee });
  return { tx, fee };
}

/** Signs the transfer with a fixed nonce WITHOUT sending it: { hash, raw, feeEtn }. The hash is known before
 * anything goes out, and re-sending the same raw transaction can never move the money twice. */
export async function signBridge(wallet, { currency, amountUsd, depositAddress, nonce }) {
  const token = new ethers.Contract(POOLS[currency].token, HYP_ABI, wallet);
  const fee = await token.quoteGasPayment(BRIDGE[currency].domain);
  const req = await token.transferRemote.populateTransaction(...args(currency, amountUsd, depositAddress), { value: fee });
  const populated = await wallet.populateTransaction({ ...req, nonce });
  const raw = await wallet.signTransaction(populated);
  return { hash: ethers.keccak256(raw), raw, feeEtn: Number(ethers.formatEther(fee)) };
}
