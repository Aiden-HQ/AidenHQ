// Services that run only once the owner sets them up (module API 3.32): the real WhatsApp, Telegram and Server manager modules on a real
// kernel, each push rendered as the host renders it (the release's pins), and an adapter that answers only while its container is in
// that render.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuse } from "../../src/kinds/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import type { HostConfig, UpdaterClient } from "../../src/settings/index.ts";
import { planCompose, type CoreManifest } from "../../src/updater/index.ts";
import type { ModuleHostOpts } from "../../src/modhost/index.ts";
import { fileVault } from "../file-vault.ts";
import { world } from "../fixture.ts";
import { manifest } from "../updater/world.ts";
import { until } from "../until.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: Record<string, unknown> };
const BUILT = ["telegram-adapter", "whatsapp-adapter", "server-manager-ssh", "gate", "computer", "monitoring-prometheus", "monitoring-grafana", "primer-server", "voice-whisper", "primer-db", "browser"];
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, ...Object.fromEntries(BUILT.map((b) => [b, `ghcr.io/aiden-hq/${b}@sha256:${"9".repeat(64)}`])) }, foreign: pins.foreign });

/** The services the host runs for a push, by compose name (an older updater's config is the same push without the idle names). */
const render = (b: Pick<HostConfig, "foreign_enabled" | "foreign_env" | "module_services">) =>
  planCompose(release, { mode: "local", lan: false }, { launcher: false, foreignEnabled: b.foreign_enabled, foreignEnv: b.foreign_env, moduleServices: b.module_services, workspace: "w" }).services;
const ON_DEMAND = ["whatsapp", "telegram", "server-manager-ssh"];
const running = (b: HostConfig) => ON_DEMAND.filter((n) => n in render(b));

function modules(edit: Record<string, (manifest: string) => string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-on-demand-"));
  for (const m of ["whatsapp", "telegram", "server-manager"]) cpSync(new URL(`../../modules/${m}/`, import.meta.url).pathname, join(dir, m), { recursive: true, filter: (p) => !/\/(test|adapter|service\/test)(\/|$)/.test(p) });
  for (const [name, extra] of [["board", ""], ["chief-of-staff", "agents:\n  chief-of-staff: { name: Aiden }\n"], ["tasks", ""]] as const) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${extra}`);
  }
  mkdirSync(join(dir, "chief-of-staff/agents/chief-of-staff"), { recursive: true });
  writeFileSync(join(dir, "chief-of-staff/agents/chief-of-staff/AGENTS.md"), "A stand-in agent.\n");
  mkdirSync(join(dir, "tasks/skills/delegate-work"), { recursive: true });
  writeFileSync(join(dir, "tasks/skills/delegate-work/SKILL.md"), "---\nname: delegate-work\ndescription: A stand-in skill.\n---\nStand-in.\n");
  for (const [m, change] of Object.entries(edit)) {
    const file = join(dir, m, "manifest.yaml");
    writeFileSync(file, change(readFileSync(file, "utf8")));
  }
  return dir;
}

const pushes: HostConfig[] = [];
let failing: string | undefined;
let busy = false;
let linked = new Set<string>();
const serviceOf: Record<string, string> = { telegram_account: "telegram", whatsapp_account: "whatsapp" };
const updater: UpdaterClient = {
  async config(b) {
    if (busy) throw new Error("the updater is busy");
    if (failing && failing in render(b)) return { revision: b.revision, state: "failed", detail: "its image could not be pulled" };
    pushes.push(b);
    return { revision: b.revision, state: "applied" };
  },
  status: async () => ({}),
};
const last = () => pushes.at(-1) ?? { foreign_enabled: [], foreign_env: {}, module_services: [] };
// The adapters' pairing, reachable only while the host runs the container.
const answer = <T>(c: string, value: T) => (serviceOf[c]! in render(last() as HostConfig) ? value : refuse("adapter_unreachable", `${c}'s adapter could not be reached`));
const pair: NonNullable<NonNullable<ModuleHostOpts["adapter"]>["pair"]> = {
  start: async (c) => answer(c, { kind: "qr" as const, value: "tg://login?token=1" }),
  status: async (c) => answer(c, linked.has(c) ? { state: "linked" as const, account: "acct-1" } : { state: "failed" as const, why: "No sign-in is in progress: press Connect." }),
  submit: async (c) => answer(c, { ok: true as const }),
  cancel: async (c) => answer(c, { ok: true as const }),
  unpair: async (c) => (linked.delete(c), answer(c, { ok: true as const })),
};

const dirs = { official: modules() };
const vaultDir = mkdtempSync(join(tmpdir(), "ahq-vault-"));
const host = () => ({
  dirs,
  runDir: mkdtempSync(join(tmpdir(), "ahq-run-")),
  vault: fileVault(vaultDir),
  credentials: { headers: async () => undefined },
  adapter: { execute: async () => ({ outcome: "failed" as const, error: "not used" }), pair, list: async () => undefined },
});
let w: Awaited<ReturnType<typeof world>>;
const signin = () => w.core.modules!.signin;
const start = () => world({ modules: host(), updater, hostStartup: true });
const restart = async () => {
  await w.stop();
  pushes.length = 0;
  w = await world({ modules: host(), updater, hostStartup: true, restart: { db: w.db, ws: w.ws, ownerId: w.ownerId } });
};
const saveServers = async (value: unknown[]) => {
  const subject = { kind: "setting" as const, key: "servers_machines" };
  const [cur] = await w.core.settings.read(w.ws, [subject]);
  const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value, base: cur?.rev ?? 0 }], "board");
  if ("kind" in r) throw new Error(r.why);
};
const pushed = (what: string, services: string[]) => until(what, async () => pushes.length > 0 && running(last() as HostConfig).join() === services.join());
const press = () => signin().start("telegram_account", { host: "board" });

