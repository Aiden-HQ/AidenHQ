import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppStatus } from "../../launcher/protocol.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { appsPart } from "../../src/apps/index.ts";

// A deploy the kernel's restart cut off between its start (which replaced the serving generation's route) and its own route: no
// claim holds it, it stays `starting`, and visitors get no app. The health look records it failed and deploys again.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

test("a deploy cut off before its route is recorded failed and deployed again, once, by the health look", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-cut-"));
  cpSync(join(fixtures, "apps-run", "official"), official, { recursive: true });
  cpSync(join(import.meta.dir, "../../modules/apps-platform"), join(official, "apps-platform"), { recursive: true });
  const now = new Map<string, AppStatus>();
  const port: AppPort = {
    async start(name, gen, spec) {
      const s: AppStatus = { gen, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    stop: async () => undefined,
    status: async (name) => now.get(name) ?? null,
    logs: async () => "",
  };
  let built = 0;
  const a = await hostWorld({
    livenessMs: 30_000,
    dirs: { official, local: join(fixtures, "apps-run", "local") },
    parts: { apps: appsPart },
    apps: { port, images: { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), image: async (_app, sha) => ({ image: `example.test/dash@sha256:${String(++built).repeat(64).slice(0, 64)}`, sha: sha ?? "a".repeat(40) }) } },
  });
  h = a;
  a.vault.put("apps/dash/DASH_SALT", "salt-value");
  await a.db.owner.pool.query("update core.module_ticks set next_at = now() + interval '1 day'");
  const mod = async (sql: string, params: unknown[] = []) => (await a.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps-platform"'), params)).rows;
  const r = await a.core.writes.moduleWrite(a.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "first", connection: "apps", tool: "app_deploy", args: { name: "dash" } });
  expect(r.kind).toBe("ok");

  // Generation 2 started and cut over; the kernel restarted in its health wait: its claim went stale, its row stayed `starting`,
  // and no route names it.
  const sha = "b".repeat(40);
  await mod("insert into <m>.deploys (app, gen, image, sha, kind, state, at) values ('dash', 2, 'example.test/dash@sha256:' || repeat('9', 64), $1, 'deploy', 'starting', now() - interval '10 minutes')", [sha]);
  await mod("insert into <m>.ops (app, since) values ('dash', now() - interval '10 minutes') on conflict (app) do update set since = excluded.since");
  now.set("dash", { ...(now.get("dash") as AppStatus), gen: 2 });
  await a.db.owner.pool.query("update core.apps set address = null where workspace_id = $1 and name = 'dash'", [a.ws]);

  let n = 0;
  const tick = async () => {
    const t = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `h${++n}`, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in t)) throw new Error(JSON.stringify(t));
  };
  const redeploys = () => a.q("select args, state from core.writes where workspace_id = $1 and connection = 'apps' and tool = 'app_deploy' and args->>'sha' = $2", [a.ws, sha]);
  await tick();
  await until("the deploy filed again to settle", async () => ((await redeploys()).some((w) => w.state === "delivered") ? true : undefined), 30_000);
  expect((await mod("select gen, state from <m>.deploys order by gen")).map((d) => `${String(d.gen)} ${String(d.state)}`)).toEqual(["1 healthy", "2 failed", "3 healthy"]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 3 }]);
  // Filed once: a later look finds nothing cut off.
  await tick();
  await Bun.sleep(300);
  expect(await redeploys()).toHaveLength(1);
}, 90_000);
