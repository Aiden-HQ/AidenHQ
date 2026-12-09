import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendInstallLog, CommandFailed, fileStore, INSTALL_LOG, install, Restart, seedFiles, SelfUpdated, type Exposure, type InstallDeps, type InstallFlags, type Paths } from "../../src/updater/index.ts";
import { fakeHost, manifest, memFs } from "./world.ts";

const SHA = "a".repeat(64);
const FLAGS: InstallFlags = { exposure: "local", oneClick: false, dryRun: false, uninstall: false };

function world(o: { exposure?: Exposure; routeFail?: string; running?: boolean; localFail?: boolean } = {}) {
  const log: string[] = [];
  const out: string[] = [];
  const fs = memFs([]);
  const store = fileStore("/state", fs);
  const host = fakeHost(log);
  let live: Exposure = o.exposure ?? { mode: "local", lan: false };
  const deps: InstallDeps = {
    say: (l) => out.push(l),
    store,
    host: Object.assign(host, { bootstrap: async () => void log.push("bootstrap") }),
    manifest: async (_r, x) => (log.push(`manifest selfUpdate=${x.selfUpdate}`), { manifest: manifest(), sha256: SHA }),
    setup: { packages: async () => (log.push("packages"), "/usr/bin/runsc"), dirs: () => void log.push("dirs"), vault: async () => void log.push("vault"), unit: async (s) => void log.push(`unit ${s}`), removeUnit: async () => void log.push("removeUnit") },
    daemon: async (p) => void log.push(`daemon ${p}`),
    seed: async () => void log.push("seed"),
    exposure: {
      read: () => live,
      facts: async () => ({ tailnet: null, publicIPv4: "203.0.113.7" }),
      resolve: async (mode, domain) => (mode === "public" ? { mode: "public", ip: "203.0.113.7" } : mode === "cloudflare" ? { mode: "cloudflare", domain: domain ?? "x.test" } : { mode: "local", lan: false }),
      switch: async (_prev, next) => (log.push(`switch ${next.mode}`), o.routeFail && next.mode !== "local" ? { ok: false, hop: o.routeFail, restored: true } : ((live = next), { ok: true, url: "x", notes: [] })),
      verify: async (e) => (o.localFail && e.mode === "local" ? { ok: false, hop: "local: the kernel does not answer" } : e.mode === "public" ? { ok: true, url: "https://203.0.113.7", notes: [] } : { ok: true, url: e.mode === "local" && e.lan ? `http://${e.ip}:3121` : "http://localhost:3121", notes: [] }),
    },
    kernel: async (args) => (log.push(`kernel ${args.join(" ")}`), "/setup?token=abc"),
    down: async () => void log.push("down"),
    sshTunnel: async () => "ssh -N -L 3121:localhost:3121 me@203.0.113.7",
  };
  const dir = mkdtempSync(join(tmpdir(), "ahq-install-log-"));
  deps.logFile = join(dir, "aidenhq-install.log");
  return { deps, log, out, store, host };
}

test("a fresh install runs the steps in order and prints only verified lines", async () => {
  const w = world();
  expect(await install(w.deps, FLAGS)).toBe(0);
  const order = ["packages", "daemon /usr/bin/runsc", "dirs", "vault", "seed", "bootstrap", "pull", "up core-2026.12.20", "prepared", "open core-2026.12.20", "ready", "unit true", "kernel setup-link"];
  const at = order.map((s) => w.log.findIndex((l) => l === s));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(w.out).toContain("AIDENHQ_EXPOSURE=local");
  expect(w.out).toContain("AIDENHQ_BOARD_URL=http://localhost:3121");
  expect(w.out).toContain("AIDENHQ_SETUP_URL=http://localhost:3121/setup?token=abc");
  expect(w.out).toContain("AIDENHQ_SSH_TUNNEL=ssh -N -L 3121:localhost:3121 me@203.0.113.7");
  // A local board's link opens on a laptop only through the tunnel: the person is told so, with the command, before the machine lines.
  const told = w.out.findIndex((l) => l.startsWith("The board listens on this server only"));
  expect(told).toBeGreaterThanOrEqual(0);
  expect(w.out[told + 1]).toBe("  ssh -N -L 3121:localhost:3121 me@203.0.113.7");
  expect(w.out[told + 2]).toContain("http://localhost:3121/setup?token=abc");
  expect(told).toBeLessThan(w.out.indexOf("AIDENHQ_EXPOSURE=local"));
  expect(w.out.filter((l) => l.startsWith("AIDENHQ_PROGRESS=")).length).toBe(5);
  expect((await w.store.read())?.phase).toBe("good");
});

