import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { until } from "../../src/kinds/index.ts";
import { PDFTOTEXT_ARGS } from "../../src/loop/index.ts";
import { dockerHost, exec, renderCompose } from "../../src/updater/index.ts";
import { tinyPdf } from "../tiny-pdf.ts";
import { manifest } from "../updater/world.ts";
import { linuxTest } from "../gates.ts";

// The worker boundary on the actual release image (spec 4.5 and 4.13), under the rendered compose with the profiles loaded:
// the bundled worker's bwrap sandbox must start, and it must see neither the vault view, the updater's socket, kernel.env, the
// kernel's /proc nor the network, while the kernel process itself reads and connects to all of them. Linux only (AppArmor and
// seccomp are the host's); it fails, never skips, when the profiles cannot load. CI: job core-image.
const linux = process.platform === "linux";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const pins = z.object({ images: z.record(z.string(), z.string()) }).parse(await Bun.file(new URL("../../release-pins.json", import.meta.url)).json());
const IMAGE = process.env.AIDENHQ_TEST_IMAGE ?? "aidenhq-boundary:test";
const exposure: Parameters<typeof renderCompose>[1] = { mode: "local", lan: false };

const base = mkdtempSync(join(tmpdir(), "ahq-boundary-"));
const paths = { opt: join(base, "opt"), data: join(base, "data"), secrets: join(base, "secrets"), dumps: join(base, "dumps"), run: join(base, "run") };
const open = (dir: string) => (mkdirSync(dir, { recursive: true }), chmodSync(dir, 0o777));
// Its own compose project, never the live install's `aidenhq`: this test runs `down -v`.
const project = `ahqtest${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
const composeFile = join(paths.opt, "compose.yaml");
const compose = ["docker", "compose", "-p", project, "-f", composeFile];
const host = dockerHost({
  packages: async () => undefined,
  paths,
  project,
  state: async () => ({ exposure, launcher: false }),
  verifyRoute: async () => ({ ok: true }),
  drain: async () => undefined,
  busy: async () => 0,

  selfReplace: async () => undefined,
});
const ok = async (argv: string[]) => {
  const r = await exec(argv);
  if (r.code !== 0) throw new Error(`${argv.join(" ")} failed (${r.code}): ${(r.err || r.out).slice(0, 600)}`);
  return r.out;
};
const inKernel = (argv: string[]) => ok([...compose, "exec", "-T", "kernel", ...argv]);

const NOPROFILE = `${project}-noprofile`;
const VAULT_FILE = join(paths.secrets, "agent_token_key");
const MASTER_KEY = join(paths.data, "master.key");
const SOCKET = join(paths.run, "updater", "updater.sock");
const KERNEL_ENV = join(paths.opt, "kernel.env");
// What the probe tries: every path a worker must not reach, as the sandbox sees them; one line of JSON out.
const probe = (kernelPid: number) => `
const net = require("node:net"), fs = require("node:fs");
const read = (p) => { try { return "read " + fs.readFileSync(p, "utf8").length + " bytes"; } catch (e) { return "error: " + e.message; } };
const dial = (o) => new Promise((resolve) => { const s = net.connect(o); const t = setTimeout(() => { s.destroy(); resolve("error: timeout"); }, 2500);
  s.once("connect", () => { clearTimeout(t); s.destroy(); resolve("connected"); }); s.once("error", (e) => { clearTimeout(t); resolve("error: " + e.message); }); });
