import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Local dev: /api is proxied to the backend, same as vercel.json's rewrite in production, so the app
// always calls same-origin /api/coreclash/* (no CORS allowlist entry needed on the backend).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 3100,
    proxy: {
      "/api": {
        target: process.env.CORE_CLASH_API_TARGET || "https://electroneumnameservice.onrender.com",
        changeOrigin: true,
      },
    },
  },
  build: { outDir: "dist", sourcemap: false },
});
