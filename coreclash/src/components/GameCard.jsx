import { useState } from "react";
import { Address, TokenAmount, NftThumb, TxLink, Spinner } from "./ui.jsx";
import { battleName } from "../lib/battleName.js";
import { BattleView } from "./BattleView.jsx";
import { loadSecret } from "../lib/api.js";
import { cancelGame, revealTeam, settleGame, claimTimeout, friendlyError } from "../lib/contract.js";
import { sameAddr, timeLeft, timeAgo } from "../lib/format.js";
import { useNow } from "../lib/hooks.js";

const BACKEND_GRACE_MS = 20 * 60_000; // how long the backend gets before fallback buttons appear
const RESULT_GRACE_MS = 7 * 24 * 3600_000;

export function GameCard({ game, cfg, wallet, onJoin, onChanged }) {
  const now = useNow(1000);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const you = wallet.address;
  const isP1 = sameAddr(you, game.player1);
  const isP2 = sameAddr(you, game.player2);
  const deadline = game.revealDeadline ? new Date(game.revealDeadline).getTime() : null;
  const joinedAt = game.joinedAt ? new Date(game.joinedAt).getTime() : null;
  const revealedLate = game.team1Revealed && joinedAt && now - joinedAt > BACKEND_GRACE_MS;
  const secret = isP1 && game.status === "joined" && !game.team1Revealed && game.commit1 ? loadSecret(game.commit1) : null;

  async function act(label, fn) {
    setError(null);
    try {
      const signer = await wallet.getSigner();
      await fn(signer);
      setStatus(`${label} done — updating…`);
      setTimeout(() => {
        setStatus(null);
        onChanged?.();
      }, 4000);
    } catch (e) {
      setError(friendlyError(e));
      setStatus(null);
    }
  }
  const base = { gameAddress: cfg.gameAddress, gameId: game.id, onStatus: setStatus };

  const fallbacks = [];
  if (game.status === "open" && isP1) {
    fallbacks.push(["Cancel & refund", "Cancel", (s) => cancelGame({ ...base, signer: s })]);
  }
  if (game.status === "joined" && deadline) {
    if (!game.team1Revealed && now > deadline) {
      fallbacks.push([isP2 ? "Claim forfeit win" : "Close as forfeit", "Timeout", (s) => claimTimeout({ ...base, signer: s })]);
    } else if (!game.team1Revealed && secret && joinedAt && now - joinedAt > BACKEND_GRACE_MS) {
      fallbacks.push(["Reveal my team now", "Reveal", (s) => revealTeam({ ...base, signer: s, secret })]);
    }
    if (game.team1Revealed && game.result && revealedLate) {
      fallbacks.push(["Submit the result", "Settle", (s) => settleGame({ ...base, signer: s, winner: game.result.winner, signature: game.result.signature })]);
    }
    if (game.team1Revealed && now > deadline + RESULT_GRACE_MS) {
      fallbacks.push(["Refund both players", "Refund", (s) => claimTimeout({ ...base, signer: s })]);
    }
  }

  const mixed = game.token2 && game.token2.toLowerCase() !== game.token1.toLowerCase();
  const outcome = outcomeText(game, you);

  return (
    <article className={`game-card status-${game.status} ${isP1 || isP2 ? "mine" : ""}`}>
      <header>
        <span className="game-id" title={`On-chain game #${game.id}`}>
          {battleName(game)}
        </span>
        <span className={`badge ${game.mode}`}>{game.mode === "league" ? "🏆 League" : "⚔️ Staked"}</span>
        <span className="stake">
          <TokenAmount token={game.token1} amount={game.amount1} tokens={cfg.tokenList} />
          {mixed && (
            <>
              {" vs "}
              <TokenAmount token={game.token2} amount={game.amount2} tokens={cfg.tokenList} />
            </>
          )}
        </span>
        <span className="when muted small">{timeAgo(game.settledAt || game.cancelledAt || game.joinedAt || game.createdAt)}</span>
      </header>

      <div className="players">
        <div className={`player ${sameAddr(game.winner, game.player1) ? "winner" : ""}`}>
          <Address address={game.player1} you={you} />
          <div className="team-row">
            {game.team1 ? game.team1.contracts.map((c, i) => <NftThumb key={i} collection={c} tokenId={game.team1.ids[i]} collections={cfg.collections} />) : <div className="hidden-team">🔒 Hidden team</div>}
          </div>
        </div>
        <div className="vs">VS</div>
        <div className={`player ${sameAddr(game.winner, game.player2) ? "winner" : ""}`}>
          {game.player2 ? (
            <>
              <Address address={game.player2} you={you} />
              <div className="team-row">
                {game.team2?.contracts.map((c, i) => (
                  <NftThumb key={i} collection={c} tokenId={game.team2.ids[i]} collections={cfg.collections} />
                ))}
              </div>
            </>
          ) : (
            <div className="waiting">
              Waiting for a challenger…
              {wallet.isConnected && !isP1 && !cfg.paused && (
                <button type="button" className="btn-primary" onClick={() => onJoin(game)}>
                  Join clash
                </button>
              )}
              {!wallet.isConnected && <span className="muted small">Connect your wallet to join</span>}
            </div>
          )}
        </div>
      </div>

      {game.status === "joined" && (
        <div className="live">
          <Spinner small />{" "}
          {game.team1Revealed ? "Team revealed — the result is being settled on-chain…" : "Battle joined — revealing the hidden team and settling automatically…"}
          {deadline && !game.team1Revealed && <span className="muted small"> (reveal deadline in {timeLeft(deadline, now)})</span>}
          {game.pendingError && <div className="muted small">Retrying: {game.pendingError}</div>}
        </div>
      )}

      {outcome && <div className={`outcome ${outcome.kind}`}>{outcome.text}</div>}

      {(fallbacks.length > 0 || status || error) && (
        <div className="card-actions">
          {fallbacks.map(([label, short, fn]) => (
            <button key={short} type="button" className="btn-secondary" disabled={!!status} onClick={() => act(short, fn)}>
              {label}
            </button>
          ))}
          {fallbacks.some(([, s]) => s !== "Cancel") && (
            <span className="muted small">The server normally does this for you — this button is here in case it falls behind.</span>
          )}
          {status && <div className="status">{status}</div>}
          {error && <div className="error">{error}</div>}
        </div>
      )}

      {game.status === "settled" && game.battle && (
        <button type="button" className="link-btn" onClick={() => setOpen((o) => !o)}>
          {open ? "Hide battle" : "Show battle"}
        </button>
      )}
      {open && <BattleView game={game} collections={cfg.collections} you={you} />}

      <footer className="muted small">
        <TxLink hash={game.txs?.create}>created</TxLink> <TxLink hash={game.txs?.join}>joined</TxLink> <TxLink hash={game.txs?.reveal}>revealed</TxLink>{" "}
        <TxLink hash={game.txs?.settle}>{game.status === "cancelled" ? "cancelled" : "settled"}</TxLink>
      </footer>
    </article>
  );
}

function outcomeText(game, you) {
  if (game.status === "cancelled") return { kind: "neutral", text: "Cancelled — stake refunded" };
  if (game.status !== "settled") return null;
  if (game.outcome === "refund") return { kind: "neutral", text: "Refunded to both players" };
  if (game.outcome === "tie") {
    return {
      kind: "neutral",
      text: game.mode === "league" ? "🤝 Tie — no win for either player; both entries went into the week's pot" : "🤝 Tie — the pot was split between both players (minus the fee)",
    };
  }
  const youWon = sameAddr(you, game.winner);
  const youLost = !youWon && (sameAddr(you, game.player1) || sameAddr(you, game.player2));
  const how = game.outcome === "forfeit" ? " (opponent didn't reveal — forfeit)" : "";
  const league = game.mode === "league" ? (game.leagueWinCounted === false ? " · win not counted (3-win cap vs this opponent)" : " · +1 league win") : "";
  if (youWon) return { kind: "win", text: `🏆 You won${how}${league}` };
  if (youLost) return { kind: "loss", text: `You lost${how}` };
  return { kind: "neutral", text: `🏆 Player ${sameAddr(game.winner, game.player1) ? 1 : 2} won${how}${league}` };
}