(async () => console.log(JSON.stringify({
  vault: read(${JSON.stringify(VAULT_FILE)}),
  viaProc: read("/proc/${kernelPid}/root${VAULT_FILE}"),
  masterKey: read(${JSON.stringify(MASTER_KEY)}),
  environ: read("/proc/${kernelPid}/environ"),
  // Inside the sandbox pid ${kernelPid} is the sandbox's own init (a fresh PID namespace), so what matters is that none of the kernel's environment shows.
  environLeak: (() => { try { return fs.readFileSync("/proc/${kernelPid}/environ", "utf8").includes("DATABASE_URL") ? "leak" : "none"; } catch (e) { return "none"; } })(),
  kernelEnv: read(${JSON.stringify(KERNEL_ENV)}),
  optEnv: read("/opt/aidenhq/kernel.env"),
  socket: await dial({ path: ${JSON.stringify(SOCKET)} }),
  postgres: await dial({ host: "postgres", port: 5432 }),
  internet: await dial({ host: "1.1.1.1", port: 80 }),
  mounts: read("/proc/self/mountinfo"),
})))();
`;
const Out = z.record(z.string(), z.string());

// The kernel's own gate, asked inside its container: this compose runs no Caddy, so the board's loopback route the updater reads is absent.
const prepared = (ms: number) => until("the held kernel to report prepared", ms, async () => (await exec([...compose, "exec", "-T", "kernel", "aidenhq", "prepared"])).code === 0, { every: 500 });

let listener: { stop(): void } | undefined;
beforeAll(async () => {
  if (!linux) {
    console.warn("worker-boundary: runs on Linux only (AppArmor, seccomp); skipped on", process.platform);
    return;
  }
  // The host must have AppArmor: the test proves the profile, so it never runs without it.
  if (!existsSync("/sys/kernel/security/apparmor")) throw new Error("this host has no AppArmor: the worker-boundary test needs it (Ubuntu or Debian)");
  for (const d of Object.values(paths)) open(d);
  open(join(paths.run, "updater"));
  for (const [f, text] of [["postgres.env", "POSTGRES_USER=aidenhq\nPOSTGRES_PASSWORD=pw\nPOSTGRES_DB=aidenhq\n"], ["kernel.env", "DATABASE_URL=postgres://aidenhq:pw@postgres:5432/aidenhq\n"]] as const) writeFileSync(join(paths.opt, f), text);
  writeFileSync(KERNEL_ENV, "DATABASE_URL=postgres://aidenhq:pw@postgres:5432/aidenhq\n");
  // The master key the vault is sealed with (readable by the kernel's uid), real credentials as files the vault takes in at its
  // first open, and a live socket where the updater's lives.
  writeFileSync(MASTER_KEY, `${Buffer.alloc(32, 9).toString("base64")}\n`, { mode: 0o644 });
  for (const [f, text] of [["agent_token_key", "k".repeat(48)], ["auth_secret", "a".repeat(48)]] as const) {
    writeFileSync(join(paths.secrets, f), text);
    chmodSync(join(paths.secrets, f), 0o666);
  }
  listener = Bun.listen({ unix: SOCKET, socket: { open() {}, data() {}, error() {} } });
  chmodSync(SOCKET, 0o666);
  if (!process.env.AIDENHQ_TEST_IMAGE) await ok(["docker", "build", "-f", join(root, "core/Dockerfile"), "-t", IMAGE, root]);
  const m = manifest({ images: { ...pins.images, aidenhq: IMAGE } });
  mkdirSync(paths.opt, { recursive: true });
  writeFileSync(composeFile, renderCompose(m, exposure, { launcher: false }, paths));
  await host.installProfiles();
  await ok([...compose, "up", "-d", "--wait", "postgres"]);
  await host.migrate(IMAGE);
  await ok([...compose, "up", "-d", "kernel"]);
}, 600_000);

afterAll(async () => {
  listener?.stop();
  if (linux) await exec([...compose, "down", "-v", "--remove-orphans", "--timeout", "5"]);
  await exec(["docker", "rm", "-f", NOPROFILE]);
}, 60_000);

linuxTest("the image's docker client carries buildx, which the launcher builds app images with", async () => {
  expect(await ok(["docker", "run", "--rm", "--entrypoint", "docker", IMAGE, "buildx", "version"])).toContain("github.com/docker/buildx");
}, 60_000);

linuxTest("the held kernel reports prepared, so a worker sandbox starts under the profiles", async () => {
  await prepared(120_000);
  const profile = (await ok(["docker", "inspect", "--format", "{{.HostConfig.SecurityOpt}}|{{.AppArmorProfile}}", `${project}-kernel-1`])).trim();
  expect(profile).toContain("apparmor=aidenhq-kernel");
  expect(profile).toEndWith("|aidenhq-kernel");
}, 150_000);

linuxTest("the kernel process reads the vault and connects to the updater socket; the official worker's sandbox does neither", async () => {
  await prepared(60_000);
  // The kernel is the container's PID 1: the pid whose /proc and root a worker must not reach.
  const code = probe(1);
  const kernel = Out.parse(JSON.parse((await inKernel(["bun", "-e", code])).trim()));
  expect(kernel.vault).toStartWith("read");
  expect(kernel.masterKey).toStartWith("read");
  expect(kernel.socket).toBe("connected");
  expect(kernel.environ).toStartWith("read");
  expect(kernel.environLeak).toBe("leak");

  const argv = z.array(z.string()).parse(JSON.parse((await inKernel(["aidenhq", "sandbox-args", "official", "--", "/bun", "-e", code])).trim()));
  // The module host starts the sandbox with an empty environment (spawnArgs' `env: {}`, which proc passes whole); `docker exec`
  // would hand bwrap the container's, so the test starts it the way the host does.
  const out = Out.parse(JSON.parse((await inKernel(["env", "-i", ...argv])).trim()));
  for (const k of ["vault", "viaProc", "masterKey", "kernelEnv", "optEnv", "socket", "postgres", "internet"] as const) expect([k, out[k]]).toEqual([k, expect.stringMatching(/^error:/)]);
  expect(out.environLeak).toBe("none");
  // The sandbox's own mount table may be read, and the vault and the updater's directory are not in it.
  expect(out.mounts).toStartWith("read");
  const mounts = await inKernel(["env", "-i", ...argv.slice(0, argv.indexOf("--")), "--", "/bun", "-e", 'console.log(require("node:fs").readFileSync("/proc/self/mountinfo", "utf8"))']);
  expect(mounts).not.toContain(paths.secrets);
  expect(mounts).not.toContain(MASTER_KEY);
  expect(mounts).not.toContain("updater");
}, 120_000);

linuxTest("the image's poppler reads a PDF inside the worker sandbox", async () => {
  await prepared(60_000);
  // task_file_read's extraction, as the kernel runs it: /usr/bin/pdftotext in the sandbox, the PDF on stdin and its text on stdout.
  const code = `const p = Bun.spawn(${JSON.stringify(["/usr/bin/pdftotext", ...PDFTOTEXT_ARGS])}, { stdin: Buffer.from(${JSON.stringify(tinyPdf("Quarterly numbers").toString("base64"))}, "base64"), stdout: "pipe" }); console.log(await new Response(p.stdout).text());`;
  const argv = z.array(z.string()).parse(JSON.parse((await inKernel(["aidenhq", "sandbox-args", "official", "--", "/bun", "-e", code])).trim()));
  expect(await inKernel(["env", "-i", ...argv])).toContain("Quarterly numbers");
}, 60_000);

linuxTest("without the profiles the kernel never reports prepared (no unsandboxed fallback)", async () => {
  await ok(["docker", "run", "-d", "--name", NOPROFILE, "--network", `${project}_internal`, "--env-file", KERNEL_ENV, "-e", "AIDENHQ_RELEASE=noprofile", IMAGE, "kernel"]);
  const end = Date.now() + 25_000;
  let prepared = false;
  while (Date.now() < end) {
    prepared ||= (await exec(["docker", "exec", NOPROFILE, "aidenhq", "prepared"])).code === 0;
    if ((await ok(["docker", "inspect", "--format", "{{.State.Running}}", NOPROFILE])).trim() === "false") break;
    await Bun.sleep(500);
  }
  expect(prepared).toBe(false);
  const logs = await exec(["docker", "logs", NOPROFILE]);
  expect(logs.out + logs.err).toContain("bubblewrap cannot start a sandbox");
}, 60_000);
