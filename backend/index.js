import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import generateNftRouter from "./utils/GenerateNft.js";
import telegramLinkRouter, { registerTelegramWebhook } from "./utils/telegramLinkRouter.js";
import discordTapRouter from "./utils/discordTapBot.js";
import notisLinkRouter, { registerNotisWebhook } from "./utils/notisLinkRouter.js";
import tokenChartRouter from "./utils/tokenChartRouter.js";
import tokenLiquidityLockRouter from "./utils/tokenLiquidityLockRouter.js";
import r2CacheProxyRouter from "./utils/r2CacheProxyRouter.js";
import fxRateRouter from "./utils/fxRateRouter.js";
import cexAddressesRouter from "./utils/cexAddressesRouter.js";
import { startMarketplaceWatcher } from "./utils/marketplaceWatcher.js";
import { startSubnamePriceChangeWatcher } from "./utils/subnamePriceChangeWatcher.js";
import { startSubnameDomainsCache } from "./utils/subnameDomainsCache.js";
import { startActivatedDomainsCache } from "./utils/activatedDomainsCache.js";
import { startMarketplaceSellersCache } from "./utils/marketplaceSellersCache.js";
import { startOwnedNamesCache } from "./utils/ownedNamesCache.js";
import { startNameServiceStatsCache } from "./utils/nameServiceStatsCache.js";
import { startEtnPriceCache } from "./utils/etnPriceCache.js";
import { startTokenPriceCache } from "./utils/tokenPriceCache.js";
import { startTokenLiquidityCache } from "./utils/tokenLiquidityCache.js";
import { startContractBadges } from "./services/contractCheck/badges.js";
import { startContractAlerts } from "./utils/contractAlertScheduler.js";
import { startAppRescans } from "./utils/appRescanScheduler.js";
import { startTokenLocksCache } from "./utils/tokenLocksCache.js";
import { startCoreTaxScheduleRefresh } from "./services/coreTaxScheduleService.js";
import { startTvlHistory } from "./utils/tvlHistory.js";
import { startEtnBridge } from "./utils/etnBridge.js";
import { startHyperlaneBridge } from "./utils/hyperlaneBridge.js";
import { startTeamWalletDestinations } from "./utils/teamWalletsDestinations.js";
import { startTeamWalletsCache } from "./utils/teamWalletsCache.js";
import { startTeamWalletsBalanceHistory } from "./utils/teamWalletsBalanceHistory.js";
import { startCexBalanceHistory } from "./utils/cexBalanceHistory.js";
import { startCexLiquidity } from "./utils/cexLiquidity.js";
import { startCompetitorLiquidity } from "./utils/competitorLiquidity.js";
import { startMigrationWalletTracker } from "./utils/migrationWalletTracker.js";
import { startMemoryMonitor } from "./utils/memoryMonitor.js";
import { startExpiryAlertScheduler } from "./utils/expiryAlertScheduler.js";
import { startDashboardStatsCache } from "./utils/dashboardStatsCache.js";
import { startNftSalesCache } from "./utils/nftSalesCache.js";
import { startDailyBlockStatsCache } from "./utils/dailyBlockStatsCache.js";
import { startHourlyActivityCache } from "./utils/hourlyActivityCache.js";
import { startValidatorRewardsCache } from "./utils/validatorRewardsCache.js";
import { startValidatorWalletsCache } from "./utils/validatorWalletsCache.js";
import { startArgusAlertsScheduler } from "./utils/argusAlertsScheduler.js";
import { startHorkosAlertsScheduler } from "./utils/horkosAlertsScheduler.js";
import { startSubdomainAdvertScheduler } from "./utils/subdomainAdvertScheduler.js";
import { startCoreClashBurnWatcher } from "./utils/coreClashBurnWatcher.js";
import { startCoreClashSwapWatcher } from "./utils/coreClashSwapWatcher.js";
import { startCoreClashNftMintWatcher } from "./utils/coreClashNftMintWatcher.js";
import { startCoreClashNftSaleWatcher } from "./utils/coreClashNftSaleWatcher.js";
import { startCoreClashAdvertScheduler } from "./utils/coreClashAdvertScheduler.js";
import coreClashV2Router from "./utils/coreClashV2Router.js";
import { startCoreClashV2 } from "./services/coreClash/index.js";
import { startTapBot } from "./utils/tapBot.js";
import { startPremiumSubscriptionWatcher } from "./utils/premiumSubscriptionWatcher.js";
import { startPnlAutoFinalizeScheduler } from "./utils/pnlAutoFinalizeScheduler.js";
import { startPnlSplitExecutionScheduler } from "./utils/pnlSplitExecutionScheduler.js";
import { startSubscriptionRevenueSweepScheduler } from "./utils/subscriptionRevenueSweepScheduler.js";
import { startArgusV2Watcher } from "./utils/argusV2Watcher.js";
import { startArgusV2SplitScheduler } from "./utils/argusV2SplitScheduler.js";
import { startArgusV2SweepScheduler } from "./utils/argusV2SweepScheduler.js";
import { startWalletAlertScheduler } from "./utils/walletAlertScheduler.js";
import { startTokenPriceAlertScheduler } from "./utils/tokenPriceAlertScheduler.js";
import { startPortfolioAlertScheduler } from "./utils/portfolioAlertScheduler.js";
import { startPositionAlertScheduler } from "./utils/positionAlertScheduler.js";
import { startPortfolioDigestScheduler } from "./utils/portfolioDigestScheduler.js";
import { startSubscriptionReminderScheduler } from "./utils/subscriptionReminderScheduler.js";
import { startPnlSnapshotScheduler } from "./utils/pnlSnapshotScheduler.js";
import { startPriceTopUpScheduler } from "./utils/priceTopUpScheduler.js";
import { startBlockscoutWatch } from "./utils/blockscoutWatch.js";
import { startEtnAccumulatorBot } from "./utils/etnAccumulatorBot.js";
import { startFlashArbBot } from "./utils/flashArbBot.js";
import { startEtnBotHistory } from "./services/etnBotHistory.js";
import pnlSnapshotRouter from "./utils/pnlSnapshotRouter.js";
import adminSplitRouter from "./utils/adminSplitRouter.js";
import appRegistryAdminRouter from "./utils/appRegistryAdminRouter.js";
import adminMembersRouter from "./utils/adminMembersRouter.js";
import pnlStatementRouter from "./utils/pnlStatementRouter.js";
import premiumDashboardRouter from "./utils/premiumDashboardRouter.js";
import premiumAlertsRouter from "./utils/premiumAlertsRouter.js";
import coreTierDemoRouter from "./utils/coreTierDemoRouter.js";
import contractCheckRouter from "./utils/contractCheckRouter.js";
import appCheckRouter from "./utils/appCheckRouter.js";
import bubblemapsRouter from "./utils/bubblemapsRouter.js";
import { startBubblemapWorker } from "./services/bubblemaps/worker.js";

