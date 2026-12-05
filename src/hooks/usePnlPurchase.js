import { useState, useCallback } from "react";
import { ethers } from "ethers";
import { ARGUS_V2_ADDRESS, ARGUS_V2_CLUB_TOKEN, ARGUS_V2_CORE_TOKEN, RPC_URL, PNL_BACKEND_URL } from "../config.js";
import { ARGUS_V2_ABI } from "../abis/argusV2Abi.js";
import { applyCoreDiscount, ensureErc20Allowance, isNativePayToken } from "../utils/argusV2.js";

export function usePnlPurchase() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const isConfigured = !!ARGUS_V2_ADDRESS;

  const getReadContract = useCallback(() => {
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    return new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, provider);
  }, []);

  /** Per-period base price for `payToken`, and whether that token is enabled for purchases. */
  const getPayTokenPnlPrice = useCallback(async (payToken) => {
    const contract = getReadContract();
    const pt = await contract.payTokens(payToken);
    return { enabled: pt.enabled, pricePerPeriod: pt.pnlPricePerPeriod };
  }, [getReadContract]);

  const getCoreDiscountBps = useCallback(async () => {
    const contract = getReadContract();
    return BigInt(await contract.coreDiscountBps());
  }, [getReadContract]);

  // Share of each PnL payment that goes to the dev wallet and to each burn, read from ArgusV2's own
  // split config. The same split applies to statement purchases and to membership revenue.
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

  // purchasePnlPeriods() itself computes discount eligibility on-chain — this mirrors that same
  // logic up front (plus a couple of extra reads purely for a friendlier "why" in the UI) so the
  // price shown before signing always matches what the contract will actually charge.
  // `activatedDomainNode` (bytes32, or null to skip that path) is the specific domain node the
  // caller wants to claim the discount through, if any — see PnlStatementRequest.jsx for how
  // that's discovered from the wallet's owned/activated names.
  const getDiscountInfo = useCallback(async (address, activatedDomainNode) => {
    const contract = getReadContract();

    const [eligible, isAnnual, isWhitelisted, erevosSharesAddr] = await Promise.all([
      contract.isEligibleForDiscount(address),
      contract.isAnnualMember(address),
      contract.whitelisted(address),
      contract.erevosShares(),
    ]);

    if (isAnnual) return { discounted: true, reason: "annual member" };
    if (isWhitelisted) return { discounted: true, reason: "whitelisted" };
    if (eligible && erevosSharesAddr && erevosSharesAddr !== ethers.ZeroAddress) {
      // isEligibleForDiscount was true and neither annual membership nor whitelist explain it —
      // must be the ErevosShares holder path (the only other thing that function checks).
      return { discounted: true, reason: "Erevos Shares holder" };
    }

    if (activatedDomainNode && activatedDomainNode !== ethers.ZeroHash) {
      const ownsActivatedDomain = await contract.isActivatedDomainOwner(address, activatedDomainNode);
      if (ownsActivatedDomain) return { discounted: true, reason: "activated domain owner" };
    }

    return { discounted: false, reason: null };
  }, [getReadContract]);

  /** The total the contract will charge for `numPeriods` periods, paid in `payToken`. Authoritative:
   * this is the contract's own quotePnlPeriods, so it already includes every discount path and the
   * CORE discount. */
  const getQuote = useCallback(async (payToken, buyer, numPeriods, activatedDomainNode) => {
    const contract = getReadContract();
    return await contract.quotePnlPeriods(payToken, buyer, numPeriods, activatedDomainNode || ethers.ZeroHash);
  }, [getReadContract]);

  /** Client-side preview of each period's price, mirroring ArgusV2's pricing: if discounted, every
   * period costs basePrice/2; otherwise the first costs basePrice and every later one costs
   * basePrice*2/3. The CORE discount is applied to each period the same way the contract does.
   * Preview only: the total sent with a purchase comes from getQuote. */
  const computePeriodPrices = useCallback((basePriceWei, numPeriods, discounted, payToken, coreDiscountBps = 0n) => {
    const discountedPrice = basePriceWei / 2n;
    const multiBuyPrice = (basePriceWei * 2n) / 3n;
    const prices = [];
    for (let i = 0; i < numPeriods; i++) {
      const base = discounted ? discountedPrice : i === 0 ? basePriceWei : multiBuyPrice;
      prices.push(applyCoreDiscount(base, payToken, coreDiscountBps));
    }
    return prices;
  }, []);

  /** `periods`: [{ periodType, year, periodEnd }] — periodEnd is a JS Date or unix-seconds bigint/
   * number for that period's exact end (see src/utils/periodTypes.js's computePeriodBoundaries).
   * The total is read from the contract's own quote right before sending, so the value always
   * matches what the contract will charge. ERC20 pay tokens are approved first if needed. */
  const purchasePnlPeriods = useCallback(async (payToken, trackedWallet, periods, activatedDomainNode, signer) => {
    setLoading(true);
    setError(null);
    try {
      const payer = await signer.getAddress();
      const node = activatedDomainNode || ethers.ZeroHash;
      const totalWei = await getQuote(payToken, payer, periods.length, node);
      const contract = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_ABI, signer);

      if (!isNativePayToken(payToken)) {
        await ensureErc20Allowance(payToken, payer, ARGUS_V2_ADDRESS, totalWei, signer);
      }

      const periodClaims = periods.map((p) => ({
        periodType: p.periodType,
        year: p.year,
        periodEnd: Math.floor((p.periodEnd instanceof Date ? p.periodEnd.getTime() : Number(p.periodEnd) * 1000) / 1000),
      }));
      // Fixed gas limit — same reasoning as usePremiumSubscription.js's subscribe(). Padded per
      // period since each one does its own event emission and validation; comfortable for the
      // MAX_PERIODS_PER_PURCHASE (12) ceiling.
      const gasLimit = 220000 + periods.length * 60000;
      const value = isNativePayToken(payToken) ? totalWei : 0n;
      const tx = await contract.purchasePnlPeriods(payToken, trackedWallet, periodClaims, node, { value, gasLimit });
      const receipt = await tx.wait();
      if (!receipt) throw new Error("Purchase failed");
      return { success: true, txHash: tx.hash };
    } catch (err) {
      console.error("PnL period purchase failed:", err);
      setError(err?.reason || err?.message || "Purchase failed");
      throw err;
    } finally {
      setLoading(false);
    }
  }, [getQuote]);

  // The backend's watcher (premiumSubscriptionWatcher.js) creates statement_requests rows only
  // after it independently confirms the PnlPeriodPurchased events on-chain — never instantly, and
  // never from this frontend telling it "I paid". Polls /api/pnl/statement/by-tx/:txHash until
  // that watcher has caught up (its own poll interval, default 60s) or `maxAttempts` is reached.
  const waitForStatementRequests = useCallback(async (txHash, expectedCount, { maxAttempts = 40, intervalMs = 3000 } = {}) => {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetch(`${PNL_BACKEND_URL}/api/pnl/statement/by-tx/${txHash}`);
        if (res.ok) {
          const requests = await res.json();
          if (Array.isArray(requests) && requests.length >= expectedCount) return requests;
        }
      } catch (err) {
        console.warn("Polling for statement requests failed, retrying:", err.message);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error("Timed out waiting for the backend to record this purchase — it may still be catching up. Check back on this page shortly, or look up your purchase by transaction hash.");
  }, []);

  return {
    isConfigured,
    getPayTokenPnlPrice,
    getCoreDiscountBps,
    getBurnShares,
    getDiscountInfo,
    getQuote,
    computePeriodPrices,
    purchasePnlPeriods,
    waitForStatementRequests,
    loading,
    error,
  };
}
