import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

// `bun run dev:board` (core) starts the kernel and passes its address and the owner's session here: Vite proxies the kernel's
// paths with that cookie, so the dev page opens signed in. BOARD_SLOW_MS delays every API answer, to see loading states.
const kernel = process.env.KERNEL_URL ?? "http://127.0.0.1:3128";
const cookie = process.env.BOARD_COOKIE;
const slow = Number(process.env.BOARD_SLOW_MS ?? 0);
// The dev session goes only on a request with no cookie of its own: once the browser signs in, its own session wins.
// The kernel takes a WebSocket only from the Board's own origin, which in dev is this server's (scripts/dev-board.ts).
const signIn = (out: { setHeader(name: string, value: string): void }, req: { headers: { cookie?: string | undefined } }) => void (req.headers.cookie || out.setHeader("cookie", cookie!));
const proxy: ProxyOptions = { target: kernel, ws: true, ...(cookie ? { configure: (p) => (p.on("proxyReq", signIn), p.on("proxyReqWs", signIn)) } : {}) };

export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [
    react(),
    {
      name: "board-slow",
      configureServer(server) {
        if (slow) server.middlewares.use((req, _res, next) => (req.url?.startsWith("/api/") ? setTimeout(next, slow) : next()));
      },
    },
  ],
  // cssTarget: browsers with native light-dark() (2024), so the theme tokens (ui/tokens.css) resolve where they are used and
  // a [data-theme] subtree can force a theme; the polyfill would fix each token at :root.
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, cssTarget: ["chrome123", "edge123", "firefox120", "safari17.5"] },
  server: { port: Number(process.env.BOARD_PORT ?? 5173), strictPort: true, proxy: { "/api": proxy, "/mcp": proxy, "/oauth2": proxy, "/.well-known": proxy, "/v1": proxy, "/c": proxy } },
});
