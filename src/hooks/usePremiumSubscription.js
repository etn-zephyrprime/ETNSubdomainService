import { useState, useCallback } from "react";
import { ethers } from "ethers";
import { ARGUS_V2_ADDRESS, ARGUS_V2_CLUB_TOKEN, ARGUS_V2_CORE_TOKEN, PREMIUM_SUBSCRIPTION_ADDRESS, RPC_URL } from "../config.js";
import { ARGUS_V2_ABI, PREMIUM_V1_ABI, ROUTER_QUOTE_ABI } from "../abis/argusV2Abi.js";
import { applyCoreDiscount, ensureErc20Allowance, isNativePayToken } from "../utils/argusV2.js";

// Fixed 30-day month / 365-day year, matching PremiumSubscription.sol's own SECONDS_PER_MONTH/
// SECONDS_PER_YEAR constants exactly (used here only for display estimates, never to compute what
// the contract will actually charge — that's always read live, see the getters below).
const SECONDS_PER_MONTH = 30 * 24 * 60 * 60;
const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

// Two independent membership tiers — see PremiumSubscription.sol's header comment. Monthly
// unlocks nothing on its own; ONLY annual grants the PnL discount (isEligibleForDiscount).
export function usePremiumSubscription() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const isConfigured = !!ARGUS_V2_ADDRESS;

  // V2 is the contract new purchases go to. V1 is still read for its own expiries and burn total,
  // so members who bought on V1 keep showing as active.
  const getReadContract = useCallback(() => {
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    return new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, provider);
  }, []);

  const getV1ReadContract = useCallback(() => {
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    return new ethers.Contract(PREMIUM_SUBSCRIPTION_ADDRESS, PREMIUM_V1_ABI, provider);
  }, []);

  // Never hardcode a price — always read the contract's own live, owner-adjustable value, same
  // convention as useSubnamePricing.js's getSubnamePricePerYear.
  const getMembershipPricePerMonth = useCallback(async (payToken) => {
    const contract = getReadContract();
    const pt = await contract.payTokens(payToken);
    return pt.membershipPricePerMonth;
  }, [getReadContract]);

  const getAnnualMembershipPricePerYear = useCallback(async (payToken) => {
    const contract = getReadContract();
    const pt = await contract.payTokens(payToken);
    return pt.annualMembershipPricePerYear;
  }, [getReadContract]);

  /** Amount the contract will charge for `numUnits` months (or years, when annual), paid in `payToken`,
   * including the CORE discount. Same arithmetic as ArgusV2.subscribe/subscribeAnnual. */
  const getMembershipCharge = useCallback(async (payToken, numUnits, annual) => {
    const contract = getReadContract();
    const [pt, coreDiscountBps] = await Promise.all([contract.payTokens(payToken), contract.coreDiscountBps()]);
    const unitPrice = annual ? pt.annualMembershipPricePerYear : pt.membershipPricePerMonth;
    return applyCoreDiscount(unitPrice * BigInt(numUnits), payToken, coreDiscountBps);
  }, [getReadContract]);

  const getMembershipExpiry = useCallback(async (address) => {
    const [v1, v2] = await Promise.all([
      getV1ReadContract().membershipExpiry(address),
      getReadContract().membershipExpiry(address),
    ]);
    return v1 > v2 ? v1 : v2;
  }, [getReadContract, getV1ReadContract]);

  const getAnnualMembershipExpiry = useCallback(async (address) => {
    const [v1, v2] = await Promise.all([
      getV1ReadContract().annualMembershipExpiry(address),
      getReadContract().annualMembershipExpiry(address),
    ]);
    return v1 > v2 ? v1 : v2;
  }, [getReadContract, getV1ReadContract]);

  const getIsMembershipActive = useCallback(async (address) => {
    const contract = getReadContract();
    return await contract.isMembershipActive(address);
  }, [getReadContract]);

  const getIsAnnualMember = useCallback(async (address) => {
    const contract = getReadContract();
    return await contract.isAnnualMember(address);
  }, [getReadContract]);

  // Lifetime CORE (wei) burned via THIS contract's own executeSplitForPeriod ("Split & Burn" — see
  // AdminSplitPanel.jsx) — Core Tier/PnL Statement subscription revenue specifically. A genuinely
  // separate counter from useBurnPool.js's own totalCoreBurned, which reads MARKETPLACE_ADDRESS
  // (ETN Subdomain Service's domain marketplace sales) — confirmed live these are two different
  // contracts with two independent counters, not one shared total. Dashboard/CoreTierBurnedCard.jsx
  // is the only consumer; CoreBurnedCard.jsx (the ENS site's own card) stays on the marketplace one.
  const getTotalCoreBurned = useCallback(async () => {
    const [v1, v2] = await Promise.all([
      getV1ReadContract().totalCoreBurned(),
      getReadContract().totalBurned(ARGUS_V2_CORE_TOKEN),
    ]);
    return v1 + v2;
  }, [getReadContract, getV1ReadContract]);

  // Lifetime CLUB burned via ArgusV2's own split. V1 never burned CLUB, so only V2 is read.
  const getTotalClubBurned = useCallback(async () => {
    return await getReadContract().totalBurned(ARGUS_V2_CLUB_TOKEN);
  }, [getReadContract]);

  // Rough estimate of what a purchase burns, mirroring ArgusV2's split: devShareBps goes to the dev
  // wallet, and the rest is split across the burn registry by bps (CORE first, CLUB takes the
  // remainder). Each slice is priced through the router, so this is a quote, not a guarantee.
  const getBurnEstimate = useCallback(async (payToken, totalWei) => {
    if (!totalWei || totalWei === 0n) return null;
    const contract = getReadContract();
    const [devBps, coreCfg, clubCfg, routerAddress] = await Promise.all([
      contract.devShareBps(),
      contract.burnTokens(ARGUS_V2_CORE_TOKEN),
      contract.burnTokens(ARGUS_V2_CLUB_TOKEN),
      contract.swapRouter(),
    ]);
    const pool = totalWei - (totalWei * BigInt(devBps)) / 10000n;
    const coreSlice = (pool * BigInt(coreCfg.bps)) / 10000n;
    const clubSlice = pool - coreSlice;

    const router = new ethers.Contract(routerAddress, ROUTER_QUOTE_ABI, contract.runner);
    const outFor = async (burnToken, amount) => {
      if (payToken.toLowerCase() === burnToken.toLowerCase()) return amount;
      const path = await contract.getSwapPath(payToken, burnToken);
      if (path.length < 2) return null;
      const amounts = await router.getAmountsOut(amount, path);
      return amounts[amounts.length - 1];
    };

    const [coreBurn, clubBurn] = await Promise.all([outFor(ARGUS_V2_CORE_TOKEN, coreSlice), outFor(ARGUS_V2_CLUB_TOKEN, clubSlice)]);
    return { coreBurn, clubBurn };
  }, [getReadContract]);

  const getCoreDiscountBps = useCallback(async () => {
    const contract = getReadContract();
    return Number(await contract.coreDiscountBps());
  }, [getReadContract]);

  // Share of each payment that burns CORE and CLUB, read from the contract's own split config.
  // Dev share is taken first, then the burn registry splits the rest by bps.
  const getBurnShares = useCallback(async () => {
    const contract = getReadContract();
    const [devBps, coreCfg, clubCfg] = await Promise.all([
      contract.devShareBps(),
      contract.burnTokens(ARGUS_V2_CORE_TOKEN),
      contract.burnTokens(ARGUS_V2_CLUB_TOKEN),
    ]);
    const poolFraction = (10000 - Number(devBps)) / 10000;
    return {
      devPct: Number(devBps) / 100,
      corePct: (poolFraction * Number(coreCfg.bps)) / 100,
      clubPct: (poolFraction * Number(clubCfg.bps)) / 100,
    };
  }, [getReadContract]);

  const subscribe = useCallback(async (payToken, numMonths, signer) => {
    setLoading(true);
    setError(null);
    try {
      const contract = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, signer);
      const payer = await signer.getAddress();
      const required = await getMembershipCharge(payToken, numMonths, false);
      const value = isNativePayToken(payToken) ? required : 0n;
      if (!isNativePayToken(payToken)) await ensureErc20Allowance(payToken, payer, ARGUS_V2_ADDRESS, required, signer);
      // Fixed gas limit — this chain's eth_estimateGas has proven unreliable elsewhere in this
      // app (see usePayment.js/useSubnamePricing.js), so writes use a generous fixed limit
      // instead of trusting the wallet's estimate. subscribe() only ever writes one mapping slot
      // and does at most one refund transfer, so this is comfortably padded, not tuned tight.
      const tx = await contract.subscribe(payToken, numMonths, { value, gasLimit: 200000 });
      const receipt = await tx.wait();
      if (!receipt) throw new Error("Subscription failed");
      return { success: true, txHash: tx.hash };
    } catch (err) {
      console.error("Membership subscribe failed:", err);
      setError(err?.reason || err?.message || "Subscription failed");
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  const subscribeAnnual = useCallback(async (payToken, numYears, signer) => {
    setLoading(true);
    setError(null);
    try {
      const contract = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, signer);
      const payer = await signer.getAddress();
      const required = await getMembershipCharge(payToken, numYears, true);
      const value = isNativePayToken(payToken) ? required : 0n;
      if (!isNativePayToken(payToken)) await ensureErc20Allowance(payToken, payer, ARGUS_V2_ADDRESS, required, signer);
      const tx = await contract.subscribeAnnual(payToken, numYears, { value, gasLimit: 200000 });
      const receipt = await tx.wait();
      if (!receipt) throw new Error("Annual subscription failed");
      return { success: true, txHash: tx.hash };
    } catch (err) {
      console.error("Annual membership subscribe failed:", err);
      setError(err?.reason || err?.message || "Annual subscription failed");
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  return {
    isConfigured,
    getMembershipPricePerMonth,
    getAnnualMembershipPricePerYear,
    getMembershipExpiry,
    getAnnualMembershipExpiry,
    getIsMembershipActive,
    getIsAnnualMember,
    getTotalCoreBurned,
    getTotalClubBurned,
    getMembershipCharge,
    getBurnEstimate,
    getBurnShares,
    getCoreDiscountBps,
    subscribe,
    subscribeAnnual,
    loading,
    error,
  };
}

export { SECONDS_PER_MONTH, SECONDS_PER_YEAR };
