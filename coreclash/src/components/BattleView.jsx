import { Address, NftThumb } from "./ui.jsx";
import { API_BASE } from "../lib/config.js";

const TRAITS = ["ATK", "DEF", "VIT", "AGI", "CORE"];

/**
 * Round-by-round result of a settled battle — the same numbers as the Telegram result picture: each NFT's
 * five stats, the damage it took and the CORE it had left, who won each round (and whether it went to the
 * total-stats tiebreak), the faction bonus, and the rounds score. Links to the picture itself too.
 */
export function BattleView({ game, collections, you }) {
  const b = game.battle;
  if (!b) return null;
  const t1 = game.team1;
  const t2 = game.team2;
  const rounds = b.roundResults || [];
  const p1Rounds = rounds.filter((r) => r.winner === "player1").length;
  const p2Rounds = rounds.filter((r) => r.winner === "player2").length;
  return (
    <div className="battle">
      {b.reason && <div className="warn">⚖ {b.reason}</div>}
      {rounds.length > 0 && (
        <div className="battle-score">
          <span className={p1Rounds > p2Rounds ? "lead" : ""}>
            <Address address={game.player1} you={you} link={false} />
          </span>
          <b>
            {p1Rounds} – {p2Rounds}
          </b>
          <span className={p2Rounds > p1Rounds ? "lead" : ""}>
            <Address address={game.player2} you={you} link={false} />
          </span>
        </div>
      )}
      {(b.factionBonus?.player1 || b.factionBonus?.player2) && (
        <div className="bonus small">
          Faction bonus (+10% ATK, already in the stats):{" "}
          {[b.factionBonus.player1 && `Player 1 — ${b.factionBonus.player1}`, b.factionBonus.player2 && `Player 2 — ${b.factionBonus.player2}`].filter(Boolean).join(" · ")}
        </div>
      )}
      {rounds.map((r, i) => {
        const d = b.breakdown?.[i];
        const winner = d?.winner || r.winner;
        return (
          <div key={i} className="round">
            <div className="round-head">
              <span className="round-no">Round {r.round}</span>
              <span className={`round-res ${winner === "tie" ? "" : "gold"}`}>{winner === "tie" ? "Draw" : winner === "player1" ? "P1 wins" : "P2 wins"}</span>
              {d?.tiebreak && winner !== "tie" && <span className="muted small">on total stats</span>}
            </div>
            <Fighter
              side="p1"
              won={winner === "player1"}
              lost={winner === "player2"}
              thumb={t1 && <NftThumb collection={t1.contracts[i]} tokenId={t1.ids[i]} collections={collections} />}
              traits={b.traits1?.[i]}
              detail={d?.p1}
            />
            <Fighter
              side="p2"
              won={winner === "player2"}
              lost={winner === "player1"}
              thumb={t2 && <NftThumb collection={t2.contracts[i]} tokenId={t2.ids[i]} collections={collections} />}
              traits={b.traits2?.[i]}
              detail={d?.p2}
            />
          </div>
        );
      })}
      <div className="muted small">
        Damage = their ATK + AGI − your DEF + VIT. Most CORE left wins the round; best of 3 (if the rounds are level, the bigger total CORE margin
        wins).
      </div>
      <a className="result-pic-link" href={`${API_BASE}/games/${game.id}/result.png`} target="_blank" rel="noreferrer">
        🖼 Open the result picture
      </a>
    </div>
  );
}

function Fighter({ side, won, lost, thumb, traits, detail }) {
  return (
    <div className={`fighter ${side} ${won ? "won" : ""} ${lost ? "lost" : ""}`}>
      <span className="fighter-tag">{side.toUpperCase()}</span>
      {thumb}
      <div className="fighter-stats">
        {traits && (
          <div className="stat-grid">
            {traits.map((v, i) => (
              <div key={i} className={TRAITS[i] === "CORE" ? "core" : ""}>
                <span>{TRAITS[i]}</span>
                <b>{v}</b>
              </div>
            ))}
          </div>
        )}
        {detail && (
          <div className="core-left">
            <span>CORE left</span>
            <b>{detail.coreLeft}</b>
            <span className="muted">took {detail.damage} dmg</span>
          </div>
        )}
      </div>
    </div>
  );
}
