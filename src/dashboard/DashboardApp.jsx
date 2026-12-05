import React, { useState, Suspense, lazy } from "react";
import DashboardHeader from "./components/DashboardHeader.jsx";
import CurrencySelector from "./components/CurrencySelector.jsx";
import { useCurrency } from "./hooks/useCurrency.js";
import { Eye, Sparkles } from "lucide-react";
import { green, greenGlow, blueGlow, mutedLight, background, panel, panel2, monoFont, gold, goldGlow, silver, silverGlow, border } from "./theme.js";
import DashboardNav from "./components/DashboardNav.jsx";
import MainSectionNav from "./components/MainSectionNav.jsx";
import EtnPriceChart from "./components/EtnPriceChart.jsx";
import CoreTierBurnedCard from "./components/CoreTierBurnedCard.jsx";
import ClubTierBurnedCard from "./components/ClubTierBurnedCard.jsx";
import DashboardFooter from "./components/DashboardFooter.jsx";
import AboutArgus from "./components/AboutArgus.jsx";
import Overview from "./components/Overview.jsx";
import TokenLeaderboard from "./components/TokenLeaderboard.jsx";
import TokenDetail from "./components/TokenDetail.jsx";
import AddressLookup from "./components/AddressLookup.jsx";
import NameServiceStats from "./components/NameServiceStats.jsx";
import TeamWalletsTab from "./components/TeamWalletsTab.jsx";
import CexBalancesTab from "./components/CexBalancesTab.jsx";
import EtnBridgeTab from "./components/EtnBridgeTab.jsx";
import HyperlaneBridgeTab from "./components/HyperlaneBridgeTab.jsx";
import DashboardErrorBoundary from "./components/DashboardErrorBoundary.jsx";
import { useSessionAnalytics, trackTabView } from "./hooks/useSessionAnalytics.js";
// Core Tier's public demo — imported DIRECTLY (not lazily), unlike PortfolioDashboardSection and
// PremiumDashboardSection below: it has zero wallet-connection dependency (see CoreTierDemoPage.jsx's
// own header comment for how that's verified), so mounting it doesn't pull the WalletConnect/AppKit
// bundle in the way lazy-loading those other two exists specifically to avoid. Reachable only via
// CoreTierPortfolio's "View Demo" button (handleViewDemo below) — deliberately not in
// DashboardNav's own TABS list, same spirit as the /statement/:requestId deep link.
import CoreTierDemoPage from "./premium/components/CoreTierDemoPage.jsx";

// Premium Feature #1 (per-wallet PnL statements) — the one wallet-requiring tab on this otherwise
// walletless dashboard. Loaded via React.lazy specifically so importing it (and the
// WalletConnect/AppKit side effect that import chain triggers — see useReownWallet.jsx) only
// happens once a visitor actually clicks the Premium tab, preserving the "no wallet code loads at
// all for a dashboard visitor who never touches this" property the rest of this file's own
// original comment already established for every other tab.
const PremiumDashboardSection = lazy(() => import("./premium/PremiumDashboardSection.jsx"));
// Core Tier — the second wallet-requiring tab, its own lazy chunk for the same reason as
// PremiumDashboardSection above (see that file's own header comment on why the two stay split).
const PortfolioDashboardSection = lazy(() => import("./premium/PortfolioDashboardSection.jsx"));

// Duplicates PnlStatementRequest.jsx's own DEMO_STATEMENT_REQUEST_ID constant rather than
// importing it from there — see that file's own comment on this exact value for why: it eagerly
// imports ethers/usePnlPurchase and is only ever reached via PremiumDashboardSection.jsx's lazy
// chunk, so importing anything from it here would pull that whole chain into the base bundle.
const DEMO_STATEMENT_REQUEST_ID = "830724ea-c676-4f17-8de1-e675e45fc995";

// Which granular tab ids belong to the "Core Tier & PnL Statements" top-level section (vs. the
// free "Electroneum Dashboard" section, every other tab id) — see MainSectionNav.jsx. "demo" is
// included since CoreTierDemoPage is reached from within this section (CoreTierPortfolio's own
// "View Demo" button, or the new landing-page one) and should keep reading as part of it, even
// though it's not one of the 2 sub-tab buttons themselves.
const CORE_TIER_GROUP_TABS = ["portfolio", "premium", "demo"];

