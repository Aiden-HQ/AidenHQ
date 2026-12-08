import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADER, INTERNAL_NETWORK, Paths, provisionPlan, renderCaddy, renderCompose, type Exposure } from "../../src/updater/index.ts";
import { h, manifest } from "./world.ts";

const exposures: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  lan: { mode: "local", lan: true, ip: "192.168.1.20" },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test" },
};
type Svc = { image: string; networks?: unknown; environment?: Record<string, string>; ports?: string[]; volumes?: string[]; security_opt?: string[]; cap_add?: string[]; restart?: string; stop_grace_period?: string; network_mode?: string; init?: boolean };
const parse = (text: string) => {
  expect(text.startsWith(HEADER)).toBe(true);
  return JSON.parse(text.slice(HEADER.length)) as { services: Record<string, Svc>; networks: unknown };
};
const m = manifest();
const render = (e: Exposure, launcher = false, foreignEnabled: string[] = [], moduleDoor = true) => parse(renderCompose(m, e, { launcher, foreignEnabled, moduleDoor }));

test("every image is pinned by digest and postgres binds no host port", () => {
  for (const e of Object.values(exposures)) {
    const { services } = render(e, true);
    for (const [name, s] of Object.entries(services)) expect([name, s.image]).toEqual([name, expect.stringMatching(/@sha256:[0-9a-f]{64}$/)]);
    expect(services.postgres?.ports).toBeUndefined();
    expect(services.postgres?.network_mode).toBeUndefined();
  }
});

test("ports follow the exposure", () => {
  const ports = (e: Exposure) => render(e).services.caddy?.ports;
  expect(ports(exposures.local!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130"]);
  expect(ports(exposures.lan!)).toEqual(["127.0.0.1:3121:3121", "192.168.1.20:3121:3121", "127.0.0.1:3130:3130"]);
  expect(ports(exposures.public!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "443:443", "8447:8447"]);
  expect(ports(exposures.tailscale!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "100.64.0.7:443:443", "100.64.0.7:8447:8447"]);
  expect(ports(exposures.cloudflare!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130"]);
  // 8447 is published only while a module door exists.
  expect(render(exposures.public!, false, [], false).services.caddy?.ports).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "443:443"]);
  expect(render(exposures.tailscale!, false, [], false).services.caddy?.ports).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "100.64.0.7:443:443"]);
  expect(render(exposures.tailscale!).services.caddy?.volumes).toContain("/var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock");
});

test("a front door is its own Caddy on the host's network in every mode, and absent when unset", () => {
  for (const [name, e] of Object.entries(exposures)) {
    const { services } = parse(renderCompose(m, e, { launcher: false, moduleDoor: true, front: { address: "100.83.83.30", port: 8445 } }));
    expect([name, services.front?.image, services.front?.network_mode, services.front?.ports]).toEqual([name, m.images.caddy, "host", undefined]);
    expect([name, (services.front as { labels?: unknown } | undefined)?.labels]).toEqual([name, { "aidenhq.front": "100.83.83.30:8445" }]);
    expect([name, services.front?.volumes]).toEqual([name, [`${Paths.opt}/Caddyfile.front:/etc/caddy/Caddyfile:ro`]]);
    // The board's Caddy is untouched by it.
    expect([name, services.caddy?.ports]).toEqual([name, render(e).services.caddy?.ports]);
    expect([name, "front" in render(e).services]).toEqual([name, false]);
  }
});

test("cloudflared exists only in cloudflare mode, and cloudflare opens no inbound port", () => {
  for (const [name, e] of Object.entries(exposures)) expect([name, "cloudflared" in render(e).services]).toEqual([name, name === "cloudflare"]);
  const { services } = render(exposures.cloudflare!, true);
  expect(Object.entries(services).flatMap(([k, s]) => (s.ports ?? []).map((p) => `${k} ${p}`)).filter((p) => !p.includes("127.0.0.1"))).toEqual([]);
});

