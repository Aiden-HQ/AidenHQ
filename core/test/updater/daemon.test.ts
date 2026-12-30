import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dockerHost, Paths } from "../../src/updater/index.ts";

type Exec = NonNullable<Parameters<typeof dockerHost>[0]["exec"]>;

const RUNSC = "/usr/bin/runsc";
const diskBytes = (path: string) => {
  const f = statfsSync(path);
  return f.blocks * f.bsize;
};

test("a failed reload puts the old file back, so the next call reloads again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, "{}");
  let fail = true;
  const exec: Exec = async () => (fail ? { code: 1, out: "", err: "no" } : { code: 0, out: "", err: "" });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  await expect(host.applyDaemonConfig(RUNSC)).rejects.toThrow("reloading docker");
  expect(readFileSync(daemonFile, "utf8")).toBe("{}");
  fail = false;
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
});

test("the host writes the merge, reloads docker once, and does nothing when converged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-daemon-"));
  const daemonFile = join(dir, "daemon.json");
  writeFileSync(daemonFile, '{"log-driver": "local", "live-restore": true, "runtimes": {"other": {"path": "/x"}, "runsc": {"path": "/old", "extra": 1}}}');
  const calls: string[] = [];
  const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: "", err: "" });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(true);
  expect(JSON.parse(readFileSync(daemonFile, "utf8"))).toMatchObject({ "log-driver": "local", "live-restore": true, runtimes: { other: { path: "/x" }, runsc: { path: RUNSC, extra: 1, runtimeArgs: ["--overlay2=none"] } } });
  expect(await host.applyDaemonConfig(RUNSC)).toBe(false);
  expect(calls).toEqual(["systemctl reload docker"]);
});

test("networkUp lays the CI runners' network beside the computers': legacy's values, no host port, no app rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-net-"));
  const calls: { argv: string[]; env?: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o = {}) => (calls.push({ argv, ...(o.env ? { env: o.env } : {}) }), { code: 0, out: "", err: "" });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  await host.networkUp();
  expect(calls.map((c) => [c.argv.join(" "), c.env ?? null])).toEqual([
    [`bash ${join(dir, "computer-net.sh")}`, { NET: "aidenhq-core-boxes", BRIDGE: "ahq-core-boxes", GATEWAY: "10.231.10.1", GATEWAY_PORT: "8200" }],
    [`bash ${join(dir, "computer-net.sh")}`, { NET: "aidenhq-ci", BRIDGE: "ahq-ci", SUBNET: "10.231.4.0/24", GATEWAY: "10.231.4.1", GATEWAY_PORT: "", APP_BRIDGES: "", TABLE: "aidenhq_ci" }],
  ]);
  // The rule is in place this boot: the launcher may start runners.
  expect(readFileSync(join(dir, "run", "firewall", "ci"), "utf8")).toBe("ok\n");
  // A CI rule that fails leaves no marker and removes any runner still running, without failing the computers' network.
  calls.length = 0;
  const failing = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir, run: join(dir, "run") }, exec: async (argv, o = {}) => (calls.push({ argv }), o.env?.NET === "aidenhq-ci" ? { code: 1, out: "", err: "subnet in use" } : argv[1] === "ps" ? { code: 0, out: "abc\n", err: "" } : { code: 0, out: "", err: "" }), daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  await failing.networkUp();
  expect(existsSync(join(dir, "run", "firewall", "ci"))).toBe(false);
  expect(calls.at(-1)?.argv).toEqual(["docker", "rm", "-f", "abc"]);
});

test("the direct kernel port conflicts only when another process holds it; this install's own mapping is allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-port-"));
  let ps = "other|other|web|127.0.0.1:3122->3000/tcp\n";
  let ss = "";
  const host = dockerHost({
    packages: async () => undefined,
    paths: { ...Paths, opt: dir },
    exec: async (argv) => {
      if (argv[0] === "docker" && argv[1] === "ps") return { code: 0, out: ps, err: "" };
      if (argv[0] === "ss") return { code: 0, out: ss, err: "" };
      return { code: 0, out: "", err: "" };
    },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: true }),
    verifyRoute: async () => ({ ok: true }),
    selfReplace: async () => undefined,
    drain: async () => undefined,
    busy: async () => 0,
  });
  expect(await host.directPortConflict()).toContain("127.0.0.1:3122 is already in use");
  ps = "other|other|web|127.0.0.1:3120-3125->3120-3125/tcp\n";
  expect(await host.directPortConflict()).toContain("127.0.0.1:3122 is already in use");
  ps = "other|other|web|0.0.0.0:3000-3200->3000-3200/tcp\n";
  expect(await host.directPortConflict()).toContain("127.0.0.1:3122 is already in use");
  ps = "other|other|web|127.0.0.1:3100-3110->3100-3110/tcp\n";
  expect(await host.directPortConflict()).toBeUndefined();
  ps = "other|other|web|100.64.0.7:3120-3125->3120-3125/tcp\n";
  expect(await host.directPortConflict()).toBeUndefined();
  ps = "other|other|web|0.0.0.0:3122->3122/udp\n";
  expect(await host.directPortConflict()).toBeUndefined();
  ps = "aidenhq-kernel-1|aidenhq|kernel|127.0.0.1:3122->3000/tcp\n";
  expect(await host.directPortConflict()).toBeUndefined();
  ps = "aidenhq-caddy-1|aidenhq|caddy|100.64.0.7:3122->3122/tcp\n";
  ss = "LISTEN 0 4096 100.64.0.7:3122 0.0.0.0:*\n";
  expect(await host.directPortConflict()).toBeUndefined();
  ps = "";
  ss = "LISTEN 0 4096 127.0.0.1:3122 0.0.0.0:*\n";
  expect(await host.directPortConflict()).toContain("127.0.0.1:3122 is already in use");
  ss = "LISTEN 0 4096 127.0.0.1:3121 0.0.0.0:*\n";
  expect(await host.directPortConflict()).toBeUndefined();
});

