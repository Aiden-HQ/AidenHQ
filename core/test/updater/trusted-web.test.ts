import { expect, test } from "bun:test";
import { HEADER, Paths, renderCaddy, renderCompose, syncFirewall, type Exec, type Exposure, type ExposureOps } from "../../src/updater/index.ts";
import { freeTailscalePort, trustedOf } from "../../src/updater/trusted-web.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h, manifest } from "./world.ts";

const modes: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test" },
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
  // The trusted snippet keeps the forwarding hygiene and never passes the gate's secret on.
  expect(renderCaddy(modes.public!, false, web)).toMatch(/\(trusted\) \{\n\timport strip\n/);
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
  const ops = (enabled: string[]): ExposureOps => ({ paths: { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-tw-")) }, run, compose: [], rerender: async () => {}, door: () => false, enabled: () => enabled, vault: () => undefined });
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
