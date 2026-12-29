import { Address, NftThumb } from "./ui.jsx";

const TRAITS = ["ATK", "DEF", "VIT", "AGI", "CORE"];

/** Round-by-round replay of a settled battle (game.battle from the resolver). */
export function BattleView({ game, collections, you }) {
  const b = game.battle;
  if (!b) return null;
  const t1 = game.team1;
  const t2 = game.team2;
  return (
    <div className="battle">
      {b.reason && <div className="warn">⚖ {b.reason}</div>}
      {(b.factionBonus?.player1 || b.factionBonus?.player2) && (
        <div className="muted small">
          Faction bonus (+10% attack):{" "}
          {[b.factionBonus.player1 && `Player 1 (${b.factionBonus.player1})`, b.factionBonus.player2 && `Player 2 (${b.factionBonus.player2})`].filter(Boolean).join(", ")}
        </div>
      )}
      {(b.roundResults || []).map((r, i) => (
        <div key={i} className={`round ${r.winner}`}>
          <div className="round-title">
            Round {r.round}: {r.winner === "tie" ? "draw" : r.winner === "player1" ? "Player 1 wins" : "Player 2 wins"}
            <span className="muted small"> (margin {Math.abs(r.diff)})</span>
          </div>
          <div className="round-body">
            <div className={`fighter ${r.winner === "player1" ? "won" : ""}`}>
              {t1 && <NftThumb collection={t1.contracts[i]} tokenId={t1.ids[i]} collections={collections} />}
              {b.traits1?.[i] && <TraitRow values={b.traits1[i]} />}
            </div>
            <div className="vs">VS</div>
            <div className={`fighter ${r.winner === "player2" ? "won" : ""}`}>
              {t2 && <NftThumb collection={t2.contracts[i]} tokenId={t2.ids[i]} collections={collections} />}
              {b.traits2?.[i] && <TraitRow values={b.traits2[i]} />}
            </div>
          </div>
        </div>
      ))}
      <div className="muted small">
        Each round: attack + agility hits the other card's defense + vitality; whatever gets through is taken off its CORE. Higher CORE
        left wins the round; best of 3. <Address address={game.player1} you={you} link={false} /> vs{" "}
        <Address address={game.player2} you={you} link={false} />.
      </div>
    </div>
  );
}

function TraitRow({ values }) {
  return (
    <div className="stats stats-compact">
      {values.map((v, i) => (
        <span key={i}>
          <b>{TRAITS[i]}</b> {v}
        </span>
      ))}
    </div>
  );
}
