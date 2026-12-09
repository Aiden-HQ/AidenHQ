import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildCacheCeilingGb, buildCachePruneFile, CommandFailed, dockerHost, hostSetup, mergeDaemon, Paths, readBuildCachePrune, reason, type Exec } from "../../src/updater/index.ts";

const RUNSC = "/usr/bin/runsc";
const diskBytes = (path: string) => {
  const f = statfsSync(path);
  return f.blocks * f.bsize;
};

test("runsc gets --overlay2=none and every other key survives", () => {
  const out = JSON.parse(mergeDaemon('{"live-restore": true, "runtimes": {"other": {"path": "/x"}, "runsc": {"path": "/old", "extra": 1}}}', RUNSC));
  expect(out["live-restore"]).toBe(true);
  expect(out.runtimes.other).toEqual({ path: "/x" });
  expect(out.runtimes.runsc).toEqual({ path: RUNSC, extra: 1, runtimeArgs: ["--overlay2=none"] });
  expect(JSON.parse(mergeDaemon("", RUNSC)).runtimes.runsc.runtimeArgs).toEqual(["--overlay2=none"]);
});

test("an operator's other runsc arguments survive and a different overlay setting is replaced", () => {
  const out = JSON.parse(mergeDaemon('{"runtimes": {"runsc": {"runtimeArgs": ["--debug", "--overlay2=root:self"]}}}', RUNSC));
  expect(out.runtimes.runsc.runtimeArgs).toEqual(["--debug", "--overlay2=none"]);
  const split = JSON.parse(mergeDaemon('{"runtimes": {"runsc": {"runtimeArgs": ["--overlay2", "root:self", "--debug"]}}}', RUNSC));
  expect(split.runtimes.runsc.runtimeArgs).toEqual(["--debug", "--overlay2=none"]);
});

test("a failed reload puts the old file back, so the next call reloads again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, "{}");
  let fail = true;
  const exec: Exec = async () => (fail ? { code: 1, out: "", err: "no" } : { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  await expect(host.applyDaemonConfig(RUNSC)).rejects.toThrow("reloading docker");
  expect(readFileSync(daemonFile, "utf8")).toBe("{}");
  fail = false;
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
});

test("a converged file is left byte-identical and an array is refused", () => {
  const once = mergeDaemon("{}", RUNSC);
  expect(mergeDaemon(once, RUNSC)).toBe(once);
  expect(() => mergeDaemon("[]", RUNSC)).toThrow("not a JSON object");
});

test("the host writes the merge, reloads docker once, and does nothing when converged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, '{"log-driver": "local"}');
  const calls: string[] = [];
  const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
  expect(JSON.parse(readFileSync(daemonFile, "utf8"))).toMatchObject({ "log-driver": "local", runtimes: { runsc: { path: RUNSC, runtimeArgs: ["--overlay2=none"] } } });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(false);
  expect(calls).toEqual(["systemctl reload docker"]);
});

test("networkUp lays the CI runners' network beside the computers': legacy's values, no host port, no app rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-net-"));
  const calls: { argv: string[]; env?: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o = {}) => (calls.push({ argv, ...(o.env ? { env: o.env } : {}) }), { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  await host.networkUp();
  expect(calls.map((c) => [c.argv.join(" "), c.env ?? null])).toEqual([
    [`bash ${join(dir, "computer-net.sh")}`, null],
    [`bash ${join(dir, "computer-net.sh")}`, { NET: "aidenhq-ci", BRIDGE: "ahq-ci", SUBNET: "10.231.4.0/24", GATEWAY: "10.231.4.1", GATEWAY_PORT: "", APP_BRIDGES: "", TABLE: "aidenhq_ci" }],
  ]);
  // The rule is in place this boot: the launcher may start runners.
  expect(readFileSync(join(dir, "run", "firewall", "ci"), "utf8")).toBe("ok\n");
  // A CI rule that fails leaves no marker and removes any runner still running, without failing the computers' network.
  calls.length = 0;
  const failing = dockerHost({ paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec: async (argv, o = {}) => (calls.push({ argv }), o.env ? { code: 1, out: "", err: "subnet in use" } : argv[1] === "ps" ? { code: 0, out: "abc\n", err: "" } : { code: 0, out: "", err: "" }), daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  await failing.networkUp();
  expect(existsSync(join(dir, "run", "firewall", "ci"))).toBe(false);
  expect(calls.at(-1)?.argv).toEqual(["docker", "rm", "-f", "abc"]);
});

test("computer-net.sh with the CI values opens no host port and writes no app rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-nft-"));
  writeFileSync(join(dir, "nft"), `#!/bin/sh\ncat > ${dir}/rules\n`, { mode: 0o755 });
  writeFileSync(join(dir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const r = Bun.spawnSync(["bash", join(import.meta.dir, "../../launcher/computer-net.sh")], { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, NET: "aidenhq-ci", BRIDGE: "ahq-ci", SUBNET: "10.231.4.0/24", GATEWAY: "10.231.4.1", GATEWAY_PORT: "", APP_BRIDGES: "", TABLE: "aidenhq_ci" } });
  expect(r.exitCode).toBe(0);
  const rules = readFileSync(join(dir, "rules"), "utf8");
  expect(rules).not.toMatch(/dport/);
  expect(rules).not.toContain("ahqa");
  expect(rules).toContain('iifname "ahq-ci" counter drop');
  expect(rules).toContain('iifname "ahq-ci" ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } counter drop');
});

