import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The dev fixture API (dev/mock-api.ts); its port is MOCK_PORT, never the kernel's admin port.
const mock = `127.0.0.1:${process.env.MOCK_PORT ?? 3128}`;

export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [react()],
  // cssTarget: browsers with native light-dark() (2024), so the theme tokens (ui/tokens.css) resolve where they are used and
  // a [data-theme] subtree can force a theme; the polyfill would fix each token at :root.
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, cssTarget: ["chrome123", "edge123", "firefox120", "safari17.5"] },
  // `bun run dev:board` (core) proxies the API to the fixture server.
  server: { port: 5173, strictPort: true, proxy: { "/api": { target: `http://${mock}`, headers: { host: `localhost:${mock.split(":")[1]}` } }, "/sessions": { target: `http://${mock}`, ws: true, headers: { host: `localhost:${mock.split(":")[1]}` } } } },
});
