import React from "react";
import { muted, mutedLight, blue } from "../styles/theme.js";
import EcosystemLinks from "./EcosystemLinks.jsx";

const TELEGRAM_URL = "https://t.me/PlanetZephyros";
const X_URL = "https://x.com/ETNSubdomain";
// Laid out like the Core Clash footer: one row of logo links (Planet Zephyros, Telegram, X, Argus,
// Core Clash), then the Terms & Conditions. isMobile is kept for callers; the row wraps on its own.
// eslint-disable-next-line no-unused-vars
export default function Footer({ isMobile = false }) {
  return (
    <div
      style={{
        marginTop: 40,
        padding: "20px 12px",
        textAlign: "center",
        borderTop: "1px solid #222",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        alignItems: "center",
      }}
    >
      {/* Same link row as the Core Clash and Argus footers (components/EcosystemLinks.jsx). */}
      <EcosystemLinks self="subdomain" telegram={TELEGRAM_URL} x={X_URL} accent={blue} muted={muted} mutedLight={mutedLight} />

<div style={{ marginTop: 20, fontSize: 11, color: muted, textAlign: "center", lineHeight: 1.6 }}>
  <div style={{ marginBottom: 8, fontWeight: 600, color: mutedLight }}>
    Terms & Conditions
  </div>
  <div style={{ fontSize: 10, color: muted, maxWidth: 520, margin: "0 auto" }}>
    <div>• All registrations are final. No refunds or cancellations after purchase.</div>
    <div>• Names registered on-chain are immutable and permanent.</div>
    <div>• We are not responsible for lost private keys or wallet access.</div>
    <div>• Renewal reminders are your responsibility. Expired names may be re-registered by others.</div>
  </div>
</div>
    </div>
  );
}