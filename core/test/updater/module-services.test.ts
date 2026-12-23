import { expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { whenHolds, type ServiceWhen } from "@aidenhq/core-sdk";
import { serviceName } from "../../src/kinds/index.ts";
import { runProvision } from "../../src/lifecycle/index.ts";
import { vaultWorld } from "../file-vault.ts";
import { Paths, provisionPlan, renderCompose, volumeOwners, type CoreManifest, type Exposure } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

type Pins = { images: Record<string, string>; foreign: Record<string, { services?: Record<string, { image: string; env?: Record<string, string>; when?: Record<string, string> }> }> };
type Svc = { image: string; environment?: Record<string, string>; volumes?: string[]; ports?: string[]; networks?: Record<string, { aliases: string[] }>; entrypoint?: string[]; user?: string; group_add?: string[]; read_only?: boolean; cap_drop?: string[]; depends_on?: Record<string, { condition: string }> };
type Doc = { services: Record<string, Svc>; volumes?: Record<string, unknown>; networks: Record<string, unknown> };

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as Pins;
// The images the release workflow builds itself (aidenhq-distro's release-core.yml), which the pins may not name.
const BUILT = new Set(["telegram-adapter", "whatsapp-adapter", "gate", "computer", "monitoring-prometheus", "monitoring-grafana", "server-manager-ssh", "primer-server", "voice-whisper", "primer-db", "browser"]);
const DIGEST = `sha256:${"9".repeat(64)}`;
// The release as the workflow writes it: the pins, plus a digest for each image it builds.
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, ...Object.fromEntries([...BUILT].map((b) => [b, `ghcr.io/aiden-hq/${b}@${DIGEST}`])) }, foreign: pins.foreign });
const local: Exposure = { mode: "local", lan: false };
const doc = (text: string) => {
  expect(text.startsWith("#")).toBe(true);
  return JSON.parse(text.slice(text.indexOf("\n") + 1)) as Doc;
};

// Every official module whose manifest declares `services:`, with what it declares.
const modulesDir = new URL("../../modules/", import.meta.url).pathname;
const declaring = readdirSync(modulesDir)
  .filter((m) => statSync(join(modulesDir, m)).isDirectory())
  .flatMap((m) => {
    const file = join(modulesDir, m, "manifest.yaml");
    const y = (() => {
      try {
        return Bun.YAML.parse(readFileSync(file, "utf8")) as { services?: Record<string, { image: string; port: number; env?: Record<string, string>; when?: ServiceWhen }> };
      } catch {
        return undefined;
      }
    })();
    return y?.services ? [{ module: m, services: y.services }] : [];
  });
const SELF_HOST = { primer: { primer_mode: "self-host", owner_email: "ada@example.com", owner_name: "Ada" }, monitoring: { grafana_root_url: "https://host.tailnet.ts.net:8444" }, voice: { connected_telegram_bot: "true" } };

test("the release pins every service of every official module that declares one, with the manifest's image and settings", () => {
  expect(declaring.map((d) => d.module).sort()).toEqual(["browser", "calls", "monitoring", "primer", "server-manager", "voice"]);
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
      expect<unknown>([at, pinned?.when]).toEqual([at, s.when]);
    }
  }
});

test("Whisper is placed for a connected bot or for speech on this server, and keeps its memory free otherwise", () => {
  const when = pins.foreign["voice"]?.services?.["whisper"]?.when;
  const placed = (settings: Record<string, string>) => whenHolds(when, (k) => settings[k]);
  expect(placed({ connected_telegram_bot: "false", speech: "server" })).toBe(true);
  expect(placed({ connected_telegram_bot: "true", speech: "openrouter" })).toBe(true);
  expect(placed({ connected_telegram_bot: "false", speech: "openrouter" })).toBe(false);
  expect(placed({})).toBe(false);
});

// A cutover runs the held kernel beside legacy in the one compose project `aidenhq`, and compose (5.x) matches a project's networks by
// their key label: a key legacy also uses makes the held kernel's `up -d kernel` remove legacy's network as a rename (exit 1 on one in
// use, a silent delete of an idle one). Legacy's network keys are its root networks and `mod-<module>[-…]` (scripts/compiler).
test("provision makes each module's keys, its empty token files and the gate's public keys; the volumes get their owners", async () => {
  const plan = provisionPlan(release, ["monitoring", "primer"]);
  expect(plan).toMatchObject({ gate: true, identity: true, generated: ["grafana_admin_password", "primer_connector_token", "primer_db_password"], empty: ["grafana_service_account_token"] });
  expect(plan.shared).toEqual(["grafana_admin_password", "grafana_service_account_token", "primer_connector_token", "primer_db_password"]);
  expect(volumeOwners(release, ["primer", "voice"]).map((v) => `${v.volume}=${v.owner}`)).toEqual(["primer-blobs=1000:1000", "primer-db=999:999"]);

  const w = await vaultWorld();
  try {
    const dir = w.dir;
    await runProvision(w.env, { gate: true, adapters: [], generate: plan.generated, empty: plan.empty, shared: plan.shared, identityKeys: true });
    let v = await w.vault();
    const password = v.get("grafana_admin_password");
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    expect(v.get("primer_connector_token")).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, "grafana_admin_password"), "utf8")).toBe(String(password));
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
    await v.put("primer_db_password", "carried");
    await v.close();
    await runProvision(w.env, { gate: true, adapters: [], generate: plan.generated, empty: plan.empty, shared: plan.shared, identityKeys: true });
    v = await w.vault();
    expect([v.get("grafana_admin_password"), v.get("primer_db_password")]).toEqual([password, "carried"]);
    await v.close();
  } finally {
    await w.db.drop();
  }
});

// `provision --prune` removes every file of the folder it did not write for a container: the files it writes must be every file the
// compose file mounts, for every module a release can enable, or a pruned mount source would come back as a directory.
test("provision writes every vault file the compose file mounts, for every module of the release", async () => {
  const w = await vaultWorld();
  try {
    const all = Object.keys(pins.foreign);
    const paths = { ...Paths, secrets: w.dir };
    const plan = provisionPlan(release, all);
    await runProvision(w.env, { gate: plan.gate, adapters: plan.adapters, generate: plan.generated, empty: plan.empty, shared: plan.shared, identityKeys: plan.identity, prune: true });
    const services = doc(renderCompose(release, local, { launcher: true, foreignEnabled: all, workspace: w.ws }, paths)).services;
    const mounted = Object.values(services).flatMap((x) => x.volumes ?? []).filter((v) => v.startsWith(`${w.dir}/`)).map((v) => v.slice(w.dir.length + 1).split(":")[0] ?? "");
    expect(mounted.length).toBeGreaterThan(5);
    expect(mounted.filter((f) => !statSync(join(w.dir, f), { throwIfNoEntry: false })?.isFile())).toEqual([]);
  } finally {
    await w.db.drop();
  }
});

test("a service gets no more processors than the host has, which Docker would refuse, and a live call goes before the rest", () => {
  const services = doc(renderCompose(release, local, { launcher: true, foreignEnabled: ["browser", "calls"] }, Paths)).services;
  expect(services["calls-meet"]).toMatchObject({ cpus: Math.min(64, availableParallelism()), cpu_shares: 8192 });
  expect(services["browser-bridge"]).not.toHaveProperty("cpu_shares");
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
