import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHost, fileStore, install, Restart, SelfUpdated, wire, type Exposure, type Paths } from "../../src/updater/index.ts";
import { toPersonProblem } from "../../src/text/index.ts";
import { PREVIOUS, fakeHost, manifest, memFs, state } from "./world.ts";

type InstallDeps = Parameters<typeof install>[0];
type InstallFlags = Parameters<typeof install>[1];
const SHA = "a".repeat(64);
const FLAGS: InstallFlags = { exposure: "local", oneClick: false, dryRun: false, uninstall: false };

function world(o: { exposure?: Exposure; routeFail?: string; running?: boolean; localFail?: boolean; verifyFail?: string } = {}) {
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
    setup: { packages: async () => (log.push("packages"), "/usr/bin/runsc"), dirs: () => void log.push("dirs"), unit: async (s) => void log.push(`unit ${s}`), removeUnit: async () => void log.push("removeUnit") },
    daemon: async (p) => void log.push(`daemon ${p}`),
    seed: async (x) => void log.push(x.firstRun ? "seed first-run" : "seed"),
    exposure: {
      recover: async () => void log.push("recover"),
      read: () => live,
      facts: async () => ({ tailnet: null, publicIPv4: "203.0.113.7" }),
      resolve: async (mode) => (mode === "public" ? { mode: "public", ip: "203.0.113.7" } : { mode: "local", lan: false }),
      switch: async (_prev, next) => (log.push(`switch ${next.mode}`), o.routeFail && next.mode !== "local" ? { ok: false, hop: o.routeFail, restored: true } : ((live = next), { ok: true, url: "x", notes: [] })),
      verify: async (e) => (o.verifyFail && e.mode !== "local" ? { ok: false, hop: o.verifyFail } : o.localFail && e.mode === "local" ? { ok: false, hop: "local: the kernel does not answer" } : e.mode === "public" ? { ok: true, url: "https://203.0.113.7", notes: [] } : { ok: true, url: e.mode === "local" && e.lan ? `http://${e.ip}:3121` : "http://localhost:3121", notes: [] }),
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
  const order = ["packages", "daemon /usr/bin/runsc", "dirs", "seed", "seed first-run", "bootstrap", "pull", "up core-2026.12.20", "prepared", "open core-2026.12.20", "ready", "unit true", "kernel setup-link"];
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
  expect(w.out.at(-1)).toContain("keep the tunnel open");
  expect(w.out.filter((l) => l.startsWith("AIDENHQ_PROGRESS=")).length).toBe(5);
  // Nothing to save: the master key is never shown or named (a backup opens with the owner's password).
  expect(w.out.some((l) => l.includes("master.key") || /master key/i.test(l))).toBe(false);
  expect(await install(w.deps, FLAGS)).toBe(0);
  // A release runs now: its vault holds auth_secret, and the rerun writes no file of it.
  expect(w.log.filter((l) => l === "seed first-run")).toHaveLength(1);
  expect((await w.store.read())?.phase).toBe("good");
});

test("the line beside the link says which device opens it: no tunnel for a Mac's VM, any device for a public address", async () => {
  const mac = world();
  expect(await install({ ...mac.deps, macVm: true }, FLAGS)).toBe(0);
  expect(mac.out.at(-1)).toBe("Open the link on this Mac. No SSH tunnel is needed.");
  expect(mac.out.some((l) => l.includes("ssh -N"))).toBe(false);
  const pub = world();
  expect(await install(pub.deps, { ...FLAGS, exposure: "public" })).toBe(0);
  expect(pub.out.at(-1)).toContain("any computer or phone");
});

test("a failed public route ends in local, names the hop and exits 0; --one-click exits 1", async () => {
  const w = world({ routeFail: "public: no certificate for 203.0.113.7 after 180 s" });
  expect(await install(w.deps, { ...FLAGS, exposure: "public" })).toBe(0);
  expect(w.out).toContain("AIDENHQ_EXPOSURE=local");
  expect(w.out.some((l) => l.includes("no certificate for 203.0.113.7"))).toBe(true);
  // The restored route is what is reported, and it was verified.
  expect(w.out).toContain("AIDENHQ_BOARD_URL=http://localhost:3121");
  expect(w.out.some((l) => l.startsWith("AIDENHQ_SETUP_URL=https://"))).toBe(false);
  // Never quiet: `aidenhq-updater status` carries an alert that names the hop.
  const alerts = await w.store.alerts();
  expect(alerts.filter((a) => a.text.includes("no certificate for 203.0.113.7") && a.text.includes("local only"))).toHaveLength(1);
  const one = world({ routeFail: "public: down" });
  expect(await install(one.deps, { ...FLAGS, exposure: "public", oneClick: true, setupTokenHash: "b".repeat(64) })).toBe(1);
  expect((await one.store.alerts()).some((a) => a.text.includes("public: down") && a.text.includes("without a fallback"))).toBe(true);
});

