import { useState } from "react";
import { api } from "../lib/api.js";
import { usePolling } from "../lib/hooks.js";
import { GameCard } from "./GameCard.jsx";
import { JoinModal } from "./JoinModal.jsx";
import { Spinner } from "./ui.jsx";

// No separate "Live" tab: joined battles are revealed and settled automatically within a minute or two, so
// they sit at the top of Results ("Battle joined — settling…") until the result lands.
const TABS = [
  ["open", "Open", { status: "open" }],
  ["settled", "Results", { status: "joined,settled" }],
  ["mine", "My clashes", {}],
];

export function GamesBoard({ cfg, wallet, refreshKey }) {
  const [tab, setTab] = useState("open");
  const [mode, setMode] = useState("");
  const [joining, setJoining] = useState(null);
  const [page, setPage] = useState(0);
  const params = TABS.find(([k]) => k === tab)[2];
  const mine = tab === "mine";
  const [data, error, reload] = usePolling(
    () => (mine && !wallet.address ? Promise.resolve({ games: [] }) : api.games({ ...params, mode, player: mine ? wallet.address : undefined, limit: 20, offset: page * 20 })),
    tab === "settled" ? 30_000 : 10_000,
    [tab, mode, page, wallet.address, refreshKey]
  );
  const games = data?.games || [];

  return (
    <section className="panel board">
      <div className="panel-head">
        <h2>Clashes</h2>
        <div className="seg">
          {TABS.map(([k, label]) => (
            <button key={k} type="button" className={tab === k ? "on" : ""} onClick={() => (setTab(k), setPage(0))}>
              {label}
            </button>
          ))}
        </div>
        <select value={mode} onChange={(e) => (setMode(e.target.value), setPage(0))} aria-label="Filter by mode">
          <option value="">All modes</option>
          <option value="league">League</option>
          <option value="staked">Staked</option>
        </select>
      </div>

      {error && <div className="error">{error}</div>}
      {!data && !error && (
        <div className="center">
          <Spinner /> Loading clashes…
        </div>
      )}
      {data && games.length === 0 && (
        <div className="empty muted">{mine && !wallet.address ? "Connect your wallet to see your clashes." : tab === "open" ? "No open clashes right now — create one!" : "Nothing here yet."}</div>
      )}
      <div className="games">
        {games.map((g) => (
          <GameCard key={g.id} game={g} cfg={cfg} wallet={wallet} onJoin={setJoining} onChanged={reload} />
        ))}
      </div>
      {(page > 0 || games.length === 20) && (
        <div className="pager">
          <button type="button" className="btn-secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            ← Newer
          </button>
          <span className="muted">Page {page + 1}</span>
          <button type="button" className="btn-secondary" disabled={games.length < 20} onClick={() => setPage((p) => p + 1)}>
            Older →
          </button>
        </div>
      )}

      {joining && (
        <JoinModal
          game={joining}
          cfg={cfg}
          wallet={wallet}
          onClose={() => setJoining(null)}
          onJoined={() => {
            setJoining(null);
            setTab("mine");
            reload();
          }}
        />
      )}
    </section>
  );
}
