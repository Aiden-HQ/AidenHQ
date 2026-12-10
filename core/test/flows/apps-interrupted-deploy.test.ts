import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { keptPort } from "../fakes/app-port.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { appsPart } from "../../src/apps/index.ts";

// A deploy the kernel's restart cut off between its start and its verdict: no live claim holds it and it stays `starting`, while the
// launcher keeps the generation it replaced. The health look files one resume, which settles it as its own call would have: routed
// once it proves itself, else the replaced generation restored. Nothing is deployed again.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

test("a deploy cut off before its verdict is settled by one resume: routed once proven, else the generation it replaced serves again", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-cut-"));
  cpSync(join(fixtures, "apps-run", "official"), official, { recursive: true });
  cpSync(join(import.meta.dir, "../../modules/apps-platform"), join(official, "apps-platform"), { recursive: true });
  const now = new Map<string, AppStatus>();
  const specs: AppSpec[] = [];
  const port: AppPort = keptPort({
    async start(name, gen, spec) {
      specs.push(spec);
      const s: AppStatus = { gen, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    stop: async () => undefined,
    status: async (name) => now.get(name) ?? null,
    logs: async () => "",
  }, now);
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
  const mod = async (sql: string, params: unknown[] = []) => (await a.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"'), params)).rows;
  const r = await a.core.writes.moduleWrite(a.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "first", connection: "apps", tool: "app_deploy", args: { name: "dash" } });
  expect(r.kind).toBe("ok");
  const [spec] = specs;
  if (!spec) throw new Error("nothing started");

  let n = 0;
  const tick = async () => {
    const t = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `h${++n}`, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in t)) throw new Error(JSON.stringify(t));
  };
  const resumes = () => a.q("select args, state from core.writes where workspace_id = $1 and connection = 'apps' and tool = 'app_deploy' and args->>'resume' = 'true' order by created_at", [a.ws]);
  const states = async () => (await mod("select gen, state from <m>.deploys order by gen")).map((d) => `${String(d.gen)} ${String(d.state)}`);
  // As a restart leaves one: started (the launcher keeps the generation it replaced), its grace over, its claim no longer renewed.
  const cutOff = async (gen: number) => {
    const image = `example.test/dash@sha256:${String(gen + 6).repeat(64)}`;
    await port.start("dash", gen, { ...spec, image });
    await mod("insert into <m>.deploys (app, gen, image, sha, kind, state, prev_gen, baseline, judge_by, at) values ('dash', $1, $2, $3, 'deploy', 'starting', $4, 0, now() - interval '1 minute', now() - interval '10 minutes')", [gen, image, "b".repeat(40), gen - 1]);
    await mod("insert into <m>.ops (app, since) values ('dash', now() - interval '10 minutes') on conflict (app) do update set since = excluded.since");
  };

  // Generation 2 answers healthy: the resume routes it.
  await cutOff(2);
  await tick();
  await until("the resume to settle", async () => ((await resumes()).some((w) => w.state === "delivered") ? true : undefined), 30_000);
  expect(await states()).toEqual(["1 healthy", "2 healthy"]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 2 }]);
  // Filed once, and nothing deployed again: a later look finds nothing cut off.
  await tick();
  await Bun.sleep(300);
  expect(await resumes()).toHaveLength(1);
  expect(specs).toHaveLength(2);

  // Generation 3 never answers healthy: generation 2, kept by the launcher, serves again.
  await cutOff(3);
  now.set("dash", { ...(now.get("dash") as AppStatus), healthy: false });
  await tick();
  await until("the second resume to settle", async () => ((await resumes()).filter((w) => w.state === "delivered").length === 2 ? true : undefined), 60_000);
  expect(await states()).toEqual(["1 healthy", "2 healthy", "3 failed"]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 2 }]);
  expect(now.get("dash")).toMatchObject({ gen: 2, healthy: true });
  expect(specs).toHaveLength(3);

  // Generation 4 was cut off after the launcher stopped generation 2 for it, before its own container existed: 2 comes back.
  await mod("insert into <m>.deploys (app, gen, image, sha, kind, state, prev_gen, at) values ('dash', 4, $1, $2, 'deploy', 'starting', 2, now() - interval '10 minutes')", [`example.test/dash@sha256:${"4".repeat(64)}`, "b".repeat(40)]);
  await mod("insert into <m>.ops (app, since) values ('dash', now() - interval '10 minutes') on conflict (app) do update set since = excluded.since");
  (port as unknown as { kept: Map<string, AppStatus> }).kept.set("dash", { ...(now.get("dash") as AppStatus), state: "exited", healthy: false });
  now.set("dash", { ...(now.get("dash") as AppStatus), state: "exited", healthy: false });
  await tick();
  await until("the third resume to settle", async () => ((await resumes()).filter((w) => w.state === "delivered").length === 3 ? true : undefined), 60_000);
  expect(await states()).toEqual(["1 healthy", "2 healthy", "3 failed", "4 failed"]);
  expect(now.get("dash")).toMatchObject({ gen: 2, state: "running", healthy: true });
}, 120_000);
