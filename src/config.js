// Chain — Electroneum MAINNET (52014). PlanetZephyrosSubdomainNameServiceV3 is now deployed here
// too; testnet (5201420) is reachable via the env var overrides below if needed.
export const CHAIN_ID = import.meta.env.VITE_CHAIN_ID ? parseInt(import.meta.env.VITE_CHAIN_ID, 10) : 52014;
export const RPC_URL = import.meta.env.VITE_RPC_URL || "https://rpc.ankr.com/electroneum";
export const EXPLORER_BASE_URL = import.meta.env.VITE_EXPLORER_BASE_URL || "https://blockexplorer.electroneum.com";

// Contract addresses
// Redeployed 2026-09-17 as PlanetZephyrosSubdomainServiceV6 — SECURITY FIX, not a feature bump.
// V5's registerSubname (_fulfillSubname) had no check that a label wasn't already taken: every
// subname V3 through V5 has ever created is wrapped with fuses = 0, so NameWrapper's own
// PARENT_CANNOT_CONTROL protection was never active on it, meaning ANYONE (not just the parent
// owner) could call registerSubname again for an already-sold label, pay the current price, and
// silently take over a subname someone else already held. Confirmed exploitable live via a
// read-only eth_call simulation against enssubdomain.etn's real "admin" subname, 2026-09-17.
// V6 adds an availability check (existing, unexpired subnode blocks the sale; a genuinely expired
// one stays purchasable, same as NameWrapper's own expiry rule) — see PlanetZephyros's own
// PlanetZephyrosSubdomainServiceV6.sol header comment for the full writeup. V5, V4, and V3 were
// all paused (owner setPaused(true)) the same day and stay paused permanently — none of them can
// be patched in place (no upgrade path, plain Ownable, immutable constructor wiring), so this is a
// new deployment, not the previous contract's bytecode changing. migrateActivation() lets a domain
// already activated on V5 carry that status over to V6 for free, but existing V5 subname prices do
// NOT carry over automatically; each owner needs to re-call setSubnamePricePerYear on V6
// themselves, and re-approve V6 on NameWrapper (setApprovalForAll) before any subname sale under
// their domain will succeed — same one-time step every prior version bump already required.
export const MARKETPLACE_ADDRESS = import.meta.env.VITE_MARKETPLACE_ADDRESS || "0xFD8944132Cf464Fb756F98D1d203Edf74A2B7aD5";
// Block MARKETPLACE_ADDRESS was deployed at — the public RPC rejects eth_getLogs queries with an
// unscoped fromBlock ("Block range is too large"), so log scans (e.g. discovering which domains
// have a subname price set) start here instead of from genesis. Must be updated alongside
// MARKETPLACE_ADDRESS on every redeploy.
export const MARKETPLACE_DEPLOY_BLOCK = import.meta.env.VITE_MARKETPLACE_DEPLOY_BLOCK
  ? parseInt(import.meta.env.VITE_MARKETPLACE_DEPLOY_BLOCK, 10)
  : 15906639;
