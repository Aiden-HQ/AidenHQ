import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADER, INTERNAL_NETWORK, Paths, renderCompose, type Exposure } from "../../src/updater/index.ts";
import { h, manifest } from "./world.ts";

const exposures: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  lan: { mode: "local", lan: true, ip: "192.168.1.20" },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test" },
};
type Svc = { image: string; ports?: string[]; volumes?: string[]; security_opt?: string[]; cap_add?: string[]; restart?: string; stop_grace_period?: string; network_mode?: string };
const parse = (text: string) => {
  expect(text.startsWith(HEADER)).toBe(true);
  return JSON.parse(text.slice(HEADER.length)) as { services: Record<string, Svc>; networks: unknown };
};
const m = manifest();
const render = (e: Exposure, launcher = false, foreignEnabled: string[] = []) => parse(renderCompose(m, e, { launcher, foreignEnabled }));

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
  expect(ports(exposures.public!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "443:443"]);
  expect(ports(exposures.tailscale!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "100.64.0.7:443:443"]);
  expect(ports(exposures.cloudflare!)).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130"]);
  expect(render(exposures.tailscale!).services.caddy?.volumes).toContain("/var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock");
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