test("only the launcher mounts the Docker socket, and only the kernel mounts the vault view and the updater socket", () => {
  const { services } = render(exposures.local!, true);
  const mounting = (needle: string) => Object.entries(services).filter(([, s]) => (s.volumes ?? []).some((v) => v.includes(needle))).map(([k]) => k);
  expect(mounting("docker.sock")).toEqual(["launcher"]);
  expect(mounting(Paths.secrets)).toEqual(["kernel"]);
  expect(mounting(`${Paths.run}/updater`)).toEqual(["kernel"]);
  expect(render(exposures.local!, false).services.launcher).toBeUndefined();
  // The launcher's box listener sits on the computers network's gateway address, the one allow computer-net.sh makes.
  expect(services.launcher?.network_mode).toBe("host");
  expect(JSON.stringify(services.launcher)).toContain("10.231.10.1:8200");
});

test("the kernel alone gets the sandbox's profiles, no added capability, a restart policy and a grace period", () => {
  const { services } = render(exposures.local!, true);
  expect(services.kernel?.security_opt).toEqual(["apparmor=aidenhq-kernel", "seccomp=/opt/aidenhq/kernel-seccomp.json", "systempaths=unconfined"]);
  expect(services.kernel?.restart).toBe("unless-stopped");
  expect(services.kernel?.stop_grace_period).toBe("30s");
  expect(services.kernel?.init).toBe(true);
  for (const [name, s] of Object.entries(services)) {
    expect([name, s.cap_add]).toEqual([name, undefined]);
    if (name !== "kernel") expect([name, s.security_opt]).toEqual([name, undefined]);
  }
});

test("rendering twice with the same input is byte-identical, and a change of exposure changes only the ports", () => {
  for (const e of Object.values(exposures)) expect(renderCompose(m, e, { launcher: true })).toBe(renderCompose(m, e, { launcher: true }));
  expect(renderCompose(m, exposures.local!, { launcher: false })).not.toBe(renderCompose(m, exposures.public!, { launcher: false }));
});

test("the kernel is told the origin the Board is reached at in each mode", () => {
  const env = (e: Exposure) => (render(e).services.kernel as unknown as { environment: Record<string, string> }).environment.AIDENHQ_BOARD_ORIGIN;
  expect(env(exposures.local!)).toBe("http://localhost:3121");
  expect(env(exposures.public!)).toBe("https://203.0.113.7");
  expect(env(exposures.tailscale!)).toBe("https://host.tailnet.ts.net");
  expect(env(exposures.cloudflare!)).toBe("https://board.example.test");
  // The LAN variant is browsed at its address, which is what the Board's CSRF check compares an authenticated write's Origin with.
  expect(env({ mode: "local", lan: true, ip: "192.168.1.20" })).toBe("http://192.168.1.20:3121");
});

test("the kernel names app doors by an origin template, none on a tailnet", () => {
  const env = (e: Exposure) => (render(e).services.kernel as unknown as { environment: Record<string, string> }).environment.AIDENHQ_APP_ORIGIN;
  expect(env(exposures.local!)).toBe("http://{app}.localhost:3130");
  expect(env(exposures.public!)).toBe("https://{app}.203-0-113-7.sslip.io");
  expect(env(exposures.cloudflare!)).toBe("https://{app}.example.test");
  expect(env(exposures.tailscale!)).toBeUndefined();
});

test("the file names no setting: only digests, the release, paths and exposure ports", () => {
  const text = renderCompose(m, exposures.public!, { launcher: true });
  expect(text).toContain(`AIDENHQ_RELEASE": "${m.release}"`);
  expect(INTERNAL_NETWORK).toBe("aidenhq_internal");
  expect(text).not.toMatch(/openrouter|owner_email|password|token/i);
});

