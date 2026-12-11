import { expect, test } from "bun:test";
import { HEADER, Paths, dockerHost, freeTailscalePort, renderCaddy, renderCompose, syncFirewall, trustedOf, type Exec, type Exposure, type ExposureOps } from "../../src/updater/index.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h, manifest } from "./world.ts";

const modes: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test", apps: [] },
};
const web = trustedOf(["monitoring"]);
const withMonitoring = manifest({
  images: { ...manifest().images, "monitoring-grafana": `ghcr.io/aiden-hq/monitoring-grafana@sha256:${h("7")}` },
  foreign: { monitoring: { services: { grafana: { image: "monitoring-grafana", env: { GF_SERVER_ROOT_URL: "${settings.grafana_root_url}" }, limits: { memory: "512m", cpus: 1 } } } } },
});
const doc = (text: string) => JSON.parse(text.slice(HEADER.length)) as { services: Record<string, { ports?: string[]; networks?: unknown; environment?: Record<string, string> }> };

test("monitoring's Grafana gets its own https site in public and tailscale, the tunnel's name in cloudflare, never behind the gate", () => {
  const pub = renderCaddy(modes.public!, false, web);
  expect(pub).toContain("https://203.0.113.7:8444 {\n\ttls {");
  expect(pub).toMatch(/https:\/\/203\.0\.113\.7:8444 \{[^]*?reverse_proxy monitoring-grafana:3000 \{\n\t\timport trusted/);
  expect(renderCaddy(modes.tailscale!, false, web)).toContain("https://host.tailnet.ts.net:8444 {\n\treverse_proxy monitoring-grafana:3000 {\n\t\timport trusted\n\t}\n\timport response\n}");
  const cf = renderCaddy(modes.cloudflare!, false, web);
  expect(cf).toContain("@monitoring host grafana.example.test");
  expect(cf.indexOf("@monitoring host")).toBeLessThan(cf.indexOf("import gate_outside"));
  // A name an app is already shared at is the app's: no Grafana handler is emitted over it.
  const held = renderCaddy({ mode: "cloudflare", domain: "example.test", apps: ["grafana.example.test"] }, false, web);
  expect(held).not.toContain("@monitoring host");
  expect(held).toContain("import gate_outside");
  // Before the kernel's host list (the first render after an upgrade) no app name is known, so no site is published.
  expect(renderCaddy({ mode: "cloudflare", domain: "example.test" }, false, web)).not.toContain("@monitoring host");
  // The trusted snippet keeps the forwarding hygiene and never passes the gate's secret on.
  expect(renderCaddy(modes.public!, false, web)).toMatch(/\(trusted\) \{\n\timport strip\n/);
  // The Board's host-scoped sign-in cookie is stripped: Grafana on the same host, another port, never receives it.
  expect(renderCaddy(modes.public!, false, web)).toContain('header_up Cookie "(^|;\\s*)(__Host-)?better-auth\\.[^;=]+=[^;]*" "$1"');
  // Local has the module's own loopback port; no monitoring means no site anywhere.
  expect(renderCaddy(modes.local!, false, web)).not.toContain("8444");
  for (const e of Object.values(modes)) expect(renderCaddy(e)).not.toContain("monitoring-grafana");
});

test("Caddy publishes 8444 where the site is, joins monitoring's network, and Grafana's root url follows the exposure", () => {
  const out = (e: Exposure) => doc(renderCompose(withMonitoring, e, { launcher: false, foreignEnabled: ["monitoring"], foreignEnv: { monitoring: { grafana_root_url: "https://stale.example:8444" } } }));
  expect(out(modes.tailscale!).services.caddy?.ports).toContain("100.64.0.7:8444:8444");
  expect(out(modes.public!).services.caddy?.ports).toContain("8444:8444");
  expect(out(modes.cloudflare!).services.caddy?.ports?.some((p) => p.includes("8444"))).toBe(false);
  expect(out(modes.tailscale!).services.caddy?.networks).toEqual(["internal", "module-monitoring"]);
  expect(out(modes.tailscale!).services["monitoring-grafana"]?.environment?.GF_SERVER_ROOT_URL).toBe("https://host.tailnet.ts.net:8444");
  expect(out(modes.public!).services["monitoring-grafana"]?.environment?.GF_SERVER_ROOT_URL).toBe("https://203.0.113.7:8444");
  expect(out(modes.cloudflare!).services["monitoring-grafana"]?.environment?.GF_SERVER_ROOT_URL).toBe("https://grafana.example.test");
  // Local keeps the owner's setting.
  expect(out(modes.local!).services["monitoring-grafana"]?.environment?.GF_SERVER_ROOT_URL).toBe("https://stale.example:8444");
  // Monitoring off, or a release without it: Caddy is untouched.
  expect(doc(renderCompose(withMonitoring, modes.tailscale!, { launcher: false })).services.caddy?.networks).toEqual(["internal"]);
  expect(doc(renderCompose(manifest(), modes.tailscale!, { launcher: false, foreignEnabled: [] })).services.caddy?.ports).not.toContain("100.64.0.7:8444:8444");
});

test("the public firewall opens 8444 only while monitoring is on", async () => {
  const calls: string[] = [];
  const run: Exec = async (argv) => (calls.push(argv.join(" ")), argv[0] === "ufw" ? { code: 0, out: "Status: active\n", err: "" } : { code: 0, out: "", err: "" });
  const ops = (enabled: string[]): ExposureOps => ({ paths: { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-tw-")) }, run, compose: [], rerender: async () => {}, door: () => false, enabled: () => enabled, vault: async () => undefined });
  await syncFirewall(ops(["monitoring"]), modes.public!);
  expect(calls).toContain("ufw allow 8444/tcp");
  calls.length = 0;
  await syncFirewall(ops([]), modes.public!);
  expect(calls).not.toContain("ufw allow 8444/tcp");
});

test("a tailscale serve rule on 8444 that only proxies legacy's Grafana is removed; any other holder keeps the port and the site is not bound", async () => {
  const status = (web: unknown, tcp: unknown = { "8444": { HTTPS: true } }) => JSON.stringify({ TCP: tcp, Web: web });
  const harness = (out: string) => {
    const calls: string[] = [];
    const run: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: argv[2] === "status" ? out : "", err: "" });
    return { calls, run };
  };
  const legacy = harness(status({ "host.tailnet.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:3131" } } } }));
  expect(await freeTailscalePort(legacy.run, 8444)).toBe(true);
  expect(legacy.calls).toEqual(["tailscale serve status --json", "tailscale serve --https=8444 off"]);
  const other = harness(status({ "host.tailnet.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } }));
  expect(await freeTailscalePort(other.run, 8444)).toBe(false);
  expect(other.calls).toEqual(["tailscale serve status --json"]);
  const none = harness("{}");
  expect(await freeTailscalePort(none.run, 8444)).toBe(true);
  expect(none.calls).toEqual(["tailscale serve status --json"]);
  // No tailscale CLI (a failed run): nothing holds the port.
  expect(await freeTailscalePort(async () => ({ code: 127, out: "", err: "not found" }), 8444)).toBe(true);
});

// The host renders for the running release: what it publishes follows the tailnet's serve rules and the app front door.
function tailnetHost(serve: string, front?: { address: string; port: number }, dir = mkdtempSync(join(tmpdir(), "ahq-tw-host-"))) {
  const paths = { ...Paths, opt: dir, data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(paths.secrets, { recursive: true });
  const calls: string[] = [];
  const told: string[] = [];
  const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: argv[0] === "tailscale" && argv[2] === "status" ? serve : argv[1] === "info" ? "{}" : "", err: "" });
  const state = async () => ({ exposure: modes.tailscale!, launcher: false, foreignEnabled: ["monitoring"], ...(front ? { front } : {}) });
  const h = dockerHost({ packages: async () => undefined, paths, exec, compose: ["docker", "compose"], state, disabled: async (module, service, reason) => void told.push(`${module}/${service}: ${reason}`), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(withMonitoring)}\n`);
  return { h, dir, calls, told, caddyfile: () => readFileSync(join(paths.opt, "Caddyfile"), "utf8"), compose: () => doc(readFileSync(join(paths.opt, "compose.yaml"), "utf8")) };
}
const serving = JSON.stringify({ TCP: { "8444": { HTTPS: true } }, Web: { "host.tailnet.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:3131" } } } } });

function cloudflareHost(apps?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-tw-cf-"));
  const paths = { ...Paths, opt: dir, data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(paths.secrets, { recursive: true });
  const told: string[] = [];
  const exec: Exec = async (argv) => ({ code: 0, out: argv[1] === "info" ? "{}" : "", err: "" });
  const exposure: Exposure = { mode: "cloudflare", domain: "example.test", ...(apps === undefined ? {} : { apps }) };
  const state = async () => ({ exposure, launcher: false, foreignEnabled: ["monitoring"] });
  const h = dockerHost({ packages: async () => undefined, paths, exec, compose: ["docker", "compose"], state, disabled: async (module, service, reason) => void told.push(`${module}/${service}: ${reason}`), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(withMonitoring)}\n`);
  return { h, told, caddyfile: () => readFileSync(join(paths.opt, "Caddyfile"), "utf8") };
}

test("an app already shared at Grafana's tunnel name keeps it: Grafana is not published and the owner is told why", async () => {
  const host = cloudflareHost(["grafana.example.test"]);
  await host.h.rerender({ mode: "cloudflare", domain: "example.test", apps: ["grafana.example.test"] }, ["monitoring"]);
  expect(host.caddyfile()).not.toContain("@monitoring host");
  expect(host.caddyfile()).toContain("import gate_outside");
  expect(host.told[0]).toContain("is an app's");
  expect(host.h.published()).toEqual([]);
  // Free, the same name is Grafana's.
  const free = cloudflareHost([]);
  await free.h.rerender({ mode: "cloudflare", domain: "example.test", apps: [] }, ["monitoring"]);
  expect(free.caddyfile()).toContain("@monitoring host grafana.example.test");
  expect(free.h.published().map((t) => t.port)).toEqual([8444]);
  // An old exposure file (before the kernel has pushed the host list): nothing is published rather than guessed.
  const unknown = cloudflareHost();
  await unknown.h.rerender({ mode: "cloudflare", domain: "example.test" }, ["monitoring"]);
  expect(unknown.caddyfile()).not.toContain("@monitoring host");
  expect(unknown.h.published()).toEqual([]);
});

test("the host removes the old serve rule before Caddy binds 8444, never fails on a foreign holder, and leaves the app front door's port alone", async () => {
  const mine = tailnetHost(serving);
  await mine.h.rerender(modes.tailscale!, ["monitoring"]);
  expect(mine.calls).toContain("tailscale serve --https=8444 off");
  expect(mine.caddyfile()).toContain("https://host.tailnet.ts.net:8444 {");
  expect(mine.compose().services.caddy?.ports).toContain("100.64.0.7:8444:8444");
  expect(mine.h.published().map((t) => t.port)).toEqual([8444]);

  const foreign = tailnetHost(JSON.stringify({ TCP: { "8444": { HTTPS: true } }, Web: { "host.tailnet.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } } }));
  await foreign.h.rerender(modes.tailscale!, ["monitoring"]);
  expect(foreign.calls).not.toContain("tailscale serve --https=8444 off");
  expect(foreign.caddyfile()).not.toContain("8444");
  expect(foreign.compose().services.caddy?.ports?.some((p) => p.includes("8444"))).toBe(false);
  expect(foreign.told[0]).toContain("held by another tailscale serve rule");
  expect(foreign.h.published()).toEqual([]);
  // A restarted updater has rendered nothing: what it publishes is what the compose file on disk publishes.
  expect(tailnetHost("{}", undefined, mine.dir).h.published().map((t) => t.port)).toEqual([8444]);
  expect(tailnetHost("{}", undefined, foreign.dir).h.published()).toEqual([]);

  const front = tailnetHost("{}", { address: "100.64.0.7", port: 8444 });
  await front.h.rerender(modes.tailscale!, ["monitoring"], {}, []);
  expect(front.caddyfile()).not.toContain("8444");
  expect(front.told[0]).toContain("app front door");
});

test("the firewall follows what the render published, not what is enabled", async () => {
  const calls: string[] = [];
  const run: Exec = async (argv) => (calls.push(argv.join(" ")), argv[0] === "ufw" ? { code: 0, out: "Status: active\n", err: "" } : { code: 0, out: "", err: "" });
  const ops: ExposureOps = { paths: { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-tw-")) }, run, compose: [], rerender: async () => {}, door: () => false, enabled: () => ["monitoring"], published: () => [], vault: async () => undefined };
  await syncFirewall(ops, modes.public!);
  expect(calls).not.toContain("ufw allow 8444/tcp");
});
