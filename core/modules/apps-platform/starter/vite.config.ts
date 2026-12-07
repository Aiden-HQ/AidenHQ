import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { writePresets } from "./scripts/presets.mjs";

export default defineConfig({
  // The theme presets are data (src/styles/presets.json); the stylesheets they generate are not committed.
  plugins: [{
      name: "presets",
      config: () => void writePresets(),
      configureServer(server) {
        const json = fileURLToPath(new URL("./src/styles/presets.json", import.meta.url));
        server.watcher.add(json);
        server.watcher.on("change", (f) => {
          if (f !== json) return;
          try {
            writePresets();
          } catch (e) {
            server.config.logger.error(`presets.json: ${(e as Error).message}`);
          }
        });
      },
    }, react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // Every asset is a file served from 'self': nothing is inlined as a data: URL, so the CSP needs no data: source.
  build: { assetsInlineLimit: 0 },
  server: { proxy: { "/api": "http://127.0.0.1:8080" } },
});