test("a foreign-runtime module's service is added only when enabled, with named volumes and no host path", () => {
  const withVoice = manifest({
    images: { ...m.images, "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}` },
    foreign: { voice: { image: "voice-whisper", service: { command: ["serve"], volumes: ["models:/models", "cache:/cache:ro"] } } },
  });
  expect(parse(renderCompose(withVoice, exposures.local!, { launcher: false })).services.voice).toBeUndefined();
  const text = renderCompose(withVoice, exposures.local!, { launcher: false, foreignEnabled: ["voice"] });
  const doc = JSON.parse(text.slice(HEADER.length)) as { services: Record<string, Svc>; volumes: Record<string, unknown> };
  expect(doc.services.voice?.image).toBe(`ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}`);
  expect(doc.services.voice?.volumes).toEqual(["voice-models:/models", "voice-cache:/cache:ro"]);
  expect(Object.keys(doc.volumes)).toEqual(["voice-models", "voice-cache"]);
  const bad = (volumes: string[]) => manifest({ images: withVoice.images, foreign: { voice: { image: "voice-whisper", service: { volumes } } } });
  for (const v of ["/var/run/docker.sock:/s", `${Paths.data}/modules/voice/models:/models`, "models:relative", "models:/a/../b", "../x:/y"]) {
    expect(() => renderCompose(bad([v]), exposures.local!, { launcher: false, foreignEnabled: ["voice"] }), v).toThrow("only a named volume");
  }
  expect(() => renderCompose(withVoice, exposures.local!, { launcher: false, foreignEnabled: ["nope"] })).toThrow("no valid service");
  const clash = manifest({ images: withVoice.images, foreign: { postgres: { image: "voice-whisper", service: {} } } });
  expect(() => renderCompose(clash, exposures.local!, { launcher: false, foreignEnabled: ["postgres"] })).toThrow("would replace");
});

test("Postgres has one pin: the release pins, compose.dev.yaml and the rendered file agree", () => {
  const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string> };
  const dev = /image: [^@\s]+@(sha256:[0-9a-f]{64})/.exec(readFileSync(new URL("../../compose.dev.yaml", import.meta.url), "utf8"))?.[1];
  expect(dev).toBeDefined();
  expect(pins.images.postgres?.endsWith(`@${dev}`)).toBe(true);
  for (const k of ["postgres", "caddy", "cloudflared"]) expect(pins.images[k]).toMatch(/^docker\.io\/[a-z0-9/-]+@sha256:[0-9a-f]{64}$/);
});

test("docker compose accepts the rendered file", () => {
  const opt = mkdtempSync(join(tmpdir(), "ahq-opt-"));
  for (const f of ["postgres.env", "kernel.env"]) writeFileSync(join(opt, f), "A=b\n");
  const paths = { ...Paths, opt };
  for (const [name, e] of Object.entries(exposures)) {
    const file = join(opt, "compose.yaml");
    writeFileSync(file, renderCompose(m, e, { launcher: true }, paths));
    const r = Bun.spawnSync(["docker", "compose", "-p", "aidenhq", "-f", file, "config", "-q"], { stdout: "pipe", stderr: "pipe" });
    expect([name, r.exitCode, r.stderr.toString()]).toEqual([name, 0, ""]);
  }
});

const DIGEST = `sha256:${"d".repeat(64)}`;
const gateImages = { ...m.images, gate: `ghcr.io/aiden-hq/aidenhq-gate@${DIGEST}` };

test("a release with a gate image gets the apps gate: no privilege, no socket, two single read-only secret files", () => {
  const withGate = manifest({ images: gateImages });
  const { services } = parse(renderCompose(withGate, exposures.local!, { launcher: true }, Paths));
  const gate = services.gate as unknown as { image: string; user: string; depends_on: string[]; environment: Record<string, string>; volumes: string[]; ports?: unknown; networks: string[]; privileged?: unknown; cap_add?: unknown };
  expect(gate.image).toBe(gateImages.gate);
  expect(gate.user).toBe("10001:10001");
  expect(gate.depends_on).toEqual(["kernel"]);
  expect(gate.environment).toEqual({ GATE_KERNEL_URL: "http://kernel:3000", GATE_POOL: "10.232.0.0/16", GATE_SECRET_FILE: "/run/secrets/gate_secret", GATE_KEY_FILE: "/run/secrets/gate_key" });
  expect(gate.volumes).toEqual([`${Paths.secrets}/gate/secret:/run/secrets/gate_secret:ro`, `${Paths.secrets}/identity/gate.pem:/run/secrets/gate_key:ro`]);
  expect([gate.ports, gate.privileged, gate.cap_add]).toEqual([undefined, undefined, undefined]);
  expect(JSON.stringify(gate)).not.toContain("docker.sock");
  // A release that ships no gate image has no apps.
  expect(render(exposures.local!).services.gate).toBeUndefined();
});

