import { ethers } from "ethers";
import { ARGUS_V2_CORE_TOKEN } from "../config.js";

// Native ETN is the zero address in ArgusV2's pay-token mapping.
export const NATIVE_PAY_TOKEN = ethers.ZeroAddress;

export function isNativePayToken(token) {
  return token === NATIVE_PAY_TOKEN;
}

export function payTokenSymbol(token) {
  if (isNativePayToken(token)) return "ETN";
  if (ARGUS_V2_CORE_TOKEN && token.toLowerCase() === ARGUS_V2_CORE_TOKEN.toLowerCase()) return "CORE";
  return "token";
}

export function formatPayAmount(wei, token) {
  return `${ethers.formatEther(wei)} ${payTokenSymbol(token)}`;
}

/** Applies ArgusV2's CORE discount to an amount, using the same rounding as the contract. */
export function applyCoreDiscount(amount, token, coreDiscountBps) {
  if (isNativePayToken(token) || !ARGUS_V2_CORE_TOKEN || token.toLowerCase() !== ARGUS_V2_CORE_TOKEN.toLowerCase()) {
    return amount;
  }
  return (amount * (10000n - BigInt(coreDiscountBps))) / 10000n;
}

export function formatBurnAmount(wei) {
  return parseFloat(ethers.formatEther(wei)).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

const ERC20_ALLOWANCE_ABI = [
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

/** Approves `spender` for `amount` of an ERC20 pay token if the current allowance is short. */
export async function ensureErc20Allowance(token, owner, spender, amount, signer) {
  const erc20 = new ethers.Contract(token, ERC20_ALLOWANCE_ABI, signer);
  const current = await erc20.allowance(owner, spender);
  if (current >= amount) return;
  const tx = await erc20.approve(spender, amount);
  await tx.wait();
}
