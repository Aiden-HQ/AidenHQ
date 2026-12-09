import { expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { serviceName } from "../../src/kinds/index.ts";
import { runProvision } from "../../src/lifecycle/index.ts";
import { fileVault } from "../../src/modhost/index.ts";
import { HEADER, Paths, provisionPlan, renderCompose, volumeOwners, type CoreManifest, type Exposure } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

type Pins = { images: Record<string, string>; foreign: Record<string, { services?: Record<string, { image: string; env?: Record<string, string>; when?: Record<string, string> }> }> };
type Svc = { image: string; environment?: Record<string, string>; volumes?: string[]; ports?: string[]; networks?: Record<string, { aliases: string[] }>; entrypoint?: string[]; user?: string; group_add?: string[]; read_only?: boolean; cap_drop?: string[]; depends_on?: Record<string, { condition: string }> };
type Doc = { services: Record<string, Svc>; volumes?: Record<string, unknown>; networks: Record<string, unknown> };

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as Pins;
// The images the release workflow builds itself (aidenhq-distro's release-core.yml), which the pins may not name.
const BUILT = new Set(["telegram-adapter", "whatsapp-adapter", "gate", "computer", "monitoring-prometheus", "monitoring-alertmanager", "monitoring-grafana", "server-manager-ssh", "primer-server", "voice-whisper", "primer-db"]);
const DIGEST = `sha256:${"9".repeat(64)}`;
// The release as the workflow writes it: the pins, plus a digest for each image it builds.
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, ...Object.fromEntries([...BUILT].map((b) => [b, `ghcr.io/aiden-hq/${b}@${DIGEST}`])) }, foreign: pins.foreign });
const local: Exposure = { mode: "local", lan: false };
const doc = (text: string) => {
  expect(text.startsWith(HEADER)).toBe(true);
  return JSON.parse(text.slice(HEADER.length)) as Doc;
};

// Every official module whose manifest declares `services:`, with what it declares.
const modulesDir = new URL("../../modules/", import.meta.url).pathname;
const declaring = readdirSync(modulesDir)
  .filter((m) => statSync(join(modulesDir, m)).isDirectory())
  .flatMap((m) => {
    const file = join(modulesDir, m, "manifest.yaml");
    const y = (() => {
      try {
        return parseYaml(readFileSync(file, "utf8")) as { services?: Record<string, { image: string; port: number; env?: Record<string, string>; when?: Record<string, string> }> };
      } catch {
        return undefined;
      }
    })();
    return y?.services ? [{ module: m, services: y.services }] : [];
  });
const SELF_HOST = { primer: { primer_mode: "self-host", owner_email: "ada@example.com", owner_name: "Ada" }, monitoring: { grafana_root_url: "https://host.tailnet.ts.net:8444" }, voice: { connected_telegram_bot: "true" } };

test("the release pins every service of every official module that declares one, with the manifest's image and settings", () => {
  expect(declaring.map((d) => d.module).sort()).toEqual(["monitoring", "primer", "server-manager", "voice"]);
  for (const { module, services } of declaring) {
    const entry = pins.foreign[module]?.services;
    expect([module, Object.keys(entry ?? {}).sort()]).toEqual([module, Object.keys(services).sort()]);
    for (const [name, s] of Object.entries(services)) {
      const pinned = entry?.[name];
      const at = `${module}/${name}`;
      // The image is the manifest's digest, or one the release builds from this repository.
      if (BUILT.has(pinned?.image ?? "")) expect([at, pins.images[pinned?.image ?? ""]]).toEqual([at, undefined]);
      else expect([at, pins.images[pinned?.image ?? ""]]).toEqual([at, s.image]);
      // Every variable the manifest sets, the release sets to the same value; the release adds only what a manifest can't say.
      for (const [k, v] of Object.entries(s.env ?? {})) expect([at, k, pinned?.env?.[k]]).toEqual([at, k, v]);
      expect([at, pinned?.when]).toEqual([at, s.when]);
    }
  }
});