// Marketplace contract owner — confirmed live via eth_call to owner() on MARKETPLACE_ADDRESS
// right after the V5 deploy (same address V3/V4 already used, unchanged). Gates the
// buyBackAndBurn button in BurnPoolCard: that function is onlyOwner on-chain, so anyone else's
// wallet would just get a revert. Must be kept in sync if ownership is ever transferred
// (transferOwnership) or the contract is redeployed.
export const MARKETPLACE_OWNER_ADDRESS = "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099";
// Every deprecated marketplace this app used to point at, most-recent-first — each is left live
// on-chain, no longer written to, but its totalCoreBurned/sellerAmount/listings/activation history
// is real lifetime activity that shouldn't vanish from the site just because the current contract
// is a fresh deployment starting its own on-chain counters at 0. Everything that needs "lifetime,
// not just since the latest switch" (useBurnPool.js's Total CORE Burned, the marketplace listings
// merge, activated-domains/owned-names discovery, migrateActivation's own chain, the various
// backend caches) iterates this list alongside MARKETPLACE_ADDRESS. migrateActivation itself only
// ever reads ONE hop back (its own immutable legacyMarketplace, i.e. LEGACY_MARKETPLACES[0]) — a
// domain activated on V3 but never migrated to V4 needs two calls to reach V5 (V4's own
// migrateActivation first, then V5's), not one; see useSubnamePricing.js's isDomainActivated/
// migrateActivation for how the frontend walks this chain and offers both steps as one button.
// Earlier V2 deployments (0xd9BC87b41c8011c9CaEeda91167cacfFD91Cd22c block 15204649;
// 0x775c9BF1516811349915fC50E471875252Bb5Ef3 block 15201936;
// 0x1191C7c0558F52a7282C00Bc477aA16187C1fE64 block 15188489) are also left live on-chain but
// predate this list — no known real activity there beyond what V3 itself already accounts for.
export const LEGACY_MARKETPLACES = [
  { address: import.meta.env.VITE_LEGACY_MARKETPLACE_V5_ADDRESS || "0x2ac8363A60CB054A948CFdf8b34F3813E4528AE7", deployBlock: 15874925 }, // V5 -- paused 2026-09-17, see MARKETPLACE_ADDRESS's own comment
  { address: import.meta.env.VITE_LEGACY_MARKETPLACE_V4_ADDRESS || "0xfE95DdE1832453D2A73E48C737aBFA21463C63d2", deployBlock: 15873016 }, // V4 -- paused 2026-09-17
  { address: import.meta.env.VITE_LEGACY_MARKETPLACE_V3_ADDRESS || "0x392fd031910e5D58650160f41a501ccc29B1eD13", deployBlock: 15207471 }, // V3 -- paused 2026-09-17
];

// Candidate ERC20 payment tokens whitelisted on V5 as of the currency-configuration pass done via
// PlanetZephyros's configureMarketplaceV5Currencies_remix.ts (2026-09-15) — same 9 tokens, same
// addresses/symbols/decimals that script itself used. This list is NOT the authoritative source of
// truth: whitelistedPaymentTokens is an on-chain, owner-adjustable mapping with no enumeration
// function (a plain mapping can't be iterated on-chain), so there is no way to ask the contract
// "what's whitelisted right now" directly — every consumer of this list (usePaymentTokens.js) must
// still live-check marketplace.whitelistedPaymentTokens(token) for each candidate here before
// trusting it as actually usable, so a token the owner later de-whitelists disappears from the UI
// on its own, and a genuinely new token added later needs a code change here (or, if this ever
// becomes a real pain point, its own tiny published cache the same way subnameDomainsCache.js
// publishes domain pricing today).
export const CANDIDATE_PAYMENT_TOKENS = [
  { symbol: "BOLT", address: "0x043fAa1b5C5FC9a7dc35171f290c29ECDE0cCff1", decimals: 18 },
  { symbol: "CORE", address: "0x309B916b3A90cb3E071697Ea9680e9217A30066f", decimals: 18 },
  { symbol: "DYNO", address: "0xEe432C220273e4F949007B4c1946562826Efa055", decimals: 18 },
  { symbol: "PDY", address: "0xc20d02538368D8F7deBeAeB99D9a8b4d4D1DDC1C", decimals: 18 },
  { symbol: "FUGAZI", address: "0x075533AB8EeC6A6999F07C8bc2f1900eB8312e25", decimals: 18 },
  { symbol: "USDC", address: "0x3187deAd7A2Bd6770F5Fe81495D1B715926AAe6e", decimals: 6 },
  { symbol: "USDT", address: "0x48E722f1458b253c2FB0E573F939318D7Dbd54e7", decimals: 6 },
  { symbol: "CLUB", address: "0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131", decimals: 18 },
  { symbol: "DCNT", address: "0xE74e4E7A064310466f3bdBd3F3Ce4e8c8F7CF1d5", decimals: 18 },
];
export const REGISTRAR_CONTROLLER_ADDRESS = import.meta.env.VITE_REGISTRAR_CONTROLLER_ADDRESS || "0x5cD5CEFDc5925cA6A9A38D2AA810d5aeD360b21C";
export const BASE_REGISTRAR_ADDRESS = import.meta.env.VITE_BASE_REGISTRAR_ADDRESS || "0x5207496C1248BbD2AeeDd57Bde44dd9d4E9F1b59";
// registerName() (via this app) always wraps — the raw ERC721 ends up owned by NameWrapper
// itself, so ownership lookups for names registered *through this app* must query
// NameWrapper.ownerOf(node), not BaseRegistrar.ownerOf(tokenId) (which just returns
// NameWrapper's own address post-wrap). Names registered directly through Electroneum, outside
// this app, are NOT wrapped — see useRenewal.js's getOwner(), which falls back to
// BaseRegistrar.ownerOf(tokenId) for exactly that case.
export const NAME_WRAPPER_ADDRESS = import.meta.env.VITE_NAME_WRAPPER_ADDRESS || "0xd8F4B1A91469B05d9E0b15Cac4917Ee47b2A6f64";

