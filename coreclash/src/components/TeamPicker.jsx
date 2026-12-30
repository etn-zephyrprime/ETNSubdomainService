import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api.js";
import { NftCard, NftImg, Spinner, Stats } from "./ui.jsx";
import { nftImageUrl } from "../lib/nftCache.js";
import { quickTeamCheck, factionOf, isRare, trait } from "../lib/format.js";
import { COLLECTION_BANNERS } from "../lib/config.js";
import { readCachedNfts, writeCachedNfts } from "../lib/nftCache.js";

const SORTS = {
  rarity: (a, b) => Number(isRare(b.background)) - Number(isRare(a.background)) || power(b) - power(a),
  power: (a, b) => power(b) - power(a),
  name: (a, b) => String(a.name).localeCompare(String(b.name)) || Number(a.tokenId) - Number(b.tokenId),
};
function power(n) {
  return ["Attack", "Defense", "Vitality", "Agility", "CORE"].reduce((s, t) => s + trait(n, t), 0);
}

/**
 * Pick 3 NFTs (round 1, 2, 3 — order matters: round i is your slot i vs the opponent's slot i).
 * `value` is [nft|null, nft|null, nft|null]; `onChange` gets the new array.
 */
export function TeamPicker({ address, collections, value, onChange, busyNfts = new Set() }) {
  const [nfts, setNfts] = useState(null);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("ALL");
  const [sort, setSort] = useState("rarity");
  const [activeSlot, setActiveSlot] = useState(0);
  const [reload, setReload] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!address) return;
    let alive = true;
    // Show the list this browser saw last time straight away, then swap in the fresh one.
    const cached = readCachedNfts(address);
    setNfts(cached);
    setError(null);
    setRefreshing(true);
    api
      .nfts(address)
      .then(({ nfts }) => {
        if (!alive) return;
        setNfts(nfts);
        writeCachedNfts(address, nfts);
      })
      .catch((e) => alive && !cached && setError(e.message))
      .finally(() => alive && setRefreshing(false));
    return () => {
      alive = false;
    };
  }, [address, reload]);

  const allowed = useMemo(() => new Set(collections.filter((c) => c.allowed).map((c) => c.address.toLowerCase())), [collections]);
  const playable = useMemo(() => (nfts || []).filter((n) => allowed.has(n.collection.toLowerCase())), [nfts, allowed]);
  const shown = useMemo(
    () => playable.filter((n) => filter === "ALL" || n.collectionKey === filter).sort(SORTS[sort]),
    [playable, filter, sort]
  );

  const key = (n) => `${n.collection}:${n.tokenId}`;
  const pickedKeys = new Set(value.filter(Boolean).map(key));
  const check = quickTeamCheck(value);
  const faction = factionOf(value, collections);

  function pick(n) {
    const k = key(n);
    const next = [...value];
    const existing = next.findIndex((x) => x && key(x) === k);
    if (existing >= 0) {
      next[existing] = null;
      onChange(next);
      setActiveSlot(existing);
      return;
    }
    const slot = next[activeSlot] == null ? activeSlot : next.findIndex((x) => x == null);
    const target = slot >= 0 ? slot : activeSlot;
    next[target] = n;
    onChange(next);
    const nextEmpty = next.findIndex((x) => x == null);
    setActiveSlot(nextEmpty >= 0 ? nextEmpty : target);
  }

  if (!address) return <p className="muted">Connect your wallet to pick your team.</p>;

  return (
    <div className="team-picker">
      <div className="slots">
        {[0, 1, 2].map((i) => {
          const n = value[i];
          return (
            <div key={i} className={`slot ${activeSlot === i ? "active" : ""} ${n ? "filled" : ""}`} onClick={() => setActiveSlot(i)}>
              <div className="slot-label">Round {i + 1}</div>
              {n ? (
                <>
                  <NftImg sources={[nftImageUrl(n.collection, n.tokenId), n.image]} />
                  <div className="slot-name">
                    {n.name} <span className="muted">#{n.tokenId}</span>
                  </div>
                  <Stats nft={n} compact />
                  <button
                    type="button"
                    className="link-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = [...value];
                      next[i] = null;
                      onChange(next);
                      setActiveSlot(i);
                    }}
                  >
                    remove
                  </button>
                </>
              ) : (
                <div className="slot-empty">Pick an NFT below</div>
              )}
            </div>
          );
        })}
      </div>

      <div className="team-status">
        {!check.ok && <div className="warn">⚠ {check.reason}</div>}
        {faction && <div className="good">⚡ All one faction ({faction}) — +10% attack on every card</div>}
        <div className="muted small">
          Rules: no duplicate characters, and each rare background (Gold, Silver, Verdant Green, Rose Gold, Aether Purple) at
          most once. Keep these NFTs in your wallet (and off marketplaces) until the battle is settled.
        </div>
      </div>

      <div className="gallery-bar">
        <div className="chips">
          <button type="button" className={`chip ${filter === "ALL" ? "on" : ""}`} onClick={() => setFilter("ALL")}>
            All ({playable.length})
          </button>
          {collections
            .filter((c) => c.allowed)
            .map((c) => (
              <button type="button" key={c.key} className={`chip ${filter === c.key ? "on" : ""}`} onClick={() => setFilter(c.key)}>
                {c.name} ({playable.filter((n) => n.collectionKey === c.key).length})
              </button>
            ))}
        </div>
        <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort NFTs">
          <option value="rarity">Rare first</option>
          <option value="power">Strongest first</option>
          <option value="name">Name</option>
        </select>
      </div>

      {error && (
        <div className="error">
          {error}{" "}
          <button type="button" className="link-btn" onClick={() => setReload((r) => r + 1)}>
            retry
          </button>
        </div>
      )}
      {!nfts && !error && (
        <div className="center">
          <Spinner /> Loading your NFTs…
        </div>
      )}
      {nfts && refreshing && (
        <div className="muted small refreshing">
          <Spinner /> Checking for new NFTs…
        </div>
      )}
      {nfts && playable.length === 0 && (
        <div className="empty">
          <p>No Core Clash NFTs in this wallet yet.</p>
          <div className="banner-row">
            {collections
              .filter((c) => c.allowed && COLLECTION_BANNERS[c.key])
              .map((c) => (
                <img key={c.key} src={COLLECTION_BANNERS[c.key]} alt={c.name} title={c.name} />
              ))}
          </div>
          <p className="muted small">Playable collections: {collections.filter((c) => c.allowed).map((c) => c.name).join(", ")}.</p>
        </div>
      )}
      <div className="nft-grid">
        {shown.map((n) => {
          const idx = value.findIndex((x) => x && key(x) === key(n));
          return (
            <NftCard
              key={key(n)}
              nft={n}
              selected={pickedKeys.has(key(n))}
              slotLabel={idx >= 0 ? `R${idx + 1}` : null}
              disabled={busyNfts.has(key(n).toLowerCase()) && idx < 0}
              onClick={() => pick(n)}
            />
          );
        })}
      </div>
    </div>
  );
}