test("with every such module on, each service is placed on its module's network under its short name and the kernel's address", () => {
  const enabled = declaring.map((d) => d.module);
  const text = renderCompose(release, local, { launcher: false, foreignEnabled: enabled, foreignEnv: SELF_HOST }, Paths);
  const { services, volumes, networks } = doc(text);
  for (const { module, services: declared } of declaring) {
    for (const name of Object.keys(declared)) {
      const s = services[`${module}-${name}`];
      expect([module, name, s?.networks]).toEqual([module, name, { [`module-${module}`]: { aliases: [name, serviceName(module, name)] } }]);
      expect(s?.cap_drop).toEqual(["ALL"]);
    }
    expect(networks[`module-${module}`]).toEqual({});
  }
  // The kernel is on every module network the release defines, whichever modules are on: switching one never recreates it.
  const kernelNets = (t: string) => (doc(t).services.kernel as unknown as { networks: string[] }).networks;
  expect(kernelNets(text)).toEqual(["internal", "module-monitoring", "module-primer", "module-server-manager", "module-voice"]);
  expect(kernelNets(renderCompose(release, local, { launcher: false }, Paths))).toEqual(kernelNets(text));
  // A LAN board has no door; Primer still gets a valid base URL (the board's own), so it starts and the agents' connector works.
  const lan = doc(renderCompose(release, { mode: "local", lan: true, ip: "192.168.1.20" }, { launcher: false, foreignEnabled: enabled, foreignEnv: SELF_HOST }, Paths)).services["primer-primer-server"] as unknown as { environment: Record<string, string> };
  expect(lan.environment.AIDENHQ_APP_URL).toBe("http://192.168.1.20:3121");
  // The gate is on them too, to reach the module door's service (Primer's server).
  if (release.images.gate) expect((doc(text).services.gate as unknown as { networks: string[] }).networks).toEqual(kernelNets(text));
  expect(Object.keys(volumes ?? {})).toContain("primer-db");
  // Grafana publishes on loopback only, reads its admin password from the vault, and its root URL is the owner's setting.
  const grafana = services["monitoring-grafana"];
  expect(grafana?.ports).toEqual(["127.0.0.1:3131:3000"]);
  expect(grafana?.volumes).toContain(`${Paths.secrets}/grafana_admin_password:/run/secrets/grafana_admin_password:ro`);
  expect(grafana?.environment?.GF_SERVER_ROOT_URL).toBe("https://host.tailnet.ts.net:8444");
  expect(grafana?.group_add).toEqual(["10001"]);
  // mcp-grafana answers the kernel's address for it, which the monitoring module's connection setting names.
  const mcp = services["monitoring-mcp-grafana"];
  const host = `${serviceName("monitoring", "mcp-grafana")}:8000`;
  expect(mcp?.entrypoint).toContain(host);
  const monitoring = parseYaml(readFileSync(join(modulesDir, "monitoring/manifest.yaml"), "utf8")) as { settings: Record<string, { default: string }> };
  expect(monitoring.settings.mcp_grafana_url?.default).toBe(`http://${host}/mcp`);
  // node-exporter and cAdvisor read the host read-only.
  expect(services["monitoring-node-exporter"]?.volumes).toContain("/:/host:ro,rslave");
  expect(services["monitoring-cadvisor"]?.volumes).toEqual(["/sys:/sys:ro", "/proc:/rootfs/proc:ro"]);
  // Primer's server seeds its owner by email and waits for its database; its MCP address is the one the Primer setting may name.
  const primer = services["primer-primer-server"];
  expect(primer?.environment).toMatchObject({ OWNER_EMAIL: "ada@example.com", OWNER_NAME: "Ada", AIDENHQ_APP_URL: "http://localhost:3130" });
  expect(primer?.volumes).toContain(`${Paths.secrets}/identity/keys.json:/run/secrets/AIDENHQ_IDENTITY_KEYS:ro`);
  expect(primer?.depends_on).toEqual({ "primer-primer-db": { condition: "service_healthy" } });
  expect(primer?.ports).toEqual(["127.0.0.1:3141:3000"]);
  const pattern = (parseYaml(readFileSync(join(modulesDir, "primer/manifest.yaml"), "utf8")) as { settings: Record<string, { pattern: string }> }).settings.primer_mcp_url?.pattern ?? "";
  expect(new RegExp(pattern).test(`http://${serviceName("primer", "primer-server")}:3000/mcp`)).toBe(true);
  expect(new RegExp(pattern).test("http://evil.example.com:3000/mcp")).toBe(false);
  // Nothing published beyond loopback; nothing mounts the Docker socket or the vault whole.
  for (const [k, s] of Object.entries(services)) for (const p of s.ports ?? []) expect([k, p.startsWith("127.0.0.1:")]).toEqual([k, true]);
  const modules = Object.entries(services).filter(([k]) => declaring.some((d) => k.startsWith(`${d.module}-`)));
  expect(JSON.stringify(modules)).not.toContain("docker.sock");
  expect(JSON.stringify(modules)).not.toContain(`"${Paths.secrets}:`);
});