test("the build cache ceiling is 15 % of Docker's disk between 20 and 45 GB, and an unreadable disk gives the floor", () => {
  const GB = 1e9;
  expect(buildCacheCeilingGb(100 * GB)).toBe(20);
  expect(buildCacheCeilingGb(200 * GB)).toBe(30);
  expect(buildCacheCeilingGb(256 * GB)).toBe(38);
  expect(buildCacheCeilingGb(2000 * GB)).toBe(45);
  expect(buildCacheCeilingGb(undefined)).toBe(20);
  expect(buildCacheCeilingGb(Number.NaN)).toBe(20);
});

test("daemon.json gets the ceiling where it has no builder, replaces only the 5 GB an earlier installer wrote, and keeps an operator's own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-caps-"));
  // No data-root in the file: Docker's default root, or the nearest folder of it that exists.
  let root = "/var/lib/docker";
  while (!existsSync(root)) root = dirname(root);
  const gb = buildCacheCeilingGb(diskBytes(root));
  const setup = hostSetup({ run: async () => ({ code: 1, out: "", err: "" }), log: () => undefined, roots: { etc: dir, home: dir, run: dir } });
  const caps = async (before: string | undefined) => {
    const file = join(dir, `daemon-${Math.random()}.json`);
    if (before !== undefined) writeFileSync(file, before);
    await setup.dockerCaps(file);
    return JSON.parse(readFileSync(file, "utf8"));
  };
  expect(await caps(undefined)).toEqual({ "live-restore": true, builder: { gc: { enabled: true, defaultKeepStorage: `${gb}GB` } } });
  expect((await caps('{"builder":{"gc":{"enabled":true,"defaultKeepStorage":"5GB"}}}')).builder.gc.defaultKeepStorage).toBe(`${gb}GB`);
  const own = { "live-restore": false, builder: { gc: { enabled: true, defaultKeepStorage: "8GB" } } };
  expect(await caps(JSON.stringify(own))).toEqual(own);
});

test("the prune caps the build cache as legacy's prune-docker: a week's unused first, then the ceiling (buildx's flag, then the classic builder's), each bounded", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-docker-root-"));
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  const gb = buildCacheCeilingGb(diskBytes(root));
  for (const buildxKnown of [true, false]) {
    const seen: string[] = [];
    const exec: Exec = async (argv) => {
      seen.push(argv.join(" "));
      if (argv[1] === "info") return { code: 0, out: `${root}\n`, err: "" };
      if (argv.includes("--max-used-space") && !buildxKnown) return { code: 1, out: "", err: "unknown flag" };
      return { code: 0, out: "", err: "" };
    };
    const host = dockerHost({ paths: { ...Paths, data }, now: () => 1_700_000_000_000, exec, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
    await host.prune([]);
    const caps = seen.filter((a) => a.includes("docker builder prune"));
    const t = "timeout -k 30s 15m docker builder prune -af";
    expect(caps).toEqual([`${t} --filter until=168h`, `${t} --max-used-space ${gb}GB`, ...(buildxKnown ? [] : [`${t} --keep-storage ${gb}GB`])]);
  }
  expect(readBuildCachePrune(buildCachePruneFile({ data }))).toEqual({ last_run: 1_700_000_000, last_success: 1_700_000_000 });
});

test("setup reads the cap from the disk of Docker's configured data root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-root-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "ahq-data-root-"));
  const setup = hostSetup({ run: async () => ({ code: 1, out: "", err: "" }), log: () => undefined, roots: { etc: dir, home: dir, run: dir } });
  const file = join(dir, "daemon.json");
  writeFileSync(file, JSON.stringify({ "data-root": join(elsewhere, "docker-not-yet") }));
  await setup.dockerCaps(file);
  expect(JSON.parse(readFileSync(file, "utf8")).builder.gc.defaultKeepStorage).toBe(`${buildCacheCeilingGb(diskBytes(elsewhere))}GB`);
});

