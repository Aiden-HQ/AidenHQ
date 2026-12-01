// Generated compose (spec §5.11): hostile manifests (H4, H5) fail compile or get nothing; every service is hardened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCompose } from "../compiler/services.ts";

const IMG = `example.com/acme/tool:1.0@sha256:${"a".repeat(64)}`;
const root = mkdtempSync(join(tmpdir(), "mod-"));
mkdirSync(join(root, "srv"));
writeFileSync(join(root, "srv", "Dockerfile"), "FROM scratch\n");
const ctx = { root, rootServices: ["board", "control"], rootNetworks: ["backplane", "sources"], rootSecrets: ["model_provider_key", "board_internal_token"] };
const gen = (name, def, c = {}) => generateCompose(name, def, { ...ctx, ...c });
const svc = (s, extra = {}) => ({ services: { run: { srv: { image: IMG, ...s } } }, ...extra });

test("H4: a bind mount, a capability, host namespaces, devices, extra hosts, DNS or a network each fail compile", () => {
  const hostile = { volumes: ["/var/run/docker.sock:/var/run/docker.sock"], cap_add: ["SYS_ADMIN"], network_mode: "host", privileged: true, devices: ["/dev/kvm"], pid: "host", ipc: "host", userns_mode: "host", extra_hosts: ["x:10.0.0.1"], dns: ["10.0.0.53"], networks: ["mod-b"], security_opt: ["seccomp=unconfined"], tmpfs: ["/x"], ports: ["0.0.0.0:80:80"] };
  for (const [field, value] of Object.entries(hostile)) assert.throws(() => gen("a", svc({ [field]: value })), new RegExp(`a: services\\.run\\.srv\\.${field} is not allowed`), field);
  assert.throws(() => gen("a", { services: { run: { srv: { image: IMG } }, volumes: {} } }), /services\.volumes is not allowed/);
  // Host paths only through privileged host-metrics, and then only read-only /, /sys, /proc.
  assert.throws(() => gen("a", svc({ host_mounts: ["/:/host:ro"] })), /needs privileged: \[host-metrics\]/);
  assert.throws(() => gen("a", svc({ host_mounts: ["/var/run/docker.sock:/s:ro"] }, { privileged: ["host-metrics"] })), /not a read-only mount/);
  assert.throws(() => gen("a", svc({ host_mounts: ["/:/host"] }, { privileged: ["host-metrics"] })), /not a read-only mount/);
  assert.throws(() => gen("a", svc({}, { privileged: ["root"] })), /not in the closed list/);
  // A data entry can't climb out of the module's data dir.
  assert.throws(() => gen("a", svc({ data: ["../b:/x"] })), /not <folder>:<container path>/);
  // Compose interpolation of anything but its own secrets and allowed host variables.
  assert.throws(() => gen("a", svc({ env: { X: "${AIDENHQ_SECRETS_DIR}/b" } })), /is not allowed/);
  assert.throws(() => gen("a", svc({ command: ["sh", "-c", "cat $HOME/x"] })), /is not allowed/);
  // The board's address, only to a module whose sign-in returns there or whose setup flow links back to it.
  assert.throws(() => gen("a", svc({ env: { BOARD_URL: "${BOARD_LAN_URL:-}" } })), /is not allowed/);
  assert.equal(gen("a", svc({ env: { BOARD_URL: "${BOARD_LAN_URL:-}" } }, { contributes: { "board.signins": [{ id: "a" }] } })).services["a-srv"].environment.BOARD_URL, "${BOARD_LAN_URL:-}");
  assert.equal(gen("a", svc({ env: { BOARD_URL: "${BOARD_LAN_URL:-}" } }, { contributes: { "board.setup_flows": [{ title: "a" }] } })).services["a-srv"].environment.BOARD_URL, "${BOARD_LAN_URL:-}");
  assert.throws(() => gen("a", svc({ env: { BOARD_URL: "${BOARD_LAN_URL:-}" } }, { contributes: { "board.setup_flows": [] } })), /is not allowed/);
});