test("a verified public route is the printed address; no owner email and no terminal still succeeds", async () => {
  const w = world();
  expect(await install(w.deps, { ...FLAGS, exposure: "auto" })).toBe(0);
  expect(w.log).toContain("switch public");
  expect(w.out).toContain("AIDENHQ_SETUP_URL=https://203.0.113.7/setup?token=abc");
  expect(w.out.some((l) => l.startsWith("AIDENHQ_SSH_TUNNEL="))).toBe(false);
  expect(w.out.some((l) => l.startsWith("The board listens on this server only"))).toBe(false);
});

test("the LAN variant prints its link at the LAN address (the board's origin) and no tunnel", async () => {
  const w = world({ exposure: { mode: "local", lan: true, ip: "192.168.1.20" } });
  expect(await install(w.deps, FLAGS)).toBe(0);
  expect(w.out).toContain("AIDENHQ_SETUP_URL=http://192.168.1.20:3121/setup?token=abc");
  expect(w.out.some((l) => l.startsWith("AIDENHQ_SSH_TUNNEL=") || l.startsWith("The board listens on this server only"))).toBe(false);
});

test("a failed public route ends in local, names the hop and exits 0; --one-click exits 1", async () => {
  const w = world({ routeFail: "public: no certificate for 203.0.113.7 after 180 s" });
  expect(await install(w.deps, { ...FLAGS, exposure: "public" })).toBe(0);
  expect(w.out).toContain("AIDENHQ_EXPOSURE=local");
  expect(w.out.some((l) => l.includes("no certificate for 203.0.113.7"))).toBe(true);
  // The restored route is what is reported, and it was verified.
  expect(w.out).toContain("AIDENHQ_BOARD_URL=http://localhost:3121");
  expect(w.out.some((l) => l.startsWith("AIDENHQ_SETUP_URL=https://"))).toBe(false);
  // Never quiet: `aidenhq-updater status` carries an alert that names the hop and how to retry.
  const alerts = await w.store.alerts();
  expect(alerts.filter((a) => a.text.includes("no certificate for 203.0.113.7") && a.text.includes("--exposure public"))).toHaveLength(1);
  const one = world({ routeFail: "public: down" });
  expect(await install(one.deps, { ...FLAGS, exposure: "public", oneClick: true, setupTokenHash: "b".repeat(64) })).toBe(1);
  expect((await one.store.alerts()).some((a) => a.text.includes("public: down") && a.text.includes("without a fallback"))).toBe(true);
});

test("a fallback that cannot be verified either exits 1 and leaves an alert that says so", async () => {
  const w = world({ routeFail: "public: no certificate", localFail: true });
  expect(await install(w.deps, { ...FLAGS, exposure: "public" })).toBe(1);
  // One alert, said after the final check, never one that claims the board is reachable.
  expect((await w.store.alerts()).filter((a) => a.id.endsWith(":route")).map((a) => a.text.includes("SSH tunnel"))).toEqual([false]);
  expect((await w.store.alerts()).some((a) => a.text.includes("no route could be verified") && a.text.includes("local: the kernel does not answer"))).toBe(true);
});

test("a route probe that throws is a route that did not verify, and the retry names the domain", async () => {
  const w = world({ exposure: { mode: "cloudflare", domain: "old.test" }, routeFail: "cloudflare: tunnel down" });
  const probe = w.deps.exposure.verify;
  let first = true;
  w.deps.exposure.verify = async (e) => {
    if (first && e.mode !== "local") {
      first = false;
      throw new Error("callback list answered 502");
    }
    return probe(e);
  };
  expect(await install(w.deps, { ...FLAGS, exposure: "cloudflare", domain: "x.test" })).toBe(0);
  const text = (await w.store.alerts()).map((a) => a.text).join("\n");
  expect(w.out).toContain("AIDENHQ_EXPOSURE=local");
  expect(text).toContain("--exposure cloudflare --domain x.test");
});

test("the setup link is bound to AIDENHQ_OWNER_EMAIL; one-click stores the supplied hash, prints the preset and no token", async () => {
  const bound = world();
  await install(bound.deps, { ...FLAGS, ownerEmail: "me@example.com" });
  expect(bound.log).toContain("kernel setup-link --email me@example.com");
  const named = world();
  await install(named.deps, { ...FLAGS, ownerEmail: "me@example.com", ownerName: "Alex Doe" });
  expect(named.log).toContain("kernel setup-link --email me@example.com --name Alex Doe");
  const one = world();
  await install(one.deps, { ...FLAGS, oneClick: true, setupTokenHash: "b".repeat(64) });
  expect(one.log).toContain(`kernel setup-link --hash ${"b".repeat(64)}`);
  expect(one.out).toContain("AIDENHQ_SETUP_PRESET=ok");
  expect(one.out.some((l) => l.startsWith("AIDENHQ_SETUP_URL="))).toBe(false);
});

