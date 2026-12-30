import { useEffect, useMemo, useState } from "react";
import { ethers } from "ethers";
import { TeamPicker } from "./TeamPicker.jsx";
import { api, getAuth, saveSecret } from "../lib/api.js";
import { createStakedGame, createLeagueGame, friendlyError } from "../lib/contract.js";
import { quickTeamCheck, fmtAmount, fmtUsd18 } from "../lib/format.js";
import { TOKEN_LOGOS } from "../lib/config.js";
import { Spinner } from "./ui.jsx";
import { battleName } from "../lib/battleName.js";

export function CreateClash({ cfg, wallet, onCreated }) {
  const [mode, setMode] = useState("league");
  const stakedTokens = cfg.tokenList.filter((t) => t.staked.allowed);
  const leagueTokens = cfg.tokenList.filter((t) => t.league.open && t.league.entryFee);
  const tokenChoices = mode === "staked" ? stakedTokens : leagueTokens;
  const [symbol, setSymbol] = useState("CORE");
  const token = tokenChoices.find((t) => t.symbol === symbol) || tokenChoices[0];
  const [amount, setAmount] = useState("");
  const [team, setTeam] = useState([null, null, null]);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(null);
  const [doneGame, setDoneGame] = useState(null);
  // The friendly "Wk1 Battle 2" name is given once the backend has indexed the new game: ask a few times.
  useEffect(() => {
    setDoneGame(null);
    if (done == null) return undefined;
    let alive = true;
    let tries = 0;
    const tick = () =>
      api
        .game(done)
        .then((g) => alive && setDoneGame(g))
        .catch(() => alive && ++tries < 10 && setTimeout(tick, 3000));
    tick();
    return () => {
      alive = false;
    };
  }, [done]);
  const busy = !!status;

  const stakeRaw = useMemo(() => {
    if (mode !== "staked" || !token) return null;
    try {
      return amount ? ethers.parseUnits(amount, token.decimals) : null;
    } catch {
      return null;
    }
  }, [amount, token, mode]);
  const minStake = token ? BigInt(token.staked.minStake) : 0n;
  const teamFull = team.every(Boolean);
  const teamCheck = quickTeamCheck(team);

  let blocker = null;
  if (!wallet.isConnected) blocker = "Connect your wallet";
  else if (cfg.paused) blocker = "Core Clash is paused for maintenance";
  else if (!token) blocker = mode === "league" ? "League play is closed right now" : "No stake tokens available";
  else if (mode === "staked" && (!stakeRaw || stakeRaw < minStake)) blocker = `Enter a stake of at least ${fmtAmount(minStake, token.decimals)} ${token.symbol}`;
  else if (!teamFull) blocker = "Pick 3 NFTs";
  else if (!teamCheck.ok) blocker = teamCheck.reason;

  async function create() {
    setError(null);
    setDone(null);
    try {
      const signer = await wallet.getSigner();
      setStatus("Sign the message in your wallet to confirm it's you (no gas)…");
      const auth = await getAuth(signer);
      setStatus("Checking your team…");
      const nftContracts = team.map((n) => ethers.getAddress(n.collection));
      const nftIds = team.map((n) => n.tokenId);
      const { commit, salt } = await api.commit(auth, nftContracts, nftIds);
      saveSecret(commit, { salt, nftContracts, nftIds, player: auth.wallet });
      const gameId =
        mode === "staked"
          ? await createStakedGame({ signer, gameAddress: cfg.gameAddress, token: token.address, amount: stakeRaw, commit, onStatus: setStatus })
          : await createLeagueGame({ signer, gameAddress: cfg.gameAddress, token: token.address, entryFee: BigInt(token.league.entryFee), commit, onStatus: setStatus });
      setDone(gameId);
      setTeam([null, null, null]);
      onCreated?.(gameId);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setStatus(null);
    }
  }

  return (
    <section className="panel create">
      <div className="panel-head">
        <h2>Create a Clash</h2>
        <div className="seg">
          <button type="button" className={mode === "league" ? "on" : ""} onClick={() => setMode("league")} disabled={busy}>
            🏆 League
          </button>
          <button type="button" className={mode === "staked" ? "on" : ""} onClick={() => setMode("staked")} disabled={busy}>
            ⚔️ Staked
          </button>
        </div>
      </div>
      <p className="muted small mode-help">
        {mode === "league"
          ? `Pay a small entry (worth ${fmtUsd18(cfg.leagueEntryUsd)}) into this week's pot. Most wins by Sunday night (UTC) take 60% / 20% / 10% of the pot; 5% is burned.`
          : `Stake any amount; your opponent matches it in the same token. Winner takes the pot, minus a ${cfg.feeBps / 100}% fee: half is burned, half funds marketing.`}
      </p>

      <div className="form-row">
        <label>
          Token
          <div className="token-pick">
            {tokenChoices.map((t) => (
              <button type="button" key={t.symbol} className={`chip ${token?.symbol === t.symbol ? "on" : ""}`} onClick={() => setSymbol(t.symbol)} disabled={busy}>
                <img src={TOKEN_LOGOS[t.symbol]} alt="" /> {t.symbol}
              </button>
            ))}
            {tokenChoices.length === 0 && <span className="muted">none available</span>}
          </div>
        </label>
        {mode === "staked" ? (
          <label>
            Stake
            <input type="number" inputMode="decimal" min="0" placeholder={token ? `min ${fmtAmount(minStake, token.decimals)}` : ""} value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} />
          </label>
        ) : (
          <label>
            Entry
            <div className="fixed-fee">{token ? `${fmtAmount(token.league.entryFee, token.decimals)} ${token.symbol}` : "—"}</div>
          </label>
        )}
      </div>

      <h3>Your team</h3>
      <TeamPicker address={wallet.address} collections={cfg.collections} value={team} onChange={setTeam} />

      <div className="actions">
        <button type="button" className="btn-primary" disabled={!!blocker || busy} onClick={create}>
          {busy ? <Spinner small /> : null} {busy ? "Working…" : blocker || (mode === "league" ? "Create league clash" : "Create staked clash")}
        </button>
        {status && <div className="status">{status}</div>}
        {error && <div className="error">{error}</div>}
        {done != null && (
          <div className="success">
            ✅ {doneGame?.leagueLabel ? `League clash ${battleName(doneGame)}` : `Clash #${done}`} created! Your team stays hidden until someone joins — then the battle is revealed and settled automatically.
          </div>
        )}
      </div>
    </section>
  );
}
