// Monitoring is off on a new install and stays on where it already ran: the real module on a real kernel, each push rendered as the host
// renders it (the release's pins).
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig, UpdaterClient } from "../../src/settings/index.ts";
import { planCompose, type CoreManifest } from "../../src/updater/index.ts";
import { fileVault } from "../file-vault.ts";
import { world } from "../fixture.ts";
import { manifest } from "../updater/world.ts";
import { until } from "../until.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: Record<string, unknown> };
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, "monitoring-prometheus": `ghcr.io/aiden-hq/monitoring-prometheus@sha256:${"9".repeat(64)}`, "monitoring-grafana": `ghcr.io/aiden-hq/monitoring-grafana@sha256:${"9".repeat(64)}` }, foreign: pins.foreign });
const FIVE = ["prometheus", "node-exporter", "cadvisor", "grafana", "mcp-grafana"].map((s) => `monitoring-${s}`);
const running = (b: HostConfig) => {
  const services = planCompose(release, { mode: "local", lan: false }, { launcher: false, foreignEnabled: b.foreign_enabled, foreignEnv: b.foreign_env, moduleServices: b.module_services, workspace: "w" }).services;
  return FIVE.filter((n) => n in services);
};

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
const enabled = async (w: Awaited<ReturnType<typeof world>>) => (await w.q("select enabled from core.modules where name = 'monitoring'"))[0]?.enabled;
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("a new install runs none of its five services until the owner turns it on", async () => {
  pushes.length = 0;
  const w = await world({ modules: host(modules()), updater, hostStartup: true });
  try {
    await until("the startup push", async () => pushes.length > 0);
    expect(await enabled(w)).toBe(false);
    expect(running(pushes.at(-1)!)).toEqual([]);
    const subject = { kind: "module" as const, module: "monitoring" };
    const [cur] = await w.core.settings.read(w.ws, [subject]);
    const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: true }, base: cur?.rev ?? 0 }], "board");
    if ("kind" in r) throw new Error(r.why);
    await until("turned on", async () => running(pushes.at(-1)!).length === FIVE.length);
  } finally {
    await w.close();
  }
}, 120_000);

test("an install that ran it only by the old default keeps all five through the upgrade", async () => {
  pushes.length = 0;
  let w = await world({ modules: host(modules(true)), updater, hostStartup: true });
  await until("the old release's push", async () => pushes.length > 0);
  expect(running(pushes.at(-1)!)).toEqual(FIVE);
  await w.stop();
  pushes.length = 0;
  w = await world({ modules: host(modules()), updater, hostStartup: true, restart: { db: w.db, ws: w.ws, ownerId: w.ownerId } });
  try {
    await until("the new release's push", async () => pushes.length > 0);
    expect(await enabled(w)).toBe(true);
    expect(running(pushes.at(-1)!)).toEqual(FIVE);
  } finally {
    await w.close();
  }
}, 120_000);