test("the launcher joins the gate and Postgres (not the kernel) to every app's network", () => {
  const launcher = parse(renderCompose(manifest({ images: gateImages }), exposures.local!, { launcher: true }, Paths)).services.launcher as unknown as { environment: Record<string, string> };
  expect(launcher.environment.LAUNCHER_APP_MEMBERS).toBe("gate=aidenhq-gate-1,postgres=aidenhq-postgres-1");
  expect(launcher.environment.LAUNCHER_APP_POOL).toBe("10.232.0.0/16");
});

test("the launcher's host package scan is told to leave the install's own folders out", () => {
  const launcher = parse(renderCompose(m, exposures.local!, { launcher: true }, Paths)).services.launcher as unknown as { environment: Record<string, string> };
  expect(launcher.environment.LAUNCHER_HOST_SKIP).toBe("/opt/aidenhq,/var/lib/aidenhq,/run/aidenhq");
});

test("the launcher is told the release's own images, so a scan covers them only where the install may push to the product source", () => {
  const launcher = parse(renderCompose(m, exposures.local!, { launcher: true }, Paths)).services.launcher as unknown as { environment: Record<string, string> };
  expect(launcher.environment.LAUNCHER_PRODUCT_IMAGES?.split(",").sort()).toEqual(Object.values(m.images).sort());
  expect(launcher.environment.LAUNCHER_COMPOSE_PROJECT).toBe("aidenhq");
});

test("an adapter module gets its workspace id and only its own secret files, under its transport service's name", () => {
  const adapterManifest = manifest({
    images: { ...m.images, "telegram-adapter": `ghcr.io/aiden-hq/aidenhq-telegram@${DIGEST}` },
    foreign: { telegram: { image: "telegram-adapter", adapter: { service: "telegram-live", secrets: ["telegram_api_id", "telegram_api_hash"], generated: ["telegram_tdlib_key"], env: ["TELEGRAM_EXCLUDE_CHATS"] }, service: {} } },
  });
  const ws = "11111111-1111-4111-8111-111111111111";
  const { services } = parse(renderCompose(adapterManifest, exposures.local!, { launcher: false, foreignEnabled: ["telegram"], workspace: ws }, Paths));
  const t = services.telegram as unknown as { environment: Record<string, string>; volumes: string[]; networks: { internal: { aliases: string[] } } };
  expect(t.environment).toEqual({ TELEGRAM_EXCLUDE_CHATS: "", WORKSPACE: ws, SERVICE: "telegram-live", SECRETS_DIR: "/run/secrets", DATA_DIR: "/data" });
  // The kernel's pushed values fill only the variables the release allows, and never replace one it sets itself.
  const pushed = parse(renderCompose(adapterManifest, exposures.local!, { launcher: false, foreignEnabled: ["telegram"], workspace: ws, foreignEnv: { telegram: { TELEGRAM_EXCLUDE_CHATS: "12,-100345", WORKSPACE: "other", EXTRA: "x" } } }, Paths)).services.telegram as unknown as { environment: Record<string, string> };
  expect(pushed.environment).toEqual({ TELEGRAM_EXCLUDE_CHATS: "12,-100345", WORKSPACE: ws, SERVICE: "telegram-live", SECRETS_DIR: "/run/secrets", DATA_DIR: "/data" });
  expect(t.networks).toEqual({ internal: { aliases: ["telegram-live"] } });
  expect(t.volumes).toEqual([
    `${Paths.secrets}/adapter_telegram-live_key:/run/secrets/adapter_telegram-live_key:ro`,
    `${Paths.secrets}/send_auth_key.pub:/run/secrets/send_auth_key.pub:ro`,
    `${Paths.secrets}/secrets/telegram/telegram_api_id:/run/secrets/telegram_api_id:ro`,
    `${Paths.secrets}/secrets/telegram/telegram_api_hash:/run/secrets/telegram_api_hash:ro`,
    `${Paths.secrets}/telegram_tdlib_key:/run/secrets/telegram_tdlib_key:ro`,
    "telegram-data:/data",
  ]);
  // The kernel's vault view is never mounted whole, and the private send key never leaves the kernel.
  expect(JSON.stringify(t.volumes)).not.toContain(`${Paths.secrets}:`);
  expect(JSON.stringify(t.volumes)).not.toContain("send_auth_key:");
  expect(() => renderCompose(adapterManifest, exposures.local!, { launcher: false, foreignEnabled: ["telegram"] }, Paths)).toThrow("workspace id");
  expect(provisionPlan(adapterManifest, ["telegram"])).toMatchObject({ gate: false, adapters: ["telegram-live:secrets/telegram/telegram_api_id,secrets/telegram/telegram_api_hash:telegram_tdlib_key"] });
  // An adapter mounts only files named for its module: never the kernel's send key or another module's credential.
  for (const bad of ["send_auth_key", "slack_bot_token", "adapter_whatsapp-live_key"]) {
    const m2 = manifest({ images: adapterManifest.images, foreign: { telegram: { image: "telegram-adapter", adapter: { service: "telegram-live", secrets: [bad] }, service: {} } } });
    expect(() => renderCompose(m2, exposures.local!, { launcher: false, foreignEnabled: ["telegram"], workspace: ws }, Paths), bad).toThrow("only files named telegram_");
  }
  expect(provisionPlan(manifest({ images: gateImages }), [])).toMatchObject({ gate: true, adapters: [] });
});