// A cutover runs the held kernel beside legacy in the one compose project `aidenhq`, and compose (5.x) matches a project's networks by
// their key label: a key legacy also uses makes the held kernel's `up -d kernel` remove legacy's network as a rename (exit 1 on one in
// use, a silent delete of an idle one). Legacy's network keys are its root networks and `mod-<module>[-…]` (scripts/compiler).
test("no network key of the release's compose is one legacy's compose uses", () => {
  const legacy = (key: string) => ["backplane", "egress", "sources", "apps-edge"].includes(key) || key.startsWith("mod-");
  const enabled = declaring.map((d) => d.module);
  for (const text of [renderCompose(release, local, { launcher: true, foreignEnabled: enabled, foreignEnv: SELF_HOST }, Paths), renderCompose(release, local, { launcher: false }, Paths)]) {
    const { services, networks } = doc(text);
    const used = Object.values(services).flatMap((s) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {})));
    expect(Object.keys(networks).length).toBeGreaterThan(1);
    expect([...Object.keys(networks), ...used].filter(legacy)).toEqual([]);
  }
});

test("Primer's services run only in self-host mode", () => {
  const off = doc(renderCompose(release, local, { launcher: false, foreignEnabled: ["primer"], foreignEnv: { primer: { primer_mode: "connect" } } }, Paths));
  expect(Object.keys(off.services).filter((k) => k.startsWith("primer-"))).toEqual([]);
  const on = doc(renderCompose(release, local, { launcher: false, foreignEnabled: ["primer"], foreignEnv: SELF_HOST }, Paths));
  expect(Object.keys(on.services).filter((k) => k.startsWith("primer-")).sort()).toEqual(["primer-primer-db", "primer-primer-server"]);
});

test("Whisper runs only while the Telegram bot is connected: an install with no voice channel holds no transcriber", () => {
  const voice = (env: Record<string, string>) => Object.keys(doc(renderCompose(release, local, { launcher: false, foreignEnabled: ["voice"], foreignEnv: { voice: env } }, Paths)).services).filter((k) => k.startsWith("voice-"));
  expect(voice({ connected_telegram_bot: "false" })).toEqual([]);
  expect(voice({})).toEqual([]);
  expect(voice({ connected_telegram_bot: "true" })).toEqual(["voice-whisper"]);
});

test("docker compose accepts the rendered module services", () => {
  const opt = mkdtempSync(join(tmpdir(), "ahq-mods-"));
  for (const f of ["postgres.env", "kernel.env"]) writeFileSync(join(opt, f), "A=b\n");
  const file = join(opt, "compose.yaml");
  writeFileSync(file, renderCompose(release, local, { launcher: false, foreignEnabled: declaring.map((d) => d.module), foreignEnv: SELF_HOST }, { ...Paths, opt }));
  const r = Bun.spawnSync(["docker", "compose", "-p", "aidenhq", "-f", file, "config", "-q"], { stdout: "pipe", stderr: "pipe" });
  expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
});