test("H5: a module mounts only its own secrets, data dir and vault dir", () => {
  const def = { secrets: { state: true, provided: ["a_key"] }, services: { data: true, run: { srv: { image: IMG, data: ["db:/data"], state: "/state", env: { KEY: "${secrets.a_key}" } } } } };
  assert.deepEqual(gen("a", def).stateDirs, ["modules/a"]); // compile makes it before compose (a FUSE vault: Docker can't)
  // One file of the vault: compile makes the file itself (a missing bind source is a directory on a plain filesystem).
  const one = { secrets: { state: true, provided: ["a_key", "b_key"] }, services: { run: { srv: { image: IMG, state: "/state/a_key:ro" } } } };
  assert.deepEqual(gen("a", one).stateFiles, [{ dir: "modules/a", file: "a_key" }]);
  assert.throws(() => gen("a", { ...one, services: { run: { srv: { image: IMG, state: "/state/c_key" } } } }), /is not one of a's own secrets/);
  const out = JSON.stringify(gen("a", def));
  assert.ok(out.includes("modules/a/db") && out.includes("modules/a:/state") && out.includes("/a_key"));
  assert.ok(!/modules\/b|b_key|model_provider/.test(out));
  // b's secret, a root secret (even declared as its own) and the vault root are never mounted.
  assert.throws(() => gen("a", { ...def, services: { run: { srv: { image: IMG, env: { K: "${secrets.b_key}" } } } } }), /secret b_key isn't one of a's own/);
  assert.throws(() => gen("a", { secrets: { provided: ["model_provider_key"] }, services: { run: { srv: { image: IMG, secrets: ["model_provider_key"] } } } }), /secret model_provider_key isn't one of a's own/);
  assert.throws(() => gen("a", { services: { run: { srv: { image: IMG, state: "/state" } } } }), /declare secrets.state: true/);
  assert.throws(() => gen("a", { services: { run: { srv: { image: IMG, data: ["db:/data"] } } } }), /declare services.data: true/);
});

test("an instance build context with a symlink, or an image not pinned by digest, fails compile", () => {
  const inst = mkdtempSync(join(tmpdir(), "inst-")), m = join(inst, "modules/echo"), dir = join(m, "service");
  mkdirSync(dir, { recursive: true });
  const instance = { root: m, instance: { dir: inst, builder: `docker.io/moby/buildkit:v1@sha256:${"b".repeat(64)}` } };
  const def = { services: { run: { svc: { build: "./service" } } } };
  const refused = (dockerfile: string, why: RegExp) => { writeFileSync(join(dir, "Dockerfile"), dockerfile); assert.throws(() => gen("echo", def, instance), why); };
  refused("FROM node:24\n", /pinned by digest: .*node:24 has no digest/);
  refused("ARG BASE=node:24\nFROM ${BASE}\n", /\$\{BASE\} is neither one of its stages nor pinned/);
  refused(`FROM ${IMG}\nCOPY --from=$X /a /a\n`, /\$X is neither/);
  refused("ARG B=node:24\nFROM \\\n  ${B}\n", /\$\{B\} is neither/);
  refused(`FROM ${IMG} AS b\nFROM ${IMG}\n# COPY --from=anything\nCOPY --from=b /a /a\nRUN echo from=x && \\\n  true\nRUN --mount=type=bind,from=alpine,target=/x true\n`, /: alpine is neither/);
  refused(`FROM ${IMG}\nRUN --MOUNT=type=bind,FROM=busybox,target=/x true\n`, /: busybox is neither/);
  writeFileSync(join(dir, "Dockerfile"), `FROM ${IMG}\nRUN echo --MOUNT=from=example\n`);
  assert.doesNotThrow(() => gen("echo", def, instance));
  symlinkSync("/etc/passwd", join(dir, "link"));
  refused(`FROM ${IMG}\n`, /echo: services\.run\.svc\.build: modules\/echo\/service\/link is not a regular file/);
  unlinkSync(join(dir, "link"));
  assert.match(String(gen("echo", def, instance).services["echo-svc"]!.image), /^aidenhq-local\/echo-svc:[0-9a-f]{16}$/);
});
