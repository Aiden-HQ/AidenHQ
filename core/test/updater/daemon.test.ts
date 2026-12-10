import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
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

test("a failed reload puts the old file back, so the next call reloads again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, "{}");
  let fail = true;
  const exec: Exec = async () => (fail ? { code: 1, out: "", err: "no" } : { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await expect(host.applyDaemonConfig(RUNSC)).rejects.toThrow("reloading docker");
  expect(readFileSync(daemonFile, "utf8")).toBe("{}");
  fail = false;
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
});

test("the host writes the merge, reloads docker once, and does nothing when converged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, '{"log-driver": "local"}');
  const calls: string[] = [];
  const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
  expect(JSON.parse(readFileSync(daemonFile, "utf8"))).toMatchObject({ "log-driver": "local", runtimes: { runsc: { path: RUNSC, runtimeArgs: ["--overlay2=none"] } } });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(false);
  expect(calls).toEqual(["systemctl reload docker"]);
});

test("networkUp lays the CI runners' network beside the computers': legacy's values, no host port, no app rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-net-"));
  const calls: { argv: string[]; env?: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o = {}) => (calls.push({ argv, ...(o.env ? { env: o.env } : {}) }), { code: 0, out: "", err: "" });
  const host = dockerHost({ paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await host.networkUp();
  expect(calls.map((c) => [c.argv.join(" "), c.env ?? null])).toEqual([
    [`bash ${join(dir, "computer-net.sh")}`, null],
    [`bash ${join(dir, "computer-net.sh")}`, { NET: "aidenhq-ci", BRIDGE: "ahq-ci", SUBNET: "10.231.4.0/24", GATEWAY: "10.231.4.1", GATEWAY_PORT: "", APP_BRIDGES: "", TABLE: "aidenhq_ci" }],
  ]);
  // The rule is in place this boot: the launcher may start runners.
  expect(readFileSync(join(dir, "run", "firewall", "ci"), "utf8")).toBe("ok\n");
  // A CI rule that fails leaves no marker and removes any runner still running, without failing the computers' network.
  calls.length = 0;
  const failing = dockerHost({ paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec: async (argv, o = {}) => (calls.push({ argv }), o.env ? { code: 1, out: "", err: "subnet in use" } : argv[1] === "ps" ? { code: 0, out: "abc\n", err: "" } : { code: 0, out: "", err: "" }), daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await failing.networkUp();
  expect(existsSync(join(dir, "run", "firewall", "ci"))).toBe(false);
  expect(calls.at(-1)?.argv).toEqual(["docker", "rm", "-f", "abc"]);
});

test("the build-cache prune records its outcome for docker.prom", async () => {
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  const host = dockerHost({ paths: { ...Paths, data }, now: () => 1_700_000_000_000, exec: async () => ({ code: 0, out: "", err: "" }), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await host.prune([]);
  expect(readBuildCachePrune(buildCachePruneFile({ data }))).toEqual({ last_run: 1_700_000_000, last_success: 1_700_000_000 });
});

test("the build-cache prune records its attempt before the prune runs", async () => {
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  const seen: ({ last_run: number; last_success: number | null } | null)[] = [];
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  let gated = false;
  const exec: Exec = async (argv) => {
    if (!gated && argv.includes("prune")) {
      gated = true;
      seen.push(readBuildCachePrune(buildCachePruneFile({ data })));
      await held;
    }
    return { code: 0, out: "", err: "" };
  };
  const host = dockerHost({ paths: { ...Paths, data }, now: () => 1_700_000_000_000, exec, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  const running = host.prune([]);
  while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(seen[0]).toEqual({ last_run: 1_700_000_000, last_success: null });
  open();
  await running;
  expect(readBuildCachePrune(buildCachePruneFile({ data }))).toEqual({ last_run: 1_700_000_000, last_success: 1_700_000_000 });
});

test("a failed build-cache prune records the attempt and keeps the last success", async () => {
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  const file = buildCachePruneFile({ data });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ last_run: 1_600_000_000, last_success: 1_600_000_000 }));
  const exec: Exec = async (argv) => argv.includes("prune") ? { code: 1, out: "", err: "daemon busy" } : { code: 0, out: "", err: "" };
  const host = dockerHost({ paths: { ...Paths, data }, now: () => 1_700_000_000_000, exec, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await expect(host.prune([])).rejects.toThrow("pruning the week's unused build cache failed (1): daemon busy");
  expect(readBuildCachePrune(file)).toEqual({ last_run: 1_700_000_000, last_success: 1_600_000_000 });
});

test("the no-age build-cache prune carries no age filter", async () => {
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  const calls: string[][] = [];
  const host = dockerHost({ paths: { ...Paths, data }, now: () => 1_700_000_000_000, exec: async (argv) => (calls.push(argv), { code: 0, out: "", err: "" }), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  await host.capBuildCache(true);
  expect(calls).toEqual([["timeout", "-k", "30s", "15m", "docker", "builder", "prune", "-af"]]);
  expect(readBuildCachePrune(buildCachePruneFile({ data }))).toEqual({ last_run: 1_700_000_000, last_success: 1_700_000_000 });
});

test("a failed docker pull keeps the end of its output, marked as truncated, and the whole output in detail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-pull-tail-"));
  const progress = "Pulling fs layer:".padEnd(500, "x");
  const exec: Exec = async () => ({ code: 1, out: "", err: `${progress} EACCES: provisioning the vault files` });
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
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

test("a failed check's reason names the failing check from stdout's end, after the log on stderr", () => {
  // As `aidenhq verify` fails: a vault line on stderr, the whole report on stdout, then its failed checks.
  const checks = ["workspace", "people", "tasks", "connections", "apps", "schedules", "memory", "routines"].map((name) => ({ name, ok: name !== "tasks", detail: name === "tasks" ? "12 tasks missing: T-1, T-2" : "ok" }));
  const out = `${JSON.stringify({ ok: false, checks: [...checks, ...checks] })}\nfailed: tasks: 12 tasks missing: T-1, T-2\n`;
  const why = reason({ err: "vault: opened 41 secrets from /var/lib/aidenhq/vault\n", out });
  expect(why).toStartWith("vault: opened 41 secrets");
  expect(why).toEndWith("failed: tasks: 12 tasks missing: T-1, T-2");
  expect(why.length).toBeLessThanOrEqual(410);
  // pg_restore's echoed statement never pushes its error out of the tail.
  expect(reason({ err: `pg_restore: error: could not execute query: ERROR: relation "t" already exists\nCommand was: CREATE TABLE t (\n${"  c text,\n".repeat(80)});\n`, out: "" })).toBe('pg_restore: error: could not execute query: ERROR: relation "t" already exists');
  // A trace ending in a newline still loses its frames, so its message stays.
  expect(reason({ err: `Error: vault is sealed\n${"    at open (/app/vault.ts:1:2)\n".repeat(30)}`, out: "" })).toBe("Error: vault is sealed");
  // One stream alone keeps its end; Docker's warnings never take the room.
  expect(reason({ err: 'time="x" level=warning msg="orphan"\n'.repeat(20) + "Error: port is already allocated", out: "" })).toBe("Error: port is already allocated");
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
  const host = dockerHost({ paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined });
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try { await host.pull([held, missing, tagged]); } finally { quiet.mockRestore(); }
  expect(seen.filter((c) => c.startsWith("docker pull"))).toEqual([`docker pull --quiet ${missing}`, `docker pull --quiet ${tagged}`]);
});