// The "Core Tier & PnL Statements" section's own 2 sub-tabs — same gold/silver color convention
// DashboardNav.jsx's ACCENTS established for these two features (gold = Core Tier, silver = PnL
// Statement), but a deliberately DIFFERENT shape/treatment from NavButton's own blocky, solid-fill
// tab — these sit directly under the big, solid-filled "Core Tier & PnL Statements" parent tab, so
// a pixel-identical child would read as a confusing repeat of the same button rather than a step
// down into it. See CoreTierSubTabBar below.
const CORE_TIER_SUB_TABS = [
  { id: "portfolio", label: "Multi-wallet Tracking", accent: "gold" },
  { id: "premium", label: "Profit & Loss Statements", accent: "silver" },
];

// A joined two-segment control (one bordered pill, split in two) rather than two separate small
// buttons — confirmed live that two independent small pills floating in open space "looked a
// little lost" next to MainSectionNav's own large, separately-bordered blocks above. A single
// fused unit always sits side by side (nothing to wrap onto its own line) and reads as a genuinely
// different UI PATTERN from the parent tabs, not just a smaller copy of the same block style — the
// active segment fills solid with its gold/silver color (bold, confident) rather than the parent's
// outline-on-dark treatment, so the two levels are unmistakably distinct at a glance.
function CoreTierSubTabBar({ tab, onChange }) {
  return (
    <div
      style={{
        display: "flex",
        width: "100%",
        maxWidth: 420,
        margin: "0 auto 24px",
        borderRadius: 10,
        border: `1px solid ${border}`,
        overflow: "hidden",
        background: panel2,
      }}
    >
      {CORE_TIER_SUB_TABS.map((t) => {
        const accentColor = t.accent === "gold" ? gold : silver;
        const accentGlow = t.accent === "gold" ? goldGlow : silverGlow;
        const isActive = t.id === tab;
        return (
          <button
            key={t.id}
            onClick={() => onChange(t.id)}
            style={{
              flex: 1,
              padding: "10px 12px",
              border: "none",
              background: isActive ? accentColor : "transparent",
              color: isActive ? panel : mutedLight,
              boxShadow: isActive ? `0 0 14px ${accentGlow}` : undefined,
              fontFamily: monoFont,
              fontSize: 11,
              fontWeight: 800,
              letterSpacing: 0.4,
              textTransform: "uppercase",
              cursor: "pointer",
            }}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

// Free-tier Electroneum on-chain dashboard — read-only, no login required for every tab except
// Premium (see that lazy import above). Everything else here stays exactly as walletless as
// before: no top-level import of useReownWallet.jsx anywhere outside the Premium tab's own lazy
// chunk, so main.jsx's hostname-based dynamic import still keeps the Reown/WalletConnect bundle
// (and its network calls) out of the base dashboard build for visitors who never open Premium.
export default function DashboardApp() {
  // Subscribes this top-level component to currency changes purely so switching currency forces a
  // full re-render sweep of everything below — every formatUsdPrice() call downstream reads the
  // current currency/rate directly at render time (see useCurrency.js's own header comment), so
  // there's nothing else to wire up: no currency prop to thread through, this call is the only
  // reason a change anywhere (CurrencySelector, below) reaches every tab.
  useCurrency();
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  // /pnl opens straight to the Premium (PnL Statement) tab — the feature's canonical link,
  // dashboard.planetzephyros.xyz/pnl. Same for /statement/:requestId below (a specific statement's
  // own deep link, extracted separately just below).
  //
  // /premium now opens Core Tier instead (confirmed decision) — Core Tier's own nav label is
  // "Premium - Core Tier", so /premium reading as "the premium tab" now means that one. /premium
  // used to alias PnL Statement purely for backward compatibility with the "Request another
  // statement" link baked into every PDF generated before /pnl became the canonical path (see
  // PREMIUM_TAB_URL history in pnlStatementGenerator.js) — there's no way to tell that old link
  // apart from a fresh /premium visit (same bare path either way), so this is a deliberate,
  // accepted one-time breakage for already-issued PDFs' own "Request another statement" link, not
  // an oversight. Nothing generated going forward is affected — those now use /pnl.
  // null = neither section picked yet — the landing screen (2 parent buttons, demo buttons, ETN
  // Price chart, CORE Burned card) shown below, with NEITHER section's content loaded. Deliberately
  // not defaulted to "overview" (or "portfolio"): defaulting into Core Tier would eagerly load the
  // WalletConnect/AppKit bundle for every visitor, not just ones who choose it, and defaulting into
  // Electroneum Dashboard would make Core Tier feel secondary — a neutral landing state avoids both.
  const [tab, setTab] = useState(() => {
    const path = window.location.pathname;
    if (/^\/(statement\/[^/]+|pnl)\/?$/i.test(path)) return "premium";
    if (/^\/premium\/?$/i.test(path)) return "portfolio";
    if (/^\/about\/?$/i.test(path)) return "about"; // How Argus works / Verify us (AboutArgus.jsx)
    return null;
  });
  const [selectedToken, setSelectedToken] = useState(null);
  // Which address Address Lookup should open on next — named generically since it's fed from
  // more than one source now (TokenDetail's holder links, Overview's validator links), not just
  // tokens.
  const [addressToLookUp, setAddressToLookUp] = useState(null);

  // Deep link: /statement/:requestId opens straight to the Premium tab's statement viewer with
  // that request ID — e.g. from a link the purchaser saved or shared. Read once on mount (the tab
  // state above already captures it for the initial render); this just extracts the id itself.
  // Deliberately NOT gated on connecting a wallet — access is tx-hash/request-ID based by design,
  // so a shared link works for anyone, including a visitor who never touches Premium's wallet
  // features otherwise.
  const [statementRequestId] = useState(() => {
    const match = window.location.pathname.match(/^\/statement\/([^/]+)\/?$/i);
    return match ? decodeURIComponent(match[1]) : null;
  });

  React.useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Free-dashboard usage tracking — see useSessionAnalytics.js's own header comment.
  useSessionAnalytics();

  const handleTabChange = (id) => {
    setTab(id);
    setSelectedToken(null);
    trackTabView(id);
  };

  const handleSelectAddress = (address) => {
    setAddressToLookUp(address);
    setTab("address");
  };

  const handleSelectTokenFromAddress = (tokenAddress) => {
    setSelectedToken(tokenAddress);
    setTab("tokens");
  };

  // "demo" is deliberately not one of DashboardNav's own tabs (see CoreTierDemoPage.jsx's own
  // header comment) — reachable only via these two handlers, from CoreTierPortfolio's "View Demo"
  // button and CoreTierDemoPage's own "Exit Demo" button.
  const handleViewDemo = () => setTab("demo");
  const handleExitDemo = () => setTab("portfolio");

  // True once PortfolioDashboardSection confirms the connected wallet is a signed-in, active Core
  // Tier member (see its own onAccessChange comment) — hides the landing-page demo buttons below.
  // Starts false (buttons visible) since nothing wallet-related has loaded yet at that point.
  const [isCoreTierMember, setIsCoreTierMember] = useState(false);
  const handleCoreTierAccessChange = (hasAccess) => setIsCoreTierMember(!!hasAccess);

  // Derived, not its own state — which of the 2 top-level sections `tab`'s current value belongs
  // to, or null on the landing screen (neither picked yet). See MainSectionNav.jsx/
  // CORE_TIER_GROUP_TABS's own comment.
  const activeSection = tab == null || tab === "about" ? null : CORE_TIER_GROUP_TABS.includes(tab) ? "coretier" : "electroneum";

  // Switching top-level section jumps to that section's own default sub-tab — but ONLY when
  // actually leaving the current section; clicking the already-active section's own button is a
  // no-op that preserves whichever sub-tab was open, rather than resetting it every click. From the
  // landing screen (activeSection null), either button always proceeds.
  const handleSectionChange = (sectionId) => {
    if (sectionId === activeSection) return;
    handleTabChange(sectionId === "coretier" ? "portfolio" : "overview");
  };

  return (
    <div style={{
      minHeight: "100vh",
      position: "relative",
      background,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      padding: "40px 16px",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    }}>
      {/* "Glass & Gradient" backdrop — two large, softly blurred color pools sitting behind the
          content, tucked into the top corners. Fixed to the viewport rather than the page, so they
          read as an ambient glow around wherever you're currently looking rather than scrolling
          past after the first screenful — the same reasoning the scanline overlay this replaces
          used. Panels stay opaque (not glass/blurred themselves) so text contrast is unaffected;
          this only changes what's visible in the gaps and margins around them.
          A third, more central pool (orange, bottom) used to sit here too — removed since, even
          toned down from gold to orange, a pool that size sitting behind the main content column
          read as a wash over the page rather than an edge accent. Same call made on the ETN
          Subdomain Service main site's own central pool.
          Dimmed on mobile: these two orbs' fixed 520-560px size assumes a wide viewport where they
          sit tucked into the corners — on a narrow phone screen they're wider than the screen
          itself, so they overlap heavily and read as one big glow sitting in the middle rather than
          an edge accent. Confirmed live. Same isMobile flag DashboardHeader already uses. */}
      <div style={{ position: "fixed", inset: 0, overflow: "hidden", pointerEvents: "none", zIndex: 0, opacity: isMobile ? 0.2 : 1 }} aria-hidden="true">
        <div style={{ position: "absolute", width: 560, height: 560, left: "-12%", top: "-16%", borderRadius: "50%", background: `radial-gradient(circle, ${greenGlow}, transparent 70%)`, filter: "blur(20px)" }} />
        <div style={{ position: "absolute", width: 520, height: 520, right: "-10%", top: "8%", borderRadius: "50%", background: `radial-gradient(circle, ${blueGlow}, transparent 70%)`, filter: "blur(20px)" }} />
      </div>

      <div style={{ width: "100%", maxWidth: 900, display: "flex", justifyContent: "flex-end", position: "relative" }}>
        <CurrencySelector />
      </div>

      <DashboardHeader isMobile={isMobile} />

      <div style={{ width: "100%", maxWidth: 900 }}>
        <div style={{ marginBottom: 28, textAlign: "center" }}>
          <div style={{ position: "relative", display: "inline-block", padding: "0 28px" }}>
            {/* Argus Panoptes — the many-eyed giant of Greek myth the name is actually borrowed
                from, fitting for an all-seeing monitoring dashboard. Scattered rather than
                symmetric (varied size/rotation/opacity) for an organic "watching from everywhere"
                feel instead of a tidy row of icons. Purely decorative (aria-hidden) — the name
                itself is the real content. */}
            {[
              { top: -10, left: -6, size: 11, rotate: -18, opacity: 0.85 },
              { top: 2, left: -26, size: 9, rotate: 8, opacity: 0.55 },
              { top: 22, left: -18, size: 10, rotate: -6, opacity: 0.65 },
              { top: -14, left: "38%", size: 9, rotate: 14, opacity: 0.5 },
              { top: -8, right: -8, size: 12, rotate: 16, opacity: 0.85 },
              { top: 4, right: -28, size: 9, rotate: -10, opacity: 0.55 },
              { top: 24, right: -16, size: 10, rotate: 5, opacity: 0.65 },
              { top: -14, right: "36%", size: 9, rotate: -12, opacity: 0.5 },
            ].map((e, i) => (
              <Eye
                key={i}
                aria-hidden="true"
                size={e.size}
                style={{
                  position: "absolute",
                  top: e.top,
                  left: e.left,
                  right: e.right,
                  color: green,
                  opacity: e.opacity,
                  transform: `rotate(${e.rotate}deg)`,
                  filter: `drop-shadow(0 0 3px ${greenGlow})`,
                }}
              />
            ))}
            <div style={{
              fontFamily: "Orbitron, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              fontWeight: 700,
              fontSize: isMobile ? 32 : 48,
              letterSpacing: 1.5,
              color: "#fff",
              // Layered rather than one soft blur — a tight, bright inner glow plus a wider, softer
              // halo reads as more defined/intentional than a single large-radius shadow, which
              // just looks hazy at this font size.
              textShadow: `0 0 4px #fff, 0 0 10px ${green}, 0 0 26px ${greenGlow}, 0 0 48px ${greenGlow}`,
            }}>
              Argus
            </div>
          </div>
          <div style={{ fontSize: 13, color: "#fff", marginTop: 8, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
            featuring
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>CORE<img src="/token-logos/CORE.png" alt="CORE" style={{ width: 16, height: 16, objectFit: "contain" }} /></span>
            and
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>CLUB<img src="/token-logos/CLUB.png" alt="CLUB" style={{ width: 16, height: 16, objectFit: "contain" }} /></span>
            burns
          </div>
          <div style={{ fontSize: 13, color: mutedLight, marginTop: 12, display: "flex", alignItems: "center", justifyContent: "center", gap: 6, flexWrap: "wrap" }}>
            Live Electroneum network stats and wallet lookup, plus multi-wallet portfolio tracking, PnL, and DeFi position monitoring for Core Tier members.
            <img src="/token-logos/CORE.png" alt="CORE" style={{ width: 16, height: 16, objectFit: "contain" }} />
            <img src="/token-logos/CLUB.png" alt="CLUB" style={{ width: 16, height: 16, objectFit: "contain" }} />
          </div>
        </div>

        <MainSectionNav active={activeSection} onChange={handleSectionChange} />

        {/* Demo buttons sit here, right under the 2 parent tabs, for everyone EXCEPT a confirmed
            Core Tier member (isCoreTierMember — see handleCoreTierAccessChange's own comment): a
            paying, signed-in member doesn't need the demo, they have the real thing. Still shown
            on the landing screen and the free Electroneum Dashboard, since membership is only ever
            known once PortfolioDashboardSection's own lazy chunk has actually loaded and checked —
            there's no eager, walletless way to know this any earlier. The ETN Price chart and CORE
            Burned card are landing-screen-only (tab == null): once a section's picked, that
            section's own nav/content takes over below. */}
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 20, marginBottom: 28 }}>
          {!isCoreTierMember && (
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
              {/* Same pill style as CoreTierPortfolio.jsx's own "View Demo" button and
                  PnlStatementRequest.jsx's own "View Demo Statement" link — this is the same demo,
                  just a second, more prominent entry point to it; the in-context ones stay too. */}
              <button
                onClick={handleViewDemo}
                style={{
                  display: "flex", alignItems: "center", gap: 6, padding: "7px 14px", borderRadius: 20,
                  border: `1px solid ${green}`, background: green, color: panel,
                  fontFamily: monoFont, fontSize: 12, fontWeight: 800, textTransform: "uppercase",
                  letterSpacing: 0.4, cursor: "pointer", boxShadow: `0 0 16px ${greenGlow}`,
                }}
              >
                <Sparkles size={13} />
                View Core Tier Demo
              </button>
              <a
                href={`/statement/${DEMO_STATEMENT_REQUEST_ID}`}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 14px", borderRadius: 20,
                  border: `1px solid ${green}`, background: green, color: panel,
                  fontSize: 12, fontWeight: 800, letterSpacing: 0.2, textDecoration: "none",
                  cursor: "pointer", boxShadow: `0 0 16px ${greenGlow}`,
                }}
              >
                <Sparkles size={13} />
                View Demo Statement
              </a>
            </div>
          )}

          {tab == null && (
            <>
              <EtnPriceChart />
              <CoreTierBurnedCard />
              <ClubTierBurnedCard />
            </>
          )}
        </div>

        {tab === "about" && (
          <AboutArgus
            onBack={() => {
              window.history.pushState({}, "", "/");
              setTab(null);
            }}
          />
        )}

        {tab != null && tab !== "about" && (
          <>
            {activeSection === "coretier" ? (
              <CoreTierSubTabBar tab={tab} onChange={handleTabChange} />
            ) : (
              <DashboardNav active={tab} onChange={handleTabChange} />
            )}

            {/* Scoped to just this tab's content, deliberately not the whole page — header/nav/footer
                outside this boundary stay usable even if one tab's render throws, so a visitor can
                navigate away from whatever broke instead of losing the entire dashboard. See
                DashboardErrorBoundary's own header comment for the real incident this was built for. */}
            <DashboardErrorBoundary key={tab}>
              {tab === "overview" && <Overview onSelectAddress={handleSelectAddress} />}
              {tab === "tokens" && (
                selectedToken ? (
                  <TokenDetail
                    address={selectedToken}
                    onBack={() => setSelectedToken(null)}
                    onSelectAddress={handleSelectAddress}
                  />
                ) : (
                  <TokenLeaderboard onSelectToken={setSelectedToken} />
                )
              )}
              {tab === "address" && <AddressLookup key={addressToLookUp} initialAddress={addressToLookUp} onSelectToken={handleSelectTokenFromAddress} />}
              {tab === "nameservice" && <NameServiceStats />}
              {tab === "team" && <TeamWalletsTab onSelectAddress={handleSelectAddress} />}
              {tab === "cex" && <CexBalancesTab onSelectAddress={handleSelectAddress} />}
              {tab === "bridge" && <EtnBridgeTab />}
              {tab === "hyperlane" && <HyperlaneBridgeTab />}
              {tab === "portfolio" && (
                <Suspense fallback={<div style={{ textAlign: "center", color: mutedLight, fontSize: 13, padding: "40px 0" }}>Loading…</div>}>
                  <PortfolioDashboardSection onSelectToken={handleSelectTokenFromAddress} onViewDemo={handleViewDemo} onAccessChange={handleCoreTierAccessChange} />
                </Suspense>
              )}
              {tab === "demo" && (
                <CoreTierDemoPage onExitDemo={handleExitDemo} onSelectToken={handleSelectTokenFromAddress} />
              )}
              {tab === "premium" && (
                <Suspense fallback={<div style={{ textAlign: "center", color: mutedLight, fontSize: 13, padding: "40px 0" }}>Loading…</div>}>
                  <PremiumDashboardSection initialStatementRequestId={statementRequestId} />
                </Suspense>
              )}
            </DashboardErrorBoundary>
          </>
        )}
      </div>

      <DashboardFooter isMobile={isMobile} />
    </div>
  );
}