// namehash("etn") — Electroneum's ENS fork uses its own TLD, not "eth". Confirmed on-chain:
// ENSRegistry.owner(this node) returns exactly BaseRegistrarImplementation's address. Same value
// on every chain — it's just a hash, not a deployed address.
export const ETN_NODE = "0x69a3977d40595dbc343e3fa6ddbd26dbe31cc237836622384941b3c5148974cd";

// ReverseRegistrar — lets a wallet set/read its primary ("reverse") name via setName /
// setNameForAddr. Electroneum TESTNET uses a different address
// (0x470680Df59dB243409F67ec7EaC78D8e6f834047) — override via the env var if you point this app
// at testnet.
export const REVERSE_REGISTRAR_ADDRESS =
  import.meta.env.VITE_REVERSE_REGISTRAR_ADDRESS || "0xFBB14eDBD8D3f6E7BB240bFA388f6582df0d8E7A";

// The real ENS Registry (confirmed via BaseRegistrar.ens() / NameWrapper.ens() both returning
// this exact address) — source of truth for which resolver is actually assigned to a given node,
// so forward-record reads/writes (setAddr) always target whatever resolver a name is genuinely
// pointed at, not an assumed default. Every wrapped name in this app currently resolves through
// Electroneum's own PublicResolver, 0xDb4A3Abb6703232e20a118a104e7f4EbB3e2738D (not something we
// deploy/control), but reading it dynamically means this keeps working if that ever changes for
// a given name (e.g. via NameWrapper.setResolver).
export const ENS_REGISTRY_ADDRESS =
  import.meta.env.VITE_ENS_REGISTRY_ADDRESS || "0x6F311F2212593165988Dff84977e24C1005dBb85";

// Default renewal duration — 1 year flat, matching the real registrar's own year-based pricing.
export const DEFAULT_DURATION_SECONDS = 365 * 24 * 60 * 60;

// Preset registration lengths, priced the same way the real ETHRegistrarController does — a flat
// per-second rate, so N years just costs N times the 1-year price.
const YEAR_SECONDS = 365 * 24 * 60 * 60;
export const DURATION_OPTIONS = [
  { label: "1 year", seconds: YEAR_SECONDS },
  { label: "2 years", seconds: 2 * YEAR_SECONDS },
  { label: "3 years", seconds: 3 * YEAR_SECONDS },
  { label: "5 years", seconds: 5 * YEAR_SECONDS },
];

// UI-only floor on what a domain owner can set their subname price to — not enforced on-chain,
// just keeps the "Set Price" form from accepting an accidentally-tiny value (e.g. a misplaced
// decimal). Setting price to 0 (turning sales off entirely) is exempt from this minimum.
export const MIN_SUBNAME_PRICE_PER_YEAR_ETN = "1000";

// Reown
export const REOWN_PROJECT_ID = import.meta.env.VITE_REOWN_PROJECT_ID || "146ee334d324044083b6427d4bbf9202";

// Backend — NFT image generation + R2 upload (see backend/index.js)
export const BACKEND_IMAGE_URL = import.meta.env.VITE_BACKEND_IMAGE_URL || "https://electroneumnameservice.onrender.com";

