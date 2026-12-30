import { useState } from "react";
import { ethers } from "ethers";
import { Modal, Address, TokenAmount, Spinner } from "./ui.jsx";
import { TeamPicker } from "./TeamPicker.jsx";
import { api } from "../lib/api.js";
import { joinStakedGame, joinLeagueGame, friendlyError } from "../lib/contract.js";
import { quickTeamCheck, fmtAmount } from "../lib/format.js";
import { battleName } from "../lib/battleName.js";
import { TOKEN_LOGOS } from "../lib/config.js";

export function JoinModal({ game, cfg, wallet, onClose, onJoined }) {
  const isLeague = game.mode === "league";
  const leagueTokens = cfg.tokenList.filter((t) => t.league.open && t.league.entryFee);
  const p1Token = cfg.tokenList.find((t) => t.address.toLowerCase() === game.token1.toLowerCase());
  const [symbol, setSymbol] = useState(p1Token?.symbol || "CORE");
  const payToken = isLeague ? leagueTokens.find((t) => t.symbol === symbol) || leagueTokens[0] : p1Token;
  const [team, setTeam] = useState([null, null, null]);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const busy = !!status;
  const check = quickTeamCheck(team);
  const full = team.every(Boolean);
  // Same rule as the contract: the fee only applies once the pot reaches that token's feeMinPot.
  const pot = BigInt(game.amount1) * 2n;
  const feeApplies = p1Token && pot >= BigInt(p1Token.staked.feeMinPot);
  const winnerTakes = feeApplies ? (pot * BigInt(10_000 - cfg.feeBps)) / 10_000n : pot;

  async function join() {
    setError(null);
    try {
      setStatus("Checking your team…");
      const nftContracts = team.map((n) => ethers.getAddress(n.collection));
      const nftIds = team.map((n) => n.tokenId);
      const res = await api.checkTeam(nftContracts, nftIds);
      if (!res.valid) throw new Error(`${res.reason} — this team would forfeit, pick another.`);
      const signer = await wallet.getSigner();
      if (isLeague) {
        await joinLeagueGame({ signer, gameAddress: cfg.gameAddress, gameId: game.id, token: payToken.address, entryFee: BigInt(payToken.league.entryFee), nftContracts, nftIds, onStatus: setStatus });
      } else {
        await joinStakedGame({ signer, gameAddress: cfg.gameAddress, gameId: game.id, token: game.token1, amount: BigInt(game.amount1), nftContracts, nftIds, onStatus: setStatus });
      }
      onJoined?.(game.id);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setStatus(null);
    }
  }

  return (
    <Modal title={game.mode === "league" ? "Join league clash" : `Join clash ${battleName(game)}`} onClose={busy ? () => {} : onClose} wide>
      <div className="join-summary">
        <div>
          Against <Address address={game.player1} you={wallet.address} /> ({isLeague ? "league" : "staked"})
        </div>
        {isLeague ? (
          <div className="form-row">
            <label>
              Pay your entry in
              <div className="token-pick">
                {leagueTokens.map((t) => (
                  <button type="button" key={t.symbol} className={`chip ${payToken?.symbol === t.symbol ? "on" : ""}`} onClick={() => setSymbol(t.symbol)} disabled={busy}>
                    <img src={TOKEN_LOGOS[t.symbol]} alt="" /> {fmtAmount(t.league.entryFee, t.decimals)} {t.symbol}
                  </button>
                ))}
              </div>
            </label>
            <p className="muted small">League entries are matched by USD value, so you can pay in either token.</p>
          </div>
        ) : (
          <div>
            Match the stake: <TokenAmount token={game.token1} amount={game.amount1} tokens={cfg.tokenList} /> — winner takes{" "}
            <TokenAmount token={game.token1} amount={winnerTakes} tokens={cfg.tokenList} />
            {feeApplies ? ` (after the ${cfg.feeBps / 100}% fee)` : " (no fee on a pot this size)"}
          </div>
        )}
      </div>

      <TeamPicker address={wallet.address} collections={cfg.collections} value={team} onChange={setTeam} />

      <div className="actions">
        <button type="button" className="btn-primary" disabled={!full || !check.ok || busy || !payToken} onClick={join}>
          {busy ? <Spinner small /> : null} {busy ? "Working…" : !full ? "Pick 3 NFTs" : !check.ok ? check.reason : "Join & battle"}
        </button>
        <p className="muted small">
          One transaction (plus a token approval the first time). The battle is revealed and settled automatically right after you join.
        </p>
        {status && <div className="status">{status}</div>}
        {error && <div className="error">{error}</div>}
      </div>
    </Modal>
  );
}
