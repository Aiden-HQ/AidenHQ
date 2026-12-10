import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { placement, serviceName, type ModuleServiceSpec } from "../../src/kinds/index.ts";
import { moduleServices } from "../../src/modhost/index.ts";
import type { HostConfig, HostResult, UpdaterClient } from "../../src/settings/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

// Phase 3b Task 10: a module's own foreign-runtime containers. The kernel derives what the updater places (official
// modules through foreign_enabled, others through module_services) and forwards a module's calls to its own service.

const services = join(fixtures, "services");
const voice = join(import.meta.dir, "../../modules/voice");
const root = (mods: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-svc-"));
  for (const [name, from] of Object.entries(mods)) cpSync(from, join(dir, name), { recursive: true });
  return dir;
};

// One fake container per (module, service): each answers with who it is and what it was sent.
type Seen = { who: string; method: string; path: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
const servers = new Map<string, ReturnType<typeof Bun.serve>>();
beforeAll(() => {
  for (const who of ["svc/echo", "peer/echo", "voice/whisper"]) {
    servers.set(
      who,
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const url = new URL(req.url);
          const body = Buffer.from(await req.arrayBuffer());
          seen.push({ who, method: req.method, path: url.pathname + url.search, headers: Object.fromEntries(req.headers), body: body.toString("latin1") });
          if (who === "voice/whisper") return Response.json({ text: body.includes(Buffer.from("OggS-fake-audio")) ? "  hello from the note " : "" });
          if (url.pathname === "/hop") return new Response(null, { status: 302, headers: { location: servers.get("peer/echo")?.url.href ?? "/" } });
          return Response.json({ who });
        },
      }),
    );
  }
});
afterAll(() => {
  for (const s of servers.values()) void s.stop(true);
});
const serviceUrl = (module: string, service: string) => servers.get(`${module}/${service}`)?.url.href ?? "http://127.0.0.1:9/";

let h: HostWorld | undefined;
let sw: SettingsWorld | undefined;
afterEach(async () => {
  await h?.close();
  await sw?.close();
  h = sw = undefined;
  seen.length = 0;
});

const pinned = "registry.example/echo@sha256:" + "a".repeat(64);
const manifest = (service: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ protocol: 2, version: "1.0.0", core: "^2.0.0", name: "m", title: "M", description: "A module.", services: { s: service }, ...extra });
const errors = (raw: unknown) => {
  const r = parseManifest(raw, "local");
  return r.ok ? [] : r.errors;
};

test("services need a pinned image and limits", () => {
  const limits = { memory: "256m", cpus: 1 };
  expect(errors(manifest({ image: pinned, port: 80, limits }))).toEqual([]);
  expect(errors(manifest({ image: "registry.example/echo:latest", port: 80, limits }))).toEqual(["services.s.image: pin the image by digest: <repository>@sha256:<64 hex digits>"]);
  expect(errors(manifest({ image: pinned, port: 80 }))).toEqual([expect.stringContaining("give the service its limits")]);
  expect(errors(manifest({ image: pinned, port: 80, limits: { memory: "lots", cpus: 1 } }))).toEqual([expect.stringContaining("memory is a whole number of megabytes or gigabytes")]);
  expect(errors(manifest({ image: pinned, port: 80, limits: { memory: "99999999999g", cpus: 1 } }))).toEqual([expect.stringContaining("at most 6 digits")]);
  // A service never holds a credential: no secret-looking name, no reference but the module's own settings.
  expect(errors(manifest({ image: pinned, port: 80, limits, env: { API_TOKEN: "x" } }))).toEqual([expect.stringContaining("API_TOKEN looks like a secret")]);
  expect(errors(manifest({ image: pinned, port: 80, limits, env: { KEY_FILE: "${secrets.vendor}" } }))).toEqual([expect.stringContaining("${secrets.vendor} is not allowed")]);
  expect(errors(manifest({ image: pinned, port: 80, limits, env: { GREETING: "${settings.nope}" } }))).toEqual([expect.stringContaining("${settings.nope} names no setting of this module")]);
  expect(errors(manifest({ image: pinned, port: 80, limits, env: { GREETING: "${settings.greeting}" } }, { settings: { greeting: { title: "Greeting", default: "hi" } } }))).toEqual([]);
  // A service may run only while a connection is connected, for an official module; any other `when` key must be the module's own setting.
  expect(errors(manifest({ image: pinned, port: 80, limits, when: { connected_telegram_bot: "true" } }))).toEqual([expect.stringContaining("open to official modules only")]);
  expect(parseManifest(manifest({ image: pinned, port: 80, limits, when: { connected_telegram_bot: "true" } }), "official").ok).toBe(true);
  // A setting the module declares under such a name stays its own.
  expect(errors(manifest({ image: pinned, port: 80, limits, when: { connected_to_vendor: "yes" } }, { settings: { connected_to_vendor: { title: "Connected", default: "no" } } }))).toEqual([]);
  expect(errors(manifest({ image: pinned, port: 80, limits, when: { nope: "true" } }))).toEqual([expect.stringContaining("nope names no setting of this module")]);
  // A secret may be sent to the module's own service as a body (SSH keys), and to no service that isn't the module's.
  const keys = (service: string) => ({ secrets: { keys: { header: "x-k", hosts: ["k.invalid"], service } } });
  expect(errors(manifest({ image: pinned, port: 80, limits }, keys("s")))).toEqual([]);
  expect(errors(manifest({ image: pinned, port: 80, limits }, keys("other")))).toEqual([expect.stringContaining("other is not one of this module's services")]);
  expect(errors(manifest({ image: pinned, port: 80, limits, mounts: ["/var/run/docker.sock"] }))).toEqual(["services.s.mounts: unknown key: remove it"]);
});

