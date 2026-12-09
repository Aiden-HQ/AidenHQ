import { afterAll, expect, test } from "bun:test";
import { launcherApps } from "../../src/sandbox/index.ts";

// An app that commits a write and answers late is still answered: the caller's own time budget travels to the launcher, which
// holds the app's request for it (no fixed limit of its own).
const bodies: unknown[] = [];
const launcher = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    bodies.push(await req.json());
    return Response.json({ status: 200, headers: {}, body: "{}" });
  },
});
afterAll(() => void launcher.stop(true));

test("the launcher is asked to wait the caller's budget for an app's answer, within its cap", async () => {
  const port = launcherApps({ url: launcher.url.href.replace(/\/$/, ""), key: "k" });
  const req = { method: "POST", path: "/api/x", headers: {} } as const;
  await port.request?.("a", 1, req, { timeoutMs: 120_000 });
  await port.request?.("a", 1, req, { timeoutMs: 3_600_000 });
  expect(bodies.map((b) => (b as { timeoutMs: number }).timeoutMs)).toEqual([120_000, 600_000]);
});