test("an update replaces the 5 GB cap an earlier installer wrote, and keeps an operator's own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-old-"));
  const daemonFile = join(dir, "daemon.json");
  const host = () => dockerHost({ paths: { ...Paths, opt: dir }, exec: async () => ({ code: 0, out: "", err: "" }), daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  let root = "/var/lib/docker";
  while (!existsSync(root)) root = dirname(root);
  writeFileSync(daemonFile, JSON.stringify({ builder: { gc: { enabled: true, defaultKeepStorage: "5GB" } } }));
  expect(await host().applyDaemonConfig(RUNSC)).toBe(true);
  expect(JSON.parse(readFileSync(daemonFile, "utf8")).builder.gc.defaultKeepStorage).toBe(`${buildCacheCeilingGb(diskBytes(root))}GB`);
  writeFileSync(daemonFile, JSON.stringify({ builder: { gc: { enabled: true, defaultKeepStorage: "8GB" } } }));
  await host().applyDaemonConfig(RUNSC);
  expect(JSON.parse(readFileSync(daemonFile, "utf8")).builder.gc.defaultKeepStorage).toBe("8GB");
});

test("a failed docker pull keeps the end of its output, marked as truncated, and the whole output in detail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-pull-tail-"));
  const progress = "Pulling fs layer:".padEnd(500, "x");
  const exec: Exec = async () => ({ code: 1, out: "", err: `${progress} EACCES: provisioning the vault files` });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  const error = await host.pull(["ghcr.io/aiden-hq/aidenhq:x"]).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(CommandFailed);
  if (!(error instanceof CommandFailed)) throw new Error("pull did not fail with CommandFailed");
  const message = error.message;
  expect(message).toContain("pulling ghcr.io/aiden-hq/aidenhq:x failed (exit 1):");
  expect(message).toContain("EACCES: provisioning the vault files");
  expect(message.startsWith("pulling") && message.includes("…")).toBe(true);
  expect(message).not.toContain("Pulling fs layer:xxxxx");
  expect(error.detail()).toContain("Pulling fs layer:");
  expect(error.detail()).toContain("stderr:");
  expect(error.detail().length).toBeGreaterThan(message.length);
});

test("a pull that fails once is retried and succeeds, and one that fails every attempt refuses with the reset text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-pull-retry-"));
  const image = "ghcr.io/aiden-hq/aidenhq:x";
  const reset = "failed to copy: read tcp [::1]:51398->[2606:50c0:8001::154]:443: read: connection reset by peer";
  const host = (outcomes: number[]) => {
    const seen: string[] = [];
    let n = 0;
    const exec: Exec = async (argv) => {
      seen.push(argv.join(" "));
      const code = outcomes[Math.min(n++, outcomes.length - 1)]!;
      return { code, out: "", err: code === 0 ? "" : reset };
    };
    return {
      seen,
      run: dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined }),
    };
  };
  // One reset then a clean pull: no throw, two attempts, and one line naming the image as it finished.
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
  try {
    const once = host([1, 0]);
    await once.run.pull([image]);
    expect(once.seen).toEqual([`docker pull --quiet ${image}`, `docker pull --quiet ${image}`]);
    expect(lines.some((l) => l.includes(image) && /pulled/.test(l))).toBe(true);
  } finally { spy.mockRestore(); }
  // Every attempt resets: it refuses after the last one, and the message carries the reset text rather than a generic failure.
  const all = host([1]);
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  const error = await all.run.pull([image]).then(() => null, (e: unknown) => e).finally(() => quiet.mockRestore());
  if (!(error instanceof CommandFailed)) throw new Error("a pull that never succeeds did not refuse with CommandFailed");
  expect(error.message).toContain("connection reset by peer");
  expect(all.seen.length).toBe(3);
});

