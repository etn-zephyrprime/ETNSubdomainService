import React, { useState } from "react";
import { PlanetZephyrosLogo, CoreClashLogo } from "../../backend/assets/media.js";

// The Planet Zephyros link row, laid out like the Core Clash footer (coreclash/src/App.jsx): Planet
// Zephyros mark, then small uppercase text links, the other apps each with their own logo. Shared
// by ETN Subdomain Service (components/Footer.jsx) and Argus (dashboard/components/DashboardFooter.jsx);
// each passes `self` so it doesn't link to itself, and its own accent for the hover colour.
//   ETN Subdomain Service — the globe from TransparentSubdomainLogo.png (public/SubdomainLogo.png, 198x128)
//   Argus — the green Lucide eye from the Argus header
//   Core Clash — its logo
//   Horkos — the shield H (public/HorkosLogo.svg, from the Horkos repo's brand/ folder)
const APPS = {
  subdomain: { label: "ETN Subdomain Service", url: "https://nameservice.planetzephyros.xyz" },
  argus: { label: "Argus", url: "https://dashboard.planetzephyros.xyz" },
  coreclash: { label: "Core Clash", url: "https://coreclash.planetzephyros.xyz" },
  horkos: { label: "Horkos", url: "https://horkos.planetzephyros.xyz" },
};

function ArgusEye() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#18bb1a" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ filter: "drop-shadow(0 0 5px rgba(24,187,26,0.35))", flexShrink: 0 }}>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function AppIcon({ app }) {
  if (app === "argus") return <ArgusEye />;
  if (app === "subdomain")
    return <img src="/SubdomainLogo.png" alt="" style={{ height: 18, width: "auto", aspectRatio: "198 / 128", filter: "drop-shadow(0 0 6px rgba(0,150,255,0.45))" }} />;
  if (app === "horkos")
    return <img src="/HorkosLogo.svg" alt="" style={{ height: 18, width: "auto", aspectRatio: "364 / 384", filter: "drop-shadow(0 0 5px rgba(24,187,26,0.35))" }} />;
  return <img src={CoreClashLogo} alt="" style={{ height: 20, width: "auto", objectFit: "contain" }} />;
}

function TextLink({ href, accent, color, children }) {
  const [hover, setHover] = useState(false);
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, color: hover ? accent : color, textDecoration: "none" }}
    >
      {children}
    </a>
  );
}

export default function EcosystemLinks({ self, telegram, x, accent, muted = "#888", mutedLight = "#9a9a9a" }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 16,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", monospace',
        fontSize: 11,
        letterSpacing: 0.6,
        textTransform: "uppercase",
      }}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: muted }}>
        {PlanetZephyrosLogo && <img src={PlanetZephyrosLogo} alt="" style={{ width: 22, height: 22, objectFit: "contain" }} />}
        © {new Date().getFullYear()} Planet Zephyros
      </span>
      <TextLink href={telegram} accent={accent} color={mutedLight}>Telegram</TextLink>
      <TextLink href={x} accent={accent} color={mutedLight}>X</TextLink>
      {Object.entries(APPS)
        .filter(([key]) => key !== self)
        .map(([key, app]) => (
          <TextLink key={key} href={app.url} accent={accent} color={mutedLight}>
            <AppIcon app={key} /> {app.label}
          </TextLink>
        ))}
    </div>
  );
}
