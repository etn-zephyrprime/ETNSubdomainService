import { useEffect, useState } from "react";
import { api } from "./lib/api.js";
import { useWallet } from "./lib/wallet.jsx";
import { useName } from "./lib/hooks.js";
import { shortAddr } from "./lib/format.js";
import { LINKS, COLLECTION_BANNERS, EXPLORER_BASE_URL } from "./lib/config.js";
import { CreateClash } from "./components/CreateClash.jsx";
import { GamesBoard } from "./components/GamesBoard.jsx";
import { League } from "./components/League.jsx";
import { HowToPlay } from "./components/HowToPlay.jsx";
import { Modal, Spinner } from "./components/ui.jsx";
import { LoadingScreen } from "./components/LoadingScreen.jsx";
import { BurnCards } from "./components/BurnCards.jsx";

const VIEWS = [
  ["play", "Play"],
  ["league", "League"],
  ["how", "How to play"],
];

function useConfig() {
  const [cfg, setCfg] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    let loaded = false;
    let timer = null;
    const load = () =>
      api
        .config()
        .then((c) => {
          if (!alive) return;
          loaded = true;
          setCfg({ ...c, tokenList: Object.values(c.tokens) });
          setError(null);
        })
        .catch((e) => alive && setError(e.message))
        // until the first config arrives (loading screen up), retry quickly; after that, refresh every minute
        .finally(() => alive && (timer = setTimeout(load, loaded ? 60_000 : 5_000)));
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);
  return [cfg, error];
}

/** true once the first load has taken longer than `ms` (so the loader can say the server is waking up). */
function useSlow(done, ms = 4000) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (done) return undefined;
    const t = setTimeout(() => setSlow(true), ms);
    return () => clearTimeout(t);
  }, [done, ms]);
  return slow;
}

/** Argus's mark: the green Lucide "eye" from the Argus dashboard header. */
function ArgusEye() {
  return (
    <svg className="argus-eye" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function WalletButton({ wallet }) {
  const name = useName(wallet.address);
  if (!wallet.isConnected) {
    return (
      <button type="button" className="btn-primary" onClick={wallet.connect}>
        Connect wallet
      </button>
    );
  }
  if (wallet.wrongNetwork) {
    return (
      <button type="button" className="btn-warn" onClick={wallet.switchToElectroneum}>
        Switch to Electroneum
      </button>
    );
  }
  return (
    <button type="button" className="btn-wallet" onClick={wallet.openAccount} title={wallet.address}>
      {name || shortAddr(wallet.address)}
    </button>
  );
}

export default function App() {
  const wallet = useWallet();
  const [cfg, cfgError] = useConfig();
  const slow = useSlow(!!cfg);
  const [view, setView] = useState(() => (location.hash === "#league" ? "league" : "play"));
  const [showHow, setShowHow] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (view === "how") {
      setShowHow(true);
      setView("play");
    }
  }, [view]);

  return (
    <>
    <LoadingScreen ready={!!cfg} slow={slow || !!cfgError} />
    {/* Argus's "Glass & Gradient" backdrop: two blurred glow pools in the top corners */}
    <div className="orbs" aria-hidden="true">
      <div className="o1" />
      <div className="o2" />
    </div>
    <div className="app">
      <header className="top">
        <a className="brand" href="/" aria-label="Core Clash home">
          <img className="pz-logo" src="/img/PlanetZephyrosLogo.png" alt="" />
          <img className="pz-text" src="/img/PlanetZephyrosText.png" alt="Planet Zephyros" />
        </a>
        <div className="top-right">
          <div className="live-pill" title="Battles settle on-chain automatically">
            <i />
            <span>Live</span>
          </div>
          <WalletButton wallet={wallet} />
        </div>
      </header>

      <div className="hero">
        <div className="hero-title">
          <img src="/img/CoreClashLogo.png" alt="" />
          <h1>Core Clash</h1>
        </div>
        <p>
          Battle your Planet Zephyros NFTs on Electroneum. Stake{" "}
          <span className="tok">
            CORE <img src="/img/CORE.png" alt="" />
          </span>{" "}
          or{" "}
          <span className="tok">
            CLUB <img src="/img/CLUB.png" alt="" />
          </span>{" "}
          head to head, or climb the weekly league for a share of the pot. One transaction per player — the battle is revealed and settled for you.
        </p>
      </div>

      <nav className="main-nav">
        {VIEWS.map(([k, label]) => (
          <button key={k} type="button" className={`nav-btn ${k === "league" ? "gold" : ""} ${view === k ? "on" : ""}`} onClick={() => setView(k)}>
            {label}
          </button>
        ))}
      </nav>

      {cfg?.paused && <div className="notice">Core Clash is paused for maintenance — new clashes and joins are disabled for now.</div>}

      <main>
        {!cfg && !cfgError && (
          <div className="center page-load">
            <Spinner /> Loading Core Clash…
          </div>
        )}
        {cfgError && !cfg && (
          <div className="panel center">
            <p className="error">{cfgError}</p>
            <p className="muted">The game server may be starting up — this page will retry automatically.</p>
          </div>
        )}
        {cfg && view === "play" && (
          <div className="play">
            <CreateClash cfg={cfg} wallet={wallet} onCreated={() => setRefreshKey((k) => k + 1)} />
            <GamesBoard cfg={cfg} wallet={wallet} refreshKey={refreshKey} />
          </div>
        )}
        {cfg && view === "league" && <League cfg={cfg} wallet={wallet} />}
      </main>

      <footer className="bottom">
        <div className="banner-row">
          {cfg?.collections
            ?.filter((c) => c.allowed && COLLECTION_BANNERS[c.key])
            .map((c) => (
              <img key={c.key} src={COLLECTION_BANNERS[c.key]} alt={c.name} title={c.name} loading="lazy" />
            ))}
        </div>
        {cfg && <BurnCards />}
        <div className="links">
          <span className="pz">
            <img src="/img/PlanetZephyrosLogo.png" alt="" /> Planet Zephyros
          </span>
          <a href={LINKS.telegram} target="_blank" rel="noreferrer">
            Telegram
          </a>
          <a href={LINKS.x} target="_blank" rel="noreferrer">
            X
          </a>
          <a className="brand-link" href={LINKS.nameService} target="_blank" rel="noreferrer">
            <img src="/img/SubdomainLogo.png" alt="" /> ETN Subdomain Service
          </a>
          <a className="brand-link" href={LINKS.dashboard} target="_blank" rel="noreferrer">
            <ArgusEye /> Argus
          </a>
          <a className="brand-link" href={LINKS.horkos} target="_blank" rel="noreferrer">
            <img className="horkos-logo" src="/img/HorkosLogo.svg" alt="" /> Horkos
          </a>
          {cfg && (
            <a href={`${EXPLORER_BASE_URL}/address/${cfg.gameAddress}`} target="_blank" rel="noreferrer">
              Game contract
            </a>
          )}
        </div>
      </footer>

      {showHow && (
        <Modal title="How to play Core Clash" onClose={() => setShowHow(false)} wide>
          <HowToPlay cfg={cfg} />
        </Modal>
      )}
    </div>
    </>
  );
}