test("a rerun of the running release only re-verifies; a rerun with another mode switches it", async () => {
  const w = world();
  await install(w.deps, FLAGS);
  const upBefore = w.log.filter((l) => l.startsWith("up ")).length;
  await install(w.deps, FLAGS);
  expect(w.log.filter((l) => l.startsWith("up ")).length).toBe(upBefore);
  expect(w.log.filter((l) => l === "packages").length).toBe(0 + 1);
  await install(w.deps, { ...FLAGS, exposure: "public" });
  expect(w.log).toContain("switch public");
});

test("a rerun with no --exposure keeps the stored mode (local, tailscale, public); a first install picks the default", async () => {
  for (const stored of [{ mode: "local", lan: false }, { mode: "tailscale", name: "box.tailnet.ts.net", ip: "100.64.0.1" }, { mode: "public", ip: "203.0.113.7" }] as Exposure[]) {
    const w = world({ exposure: stored });
    await install(w.deps, { ...FLAGS, exposure: stored.mode as "local" });
    w.log.length = 0;
    w.out.length = 0;
    expect(await install(w.deps, { ...FLAGS, exposure: "auto" })).toBe(0);
    expect(w.log.filter((l) => l.startsWith("switch "))).toEqual([]);
    expect(w.out.filter((l) => l.startsWith("AIDENHQ_EXPOSURE="))).toEqual([`AIDENHQ_EXPOSURE=${stored.mode}`]);
  }
});

test("--one-click without the setup token's hash refuses before anything starts; a dry run never lets the manifest replace the updater", async () => {
  const w = world();
  expect(await install(w.deps, { ...FLAGS, oneClick: true })).toBe(1);
  expect(await install(w.deps, { ...FLAGS, oneClick: true, setupTokenHash: "xyz" })).toBe(1);
  expect(w.log).toEqual([]);
  await install(w.deps, { ...FLAGS, dryRun: true });
  expect(w.log).toEqual(["manifest selfUpdate=false"]);
});

test("--dry-run changes nothing; --uninstall stops the service and keeps the data", async () => {
  const w = world();
  expect(await install(w.deps, { ...FLAGS, dryRun: true })).toBe(0);
  expect(w.log.filter((l) => !l.startsWith("manifest"))).toEqual([]);
  // A dry run of an uninstall only says what it would do.
  expect(await install(w.deps, { ...FLAGS, uninstall: true, dryRun: true })).toBe(0);
  expect(w.log.filter((l) => !l.startsWith("manifest"))).toEqual([]);
  expect(await install(w.deps, { ...FLAGS, uninstall: true })).toBe(0);
  expect(w.log.filter((l) => !l.startsWith("manifest"))).toEqual(["down", "removeUnit"]);
});

test("seeding never replaces an existing file, and the vault's model key is written once", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-seed-"));
  const paths: Paths = { opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  seedFiles(paths, "fake-openrouter-key");
  const pg = readFileSync(join(paths.opt, "postgres.env"), "utf8");
  const kernel = readFileSync(join(paths.opt, "kernel.env"), "utf8");
  expect(kernel).toContain(pg.match(/POSTGRES_PASSWORD=(.*)/)?.[1] ?? "never");
  expect(kernel).toMatch(/AIDENHQ_PROBE_KEY=\S{40,}/);
  expect(statSync(join(paths.opt, "kernel.env")).mode & 0o777).toBe(0o600);
  seedFiles(paths, "another-key-should-not-win");
  expect(readFileSync(join(paths.opt, "postgres.env"), "utf8")).toBe(pg);
  expect(readFileSync(join(paths.opt, "kernel.env"), "utf8")).toBe(kernel);
  expect(readFileSync(join(paths.secrets, "openrouter_key"), "utf8")).toBe("fake-openrouter-key");
  expect(existsSync(join(paths.secrets, "openrouter_key"))).toBe(true);
  // The kernel's two start-up secrets exist, and a rerun keeps them (an imported auth_secret is never replaced).
  const auth = readFileSync(join(paths.secrets, "auth_secret"), "utf8");
  expect(auth.length).toBeGreaterThanOrEqual(40);
  expect(readFileSync(join(paths.secrets, "agent_token_key"), "utf8").length).toBeGreaterThanOrEqual(40);
  seedFiles(paths);
  expect(readFileSync(join(paths.secrets, "auth_secret"), "utf8")).toBe(auth);
  // An install interrupted between the two env files rebuilds kernel.env from the password postgres.env holds.
  rmSync(join(paths.opt, "kernel.env"));
  seedFiles(paths);
  expect(readFileSync(join(paths.opt, "kernel.env"), "utf8")).toContain(pg.match(/POSTGRES_PASSWORD=(.*)/)?.[1] ?? "never");
});

