import { useEffect, useRef, useState } from "react";

const MIN_SHOW_MS = 1200; // long enough to read, never a flash
const FADE_MS = 450;

/**
 * Full-screen "Awakening the Core" loader (brought over from the original game). The bar follows real
 * loading: it creeps toward 90% while the game config loads, then fills and fades out as soon as it's
 * ready — it never holds players back on a fixed timer. If the server is slow (e.g. waking up after a
 * deploy) it says so and keeps waiting; the app retries the config in the background.
 */
export function LoadingScreen({ ready, slow }) {
  const [progress, setProgress] = useState(0);
  const [fading, setFading] = useState(false);
  const [gone, setGone] = useState(false);
  const started = useRef(Date.now());
  const readyRef = useRef(ready);
  readyRef.current = ready;

  useEffect(() => {
    if (fading) return undefined; // stop animating once it's done
    const t = setInterval(() => {
      setProgress((p) => {
        const minDone = Date.now() - started.current >= MIN_SHOW_MS;
        if (readyRef.current && minDone) return Math.min(100, p + Math.max(4, (100 - p) * 0.35));
        return p + (90 - p) * 0.035; // eases toward 90% and waits there
      });
    }, 50);
    return () => clearInterval(t);
  }, [fading]);

  useEffect(() => {
    if (progress >= 100) setFading(true);
  }, [progress]);

  // its own effect, so setting `fading` doesn't cancel the timer that removes the screen
  useEffect(() => {
    if (!fading) return undefined;
    const t = setTimeout(() => setGone(true), FADE_MS);
    return () => clearTimeout(t);
  }, [fading]);

  if (gone) return null;
  const pct = Math.round(progress);
  return (
    <div className={`loading-screen ${fading ? "fading" : ""}`} role="status" aria-live="polite" aria-label={`Loading Core Clash, ${pct}%`}>
      <div className="loading-glow" />
      <div className="loading-scanlines" />
      <div className="loading-content">
        <img className="loading-logo" src="/img/CoreClashLogo.png" alt="Core Clash" />
        <p className="loading-title">Awakening the Core</p>
        <div className="loading-tagline">Stake, Battle, Win…</div>
        <div className="loading-bar">
          <div className="loading-fill" style={{ width: `${progress}%` }} />
          <img className="loading-rider" src="/img/PlanetZephyrosLogo.png" alt="" style={{ left: `${progress}%` }} />
        </div>
        <div className="loading-pct">{pct}%</div>
        <div className={`loading-slow ${slow && !ready ? "on" : ""}`}>Waking the game server — hang tight…</div>
        <p className="loading-powered">Powered by</p>
        <img className="loading-etn" src="/img/Electroneum.png" alt="Electroneum" />
      </div>
    </div>
  );
}
