import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, provisionPlan, renderCaddy, renderCompose, type Exposure } from "../../src/updater/index.ts";
import { h, manifest } from "./world.ts";

const exposures: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  lan: { mode: "local", lan: true, ip: "192.168.1.20" },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
};
type Svc = { image: string; networks?: unknown; environment?: Record<string, string>; ports?: string[]; volumes?: string[]; security_opt?: string[]; cap_add?: string[]; restart?: string; stop_grace_period?: string; network_mode?: string; init?: boolean };
// The file opens with a comment line saying it is generated; the rest is JSON.
const body = (text: string) => {
  expect(text.startsWith("#")).toBe(true);
  return text.slice(text.indexOf("\n") + 1);
};
const parse = (text: string) => {
  return JSON.parse(body(text)) as { services: Record<string, Svc>; networks: unknown };
};
const m = manifest();
const render = (e: Exposure, launcher = false, foreignEnabled: string[] = [], moduleDoor = true) => parse(renderCompose(m, e, { launcher, foreignEnabled, moduleDoor }));

test("every image is pinned by digest and postgres binds no host port", () => {
  for (const e of Object.values(exposures)) {
    const { services } = render(e, true);
    for (const [name, s] of Object.entries(services)) expect([name, s.image]).toEqual([name, expect.stringMatching(/@sha256:[0-9a-f]{64}$/)]);
    expect(services.postgres?.ports).toBeUndefined();
    expect(services.postgres?.stop_grace_period).toBe("120s");
    expect(services.postgres?.network_mode).toBeUndefined();
  }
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

test("the launcher reaches the kernel directly on loopback, not through Caddy's board proxy", () => {
  const { services } = render(exposures.local!, true);
  expect(services.kernel?.ports).toEqual(["127.0.0.1:3122:3000"]);
  expect((services.launcher as unknown as { environment?: Record<string, string> }).environment?.KERNEL_URL).toBe("http://127.0.0.1:3122");
  expect(services.caddy?.ports).toContain("127.0.0.1:3121:3121");
  // No launcher, no direct kernel port published.
  expect(render(exposures.local!, false).services.kernel?.ports).toBeUndefined();
});

test("a foreign-runtime module's service is added only when enabled, with named volumes and no host path", () => {
  const withVoice = manifest({
    images: { ...m.images, "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}` },
    foreign: { voice: { image: "voice-whisper", service: { command: ["serve"], volumes: ["models:/models", "cache:/cache:ro"] } } },
  });
  expect(parse(renderCompose(withVoice, exposures.local!, { launcher: false })).services.voice).toBeUndefined();
  const text = renderCompose(withVoice, exposures.local!, { launcher: false, foreignEnabled: ["voice"] });
  const doc = JSON.parse(body(text)) as { services: Record<string, Svc>; volumes: Record<string, unknown> };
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

test("the gate holds the apps platform's key once its release provisioned it, and never the kernel's own keys", () => {
  const withGate = manifest({ images: gateImages });
  const gate = parse(renderCompose(withGate, exposures.local!, { launcher: true, appsKey: true }, Paths)).services.gate as unknown as { environment: Record<string, string>; volumes: string[] };
  expect(gate.environment).toMatchObject({ GATE_KEY_FILE: "/run/secrets/gate_key", GATE_APPS_KEY_FILE: "/run/secrets/apps_key" });
  expect(gate.volumes).toContain(`${Paths.secrets}/identity/apps.pem:/run/secrets/apps_key:ro`);
  // The gate's whole config: its own key, the apps key and the gate secret; agent and kernel tokens' key is the kernel's alone.
  expect(gate.volumes.map((v) => v.split(":")[0])).toEqual([`${Paths.secrets}/gate/secret`, `${Paths.secrets}/identity/gate.pem`, `${Paths.secrets}/identity/apps.pem`]);
  for (const kernelOnly of ["agent_token_key", "receipt_secret", "auth_secret"]) expect(JSON.stringify(gate)).not.toContain(kernelOnly);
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

test("the module door has one origin per exposure, handed to the kernel and (with Caddy's site) served on 8447 where the board's host name is shared", () => {
  const door = (e: Exposure) => render(e).services.kernel?.environment?.AIDENHQ_DOOR_ORIGIN;
  expect(Object.fromEntries(Object.keys(exposures).map((k) => [k, door(exposures[k]!)]))).toEqual({
    local: "http://localhost:3130",
    // A LAN board is not on loopback, so `localhost` would be the viewer's own machine.
    lan: undefined,
    public: "https://203.0.113.7:8447",
    tailscale: "https://host.tailnet.ts.net:8447",
  });
  expect(renderCaddy(exposures.public!, true)).toContain("https://203.0.113.7:8447 {");
  expect(renderCaddy(exposures.tailscale!, true)).toContain("https://host.tailnet.ts.net:8447 {\n\timport gate_outside");
  expect(renderCaddy(exposures.local!, true)).not.toContain("8447");
  // No door, no 8447 site.
  for (const k of ["public", "tailscale"] as const) expect(renderCaddy(exposures[k]!)).not.toContain("8447");
});

test("the hosted gateway names the board, the door and every app under its domain, and publishes nothing of its own", () => {
  const gateway: Parameters<typeof renderCompose>[1] = { mode: "gateway", domain: "example.test" };
  const { services } = parse(renderCompose(m, gateway, { launcher: false, moduleDoor: true }));
  expect(services.kernel?.environment).toMatchObject({ AIDENHQ_BOARD_ORIGIN: "https://board.example.test", AIDENHQ_DOOR_ORIGIN: "https://door.example.test", AIDENHQ_APP_ORIGIN: "https://{app}.example.test" });
  expect(services.caddy?.ports).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130"]);
  expect(services.cloudflared).toBeUndefined();
});

test("every app has a host of its own in every mode: on a LAN or tailnet address, one http name per app on port 3130 through the gate", () => {
  const origin = (e: Exposure) => render(e).services.kernel?.environment?.AIDENHQ_APP_ORIGIN;
  expect(Object.fromEntries(Object.keys(exposures).map((k) => [k, origin(exposures[k]!)]))).toEqual({
    local: "http://{app}.localhost:3130",
    lan: "http://{app}.192-168-1-20.sslip.io:3130",
    public: "https://{app}.203-0-113-7.sslip.io",
    tailscale: "http://{app}.100-64-0-7.sslip.io:3130",
  });
  // Published on the private address only, into Caddy's outside gate listener (the loopback 3130 stays the gate's own).
  expect(render(exposures.lan!).services.caddy?.ports).toContain("192.168.1.20:3130:3132");
  expect(render(exposures.tailscale!).services.caddy?.ports).toContain("100.64.0.7:3130:3132");
  expect(render(exposures.local!).services.caddy?.ports?.some((p) => p.endsWith(":3132"))).toBe(false);
  for (const k of ["lan", "tailscale"] as const) expect(renderCaddy(exposures[k]!)).toMatch(/http:\/\/:3132 \{\n\timport gate_outside/);
});

test("postgres follows the host's RAM (pgtune's mixed profile) and keeps its query statistics; logs outlive a recreate", () => {
  const pg = (memoryBytes?: number, dataBytes?: number) => (JSON.parse(body(renderCompose(m, exposures.local!, { launcher: false, ...(memoryBytes ? { memoryBytes } : {}), ...(dataBytes ? { dataBytes } : {}) }))) as { services: Record<string, { command: string[]; logging: { driver: string } }> }).services.postgres;
  expect(pg(64 * 2 ** 30)?.command).toEqual(["postgres", "-c", "shared_preload_libraries=pg_stat_statements", "-c", "shared_buffers=16384MB", "-c", "effective_cache_size=49152MB", "-c", "maintenance_work_mem=2048MB", "-c", "work_mem=75MB", "-c", "jit=off", "-c", "wal_compression=lz4", "-c", "track_io_timing=on"]);
  // A small host never goes below Postgres's own defaults.
  expect(pg(2 * 2 ** 30)?.command).toEqual(["postgres", "-c", "shared_preload_libraries=pg_stat_statements", "-c", "shared_buffers=512MB", "-c", "effective_cache_size=1536MB", "-c", "maintenance_work_mem=128MB", "-c", "work_mem=4MB", "-c", "jit=off", "-c", "wal_compression=lz4", "-c", "track_io_timing=on"]);
  expect(pg()?.command).toEqual(["postgres", "-c", "shared_preload_libraries=pg_stat_statements"]);
  expect(pg()?.logging.driver).toBe("journald");
});

test("postgres's WAL limits follow the size of the data disk and never its free space", () => {
  const pg = (dataBytes: number) => (JSON.parse(body(renderCompose(m, exposures.local!, { launcher: false, memoryBytes: 8 * 2 ** 30, dataBytes }))) as { services: Record<string, { command: string[] }> }).services.postgres?.command ?? [];
  const wal = (c: string[]) => Object.fromEntries(c.flatMap((a, i) => (c[i - 1] === "-c" && /^(max_wal_size|checkpoint_timeout)=/.test(a) ? [a.split("=") as [string, string]] : [])));
  // A big disk: capped at 8 GiB.
  expect(wal(pg(450 * 2 ** 30))).toEqual({ max_wal_size: "8192MB", checkpoint_timeout: "15min" });
  // A mid disk: 5% of it (10% of what the reserve leaves is larger).
  expect(wal(pg(100 * 2 ** 30))).toEqual({ max_wal_size: "5120MB", checkpoint_timeout: "15min" });
  // A tight disk keeps Postgres's defaults for both.
  expect(wal(pg(30 * 2 ** 30))).toEqual({});
  // Free space is not an input: the same render for the same disk.
  expect(pg(450 * 2 ** 30)).toEqual(pg(450 * 2 ** 30));
});