test("a throwing step exits 1 with one line naming the step and the cause, and keeps the full output in the log", async () => {
  const w = world();
  const cause = "provision failed: EACCES writing the vault";
  w.deps.setup.packages = async () => {
    throw new Error(cause);
  };
  expect(await install(w.deps, FLAGS)).toBe(1);
  const failed = w.out.filter((l) => l.startsWith("install failed at "));
  expect(failed.length).toBe(1);
  expect(failed[0]).toContain("host packages");
  expect(failed[0]).toContain(cause);
  expect(failed[0]).toContain(w.deps.logFile ?? "");
  expect(w.out.some((l) => /\n\s+at /.test(l))).toBe(false);
  const log = readFileSync(w.deps.logFile ?? "", "utf8");
  expect(log).toContain("host packages");
  expect(log).toContain(cause);
  expect(statSync(w.deps.logFile ?? "").mode & 0o777).toBe(0o600);
});

test("a failure before the first step names the manifest fetch and writes the log", async () => {
  const w = world();
  w.deps.manifest = async () => {
    throw new Error("no graduated core release is published yet: name one with --release");
  };
  expect(await install(w.deps, FLAGS)).toBe(1);
  const failed = w.out.filter((l) => l.startsWith("install failed at "));
  expect(failed.length).toBe(1);
  expect(failed[0]).toContain("fetching the release");
  expect(failed[0]).toContain("no graduated core release");
  expect(failed[0]).toContain(w.deps.logFile ?? "");
});

test("a setup-link failure through the kernel keeps its whole output in the log, not the one-line truncation", async () => {
  const w = world();
  const cause = `EACCES: provisioning the vault files ${"detail ".repeat(80)}the end of the cause`;
  w.deps.kernel = async () => {
    throw new CommandFailed("aidenhq setup-link", { code: 1, out: "", err: `Pulling fs layer: ${"progress ".repeat(80)}\n${cause}` });
  };
  expect(await install(w.deps, FLAGS)).toBe(1);
  const failed = w.out.filter((l) => l.startsWith("install failed at "));
  expect(failed.length).toBe(1);
  expect(failed[0]).toContain("setup link");
  expect(failed[0]).toContain("the end of the cause");
  expect(failed[0]).toContain("…");
  const log = readFileSync(w.deps.logFile ?? "", "utf8");
  expect(log).toContain("progress progress progress");
  expect(log).toContain(cause.trim());
});

test("a failed log write never masks the original error, and the line says the log could not be written", async () => {
  const w = world();
  w.deps.logFile = "/dev/null/nope/aidenhq-install.log";
  w.deps.kernel = async () => {
    throw new Error("setup-link failed");
  };
  expect(await install(w.deps, FLAGS)).toBe(1);
  const failed = w.out.filter((l) => l.startsWith("install failed at "));
  expect(failed.length).toBe(1);
  expect(failed[0]).toContain("setup link");
  expect(failed[0]).toContain("setup-link failed");
  expect(failed[0]).toContain("could not write it");
});

test("a failed upgrade the state machine records writes its step, its reason and the full command output to the log", async () => {
  const w = world();
  const long = `Pulling fs layer: ${"progress ".repeat(80)}`;
  w.host.pull = async () => {
    throw new CommandFailed("pulling ghcr.io/aiden-hq/aidenhq:x", { code: 1, out: long, err: "EACCES: provisioning the vault files" });
  };
  expect(await install(w.deps, FLAGS)).toBe(1);
  const line = w.out.find((l) => l.startsWith("install did not finish"));
  expect(line).toContain("EACCES: provisioning the vault files");
  expect(line).toContain(w.deps.logFile ?? "");
  const log = readFileSync(w.deps.logFile ?? "", "utf8");
  expect(log).toContain("release");
  expect(log).toContain("EACCES: provisioning the vault files");
  expect(log).toContain("progress progress progress");
});

test("Restart and SelfUpdated propagate out of install untouched", async () => {
  const restart = world();
  restart.deps.kernel = async () => {
    throw new Restart("the updater replaced itself for core-2026.12.20");
  };
  await expect(install(restart.deps, FLAGS)).rejects.toBeInstanceOf(Restart);

  const selfUpdated = world();
  selfUpdated.deps.manifest = async () => {
    throw new SelfUpdated("the updater replaced itself for core-2026.12.20");
  };
  await expect(install(selfUpdated.deps, FLAGS)).rejects.toBeInstanceOf(SelfUpdated);
});

test("the install log is 0600 when created and keeps the failing command's whole output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-install-log-"));
  const path = join(dir, "aidenhq-install.log");
  expect(appendInstallLog("line one\n", path)).toBeNull();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, "utf8")).toBe("line one\n");
  // The default path is the design's, and a path that cannot be written reports its error without throwing.
  expect(INSTALL_LOG).toBe("/var/log/aidenhq-install.log");
  expect(appendInstallLog("x", "/dev/null/nope/log")).toContain("ENOTDIR");
});