test("each module's service has its own address, within one DNS label", () => {
  const names = [serviceName("alpha-beta", "echo"), serviceName("alpha", "beta-echo"), serviceName("a".repeat(60), "s".repeat(60))];
  expect(new Set(names).size).toBe(3);
  for (const n of names) expect(n).toMatch(/^[a-z0-9][a-z0-9_-]{0,62}$/);
  expect(serviceName("svc", "echo")).toBe(serviceName("svc", "echo"));
});

const call = (x: HostWorld, module: "svc" | "peer", input: unknown) => x.host.workers.invoke(module, `tool:${module}.${module}_call`, input, 10_000, { bound: { connection: module, account: "default" } });

test("a local module's service is placed and reached only by its module", async () => {
  h = await hostWorld({ dirs: { local: root({ svc: join(services, "svc"), peer: join(services, "peer") }) }, serviceUrl });
  const x = h;
  // The placement the updater gets: closed, settings resolved, nothing but the module's own volume.
  const specs = await x.tx((w) => moduleServices(w.tx, x.ws, ["svc", "peer"], async (m, k) => (m === "svc" && k === "svc_greeting" ? "hi" : undefined)));
  expect(specs).toEqual([
    { module: "peer", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"2".repeat(64)}`, port: 8080, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.25, pids: 64 } },
    { module: "svc", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "hi", MODE: "plain" }, volume: true, limits: { memoryMb: 256, cpus: 0.5, pids: 512 } },
  ]);
  // Each module reaches its own service, by name, at the address the kernel derives from the calling module.
  expect(await call(x, "svc", { service: "echo", path: "/ping?x=1" })).toMatchObject({ ok: true, value: { status: 200, body: JSON.stringify({ who: "svc/echo" }) } });
  expect(await call(x, "peer", { service: "echo", path: "/ping" })).toMatchObject({ ok: true, value: { status: 200, body: JSON.stringify({ who: "peer/echo" }) } });
  expect(seen.map((s) => [s.who, s.path])).toEqual([["svc/echo", "/ping?x=1"], ["peer/echo", "/ping"]]);
  // Nothing of the kernel's rides along.
  for (const s of seen) for (const k of ["authorization", "cookie", "proxy-authorization"]) expect(s.headers[k]).toBeUndefined();
  // Another module's service, a path that leaves the address, a credential header and a redirect all stay out.
  expect(await call(x, "svc", { service: "whisper", path: "/asr" })).toMatchObject({ why: expect.stringContaining("service whisper is not declared by module svc") });
  expect(await call(x, "svc", { service: "echo", path: "//evil.example/x" })).not.toMatchObject({ ok: true });
  expect(await call(x, "svc", { service: "echo", path: "http://evil.example/x" })).not.toMatchObject({ ok: true });
  expect(await call(x, "svc", { service: "echo", path: "/x", headers: { Authorization: "Bearer k" } })).toMatchObject({ why: expect.stringContaining("header Authorization is not sent to a service") });
  // A body is built from a secret only when the module declared that secret for this very service.
  expect(await call(x, "svc", { service: "echo", path: "/k", method: "PUT", body_secret: { secret: "keys", field: "private_key" } })).toMatchObject({ why: expect.stringContaining("is not declared for service echo") });
  const hop = await call(x, "svc", { service: "echo", path: "/hop" });
  expect(hop).toMatchObject({ ok: true, value: { status: 302 } });
  expect(seen.filter((s) => s.who === "peer/echo")).toHaveLength(1);
}, 60_000);

test("voice.transcribe reaches whisper through voice's own service, and no other module reaches it", async () => {
  h = await hostWorld({ dirs: { official: root({ voice }), local: root({ peer: join(services, "peer") }) }, serviceUrl });
  const x = h;
  expect(x.host.registry.refused.get("voice")).toBeUndefined();
  const audio = Buffer.from("OggS-fake-audio").toString("base64");
  expect(await x.host.workers.invoke("voice", "tool:voice.transcribe", { audio_base64: audio }, 10_000, { bound: { connection: "voice", account: "default" } })).toEqual({ ok: true, value: { text: "hello from the note" } });
  expect(seen.map((s) => [s.who, s.method, s.path])).toEqual([["voice/whisper", "POST", "/asr?encode=true&task=transcribe&output=json"]]);
  expect(seen[0]?.headers["content-type"]).toStartWith("multipart/form-data; boundary=");
  expect(seen[0]?.body).toContain('name="audio_file"; filename="voice.ogg"');
  // Whisper is voice's own: another module naming it is refused, and voice (official) is placed as a foreign runtime.
  expect(await call(x, "peer", { service: "whisper", path: "/asr" })).toMatchObject({ why: expect.stringContaining("service whisper is not declared by module peer") });
  expect(await x.tx((w) => moduleServices(w.tx, x.ws, ["voice"], async () => undefined))).toEqual([]);
}, 60_000);

// A stand-in for phase 7's updater that renders each body as the host would: the runtime from `placement`.
function fakeUpdater(host: { runsc: boolean }) {
  const pushes: HostConfig[] = [];
  const placed: Record<string, string>[] = [];
  let last: HostResult | undefined;
  const client: UpdaterClient = {
    async config(b) {
      pushes.push(b);
      placed.push(Object.fromEntries(b.module_services.map((s: ModuleServiceSpec) => {
        const p = placement(s, host);
        return [`${s.module}.${s.service}`, "runtime" in p ? `${p.runtime} ${s.image}` : `disabled: ${p.disabled}`];
      })));
      last = { revision: b.revision, state: "applied" };
      return last;
    },
    async status() {
      return last ? { config: last } : {};
    },
  };
  return { client, pushes, placed };
}

async function servicesWorld(host: { runsc: boolean }) {
  const u = fakeUpdater(host);
  const x = (sw = await settingsWorld({ updater: u.client }));
  const declared = {
    voice: { whisper: { image: `ghcr.io/aiden-hq/voice-whisper@sha256:${"f".repeat(64)}`, port: 9000, limits: { memory: "2g", cpus: 2 } } },
    svc: { echo: { image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "${settings.svc_greeting}", TZ: "${settings.timezone}" }, volume: true, limits: { memory: "256m", cpus: 0.5 } } },
    // An official module whose server is the module door while it self-hosts (Primer's shape).
    pr: { server: { image: `ghcr.io/aiden-hq/pr-server@sha256:${"e".repeat(64)}`, port: 3000, share: true, when: { pr_mode: "self-host" }, limits: { memory: "1g", cpus: 1 } } },
    svc3: { worker: { image: `registry.example/tool@sha256:${"3".repeat(64)}`, port: 9000, limits: { memory: "512m", cpus: 1 } } },
  };
  await x.addModule(moduleFacts("voice", { foreign: true }));
  await x.addModule(moduleFacts("mon", { foreign: true, settings: { mon_url: { title: "URL", type: "string", max: 100, default: "" }, mon_mode: { title: "Mode", type: "string", max: 20, default: "off" } }, serviceSettings: ["mon_mode", "mon_url", "owner_email", "timezone"] }));
  await x.addModule(moduleFacts("svc", { tier: "local", foreign: true, settings: { svc_greeting: { title: "Greeting", type: "string", max: 100, default: "hello" } }, serviceSettings: ["svc_greeting", "timezone"] }));
  await x.addModule(moduleFacts("pr", { foreign: true, settings: { pr_mode: { title: "Mode", type: "string", max: 20, default: "connect" } }, serviceSettings: ["pr_mode"] }));
  await x.addModule(moduleFacts("svc3", { tier: "third-party", foreign: true }));
  for (const [name, s] of Object.entries(declared)) await x.q("update core.modules set services = $3 where workspace_id = $1 and name = $2", [x.ws, name, JSON.stringify(s)]);
  const turn = async (module: string, on: boolean) => {
    const rev = await x.rev(`module:${module}`);
    // A third-party module runs only at a pinned marketplace source.
    const value = module === "svc3" && on ? { on, source: { marketplace: "m", url: "https://github.com/acme/m.git", path: "", sha: "a".repeat(40) } } : { on };
    const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module }, value, base: rev }], "board");
    if ("kind" in r) throw new Error(r.why);
    const n = u.pushes.length;
    await until(`the updater got ${module} ${on ? "on" : "off"}`, async () => u.pushes.length > n);
  };
  const set = async (key: string, value: unknown) => {
    const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key }, value, base: await x.rev(`setting:${key}`) }], "board");
    if ("kind" in r) throw new Error(r.why);
    const n = u.pushes.length;
    await until(`the updater got ${key}`, async () => u.pushes.length > n);
  };
  return { x, u, turn, set };
}

test("official services stay on foreign_enabled; enable names the image digest and disable stops the service", async () => {
  const { u, turn, set } = await servicesWorld({ runsc: true });
  await turn("voice", true);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], module_services: [] });
  await turn("svc", true);
  expect(u.pushes.at(-1)?.foreign_enabled).toEqual(["voice"]);
  expect(u.pushes.at(-1)?.module_services).toEqual([
    // A setting the catalog gives another owner (here the core's timezone) never reaches the module's container.
    { module: "svc", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "hello", TZ: "" }, volume: true, limits: { memoryMb: 256, cpus: 0.5, pids: 512 } },
  ]);
  expect(u.placed.at(-1)).toEqual({ "svc.echo": `runsc registry.example/echo@sha256:${"1".repeat(64)}` });
  // Saving a setting the service reads is pushed, with the value as of that revision.
  // A value is text: no replacement pattern in it is read.
  await set("svc_greeting", "hey $& $$ $1");
  expect(u.pushes.at(-1)?.module_services[0]?.env).toEqual({ GREETING: "hey $& $$ $1", TZ: "" });
  await turn("svc", false);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], module_services: [] });
}, 60_000);

test("an enabled module the kernel has not loaded is held for the updater, never left out; a module turned off is not held", async () => {
  const { x, u, turn } = await servicesWorld({ runsc: true });
  // Enabled, but refused (or not loaded yet): the push must not read as "off".
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, why, enabled) values ($1, 'ghost', 'official', 'd', 'refused', 'did not load', true)", [x.ws]);
  await turn("voice", true);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], foreign_hold: ["ghost"] });
  await x.q("update core.modules set enabled = false where workspace_id = $1 and name = 'ghost'", [x.ws]);
  await turn("voice", false);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: [], foreign_hold: [] });
}, 60_000);

test("the updater is told a module door exists only while an enabled official module's share service runs", async () => {
  const { u, turn, set } = await servicesWorld({ runsc: true });
  await turn("voice", true);
  expect(u.pushes.at(-1)).toMatchObject({ module_door: false });
  // Enabled but not self-hosting: its `when` does not hold, so there is no door (and 8447 stays closed).
  await turn("pr", true);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["pr", "voice"], module_door: false });
  await set("pr_mode", "self-host");
  expect(u.pushes.at(-1)).toMatchObject({ module_door: true });
  await turn("pr", false);
  expect(u.pushes.at(-1)).toMatchObject({ module_door: false });
}, 60_000);

test("a third-party service without runsc stays disabled with the fix, and a local service without runsc runs on runc", async () => {
  const { u, turn } = await servicesWorld({ runsc: false });
  await turn("svc", true);
  await turn("svc3", true);
  expect(u.placed.at(-1)).toEqual({
    "svc.echo": `runc registry.example/echo@sha256:${"1".repeat(64)}`,
    "svc3.worker": "disabled: install gVisor (runsc) to run this module's service; see the install guide",
  });
  expect(u.pushes.at(-1)?.module_services.map((s) => [s.module, s.tier])).toEqual([["svc", "local"], ["svc3", "third-party"]]);
}, 60_000);

test("an official module's services get the values of the settings they read: their own, and the owner's name and email", async () => {
  const { u, turn, set } = await servicesWorld({ runsc: true });
  await set("owner_email", "ada@example.com");
  await turn("mon", true);
  // The core's timezone is not the module's, so it is never sent; the owner's email is.
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["mon"], foreign_env: { mon: { mon_mode: "off", mon_url: "", owner_email: "ada@example.com" } } });
  expect(Object.keys(u.pushes.at(-1)?.foreign_env.mon ?? {})).not.toContain("timezone");
  // A change to one is pushed, as of its revision.
  await set("mon_mode", "on");
  expect(u.pushes.at(-1)?.foreign_env).toEqual({ mon: { mon_mode: "on", mon_url: "", owner_email: "ada@example.com" } });
  await turn("mon", false);
  expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: [], foreign_env: {} });
}, 60_000);
