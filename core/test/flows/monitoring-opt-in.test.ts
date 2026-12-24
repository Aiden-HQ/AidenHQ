// Monitoring runs only where its owner switched it on: the real module on a real kernel, each push rendered as the host renders it (the
// release's pins), and the upgrade's one-time migration run over what the release before left.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig, UpdaterClient } from "../../src/settings/index.ts";
import { planCompose, type CoreManifest } from "../../src/updater/index.ts";
import { raiseIncident } from "../../src/work/index.ts";
import { fileVault } from "../file-vault.ts";
import { world, type World } from "../fixture.ts";
import { manifest } from "../updater/world.ts";
import { until } from "../until.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: Record<string, unknown> };
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, "monitoring-prometheus": `ghcr.io/aiden-hq/monitoring-prometheus@sha256:${"9".repeat(64)}`, "monitoring-grafana": `ghcr.io/aiden-hq/monitoring-grafana@sha256:${"9".repeat(64)}` }, foreign: pins.foreign });
const FIVE = ["prometheus", "node-exporter", "cadvisor", "grafana", "mcp-grafana"].map((s) => `monitoring-${s}`);
const running = (b: HostConfig) => {
  const services = planCompose(release, { mode: "local", lan: false }, { launcher: false, foreignEnabled: b.foreign_enabled, foreignEnv: b.foreign_env, moduleServices: b.module_services, workspace: "w" }).services;
  return FIVE.filter((n) => n in services);
};
const migrations = new URL("../../migrations/", import.meta.url);
const upgrade = readFileSync(new URL(readdirSync(migrations).find((f) => f.endsWith("_monitoring_off.sql"))!, migrations), "utf8");

const made: string[] = [];
/** The real module beside a stand-in for the one it requires; `before` is the manifest as the release before shipped it. */
function modules(before = false): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-monitoring-"));
  made.push(dir);
  cpSync(new URL("../../modules/monitoring/", import.meta.url).pathname, join(dir, "monitoring"), { recursive: true, filter: (p) => !/\/(test|node_modules)(\/|$)/.test(p) });
  if (before) {
    const file = join(dir, "monitoring/manifest.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^(opt_in|turn_on_note):.*\n/gm, ""));
  }
  mkdirSync(join(dir, "chief-of-staff/agents/chief-of-staff"), { recursive: true });
  writeFileSync(join(dir, "chief-of-staff/manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: chief-of-staff\ntitle: chief-of-staff\ndescription: A stand-in.\nagents:\n  chief-of-staff: { name: Aiden }\n");
  writeFileSync(join(dir, "chief-of-staff/agents/chief-of-staff/AGENTS.md"), "A stand-in agent.\n");
  return dir;
}

const pushes: HostConfig[] = [];
const updater: UpdaterClient = { config: async (b) => (pushes.push(b), { revision: b.revision, state: "applied" }), status: async () => ({}) };
const host = (dir: string) => ({ dirs: { official: dir }, runDir: mkdtempSync(join(tmpdir(), "ahq-run-")), vault: fileVault(mkdtempSync(join(tmpdir(), "ahq-vault-"))), credentials: { headers: async () => undefined } });
const start = async (dir: string, from?: World) => {
  pushes.length = 0;
  const w = await world({ modules: host(dir), updater, hostStartup: true, ...(from ? { restart: { db: from.db, ws: from.ws, ownerId: from.ownerId } } : {}) });
  await until("the startup push", async () => pushes.length > 0);
  return w;
};
const enabled = async (w: World) => (await w.q("select enabled from core.modules where name = 'monitoring'"))[0]?.enabled;
const turn = async (w: World, on: boolean) => {
  const subject = { kind: "module" as const, module: "monitoring" };
  const [cur] = await w.core.settings.read(w.ws, [subject]);
  const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
  if ("kind" in r) throw new Error(r.why);
  await until(`turned ${on ? "on" : "off"}`, async () => running(pushes.at(-1)!).length === (on ? FIVE.length : 0));
};
/** The new release starting over the old one's database: its migration, then its modules. */
const upgraded = async (old: World) => {
  await old.stop();
  await old.db.owner.tx((t) => t.query(upgrade));
  return start(modules(), old);
};
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("a new install runs none of its five services; turned on, it stays on through a restart", async () => {
  let w = await start(modules());
  expect(await enabled(w)).toBe(false);
  expect(running(pushes.at(-1)!)).toEqual([]);
  await turn(w, true);
  w = await upgraded(w);
  try {
    expect(await enabled(w)).toBe(true);
    expect(running(pushes.at(-1)!)).toEqual(FIVE);
  } finally {
    await w.close();
  }
}, 120_000);

test("the upgrade turns it off where it ran only by the old default, and closes what it had open", async () => {
  let w = await start(modules(true));
  expect(running(pushes.at(-1)!)).toEqual(FIVE);
  await w.tx((x) => raiseIncident(x, "monitoring", { cause: "alert:memory", episode: "1", title: "Memory is low", body: "The server is short of memory." }));
  w = await upgraded(w);
  try {
    expect(await enabled(w)).toBe(false);
    expect(running(pushes.at(-1)!)).toEqual([]);
    await until("its incident closed", async () => (await w.q("select status from core.tasks where title = 'Memory is low'"))[0]?.status === "cancelled");
    await turn(w, true);
    // Still short of memory once back on: the same episode is told again.
    expect(await w.tx((x) => raiseIncident(x, "monitoring", { cause: "alert:memory", episode: "1", title: "Memory is low", body: "The server is short of memory." }))).toEqual({ state: "opened" });
    w = await upgraded(w);
    expect(running(pushes.at(-1)!)).toEqual(FIVE);
  } finally {
    await w.close();
  }
}, 120_000);

test("the upgrade keeps it running where the owner had switched it on themselves", async () => {
  let w = await start(modules(true));
  await turn(w, false);
  await turn(w, true);
  w = await upgraded(w);
  try {
    expect(await enabled(w)).toBe(true);
    expect(running(pushes.at(-1)!)).toEqual(FIVE);
  } finally {
    await w.close();
  }
}, 120_000);