test("the reserve prune through the host throws what failed, after every step ran", async () => {
  const data = mkdtempSync(join(tmpdir(), "ahq-docker-data-"));
  mkdirSync(join(data, "launcher"));
  const calls: string[] = [];
  const exec: Exec = async (argv) => (calls.push(argv.join(" ")), argv.includes("prune") ? { code: 1, out: "", err: "daemon busy" } : { code: 0, out: "", err: "" });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, data }, exec, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  await expect(host.prune([{ images: { kernel: "ghcr.io/x@sha256:current" } } as never])).rejects.toThrow("pruning the week's unused build cache failed (1): daemon busy");
  expect(calls.filter((c) => c.includes("builder prune"))).toHaveLength(3);
});

test("a failed docker pull keeps the end of its output, marked as truncated, and the whole output in detail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-pull-tail-"));
  const progress = "Pulling fs layer:".padEnd(500, "x");
  const exec: Exec = async () => ({ code: 1, out: "", err: `${progress} EACCES: provisioning the vault files` });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  const error = await host.pull(["ghcr.io/aiden-hq/aidenhq:x"]).then(() => null, (e: unknown) => e);
  if (!(error instanceof Error) || !("detail" in error) || typeof error.detail !== "function") throw new Error("pull did not fail with a CommandFailed");
  const detail = (error.detail as () => string).bind(error);
  const message = error.message;
  expect(message).toContain("pulling ghcr.io/aiden-hq/aidenhq:x failed (exit 1):");
  expect(message).toContain("EACCES: provisioning the vault files");
  expect(message.startsWith("pulling") && message.includes("…")).toBe(true);
  expect(message).not.toContain("Pulling fs layer:xxxxx");
  expect(detail()).toContain("Pulling fs layer:");
  expect(detail()).toContain("stderr:");
  expect(detail().length).toBeGreaterThan(message.length);
});

// A failing step's message ends with the output's useful tail (`reason`): shown here through a failed pull.
const failureOf = async (r: { err: string; out: string }) => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-reason-"));
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir }, exec: async () => ({ code: 1, ...r }), pullBackoff: async () => undefined, daemonFile: join(dir, "daemon.json"), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const e = await host.pull(["ghcr.io/aiden-hq/aidenhq:x"]).then(() => null, (x: unknown) => x);
    return (e instanceof Error ? e.message : "").replace(/^pulling \S+ failed \(exit 1\): /, "");
  } finally {
    quiet.mockRestore();
  }
};

test("a failed step's reason names the failing check from stdout's end, after the log on stderr", async () => {
  // As `aidenhq verify` fails: a vault line on stderr, the whole report on stdout, then its failed checks.
  const checks = ["workspace", "people", "tasks", "connections", "apps", "schedules", "memory", "routines"].map((name) => ({ name, ok: name !== "tasks", detail: name === "tasks" ? "12 tasks missing: T-1, T-2" : "ok" }));
  const out = `${JSON.stringify({ ok: false, checks: [...checks, ...checks] })}\nfailed: tasks: 12 tasks missing: T-1, T-2\n`;
  const why = await failureOf({ err: "vault: opened 41 secrets from /var/lib/aidenhq/vault\n", out });
  expect(why).toStartWith("vault: opened 41 secrets");
  expect(why).toEndWith("failed: tasks: 12 tasks missing: T-1, T-2");
  expect(why.length).toBeLessThanOrEqual(410);
  // pg_restore's echoed statement never pushes its error out of the tail.
  expect(await failureOf({ err: `pg_restore: error: could not execute query: ERROR: relation "t" already exists\nCommand was: CREATE TABLE t (\n${"  c text,\n".repeat(80)});\n`, out: "" })).toBe('pg_restore: error: could not execute query: ERROR: relation "t" already exists');
  // A trace ending in a newline still loses its frames, so its message stays.
  expect(await failureOf({ err: `Error: vault is sealed\n${"    at open (/app/vault.ts:1:2)\n".repeat(30)}`, out: "" })).toBe("Error: vault is sealed");
  // One stream alone keeps its end; Docker's warnings never take the room.
  expect(await failureOf({ err: 'time="x" level=warning msg="orphan"\n'.repeat(20) + "Error: port is already allocated", out: "" })).toBe("Error: port is already allocated");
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
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir }, exec, pullBackoff: async () => undefined, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  try { await host.pull([held, missing, tagged]); } finally { quiet.mockRestore(); }
  expect(seen.filter((c) => c.startsWith("docker pull"))).toEqual([`docker pull --quiet ${missing}`, `docker pull --quiet ${tagged}`]);
});