beforeAll(async () => {
  w = await start();
}, 60_000);
afterAll(async () => {
  await w.close();
  rmSync(dirs.official, { recursive: true, force: true });
});

test("a new install runs none of them; Connect starts the adapter and the pairing step follows; disconnect stops it", async () => {
  await pushed("the startup push", []);
  expect(last().foreign_enabled).toEqual(["server-manager", "telegram", "whatsapp"]);

  expect(await press()).toEqual({ starting: true });
  await pushed("Telegram's adapter placed", ["telegram"]);
  expect(await signin().pairStatus("telegram_account")).toMatchObject({ state: "failed" });
  expect(await press()).toMatchObject({ pair: { kind: "qr" } });

  linked.add("telegram_account");
  expect(await signin().pairStatus("telegram_account")).toMatchObject({ state: "linked" });
  await w.q("update core.connections set setup_started_at = now() - interval '2 days' where name = 'telegram_account'");
  await restart();
  await pushed("a linked adapter kept after the hour a press lasts", ["telegram"]);

  expect(await signin().disconnect("telegram_account")).toEqual({ ok: true });
  await pushed("the adapter stopped", []);
}, 60_000);

test("closing Connect before linking stops the service again", async () => {
  await press();
  await pushed("Telegram's adapter placed", ["telegram"]);
  expect(await signin().cancel("telegram_account")).toEqual({ ok: true });
  await pushed("the adapter stopped", []);
}, 60_000);

test("a start that fails says why, leaves the rest of the host as it was, and can be tried again", async () => {
  failing = "telegram";
  expect(await press()).toEqual({ starting: true });
  await until("the failure told", async () => (await signin().pairStatus("telegram_account") as { state?: string }).state === "start_failed");
  expect(await signin().pairStatus("telegram_account")).toEqual({ state: "start_failed", why: "It didn't start: its image could not be pulled" });
  expect(running(last() as HostConfig)).toEqual([]);
  failing = undefined;
  expect(await press()).toEqual({ starting: true });
  await pushed("Telegram's adapter placed", ["telegram"]);
  await signin().cancel("telegram_account");
  await pushed("the adapter stopped", []);
}, 60_000);

test("a failed start never undoes a settings change waiting in the same push", async () => {
  busy = true;
  const subject = { kind: "setting" as const, key: "timezone" };
  const [cur] = await w.core.settings.read(w.ws, [subject]);
  const saved = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: "Europe/Paris", base: cur?.rev ?? 0 }], "board");
  if ("kind" in saved) throw new Error(saved.why);
  await press();
  failing = "telegram";
  busy = false;
  await w.q("select pg_notify('core_settings', $1)", [w.ws]);
  await until("the change applied without the adapter", async () => (await w.q("select host_state from core.revisions order by seq desc limit 1"))[0]?.host_state === "applied");
  expect((await w.core.settings.read(w.ws, [subject]))[0]?.value).toBe("Europe/Paris");
  expect(await signin().pairStatus("telegram_account")).toEqual({ state: "start_failed", why: "It didn't start: its image could not be pulled" });
  failing = undefined;
  await signin().cancel("telegram_account");
}, 60_000);

test("Server manager's SSH service runs while a server is listed", async () => {
  await saveServers([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key" }]);
  await pushed("the SSH service placed", ["server-manager-ssh"]);
  await saveServers([]);
  await pushed("the SSH service stopped", []);
}, 60_000);

test("an upgrade keeps every link and server: the same containers as before, with no press and no new pairing", async () => {
  // As the release before left them: a linked Telegram, a WhatsApp whose link lapsed, a saved server, and no press ever recorded.
  await w.tx((t) => reportStatus(t.tx, t.ws, "telegram_account", { status: "connected", account: "acct-1" }));
  await w.tx((t) => reportStatus(t.tx, t.ws, "whatsapp_account", { status: "connected", account: "acct-2" }));
  await w.tx((t) => reportStatus(t.tx, t.ws, "whatsapp_account", { status: "needs_connect" }));
  await saveServers([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key" }]);
  await w.q("update core.connections set setup_started_at = null, setup_problem = null");
  await restart();
  await pushed("the first push of the new release", ON_DEMAND);
  // The updater renders the upgrade from the config the old kernel pushed, which names nothing idle: every service runs there too, defined
  // exactly as after the new kernel's push, so compose recreates none of them.
  const b = last() as HostConfig;
  const stored = { ...b, foreign_env: Object.fromEntries(Object.entries(b.foreign_env).map(([m, env]) => [m, Object.fromEntries(Object.entries(env).filter(([k]) => k !== "@idle"))])) };
  for (const n of ON_DEMAND) expect(render(stored)[n]).toEqual(render(b)[n]!);
}, 60_000);

test("Connect also starts a module's own service that waits on an adapter connection", async () => {
  const companion = (m: string) => `${m.replace("      on_demand: true\n", "")}services:\n  helper:\n    image: ghcr.io/aiden-hq/helper@sha256:${"9".repeat(64)}\n    port: 8080\n    on_demand: { connection: telegram_account }\n    limits: { memory: 64m }\n`;
  const official = modules({ telegram: companion });
  const x = await world({ modules: { ...host(), dirs: { official } }, updater, hostStartup: true });
  try {
    await x.core.modules!.signin.start("telegram_account", { host: "board" });
    expect(await x.q("select 1 from core.connections where name = 'telegram_account' and setup_started_at is not null")).toHaveLength(1);
  } finally {
    await x.close();
    rmSync(official, { recursive: true, force: true });
  }
}, 60_000);
