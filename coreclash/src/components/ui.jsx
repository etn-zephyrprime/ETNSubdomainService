import { useEffect, useRef, useState } from "react";
import { useName, useNftMeta } from "../lib/hooks.js";
import { shortAddr, fmtAmount, isRare, trait } from "../lib/format.js";
import { EXPLORER_BASE_URL, TOKEN_LOGOS } from "../lib/config.js";
import { nftImageUrl } from "../lib/nftCache.js";

export function Modal({ title, onClose, children, wide = false }) {
  // Close on a click on the dim backdrop only: the press must START and END on the backdrop itself.
  // A press that starts inside the dialog (e.g. selecting text, dragging the dialog's scrollbar) and
  // ends outside it doesn't close it.
  const pressedBackdrop = useRef(false);
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => { pressedBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) onClose();
        pressedBackdrop.current = false;
      }}
    >
      <div className={`modal ${wide ? "modal-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/** Wallet shown by its .etn name when it has one. */
export function Address({ address, you, link = true }) {
  const name = useName(address);
  if (!address) return <span className="muted">—</span>;
  const label = name || shortAddr(address);
  const isYou = you && address.toLowerCase() === you.toLowerCase();
  const inner = (
    <>
      {label}
      {isYou && <span className="you-tag">you</span>}
    </>
  );
  return link ? (
    <a className="addr" href={`${EXPLORER_BASE_URL}/address/${address}`} target="_blank" rel="noreferrer" title={address}>
      {inner}
    </a>
  ) : (
    <span className="addr" title={address}>
      {inner}
    </span>
  );
}

export function TokenAmount({ token, amount, tokens }) {
  const t = tokens?.find((x) => x.address.toLowerCase() === String(token || "").toLowerCase());
  return (
    <span className="token-amount">
      {t && TOKEN_LOGOS[t.symbol] && <img src={TOKEN_LOGOS[t.symbol]} alt="" />}
      {fmtAmount(amount, t?.decimals ?? 18)} {t?.symbol || "?"}
    </span>
  );
}

export function TxLink({ hash, children }) {
  if (!hash) return null;
  return (
    <a className="tx-link" href={`${EXPLORER_BASE_URL}/tx/${hash}`} target="_blank" rel="noreferrer">
      {children || "view tx"} ↗
    </a>
  );
}

export const Spinner = ({ small }) => <span className={`spinner ${small ? "spinner-sm" : ""}`} aria-label="Loading" />;

export function Stats({ nft, compact }) {
  const rows = [
    ["ATK", trait(nft, "Attack")],
    ["DEF", trait(nft, "Defense")],
    ["VIT", trait(nft, "Vitality")],
    ["AGI", trait(nft, "Agility")],
    ["CORE", trait(nft, "CORE")],
  ];
  return (
    <div className={`stats ${compact ? "stats-compact" : ""}`}>
      {rows.map(([k, v]) => (
        <span key={k}>
          <b>{k}</b> {v}
        </span>
      ))}
    </div>
  );
}

const LOGO = "/img/CoreClashLogo.png";

/** Tries each src in turn (fast cached thumbnail → original IPFS image → logo) when one fails to load. */
export function NftImg({ sources, alt = "" }) {
  const list = [...sources.filter(Boolean), LOGO];
  const [i, setI] = useState(0);
  const key = list.join("|");
  useEffect(() => setI(0), [key]);
  const src = list[Math.min(i, list.length - 1)];
  return <img src={src} className={src === LOGO ? "logo-fallback" : undefined} alt={alt} loading="lazy" decoding="async" onError={() => setI((n) => Math.min(n + 1, list.length - 1))} />;
}

/** A card for an owned NFT (from /players/:addr/nfts). */
export function NftCard({ nft, selected, disabled, onClick, slotLabel }) {
  return (
    <button type="button" className={`nft-card ${selected ? "selected" : ""} ${isRare(nft.background) ? "rare" : ""}`} disabled={disabled} onClick={onClick}>
      {slotLabel && <span className="slot-badge">{slotLabel}</span>}
      <NftImg sources={[nftImageUrl(nft.collection, nft.tokenId), nft.image]} alt={nft.name || `#${nft.tokenId}`} />
      <div className="nft-name">
        {nft.name || "Unknown"} <span className="muted">#{nft.tokenId}</span>
      </div>
      <div className={`nft-bg ${isRare(nft.background) ? "rare-text" : ""}`}>{nft.background || "—"}</div>
      <Stats nft={nft} compact />
    </button>
  );
}

/** Thumbnail for an NFT known only by contract + id (game cards). */
export function NftThumb({ collection, tokenId, collections }) {
  const meta = useNftMeta(collection, tokenId);
  const col = collections?.find((c) => c.address.toLowerCase() === String(collection).toLowerCase());
  return (
    <div className={`nft-thumb ${isRare(bgOf(meta)) ? "rare" : ""}`} title={`${meta?.name || ""} #${tokenId} (${col?.key || "?"})`}>
      <NftImg sources={[nftImageUrl(collection, tokenId), meta?.image_http]} />
      <span>{meta?.name || `#${tokenId}`}</span>
    </div>
  );
}

function bgOf(meta) {
  return (meta?.attributes || []).find((a) => String(a.trait_type).toLowerCase() === "background")?.value;
}
