// Human-readable ABI for ArgusV2 (see PlanetZephyros contracts/premium/ArgusV2.sol). Only the entries
// the frontend calls are listed.
export const ARGUS_V2_ABI = [
  "function payTokens(address) view returns (bool enabled, uint256 membershipPricePerMonth, uint256 annualMembershipPricePerYear, uint256 pnlPricePerPeriod)",
  "function coreToken() view returns (address)",
  "function coreDiscountBps() view returns (uint16)",
  "function totalBurned(address) view returns (uint256)",
  "function membershipExpiry(address) view returns (uint256)",
  "function annualMembershipExpiry(address) view returns (uint256)",
  "function isAnnualMember(address) view returns (bool)",
  "function whitelisted(address) view returns (bool)",
  "function erevosShares() view returns (address)",
  "function isEligibleForDiscount(address) view returns (bool)",
  "function isActivatedDomainOwner(address, bytes32) view returns (bool)",
  "function quotePnlPeriods(address payToken, address buyer, uint256 numPeriods, bytes32 activatedDomainNode) view returns (uint256)",
  "function purchasePnlPeriods(address payToken, address trackedWallet, tuple(uint8 periodType, uint16 year, uint64 periodEnd)[] periods, bytes32 activatedDomainNode) payable",
  "function subscribe(address payToken, uint256 numMonths) payable",
  "function subscribeAnnual(address payToken, uint256 numYears) payable",
  "function devShareBps() view returns (uint16)",
  "function burnTokens(address) view returns (uint16 bps, uint8 method)",
  "function getSwapPath(address payToken, address burnToken) view returns (address[])",
  "function swapRouter() view returns (address)",
];

export const ROUTER_QUOTE_ABI = ["function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])"];

// The V1 contract (PlanetZephyrosPnLStatement) is still live for in-flight requests, and its expiries
// and burn total are still shown alongside V2's.
export const PREMIUM_V1_ABI = [
  "function membershipExpiry(address) view returns (uint256)",
  "function annualMembershipExpiry(address) view returns (uint256)",
  "function totalCoreBurned() view returns (uint256)",
];