// Premium Feature #1 — Per-Wallet PnL Statements (see PlanetZephyros repo,
// contracts/premium/PremiumSubscription.sol, and this backend's backend/utils/pnlStatementRouter.js).
// Deployed to MAINNET 2026-08-31: 0x05Cc5a4Cbf18113f7e9c1675a0Ffc702BA7876E1, block 15621940, tx
// 0x05cbbc0c8eb1aef641695aef5bde132445fe21dd704b911b17ddf169e944b1a3. owner/coreToken/swapRouter
// confirmed correct on-chain post-deploy; operator/splitDestination were INITIALLY wired to an
// unexpected address (not the intended CORE_CLASH_BACKEND_PRIVATE_KEY address) — likely a stale
// Remix workspace copy of the deploy script — caught via a failed executeSplitForPeriod dry run
// ("Not operator" revert) and corrected via setOperator/setSplitDestination before going live; see
// PlanetZephyros's deployPremiumSubscription_mainnet_remix.ts for the deploy script itself. Full
// dry run (100 ETN purchase -> split -> real ETN->CORE swap -> burn) verified working end-to-end
// on mainnet before pnlPricePerPeriod was reset from its 100 ETN test value to its real price.
export const ARGUS_V2_ADDRESS =
  import.meta.env.VITE_ARGUS_V2_ADDRESS || "0x2aBF7AB10c83b8fB77Ce0c69bf56a6C2e6ef7781";

// CORE token on mainnet. Pay-in-CORE is only offered when this is set.
export const ARGUS_V2_CORE_TOKEN =
  import.meta.env.VITE_ARGUS_V2_CORE_TOKEN || "0x309B916b3A90cb3E071697Ea9680e9217A30066f";

// CLUB token on mainnet. ArgusV2 burns it as the second burn token (sent to the dead address).
export const ARGUS_V2_CLUB_TOKEN =
  import.meta.env.VITE_ARGUS_V2_CLUB_TOKEN || "0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131";

export const PREMIUM_SUBSCRIPTION_ADDRESS =
  import.meta.env.VITE_PREMIUM_SUBSCRIPTION_ADDRESS || "0x05Cc5a4Cbf18113f7e9c1675a0Ffc702BA7876E1";

// Same backend as BACKEND_IMAGE_URL above (one backend serves both) — separate constant purely
// for readability at call sites that have nothing to do with NFT images.
export const PNL_BACKEND_URL = import.meta.env.VITE_PNL_BACKEND_URL || BACKEND_IMAGE_URL;

// Public (no-auth) base URL for the R2 bucket NFT images are uploaded to — the bucket's
// "Enable public access" r2.dev subdomain, not the Cloudflare account/dashboard itself. Safe to
// ship in the frontend bundle: it only serves what's already meant to be publicly readable.
// See backend/utils/R2Upload.js (same value, as R2_PUBLIC_URL) and utils/ens.js's
// computeNftImageUrl for how a name's object key is derived.
export const R2_PUBLIC_URL = import.meta.env.VITE_R2_PUBLIC_URL || "https://pub-deada542de8447159d3f31e49afa0b23.r2.dev";

// Every browser-side JSON cache read (dashboard stats, owned names, ETN price, etc.) goes through
// this backend proxy (backend/utils/r2CacheProxyRouter.js) instead of hitting R2_PUBLIC_URL
// directly. Found live: Cloudflare's r2.dev "Public Development URL" doesn't apply the bucket's
// CORS policy at all (documented as dev-only/rate-limited; CORS is only ever mentioned for custom
// domains, which need a paid Cloudflare plan or a DNS migration this project's domain — hosted on
// Vercel — didn't want to do), so a real browser fetch() against it fails even though the object
// itself is perfectly fine (confirmed via curl succeeding for the exact same URL every time). A
// server-to-server fetch (this backend already has to R2 for the *write* side of every cache
// anyway) never involves browser CORS at all, sidestepping the problem entirely. NFT images stay
// a direct R2_PUBLIC_URL read (see utils/ens.js) since an <img src> never needed CORS either way.
export const r2ProxyUrl = (filename) => `${BACKEND_IMAGE_URL}/api/r2/${filename}`;