test("provision makes each module's keys, its empty token files and the gate's public keys; the volumes get their owners", () => {
  const plan = provisionPlan(release, ["monitoring", "primer"]);
  expect(plan).toMatchObject({ gate: true, identity: true, generated: ["grafana_admin_password", "primer_connector_token", "primer_db_password"], empty: ["grafana_service_account_token"] });
  expect(plan.shared).toEqual(["grafana_admin_password", "grafana_service_account_token", "primer_connector_token", "primer_db_password"]);
  expect(volumeOwners(release, ["primer", "voice"]).map((v) => `${v.volume}=${v.owner}`)).toEqual(["primer-blobs=1000:1000", "primer-db=999:999"]);

  const dir = mkdtempSync(join(tmpdir(), "ahq-provision-mods-"));
  const env = { AIDENHQ_SECRETS: dir };
  runProvision(env, { gate: true, adapters: [], generate: plan.generated, empty: plan.empty, shared: plan.shared, identityKeys: true });
  const v = fileVault(dir);
  const password = v.get("grafana_admin_password");
  expect(password).toMatch(/^[0-9a-f]{64}$/);
  expect(v.get("primer_connector_token")).toMatch(/^[0-9a-f]{64}$/);
  expect(readFileSync(join(dir, "grafana_service_account_token"), "utf8")).toBe("");
  expect(statSync(join(dir, "grafana_admin_password")).mode & 0o777).toBe(0o640);
  // The public key set legacy's services read, made from the gate's own key.
  const keys = JSON.parse(String(v.get("identity/keys.json"))) as { keys: { iss: string; kid: string; x: string }[] };
  expect(keys.keys).toHaveLength(1);
  expect(keys.keys[0]?.iss).toBe("aidenhq-gate");
  // The kid the gate signs with: base64url(sha256(raw public key)), first 16 characters.
  const x = keys.keys[0]?.x ?? "";
  expect(keys.keys[0]?.kid).toBe(createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16));
  expect((createPublicKey(createPrivateKey(String(v.get("identity/gate.pem")))).export({ format: "jwk" }) as { x: string }).x).toBe(x);
  // A carried or earlier value is never replaced.
  v.put("primer_db_password", "carried");
  runProvision(env, { gate: true, adapters: [], generate: plan.generated, empty: plan.empty, shared: plan.shared, identityKeys: true });
  expect([v.get("grafana_admin_password"), v.get("primer_db_password")]).toEqual([password, "carried"]);
});

test("a release may not widen a module's services: no writable host path, no socket, no other module's secret, no public port", () => {
  const base = { image: "primer-db", limits: { memory: "64m", cpus: 1 } };
  const bad = (svc: Record<string, unknown>, extra: Record<string, unknown> = {}) => manifest({ images: release.images, foreign: { primer: { services: { "primer-db": { ...base, ...svc } }, ...extra } } });
  const render = (m: CoreManifest) => renderCompose(m, local, { launcher: false, foreignEnabled: ["primer"] }, Paths);
  expect(() => render(bad({ host_mounts: ["/etc:/etc"] }))).toThrow("read-only");
  expect(() => render(bad({ host_mounts: ["/var/run/docker.sock:/s:ro"] }))).toThrow("Docker socket");
  expect(() => render(bad({ host_mounts: [`${Paths.data}/kernel:/k:ro`] }))).toThrow("Docker socket");
  expect(() => render(bad({ volumes: ["/srv:/srv"] }))).toThrow("only a named volume");
  expect(() => render(bad({ secrets: ["openrouter_key"] }))).toThrow("files named for it");
  expect(() => render(bad({ secrets: ["identity/gate.pem"] }))).toThrow("files named for it");
  expect(() => render(bad({}, { generated: ["slack_bot_token"] }))).toThrow("files named for it");
  // Checked before provision touches the vault.
  expect(() => provisionPlan(bad({ secrets: ["openrouter_key"] }), ["primer"])).toThrow("files named for it");
  expect(() => render(bad({ publish: "0.0.0.0:5432:5432" }))).toThrow();
  expect(() => render(bad({ image: "nope" }))).toThrow("does not pin");
  expect(() => render(bad({ depends_on: ["primer-server"] }))).toThrow("not one of primer's running services");
  // The settings the kernel sends fill only the names the release chose.
  const m = bad({ env: { A: "${settings.x}" } });
  expect(doc(renderCompose(m, local, { launcher: false, foreignEnabled: ["primer"], foreignEnv: { primer: { x: "1", OTHER: "2" } } }, Paths)).services["primer-primer-db"]?.environment).toEqual({ A: "1" });
  // A value is text to compose too: its dollar signs are never compose's interpolation.
  expect(doc(renderCompose(m, local, { launcher: false, foreignEnabled: ["primer"], foreignEnv: { primer: { x: "a$X${B}" } } }, Paths)).services["primer-primer-db"]?.environment).toEqual({ A: "a$$X$${B}" });
});