dotenv.config();

const app = express();

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (server-to-server, curl, Postman, health checks)
    if (!origin) return callback(null, true);

    if (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    console.warn(`CORS blocked request from origin: ${origin}`);
    return callback(new Error("Not allowed by CORS"));
  },
}));
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "etn-name-service-backend" });
});

app.use("/api", generateNftRouter);
app.use("/api", telegramLinkRouter);
app.use("/api", discordTapRouter);
app.use("/api", notisLinkRouter);
app.use("/api", tokenChartRouter);
app.use("/api", tokenLiquidityLockRouter);
app.use("/api", r2CacheProxyRouter);
app.use("/api", fxRateRouter);
app.use("/api", cexAddressesRouter);
app.use("/api", pnlStatementRouter);
app.use("/api", premiumDashboardRouter);
app.use("/api", premiumAlertsRouter);
app.use("/api", pnlSnapshotRouter);
app.use("/api", adminSplitRouter);
app.use("/api", appRegistryAdminRouter);
app.use("/api", adminMembersRouter);
app.use("/api", coreTierDemoRouter);
app.use("/api", contractCheckRouter);
app.use("/api", appCheckRouter);
app.use("/api", bubblemapsRouter);
app.use("/api", coreClashV2Router);

const PORT = process.env.PORT || 3001;

// Unlike startMarketplaceWatcher()/startSubnameDomainsCache() above (plain sync functions), the
// Core Clash start functions are async — they do awaited setup (reading token metadata, checking
// contract state) before entering their poll loop. Called bare with no await/catch, a startup
// failure (e.g. a malformed CORE_CLASH_BACKEND_PRIVATE_KEY) would become an unhandled promise rejection,
// which can crash the entire process on newer Node — taking the unrelated NFT-image backend down
// with it over what should be one disabled bot. This keeps a bad one from affecting the rest.
function safeStart(name, startFn) {
  Promise.resolve()
    .then(() => startFn())
    .catch((err) => console.error(`❌ ${name} failed to start:`, err.message || err));
}