test("a digest-pinned image the host holds is not pulled; a missing one and a tagged one are", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-pull-have-"));
  const held = "docker.io/pgvector/pgvector@sha256:" + "a".repeat(64);
  const missing = "ghcr.io/aiden-hq/gate@sha256:" + "b".repeat(64);
  const tagged = "ghcr.io/aiden-hq/aidenhq:x";
  const seen: string[] = [];
  const exec: Exec = async (argv) => {
    seen.push(argv.join(" "));
    // Only the held digest inspects; every pull succeeds.
    return argv[1] === "image" && argv.at(-1) !== held ? { code: 1, out: "", err: "No such image" } : { code: 0, out: "", err: "" };
  };
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try { await host.pull([held, missing, tagged]); } finally { quiet.mockRestore(); }
  expect(seen.filter((c) => c.startsWith("docker pull"))).toEqual([`docker pull --quiet ${missing}`, `docker pull --quiet ${tagged}`]);
});

test("a step's reason drops Docker's warnings and keeps a cause that comes first or last", () => {
  const warn = 'time="t" level=warning msg="Found orphan containers (aidenhq-x-1)"\n'.repeat(30);
  expect(reason({ out: "", err: `${warn}dependency failed to start` })).toBe("dependency failed to start");
  const restore = reason({ out: "", err: `pg_restore: error: could not execute query: ERROR: permission denied\nCommand was: ${"x".repeat(900)}` });
  expect(restore).toContain("permission denied");
  const compose = reason({ out: "", err: `${" Container a-1 Starting\n".repeat(60)}Error response from daemon: port is already allocated` });
  expect(compose).toContain("port is already allocated");
  expect(compose.length).toBeLessThan(420);
});

test("CommandFailed keeps both streams whole in detail() and only the end in its message", () => {
  const err = new CommandFailed("running apt-get install", { code: 100, out: "Setting up docker-ce\nstdout cause", err: "Reading package lists...\nerr cause" });
  expect(err.message).toContain("running apt-get install failed (exit 100):");
  const detail = err.detail();
  expect(detail).toContain("stderr:\nReading package lists...\nerr cause");
  expect(detail).toContain("stdout:\nSetting up docker-ce\nstdout cause");
});

test("outputTail drops trailing stack frames so the error line survives, keeping the end and marking the cut", async () => {
  const progress = "Pulling fs layer:".padEnd(500, "x");
  const frames = Array.from({ length: 40 }, (_, i) => `    at frame${i} (/home/runner/x.ts:${i}:1)`).join("\n");
  const exec: Exec = async () => ({ code: 1, out: "", err: `Pulling fs layer: ${progress}\nEACCES: provisioning the vault files\n${frames}` });
  const host = dockerHost({ paths: { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-tail-stack-")) }, exec, pullBackoff: async () => undefined, daemonFile: join(mkdtempSync(join(tmpdir(), "ahq-tail-stack-")), "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  const error = await host.pull(["ghcr.io/aiden-hq/aidenhq:x"]).then(() => null, (e: unknown) => e);
  if (!(error instanceof CommandFailed)) throw new Error("pull did not fail with CommandFailed");
  expect(error.message).toContain("EACCES: provisioning the vault files");
  expect(error.message).not.toContain("at frame");
  expect(error.message).not.toContain("Pulling fs layer:xxxxx");
  expect(error.message).toContain("…");
  // detail() still carries the frames whole for the log.
  expect(error.detail()).toContain("at frame39");
});

test("outputTail reports the last characters of long output when there is no stack", async () => {
  const head = "start ".repeat(200);
  const exec: Exec = async () => ({ code: 1, out: "", err: `${head}the real cause at the end` });
  const host = dockerHost({ paths: { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-tail-end-")) }, exec, pullBackoff: async () => undefined, daemonFile: join(mkdtempSync(join(tmpdir(), "ahq-tail-end-")), "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  const error = await host.pull(["ghcr.io/aiden-hq/aidenhq:x"]).then(() => null, (e: unknown) => e);
  if (!(error instanceof CommandFailed)) throw new Error("pull did not fail with CommandFailed");
  expect(error.message.endsWith("the real cause at the end")).toBe(true);
  expect(error.message.startsWith("pulling ghcr.io/aiden-hq/aidenhq:x failed (exit 1): …")).toBe(true);
  expect(error.message.length).toBeLessThan(470);
});