test("a rerun whose route fails keeps the board's configured exposure, names the hop and exits 1; it never moves to local", async () => {
  const tailnet: Exposure = { mode: "tailscale", name: "box.tail.ts.net", ip: "100.64.0.7" };
  const o: { verifyFail?: string } = {};
  const w = world({ exposure: tailnet });
  Object.defineProperty(w.deps.exposure, "verify", { value: async (e: Exposure) => (o.verifyFail ? { ok: false, hop: o.verifyFail } : { ok: true, url: e.mode === "tailscale" ? "https://box.tail.ts.net" : "http://localhost:3121", notes: [] }) });
  // An install that has run its release.
  await w.store.write(state("good", { to: manifest(), from: PREVIOUS, settled: true }));
  o.verifyFail = "tailscale: no certificate for box.tail.ts.net yet";
  expect(await install(w.deps, { ...FLAGS, exposure: "auto" })).toBe(1);
  expect(w.log.some((l) => l === "switch local")).toBe(false);
  expect(w.deps.exposure.read()).toEqual(tailnet);
  expect((await w.store.alerts()).some((a) => a.text.includes("no certificate for box.tail.ts.net") && a.text.includes("keeps its tailscale address"))).toBe(true);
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

test("a running release left in failed_forward runs its upgrade again even when it answers, and ends good", async () => {
  const w = world();
  await install(w.deps, FLAGS);
  const ran = w.log.filter((l) => l.startsWith("up ")).length;
  const good = await w.store.read();
  if (!good) throw new Error("no state after the install");
  await w.store.write(state("failed_forward", { to: good.to, from: good.from }));
  expect(await install(w.deps, FLAGS)).toBe(0);
  expect(w.log.filter((l) => l.startsWith("up ")).length).toBe(ran + 1);
  expect((await w.store.read())?.phase).toBe("good");
});

test("--one-click without the setup token's hash refuses before anything starts; a dry run never lets the manifest replace the updater", async () => {
  const w = world();
  expect(await install(w.deps, { ...FLAGS, oneClick: true })).toBe(1);
  expect(await install(w.deps, { ...FLAGS, oneClick: true, setupTokenHash: "xyz" })).toBe(1);
  expect(w.log).toEqual([]);
  await install(w.deps, { ...FLAGS, dryRun: true });
  expect(w.log).toEqual(["manifest selfUpdate=false"]);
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

test("an upgrade that ends failed keeps each failed command's whole output in the log", async () => {
  const w = world();
  const failing = dockerHost({ packages: async () => undefined, paths: { opt: "/nonexistent", data: "/nonexistent", secrets: "/nonexistent", dumps: "/nonexistent", run: "/nonexistent" }, exec: async () => ({ code: 1, out: "", err: "layer 3: connection reset by peer" }), pullBackoff: async () => undefined, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  const quiet = spyOn(console, "error").mockImplementation(() => undefined);
  w.deps.host.pull = (images) => failing.pull(images).finally(() => quiet.mockRestore());
  expect(await install(w.deps, FLAGS)).toBe(1);
  const log = readFileSync(w.deps.logFile ?? "", "utf8");
  expect(log).toContain("failed (exit 1)\nstderr:\nlayer 3: connection reset by peer");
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

test("a first install's rerun writes auth_secret again; once a release has run, the vault's own stands", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "seed-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const auth = join(paths.secrets, "auth_secret");
  const seed = (o: { firstRun: boolean }) => wire({ paths, dir: join(tmp, "state"), say: () => undefined }).installDeps({}).seed(o);
  try {
    await seed({ firstRun: true });
    const first = readFileSync(auth, "utf8");
    // Kept while it is there.
    await seed({ firstRun: true });
    expect(readFileSync(auth, "utf8")).toBe(first);
    // Provision took it in and pruned the file, then the first install rolled back to its empty database: the rerun makes one.
    rmSync(auth);
    await seed({ firstRun: true });
    expect(statSync(auth).size).toBeGreaterThan(0);
    // A release has run: the vault holds its own, and no file is made beside it.
    rmSync(auth);
    await seed({ firstRun: false });
    expect(existsSync(auth)).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("every alert an install's failed route raises names the condition, never a root command", async () => {
  const texts: string[] = [];
  const a = world({ routeFail: "public: no certificate" });
  await install(a.deps, { ...FLAGS, exposure: "public" });
  const b = world({ routeFail: "public: down" });
  await install(b.deps, { ...FLAGS, exposure: "public", oneClick: true, setupTokenHash: "b".repeat(64) });
  const c = world({ routeFail: "public: down", localFail: true });
  await install(c.deps, { ...FLAGS, exposure: "public" });
  for (const w of [a, b, c]) texts.push(...(await w.store.alerts()).map((x) => x.text));
  expect(texts.length).toBeGreaterThanOrEqual(3);
  for (const t of texts) expect([t, toPersonProblem(t)]).toEqual([t, null]);
});