app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
  startMemoryMonitor();
  startMarketplaceWatcher();
  startSubnamePriceChangeWatcher();
  startSubnameDomainsCache();
  startActivatedDomainsCache();
  startMarketplaceSellersCache();
  startOwnedNamesCache();
  startNameServiceStatsCache();
  startEtnPriceCache();
  startTokenPriceCache();
  startTokenLiquidityCache();
  startContractBadges();
  startContractAlerts();
  startAppRescans();
  startTokenLocksCache();
  startCoreTaxScheduleRefresh();
  startTvlHistory();
  startTeamWalletsCache();
  startTeamWalletsBalanceHistory();
  startCexBalanceHistory();
  startCexLiquidity();
  startCompetitorLiquidity();
  startMigrationWalletTracker();
  startEtnBridge();
  startHyperlaneBridge();
  startTeamWalletDestinations();
  startExpiryAlertScheduler();
  startDashboardStatsCache();
  startNftSalesCache();
  startDailyBlockStatsCache();
  startHourlyActivityCache();
  startValidatorRewardsCache();
  startValidatorWalletsCache();
  safeStart("Telegram webhook registration", registerTelegramWebhook);
  safeStart("Notis (Planet Zephyros) webhook registration", registerNotisWebhook);
  safeStart("Subdomain advert scheduler", startSubdomainAdvertScheduler);

  // Telegram bots ported from etn-zephyrprime/CoreClashGame — see
  // backend/utils/coreClashConfig.js for why. Each one no-ops (logs and returns) if its required
  // env vars aren't set, same as startMarketplaceWatcher() above.
  safeStart("Core Clash burn watcher", startCoreClashBurnWatcher);
  safeStart("Core Clash swap watcher", startCoreClashSwapWatcher);
  safeStart("Core Clash NFT mint watcher", startCoreClashNftMintWatcher);
  safeStart("Core Clash NFT sale watcher", startCoreClashNftSaleWatcher);
  // SUSPENDED (on request) — commented out, not removed, so it can be turned back on by
  // uncommenting this line. File/logic untouched; this only stops it from starting at all.
  // safeStart("Core Clash advert scheduler", startCoreClashAdvertScheduler);
  // (The Core Clash drip bot was removed 2026-12-29: its CoreDripFunderV2 contract was drained, so there
  // is nothing left to drip. CORE_CLASH_BACKEND_PRIVATE_KEY is no longer used and can be deleted.)
  // Core Clash V2 (the restarted game: CoreClashGameV2 contract) — indexer, automatic reveal/settle,
  // weekly league, CORE/CLUB price oracle. See backend/services/coreClash/config.js.
  safeStart("Core Clash V2", startCoreClashV2);
  safeStart("Tap bot", startTapBot);

  // Premium Feature #1 (per-wallet PnL statements) — see backend/services/pnlStatementGenerator.js
  // and the PremiumSubscription contract in the PlanetZephyros repo. All three no-op cleanly if
  // their required env vars (DATABASE_URL / PREMIUM_SUBSCRIPTION_ADDRESS / BACKEND_PRIVATE_KEY —
  // deliberately NOT CORE_CLASH_BACKEND_PRIVATE_KEY, a separate key used only by the Core Clash
  // bots above) aren't set, same as every other optional feature above.
  safeStart("Premium subscription watcher", startPremiumSubscriptionWatcher);
  safeStart("PnL auto-finalize scheduler", startPnlAutoFinalizeScheduler);
  safeStart("PnL split execution scheduler", startPnlSplitExecutionScheduler);
  safeStart("Subscription revenue sweep scheduler", startSubscriptionRevenueSweepScheduler);
  // ArgusV2 (UUPS PnL statement V2) runs alongside V1. Each no-ops unless ARGUS_V2_ADDRESS is set.
  safeStart("ArgusV2 watcher", startArgusV2Watcher);
  safeStart("ArgusV2 split scheduler", startArgusV2SplitScheduler);
  safeStart("ArgusV2 sweep scheduler", startArgusV2SweepScheduler);

  // Premium Feature #3 (Telegram alerts) — see migrations/009_alerts.sql. Reuses the Telegram
  // link every premium feature already authenticates against; no separate linking flow.
  safeStart("Blockscout watch", startBlockscoutWatch);
  safeStart("Wallet alert scheduler", startWalletAlertScheduler);
  safeStart("Token price alert scheduler", startTokenPriceAlertScheduler);
  safeStart("Portfolio alert scheduler", startPortfolioAlertScheduler);
  safeStart("Position alert scheduler", startPositionAlertScheduler);
  safeStart("Portfolio digest scheduler", startPortfolioDigestScheduler);
  safeStart("Subscription reminder scheduler", startSubscriptionReminderScheduler);
  safeStart("PnL snapshot scheduler", startPnlSnapshotScheduler);
  safeStart("Price top-up scheduler", startPriceTopUpScheduler);
  // Argus alerts to the Planet Zephyros group (token locks, team wallets, validators, CEX, ETN bridge, Hyperlane).
  safeStart("Argus alerts", startArgusAlertsScheduler);
  // Horkos (P2P escrow): new offers, completed trades and a daily open-offers list.
  safeStart("Horkos alerts", startHorkosAlertsScheduler);

  // ETN accumulator bot — off unless ETN_BOT_ENABLED=true; paper-trades unless ETN_BOT_MODE=live.
  safeStart("ETN accumulator bot", startEtnAccumulatorBot);
  safeStart("ETN flash-arb bot", startFlashArbBot);
  safeStart("ETN bot balance history", startEtnBotHistory);
  safeStart("Argus Bubblemaps worker", startBubblemapWorker);
});