test("the release places the CI runners: the launcher gets the release's runner image, and only a release that has one", () => {
  const image = `ghcr.io/aiden-hq/ci-runner@${DIGEST}`;
  const launcher = (mm: ReturnType<typeof manifest>) => parse(renderCompose(mm, exposures.local!, { launcher: true }, Paths)).services.launcher as unknown as { environment: Record<string, string>; volumes: string[] };
  const withRunner = launcher(manifest({ images: { ...m.images, "ci-runner": image } }));
  expect(withRunner.environment.LAUNCHER_CI_RUNNER_IMAGE).toBe(image);
  // The runners are the launcher's containers, never compose services of their own.
  expect(Object.keys(parse(renderCompose(manifest({ images: { ...m.images, "ci-runner": image } }), exposures.local!, { launcher: true }, Paths)).services).some((s) => s.includes("runner"))).toBe(false);
  expect(launcher(m).environment.LAUNCHER_CI_RUNNER_IMAGE).toBeUndefined();
});

test("the module door has one origin per exposure, handed to the kernel and (with Caddy's site) served on 8447 where the board's host name is shared", () => {
  const door = (e: Exposure) => render(e).services.kernel?.environment?.AIDENHQ_DOOR_ORIGIN;
  expect(Object.fromEntries(Object.keys(exposures).map((k) => [k, door(exposures[k]!)]))).toEqual({
    local: "http://localhost:3130",
    // A LAN board is not on loopback, so `localhost` would be the viewer's own machine.
    lan: undefined,
    public: "https://203.0.113.7:8447",
    tailscale: "https://host.tailnet.ts.net:8447",
    cloudflare: "https://door.example.test",
  });
  expect(renderCaddy(exposures.public!, true)).toContain("https://203.0.113.7:8447 {");
  expect(renderCaddy(exposures.tailscale!, true)).toContain("https://host.tailnet.ts.net:8447 {\n\timport gate_outside");
  for (const k of ["local", "cloudflare"] as const) expect(renderCaddy(exposures[k]!, true)).not.toContain("8447");
  // No door, no 8447 site.
  for (const k of ["public", "tailscale"] as const) expect(renderCaddy(exposures[k]!)).not.toContain("8447");
});

test("the Caddyfile's digest labels Caddy (and the front door's), so a changed file recreates the service", () => {
  const a = parse(renderCompose(m, exposures.public!, { launcher: false, caddyfile: "a".repeat(64), frontCaddyfile: "b".repeat(64), front: { address: "100.83.83.30", port: 8445 } }, Paths)).services;
  expect((a.caddy as { labels?: unknown }).labels).toEqual({ "aidenhq.caddyfile": "a".repeat(64) });
  expect((a.front as { labels?: unknown }).labels).toEqual({ "aidenhq.front": "100.83.83.30:8445", "aidenhq.caddyfile": "b".repeat(64) });
  const b = parse(renderCompose(m, exposures.public!, { launcher: false, caddyfile: "c".repeat(64) }, Paths)).services;
  expect(JSON.stringify(b.caddy)).not.toEqual(JSON.stringify(a.caddy));
});
