// The dev loop's apps: a local module that declares two apps (the apps-run fixture's `dash` and `pad`), a deploy port that
// pretends to start them and an image builder that answers digests, so the Apps page shows real rows from the real apps
// platform. Nothing runs: `start` answers a healthy generation at a made-up address.
import { join } from "node:path";
import type { AppPort, AppStatus } from "../launcher/protocol.ts";
import { keptPort } from "../test/fakes/app-port.ts";
import type { AppImages } from "../src/apps/index.ts";
import type { hostWorld } from "../test/modhost-world.ts";

export const APPS_LOCAL = join(import.meta.dir, "../test/fixtures/modules/apps-run/local");

export function devApps() {
  const now = new Map<string, AppStatus>();
  const port: AppPort = keptPort({
    async start(name, gen, spec) {
      const s: AppStatus = { gen, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    async stop() {},
    async status(name) {
      return now.get(name) ?? null;
    },
    async logs(name) {
      return `${name}: listening on :8080\nGET /health 200 2ms\nGET /api/teams 200 14ms\n`;
    },
  }, now);
  let built = 0;
  const images: AppImages = { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), pull: async (ref) => ref, image: async () => ({ image: `example.test/app@sha256:${String(++built).repeat(64).slice(0, 64)}`, sha: "7d3e0a1".padEnd(40, "0") }) };
  return { apps: { port, images, toolsUrl: "http://gate:3130/apps/v1" }, deployDash: seed };
}

/** The owner presses Deploy on `dash` through the Board's own page route, signed in as the dev owner (`post`). */
async function seed(w: Awaited<ReturnType<typeof hostWorld>>, post: (path: string, body: unknown) => Promise<unknown>) {
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
  await post("/api/pages/apps/tools/app_deploy", { arguments: { name: "dash" }, request: "dev-seed-deploy" });
}
