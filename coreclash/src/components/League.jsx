import { useEffect, useState } from "react";
import { ethers } from "ethers";
import { api } from "../lib/api.js";
import { usePolling, useNow } from "../lib/hooks.js";
import { readClaimable, claimPrize, friendlyError } from "../lib/contract.js";
import { Address, TokenAmount, Spinner } from "./ui.jsx";
import { timeLeft, sameAddr, fmtAmount } from "../lib/format.js";

const MEDALS = ["🥇", "🥈", "🥉"];

export function League({ cfg, wallet }) {
  const [week, setWeek] = useState(null); // null = current
  const now = useNow(1000);
  const [data, error] = usePolling(() => api.league(week), 30_000, [week]);
  const current = week == null;
  const [liveWeek, setLiveWeek] = useState(null);
  // chain time minus device time, so the countdown follows the contract's clock
  const [skewMs, setSkewMs] = useState(0);
  useEffect(() => {
    if (data?.chainNow) setSkewMs(data.chainNow * 1000 - Date.now());
  }, [data]);
  useEffect(() => {
    if (current && data) setLiveWeek(data.week);
  }, [current, data]);

  const usdOf = (p) => {
    const t = cfg.tokenList.find((x) => x.address.toLowerCase() === p.token.toLowerCase());
    if (!t || !t.league.usdPrice || t.league.usdPrice === "0") return 0;
    return Number(ethers.formatUnits(BigInt(p.pot), t.decimals)) * Number(ethers.formatUnits(BigInt(t.league.usdPrice), 18));
  };
  const potUsd = (data?.pots || []).reduce((s, p) => s + usdOf(p), 0);

  return (
    <section className="panel league">
      <div className="panel-head">
        <h2>🏆 Weekly League</h2>
        {data && (
          <div className="week-nav">
            <button type="button" className="btn-secondary" onClick={() => setWeek(data.week - 1)} disabled={data.week <= 0}>
              ←
            </button>
            <span>
              {data.weekNumber != null && data.weekNumber >= 1 ? `Week ${data.weekNumber}` : "Week"}
              {current ? " · this week" : ` · ${new Date(data.startsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}`}
            </span>
            <button type="button" className="btn-secondary" onClick={() => setWeek(liveWeek == null || week + 1 >= liveWeek ? null : week + 1)} disabled={current}>
              →
            </button>
          </div>
        )}
      </div>

      {error && <div className="error">{error}</div>}
      {!data && !error && (
        <div className="center">
          <Spinner /> Loading the league…
        </div>
      )}
      {data && (
        <>
          <div className="league-top">
            <div className="pot-box">
              <div className="muted small">{data.finalized ? "Final pot" : "Prize pot so far"}</div>
              <div className="pot">
                {data.pots.length ? data.pots.map((p) => <TokenAmount key={p.token} token={p.token} amount={p.pot} tokens={cfg.tokenList} />) : <span className="muted">empty</span>}
              </div>
              {potUsd > 0 && <div className="muted small">≈ ${potUsd.toFixed(2)}</div>}
            </div>
            <div className="split">
              {MEDALS.map((m, i) => (
                <div key={i}>
                  {m} <b>{data.prizeSplitBps[i] / 100}%</b>
                </div>
              ))}
            </div>
            <div className="countdown">
              {data.finalized ? (
                <span>Finished — prizes sent</span>
              ) : current ? (
                <>
                  <div className="muted small">Week ends (Monday 00:00 UTC) in</div>
                  <div className="big">{timeLeft(new Date(data.endsAt).getTime(), now + skewMs)}</div>
                </>
              ) : (
                <span className="muted">Being finalized…</span>
              )}
            </div>
          </div>

          {data.finalized && data.top && (
            <div className="podium">
              {data.top.map((a, i) => (
                <div key={i} className="podium-place">
                  <span className="medal">{MEDALS[i]}</span>
                  {/^0x0{40}$/i.test(a) ? (
                    <span className="muted">unfilled — rolled into the next week</span>
                  ) : (
                    <>
                      <Address address={a} you={wallet.address} />
                      <span className="muted small">
                        {data.pots
                          .filter((p) => p.prizes)
                          .map((p) => {
                            const t = cfg.tokenList.find((x) => x.address.toLowerCase() === p.token.toLowerCase());
                            return `${fmtAmount(p.prizes[i], t?.decimals)} ${t?.symbol || ""}`;
                          })
                          .join(" + ")}
                      </span>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}

          <table className="standings">
            <thead>
              <tr>
                <th>#</th>
                <th>Player</th>
                <th>Wins</th>
                <th>Played</th>
              </tr>
            </thead>
            <tbody>
              {data.standings.length === 0 && (
                <tr>
                  <td colSpan={4} className="muted center">
                    No league games yet {current ? "this week — the top 3 spots are wide open!" : ""}
                  </td>
                </tr>
              )}
              {data.standings.map((s) => (
                <tr key={s.address} className={`${s.rank && s.rank <= 3 ? "podium-row" : ""} ${sameAddr(s.address, wallet.address) ? "me" : ""}`}>
                  <td>{s.rank ? (s.rank <= 3 ? MEDALS[s.rank - 1] : s.rank) : "–"}</td>
                  <td>
                    <Address address={s.address} you={wallet.address} />
                  </td>
                  <td>{s.wins}</td>
                  <td>{s.games}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <details className="rules">
            <summary>League rules</summary>
            <ul>
              <li>Every league battle adds both entries to the week's pot. Entries are matched by USD value, so CORE and CLUB players compete on one leaderboard.</li>
              <li>Most wins at the end of the week (Monday 00:00 UTC) wins. Ties are broken by fewer games played, then by who reached their total first.</li>
              <li>Only {data.maxCountedWinsPerOpponent} wins against the same opponent count per week — beat lots of players, not one.</li>
              <li>1st 60%, 2nd 20%, 3rd 10%; 5% is burned (CORE is destroyed, CLUB goes to the dead address) and 5% funds Planet Zephyros marketing. An unfilled place rolls into the next week's pot.</li>
              <li>Prizes are sent to winners' wallets automatically — nothing to claim.</li>
            </ul>
          </details>

          {wallet.isConnected && <MyClaimable cfg={cfg} wallet={wallet} />}
        </>
      )}
      <PastWinners
        cfg={cfg}
        wallet={wallet}
        onOpenWeek={(w) => {
          setWeek(liveWeek != null && w >= liveWeek ? null : w);
          document.querySelector(".league")?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}
      />
    </section>
  );
}

const HISTORY_PAGE = 8;

/** Every finished week's top 3 and what each place won, newest first. Click a week to open its full table. */
function PastWinners({ cfg, wallet, onOpenWeek }) {
  const [data, error] = usePolling(() => api.leagueHistory(52), 5 * 60_000, []);
  const [shown, setShown] = useState(HISTORY_PAGE);
  const weeks = data?.weeks || [];
  const tokenOrder = (addr) => {
    const i = cfg.tokenList.findIndex((t) => t.address.toLowerCase() === String(addr).toLowerCase());
    return i < 0 ? 99 : i;
  };
  const prizeText = (w, i) =>
    [...w.prizes]
      .sort((x, y) => tokenOrder(x.token) - tokenOrder(y.token))
      .filter((p) => p.prizes?.[i] && BigInt(p.prizes[i]) > 0n)
      .map((p) => {
        const t = cfg.tokenList.find((x) => x.address.toLowerCase() === p.token.toLowerCase());
        return `${fmtAmount(p.prizes[i], t?.decimals)} ${t?.symbol || ""}`;
      })
      .join(" + ");
  const range = (w) => {
    const f = (iso, year) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
    return `${f(w.startsAt)} – ${f(new Date(new Date(w.endsAt).getTime() - 1000).toISOString(), true)}`;
  };

  return (
    <div className="past-winners">
      <h3>Past winners</h3>
      {error && <div className="error">{error}</div>}
      {!data && !error && (
        <div className="center muted">
          <Spinner /> Loading…
        </div>
      )}
      {data && weeks.length === 0 && <div className="muted">No finished weeks yet — the first week's winners will appear here.</div>}
      <div className="history-list">
        {weeks.slice(0, shown).map((w) => (
          <div key={w.week} className="history-week">
            <button type="button" className="history-head" onClick={() => onOpenWeek(w.week)} title="Open this week's full table">
              <span>
                {w.weekNumber != null && w.weekNumber >= 1 ? `Week ${w.weekNumber} · ` : "Week of "}
                {range(w)}
              </span>
              <span className="muted small">full table →</span>
            </button>
            {w.top.map((a, i) => (
              <div key={i} className={`history-row place-${i + 1}`}>
                <span className="medal">{MEDALS[i]}</span>
                {/^0x0{40}$/i.test(a) ? (
                  <span className="muted">unfilled — rolled over</span>
                ) : (
                  <>
                    <Address address={a} you={wallet.address} />
                    <span className="prize">{prizeText(w, i)}</span>
                  </>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
      {weeks.length > shown && (
        <button type="button" className="btn-secondary" onClick={() => setShown((n) => n + HISTORY_PAGE)}>
          Show older weeks
        </button>
      )}
    </div>
  );
}

/** Fallback: prizes are sent automatically, but if any are ever left waiting, the winner can pull them. */
function MyClaimable({ cfg, wallet }) {
  const [owed, setOwed] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const tokens = cfg.tokenList.filter((t) => t.league.open || t.staked.allowed);

  useEffect(() => {
    let alive = true;
    readClaimable(cfg.gameAddress, wallet.address, tokens.map((t) => t.address))
      .then((o) => alive && setOwed(o))
      .catch(() => alive && setOwed({}));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet.address, cfg.gameAddress, status]);

  const waiting = tokens.filter((t) => owed && owed[t.address.toLowerCase()] > 0n);
  if (!waiting.length) return null;
  return (
    <div className="claim-box">
      <div>
        🎁 You have prizes waiting:{" "}
        {waiting.map((t) => (
          <span key={t.symbol}>
            <TokenAmount token={t.address} amount={owed[t.address.toLowerCase()]} tokens={cfg.tokenList} />{" "}
          </span>
        ))}
      </div>
      <div className="muted small">These are normally sent automatically within a few minutes of the week closing.</div>
      {waiting.map((t) => (
        <button
          key={t.symbol}
          type="button"
          className="btn-secondary"
          disabled={!!status}
          onClick={async () => {
            setError(null);
            try {
              const signer = await wallet.getSigner();
              await claimPrize({ signer, gameAddress: cfg.gameAddress, account: wallet.address, token: t.address, onStatus: setStatus });
            } catch (e) {
              setError(friendlyError(e));
            } finally {
              setStatus(null);
            }
          }}
        >
          Claim {t.symbol} now
        </button>
      ))}
      {status && <div className="status">{status}</div>}
      {error && <div className="error">{error}</div>}
    </div>
  );
}
