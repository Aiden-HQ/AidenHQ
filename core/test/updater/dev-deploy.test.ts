// `aidenhq-updater update --build <sha>` (docs/design/dev-deploy.md), driven through the owner's verb `ownerVerb` over temp folders: a
// commit built here into a release-format manifest runs the release's own phases, a host on a dev build is held from every automatic
// update, and the next explicit release returns it to the line. GitHub, Docker and the systemd unit are fakes; the run's Host is the
// fake world.ts one. State goes through the real file store, so a dev manifest round-trips through state.json.
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi, fileStore, github, installedUpdater, ownerVerb, resume, runUpgrade, runningOf, wire, type CoreManifest, type Paths, type UpdaterState } from "../../src/updater/index.ts";
import { fakeVerify, servedBundle } from "./signed-world.ts";
import { fakeHost, h, manifest, PREVIOUS, sha256, source, state } from "./world.ts";

type Opts = NonNullable<Parameters<typeof ownerVerb>[2]>;
type Exec = NonNullable<Opts["exec"]>;
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// Product history: each commit contains every earlier one (main is linear here).
const C1 = h("1", 40); // PREVIOUS's kernel
const DEV_A = h("a", 40);
const DEV_B = h("b", 40);
const DEV_C = h("e", 40);
const LATER = h("c", 40);
const ORDER = [C1, DEV_A, DEV_B, DEV_C, LATER];
const RELEASE = manifest({ release: "core-2026.12.21", kernel: LATER, schema: 19, min_from: PREVIOUS.release });
const OLD = manifest({ release: "core-2026.12.14", kernel: C1, schema: 19 });
const STOP = manifest({ release: "core-2026.12.15", kernel: DEV_B, schema: 19 });
const ARCH = process.arch === "arm64" ? "linux-arm64" : "linux-amd64";
const BUN = `oven/bun:1.4.5@sha256:${h("b")}`;
/** The updater a compile in the pinned Bun image writes: it passes the self-update's selftest. */
const COMPILED = "#!/bin/sh\nexit 0\n";

type TreeEntry = { path: string; type: string; sha: string };
/** The updater's compiled source at a commit: `updater` is one compiled file's blob sha, `inventory` release-images.json's. */
const sourceTree = (updater: string, inventory = h("4", 40)): TreeEntry[] => [
  { path: "core/bin/updater.ts", type: "blob", sha: h("1", 40) },
  { path: "core/src/kinds/index.ts", type: "blob", sha: h("2", 40) },
  { path: "core/src/updater/dev-build.ts", type: "blob", sha: updater },
  { path: "core/src/updater/release-images.json", type: "blob", sha: inventory },
  { path: "core/launcher/computer-net.sh", type: "blob", sha: h("8", 40) },
];
/** Each commit's tree: only DEV_C changes updater source; DEV_B changes the inventory, which the build reads itself. */
const TREES: Record<string, TreeEntry[]> = {
  [C1]: sourceTree(h("3", 40)),
  [DEV_A]: sourceTree(h("3", 40)),
  [DEV_B]: sourceTree(h("3", 40), h("5", 40)),
  [DEV_C]: sourceTree(h("6", 40)),
  [LATER]: sourceTree(h("3", 40)),
};
type Github = { truncated?: string[]; trees?: Record<string, TreeEntry[]>; stable?: { newest: string | null; stops?: string[] }; manifests?: Record<string, unknown>; /** Manifests served as plain files only, with no signature bundle. */ unsigned?: Record<string, unknown> };
/** GitHub as the worker reads it: compare by the order above, ci-required green, each commit's tree, the distro manifest, the tarball. */
function fakeGithub(o: Github = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const cmp = url.match(/compare\/([0-9a-f]+|main)\.\.\.([0-9a-f]+|main)$/);
    if (cmp) {
      const at = (r: string) => (r === "main" ? ORDER.length : ORDER.indexOf(r));
      const [a, b] = [at(cmp[1] ?? ""), at(cmp[2] ?? "")];
      return Response.json({ status: a < 0 || b < 0 ? "diverged" : a === b ? "identical" : b > a ? "ahead" : "behind" });
    }
    if (url.includes("/check-runs")) return Response.json({ check_runs: [{ status: "completed", conclusion: "success", started_at: "2026-12-10T00:00:00Z" }] });
    const treeAt = url.match(/\/git\/trees\/([0-9a-f]{40})\?recursive=1$/);
    if (treeAt) {
      const sha = treeAt[1] ?? "";
      return Response.json({ truncated: o.truncated?.includes(sha) ?? false, tree: o.trees?.[sha] ?? TREES[sha] ?? [] });
    }
    // Only the signature bundles count; a plain file beside them (or alone, `unsigned`) is never read.
    const bundle = servedBundle(url, {
      channel: JSON.stringify({ newest: o.stable?.newest ?? null, stops: o.stable?.stops ?? [] }),
      release: (name) => (o.manifests?.[name] !== undefined ? JSON.stringify(o.manifests[name]) : name === PREVIOUS.release ? JSON.stringify(PREVIOUS) : undefined),
    });
    if (bundle) return bundle;
    // A cut release is published once its manifest is an asset of the release (fetchPublished reads it).
    const asset = url.match(/aidenhq-distro\/releases\/download\/([^/]+)\/\1\.json$/);
    if (asset) return o.manifests?.[asset[1] ?? ""] !== undefined || asset[1] === PREVIOUS.release ? new Response("{}") : new Response("", { status: 404 });
    const plain = url.match(/aidenhq-distro\/main\/core\/releases\/([^/]+)\.json$/);
    if (plain && o.unsigned?.[plain[1] ?? ""] !== undefined) return Response.json(o.unsigned[plain[1] ?? ""]);
    if (url.endsWith(".tar.gz")) return new Response("tarball");
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

type Docker = { classic?: boolean; foreign?: Record<string, unknown>; noSchema?: boolean; noInventory?: boolean };
/** Docker and tar as the build drives them: the tarball unpacks a product tree, a build tags an id, and the containerd store
 *  resolves the official name at that id (the classic store does not). Anything else answers empty and ok. */
function fakeDocker(o: Docker = {}) {
  const ids = new Map<string, string>();
  const built: string[] = [];
  const calls: string[][] = [];
  const run: Exec = async (argv) => {
    calls.push(argv);
    const ok = (out: string) => ({ code: 0, out, err: "" });
    if (argv[0] === "tar") {
      const src = argv[argv.indexOf("-C") + 1] ?? "";
      for (const f of ["core/Dockerfile", "core/modules/monitoring/prometheus/Dockerfile"]) {
        mkdirSync(join(src, f, ".."), { recursive: true });
        writeFileSync(join(src, f), f === "core/Dockerfile" ? `FROM ${BUN} AS base\nFROM base\n` : "FROM x\n");
      }
      const pins = { images: { postgres: PREVIOUS.images.postgres, caddy: PREVIOUS.images.caddy }, foreign: o.foreign ?? { monitoring: { services: { prometheus: { image: "monitoring-prometheus" } } } } };
      writeFileSync(join(src, "core/release-pins.json"), JSON.stringify(pins));
      if (!o.noInventory) {
        mkdirSync(join(src, "core/src/updater"), { recursive: true });
        writeFileSync(join(src, "core/src/updater/release-images.json"), JSON.stringify([
          { key: "aidenhq", file: "core/Dockerfile", ctx: ".", repo: "ghcr.io/aiden-hq/aidenhq" },
          { key: "monitoring-prometheus", file: "core/modules/monitoring/prometheus/Dockerfile", ctx: "core/modules/monitoring/prometheus", repo: "ghcr.io/aiden-hq/monitoring-prometheus" },
          { key: "voice-whisper", file: "core/modules/voice/whisper/Dockerfile", ctx: "core/modules/voice/whisper", repo: "ghcr.io/aiden-hq/voice-whisper" },
        ]));
      }
      return ok("");
    }
    if (argv[1] === "image" && argv[2] === "inspect") {
      const ref = argv.at(-1) ?? "";
      if (argv.includes("{{.Size}}")) return ok("1000");
      const tagged = ids.get(ref);
      if (tagged) return ok(tagged);
      const byDigest = [...ids.values()].includes(ref.split("@")[1] ?? "");
      return byDigest && !o.classic ? ok(ref.split("@")[1] ?? "") : { code: 1, out: "", err: "No such image" };
    }
    if (argv[1] === "run") return o.noSchema ? { code: 125, out: "", err: "no such entrypoint" } : ok("19\n");
    return ok("");
  };
  const compiled: string[][] = [];
  /** Every streamed step in order: an image's tag, or `compile`. */
  const steps: string[] = [];
  const stream = async (argv: string[], cwd = "") => {
    calls.push(argv);
    if (argv[1] === "run") {
      // The updater compiled in the pinned Bun image, into the mounted source.
      compiled.push(argv);
      steps.push("compile");
      const out = /--outfile \/src\/(\S+)/.exec(argv.at(-1) ?? "")?.[1] ?? "";
      writeFileSync(join(cwd, out), COMPILED);
      return 0;
    }
    const tag = argv[argv.indexOf("--tag") + 1] ?? "";
    built.push(tag);
    steps.push(tag);
    ids.set(tag, `sha256:${h(String(ids.size + 1))}`);
    return 0;
  };
  return { run, stream, built, calls, compiled, steps };
}

function world(at: UpdaterState | null, o: Docker & Github & { digest?: string; installedDigest?: string; stops?: string[]; releases?: CoreManifest[]; sleep?: () => Promise<void> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dev-deploy-"));
  roots.push(root);
  const paths: Paths = { opt: join(root, "opt"), data: join(root, "data"), secrets: join(root, "data/secrets"), dumps: join(root, "data/dumps"), run: join(root, "run") };
  for (const d of Object.values(paths)) mkdirSync(d, { recursive: true });
  const dir = join(root, "state");
  mkdirSync(dir);
  const store = fileStore(dir);
  if (at) writeFileSync(join(dir, "state.json"), JSON.stringify(at));
  const log: string[] = [];
  const host = fakeHost(log, { ...(o.digest ? { digest: o.digest } : {}), ...(o.installedDigest ? { installedDigest: o.installedDigest } : {}) });
  const docker = fakeDocker(o);
  // A dev build's self-update is the wired one (digest check, selftest, rename) over the file the build compiled.
  const bin = join(root, "aidenhq-updater");
  writeFileSync(bin, "the installed updater", { mode: 0o755 });
  const devBuilds = join(paths.data, "dev-builds");
  const release = host.selfReplace;
  host.selfReplace = async (r, sum) => {
    if (!r.startsWith("dev-")) return release(r, sum);
    log.push("selfReplace");
    await wire({ ...opts(), bin }).host.selfReplace(r, sum);
    host.digest = host.binary = sum;
  };
  const manifests = { ...Object.fromEntries([PREVIOUS, RELEASE, OLD, STOP, ...(o.releases ?? [])].map((m) => [m.release, m])), ...o.manifests };
  const stops: string[] = o.stops ?? [];
  const opts = (): Opts => ({
    paths, dir, say: () => undefined, source: source({ channel: { newest: o.stable?.newest ?? RELEASE.release, stops: o.stable?.stops ?? stops }, manifests }), fetch: fakeGithub(o), verify: fakeVerify, stream: docker.stream, updateHost: host,
    statfs: () => ({ blocks: 1e9, bfree: 1e9, bavail: 1e9, bsize: 4096 }),
    sleep: o.sleep ?? (async () => undefined),
    // The service restart of a self-update: the service finds the recorded run and resumes it.
    exec: async (argv, x) => (argv[0] === "systemctl" && argv[1] === "restart" ? (await resume(host, store), { code: 0, out: "", err: "" }) : docker.run(argv, x)),
  });
  /** The worker the unit runs (`AIDENHQ_UPDATE_WORKER=1`): its stdout lines, its stderr, its exit code. */
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const [log0, error0] = [console.log, console.error];
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    process.env.AIDENHQ_UPDATE_WORKER = "1";
    try {
      return { code: await ownerVerb("update", args, opts()), lines: out, err: err.join("\n") };
    } finally {
      delete process.env.AIDENHQ_UPDATE_WORKER;
      [console.log, console.error] = [log0, error0];
    }
  };
  return { root, dir, store, host, log, docker, run, stops, opts, paths, bin, devBuilds };
}

const ON_PREVIOUS = state("good", { to: PREVIOUS, from: null, settled: true, origin: "install" });
const devName = (sha: string) => `dev-${sha.slice(0, 12)}`;

test("a dev build runs the release's phases, holds the host from automatic updates, and a later release returns it", async () => {
  const w = world(ON_PREVIOUS);
  const first = await w.run("--build", DEV_A);
  expect(first.code).toBe(0);
  expect(first.lines.at(-1)).toBe(`${devName(DEV_A)}: good`);
  expect(first.lines.at(-2)).toMatch(/^phase timings: verified \d+ s, preflight \d+ s, pulled \d+ s, draining \d+ s, stopped \d+ s, dumped \d+ s, migrated \d+ s, started \d+ s, prepared \d+ s, reopening \d+ s, good \d+ s; total \d+ s, board dark \d+ s$/);
  // The local images, by their official names at the local digests, plus the pins; the updater is the running one.
  const s = (await w.store.read()) as UpdaterState;
  expect(s.to).toMatchObject({ release: devName(DEV_A), kernel: DEV_A, base: PREVIOUS.release, updater_kernel: C1, schema: 19, min_from: null });
  expect(s.to.images.aidenhq).toMatch(/^ghcr\.io\/aiden-hq\/aidenhq@sha256:[0-9a-f]{64}$/);
  expect(s.to.images.postgres).toBe(PREVIOUS.images.postgres);
  expect(w.docker.built).toEqual([`ghcr.io/aiden-hq/aidenhq:${devName(DEV_A)}`, `ghcr.io/aiden-hq/monitoring-prometheus:${devName(DEV_A)}`]);
  // Its updater source is the installed binary's: nothing is compiled or replaced.
  expect(w.docker.compiled).toEqual([]);
  expect(w.log).not.toContain("selfReplace");
  expect(JSON.parse(readFileSync(join(w.paths.data, "dev-builds", `${devName(DEV_A)}.json`), "utf8")).release).toBe(s.to.release);
  // The release phases ran, in order: dump, migration, held start, reopen.
  expect(w.log.filter((l) => /^(dump|migrate|up|prepared|heldChecks|open)/.test(l))).toEqual(["dump", "migrate", `up ${s.to.release}`, "prepared", `heldChecks ${s.to.release}`, `open ${s.to.release}`, `up ${s.to.release}`]);

  // Nothing automatic moves it: the kernel's night (and Update now) is refused.
  await expect(runUpgrade(w.host, w.store, RELEASE, { origin: "kernel", manifestSha256: h("9") })).rejects.toThrow(`this host runs the dev build ${s.to.release}`);

  // The same commit again does nothing; a dev build on top of a dev build carries the base release.
  const again = await w.run("--build", DEV_A);
  expect(again).toMatchObject({ code: 0, lines: [`${s.to.release} already runs ${DEV_A.slice(0, 12)}: nothing to do (--force re-runs it)`] });
  expect((await w.run("--build", DEV_B)).code).toBe(0);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: devName(DEV_B), base: PREVIOUS.release }, from: { release: s.to.release } });

  // A release that does not contain the dev commit is refused (its migrations may be behind); a later one, whose min_from the
  // dev build's base meets, returns the host to the release line.
  const old = await w.run(OLD.release);
  expect(old.code).toBe(1);
  expect(old.err).toContain("does not contain the running");
  expect((await w.run(RELEASE.release)).lines.at(-1)).toBe(`${RELEASE.release}: good`);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: RELEASE.release }, from: { release: devName(DEV_B) } });
  // Back on the line: nothing about dev builds is left in the retry record.
  expect(await w.store.retries()).toEqual({});
});

test("every image build of a dev build carries the run's UTC ISO week as SECURITY_REFRESH", async () => {
  const refreshOf = (argv: string[]) => {
    const at = argv.findIndex((a) => a.startsWith("SECURITY_REFRESH="));
    return at > 0 && argv[at - 1] === "--build-arg" ? argv[at] : undefined;
  };
  try {
    setSystemTime(new Date("2026-12-31T12:00:00Z")); // ISO week 2026-W53, past the calendar year end
    const w = world(ON_PREVIOUS);
    // The week is read once for the run: every image of the build shares it even if the clock crosses into the next week mid-build.
    let crossed = false;
    const build = w.docker.stream;
    w.docker.stream = async (argv, cwd) => {
      const code = await build(argv, cwd);
      if (!crossed && argv[1] === "build") (crossed = true), setSystemTime(new Date("2027-01-04T00:00:00Z"));
      return code;
    };
    expect((await w.run("--build", DEV_A)).code).toBe(0);
    const builds = w.docker.calls.filter((c) => c[1] === "build");
    expect(builds.map(refreshOf)).toEqual(["SECURITY_REFRESH=2026-W53", "SECURITY_REFRESH=2026-W53"]);
    // The aidenhq image keeps its revision label and build arg alongside the refresh.
    expect(builds[0]).toContain(`org.opencontainers.image.revision=${DEV_A}`);
    expect(builds[0]).toContain(`REVISION=${DEV_A}`);
    expect(builds[1]).not.toContain(`REVISION=${DEV_A}`);
    // The next ISO week builds with its own value.
    setSystemTime(new Date("2027-01-04T00:00:00Z")); // ISO week 2027-W01, the new year's first week
    const n = world(ON_PREVIOUS);
    expect((await n.run("--build", DEV_A)).code).toBe(0);
    expect(n.docker.calls.filter((c) => c[1] === "build").map(refreshOf)).toEqual(["SECURITY_REFRESH=2027-W01", "SECURITY_REFRESH=2027-W01"]);
  } finally {
    setSystemTime();
  }
});

test("a dev build whose commit changes the updater's source compiles that updater, installs it by the self-update, and completes", async () => {
  const w = world(ON_PREVIOUS);
  const out = await w.run("--build", DEV_C);
  expect(out.code).toBe(0);
  expect(out.lines.at(-1)).toBe(`${devName(DEV_C)}: good`);
  // Compiled once, for this host's architecture, in the Bun image the commit's own core/Dockerfile pins.
  expect(w.docker.compiled).toHaveLength(1);
  expect(w.docker.compiled[0]).toContain(BUN);
  expect(w.docker.compiled[0]?.at(-1)).toContain(`--target=${ARCH === "linux-arm64" ? "bun-linux-arm64" : "bun-linux-x64"}`);
  // After every image: its `bun install` never lands in an image's build context.
  expect(w.docker.steps).toEqual([...w.docker.built, "compile"]);
  // The manifest names the compiled binary's digest and its own commit; the run's self-update installed it and carried on.
  const digest = `sha256:${sha256(COMPILED)}`;
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: devName(DEV_C), updater_kernel: DEV_C, updater: { [ARCH]: digest } } });
  expect(w.log).toContain("selfReplace");
  expect(out.lines).toContain("the updater replaced itself; its service carries the update on");
  expect(readFileSync(w.bin, "utf8")).toBe(COMPILED);
  expect(readFileSync(`${w.bin}.prev`, "utf8")).toBe("the installed updater");
  // The compiled file is gone once installed; the manifest stays.
  expect(existsSync(join(w.devBuilds, `${devName(DEV_C)}-aidenhq-updater-${ARCH}`))).toBe(false);
  expect(existsSync(join(w.devBuilds, `${devName(DEV_C)}.json`))).toBe(true);
});

test("a compiled updater whose bytes no longer match the manifest's digest is refused: nothing is switched", async () => {
  const w = world(ON_PREVIOUS);
  const replace = w.host.selfReplace;
  w.host.selfReplace = async (r, sum) => {
    writeFileSync(join(w.devBuilds, `${r}-aidenhq-updater-${ARCH}`), "#!/bin/sh\necho tampered\n");
    return replace(r, sum);
  };
  const out = await w.run("--build", DEV_C);
  expect(out.code).toBe(1);
  const s = (await w.store.read()) as UpdaterState;
  expect(s).toMatchObject({ phase: "failed", to: { release: devName(DEV_C) } });
  expect(s.why).toContain("the new updater is sha256:");
  expect(runningOf(s)?.release).toBe(PREVIOUS.release);
  expect(readFileSync(w.bin, "utf8")).toBe("the installed updater");
  expect(w.log.filter((l) => /^(dump|migrate|up )/.test(l))).toEqual([]);
});

test("an installed updater no manifest names (installed by hand) is replaced by the one compiled from the commit", async () => {
  const w = world(ON_PREVIOUS, { digest: `sha256:${h("f")}` });
  const out = await w.run("--build", DEV_A);
  expect(out.code).toBe(0);
  expect(w.docker.compiled).toHaveLength(1);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: devName(DEV_A), updater_kernel: DEV_A, updater: { [ARCH]: `sha256:${sha256(COMPILED)}` } } });
  expect(readFileSync(w.bin, "utf8")).toBe(COMPILED);
});

test("a dev build resolves its installed binary from its base release, not its own dev commit", async () => {
  // DEV_A's tree matches DEV_C's updater source, C1's does not: a binary resolved from DEV_A would compile nothing.
  const devA = manifest({ release: devName(DEV_A), kernel: DEV_A, schema: 19, base: PREVIOUS.release });
  const w = world(state("good", { to: devA, from: PREVIOUS, settled: true }), { trees: { ...TREES, [DEV_A]: sourceTree(h("6", 40)) } });
  expect((await w.run("--build", DEV_C)).code).toBe(0);
  expect(w.docker.compiled).toHaveLength(1);
  expect(await w.store.read()).toMatchObject({ to: { release: devName(DEV_C), updater_kernel: DEV_C } });
});

test("a newer updater installed without a release change can build an older commit (the restore path)", async () => {
  const arch = process.arch === "arm64" ? "linux-arm64" : "linux-amd64";
  const newer = manifest({ release: "core-2026.12.30", kernel: LATER, schema: 19, updater: { ...PREVIOUS.updater, [arch]: `sha256:${h("7")}` } });
  const w = world(ON_PREVIOUS, { digest: `sha256:${h("7")}`, stable: { newest: newer.release }, manifests: { [newer.release]: newer } });
  const out = await w.run("--build", DEV_C);
  expect(out.code).toBe(0);
  expect(await w.store.read()).toMatchObject({ to: { release: devName(DEV_C), updater_kernel: LATER } });
  expect(w.docker.compiled).toEqual([]);
});

test("the installed updater is resolved only from signed manifests: a plain file on main names nothing", async () => {
  const newer = manifest({ release: "core-2026.12.30", kernel: LATER, schema: 19, updater: { ...PREVIOUS.updater, [ARCH]: `sha256:${h("7")}` } });
  const digest = `sha256:${h("7")}`;
  const signed = github(fakeGithub({ stable: { newest: newer.release }, manifests: { [newer.release]: newer } }), { verify: fakeVerify });
  expect(await installedUpdater(signed, PREVIOUS, digest, ARCH)).toBe(LATER);
  const plain = github(fakeGithub({ stable: { newest: newer.release }, unsigned: { [newer.release]: newer } }), { verify: fakeVerify });
  expect(await installedUpdater(plain, PREVIOUS, digest, ARCH)).toBeNull();
});

test("a dev build refuses before building when its installed updater was already replaced", async () => {
  const w = world(ON_PREVIOUS, { installedDigest: `sha256:${h("9")}` });
  const out = await w.run("--build", DEV_A);
  expect(out.code).toBe(1);
  expect(out.err).toContain("installed updater was replaced");
  expect(w.docker.calls.filter((c) => c[0] === "tar" || c[1] === "build")).toEqual([]);
});

test("a dev build refuses a worker whose installed updater was replaced while it built", async () => {
  const w = world(ON_PREVIOUS);
  const build = w.docker.stream;
  w.docker.stream = async (argv) => {
    // Another update renames a new binary over the path while this worker builds: /proc/self/exe stays the old one.
    w.host.binary = `sha256:${h("9")}`;
    return build(argv);
  };
  const out = await w.run("--build", DEV_A);
  expect(out.code).toBe(1);
  expect(out.err).toContain("installed updater was replaced");
  expect(out.err).toContain(`--build ${DEV_A}`);
  // The run was never bound: the previous release's state is untouched.
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: PREVIOUS.release } });
});

test("a rolled-back update's installed binary resolves from its recorded target", async () => {
  const arch = process.arch === "arm64" ? "linux-arm64" : "linux-amd64";
  // A release neither the channel newest nor a stop, failed after its binary replaced this host's, then rolled back.
  const failed = manifest({ release: "core-2026.12.18", kernel: C1, schema: 19, updater: { ...PREVIOUS.updater, [arch]: `sha256:${h("9")}` } });
  const w = world(state("failed", { to: failed, from: PREVIOUS, last: "pulled" }), { digest: `sha256:${h("9")}`, releases: [failed] });
  const out = await w.run("--build", DEV_A);
  expect(out.code).toBe(0);
  expect(await w.store.read()).toMatchObject({ to: { release: devName(DEV_A), updater_kernel: C1 } });
});

test("a truncated tree refuses a dev build", async () => {
  const w = world(ON_PREVIOUS, { truncated: [C1] });
  const out = await w.run("--build", DEV_A);
  expect(out.code).toBe(1);
  expect(out.err).toContain("truncated");
  expect(w.docker.calls.filter((c) => c[0] === "tar" || c[1] === "build")).toEqual([]);
});

test("--force re-runs the running dev build without building it again; a release's own commit is re-run as that release", async () => {
  const w = world(ON_PREVIOUS);
  await w.run("--build", DEV_A);
  const built = w.docker.built.length;
  const forced = await w.run("--build", DEV_A, "--force");
  expect(forced.code).toBe(0);
  expect(w.docker.built.length).toBe(built);
  expect(await w.store.read()).toMatchObject({ phase: "good", force: true, to: { release: devName(DEV_A) } });
  const r = world(ON_PREVIOUS);
  const refused = await r.run("--build", C1, "--force");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain(`is ${PREVIOUS.release}'s commit: re-run it with \`aidenhq-updater update ${PREVIOUS.release} --force\``);
  expect((await r.run("--build", C1)).lines).toEqual([`${PREVIOUS.release} already runs ${C1.slice(0, 12)}: nothing to do (--force re-runs it)`]);
});

test("a release already running is a no-op; --force re-runs it", async () => {
  const w = world(state("good", { to: RELEASE, from: PREVIOUS, settled: true }));
  expect((await w.run(RELEASE.release)).lines).toEqual([`${RELEASE.release} already runs here: nothing to do (--force re-runs it)`]);
  expect(w.log).toEqual([]);
  expect((await w.run(RELEASE.release, "--force")).code).toBe(0);
  expect(await w.store.read()).toMatchObject({ phase: "good", force: true });
});

test("a second request queues behind an unfinished update and runs once it has settled", async () => {
  // The wait between polls is where the first update finishes.
  const dir: { store?: ReturnType<typeof fileStore> } = {};
  const w = world(state("pulled", { to: RELEASE, from: PREVIOUS }), { sleep: async () => void (await dir.store?.write(state("good", { to: PREVIOUS, from: null, settled: true }))) });
  dir.store = w.store;
  const out = await w.run("--build", DEV_A);
  expect(out.lines).toContain(`queued: the update to ${RELEASE.release} is unfinished (pulled); this update runs once it is done`);
  expect(out.lines.at(-1)).toBe(`${devName(DEV_A)}: good`);
});

test("a build refuses what it cannot run: off main, the classic image store, module images it neither builds nor pins", async () => {
  // Source provenance: an off-main commit is refused before any command runs, so nothing is downloaded, unpacked or built.
  const off = world(ON_PREVIOUS);
  expect((await off.run("--build", h("f", 40))).err).toContain("is not on Aiden-HQ/AidenHQ main");
  expect(off.docker.calls.filter((c) => c[0] === "tar" || c[1] === "build")).toEqual([]);
  expect(off.docker.built).toEqual([]);
  expect((await world(ON_PREVIOUS, { classic: true }).run("--build", DEV_A)).err).toContain("dev builds need Docker's containerd image store");
  expect((await world(ON_PREVIOUS, { foreign: { voice: { services: { whisper: { image: "voice-whisper" } } } } }).run("--build", DEV_A)).err).toContain("module images it neither builds nor pins: voice-whisper");
  const bad = await world(ON_PREVIOUS).run("--build", "abc");
  expect(bad).toMatchObject({ code: 1 });
  expect(bad.err).toContain("--build needs a full 40-hex product sha");
});

test("a clean server rebuilds a dev build's commit on its base release, honouring the release line's stops", async () => {
  // A clean server, after `install --release <base>`, once the line has a required stop cut after the dev commit (the rebuild does
  // not jump it): the rebuild leaves it running the dump's own release and commit.
  const fresh = world(ON_PREVIOUS, { stops: [RELEASE.release] });
  expect((await fresh.run("--build", DEV_A)).code).toBe(0);
  expect(runningOf((await fresh.store.read()) as UpdaterState)).toMatchObject({ release: devName(DEV_A), kernel: DEV_A, base: PREVIOUS.release });
  // A stop the commit contains is still a stop.
  const behind = await world(ON_PREVIOUS, { stops: [STOP.release] }).run("--build", DEV_B);
  expect(behind.err).toContain(`the release line's required stop ${STOP.release} is ahead of this host`);
  // The clean server on an older stop rebuilds the commit all the same.
  const onStop = world(state("good", { to: OLD, from: null, settled: true, origin: "install" }));
  expect((await onStop.run("--build", DEV_A)).code).toBe(0);
  expect(runningOf((await onStop.store.read()) as UpdaterState)).toMatchObject({ release: devName(DEV_A), kernel: DEV_A });
});

test("a dev build whose commit contains a required stop has passed it: later releases and builds take it from there", async () => {
  // Our EX44 (2026-12-13): a dev build on top of the release before a stop, whose commit contains the stop's commit (DEV_B holds
  // DEV_A here), was refused every way forward. The stop itself does not contain the dev build, so it stays refused.
  const PASSED = manifest({ release: "core-2026.12.15", kernel: DEV_A, schema: 19 });
  const NEXT = manifest({ release: "core-2026.12.16", kernel: LATER, schema: 19, min_from: PASSED.release });
  const onDev = async () => {
    const w = world(ON_PREVIOUS, { releases: [PASSED, NEXT] });
    expect((await w.run("--build", DEV_B)).code).toBe(0);
    w.stops.push(PASSED.release);
    return w;
  };
  const w = await onDev();
  expect(runningOf((await w.store.read()) as UpdaterState)).toMatchObject({ release: devName(DEV_B), base: PREVIOUS.release });
  expect((await w.run(PASSED.release)).err).toContain(`${PASSED.release} (${DEV_A.slice(0, 12)}) does not contain the running ${devName(DEV_B)}`);
  // The next release, whose min_from is the stop: no stop is jumped, and its prerequisite is met.
  expect((await w.run(NEXT.release)).lines.at(-1)).toBe(`${NEXT.release}: good`);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: NEXT.release }, from: { release: devName(DEV_B) } });
  // A later dev build moves on the same way, and so does the installer naming the release.
  const b = await onDev();
  expect((await b.run("--build", LATER)).lines.at(-1)).toBe(`${devName(LATER)}: good`);
  const i = await onDev();
  const got = await wire(i.opts()).installDeps({ release: NEXT.release }).manifest(NEXT.release, { selfUpdate: false });
  expect(got).toMatchObject({ manifest: { release: NEXT.release }, reached: PASSED.release });
  expect(await runUpgrade(i.host, i.store, got.manifest, { origin: "install", manifestSha256: got.sha256, ...(got.reached ? { reached: got.reached } : {}) })).toMatchObject({ phase: "good" });

  // A dev build from before a stop has not passed it: the stop is still taken first, either way.
  const before = world(ON_PREVIOUS, { releases: [NEXT] });
  expect((await before.run("--build", DEV_A)).code).toBe(0);
  before.stops.push(STOP.release);
  expect((await before.run("--build", LATER)).err).toContain(`the release line's required stop ${STOP.release} is ahead of this host`);
  const later = manifest({ ...NEXT, min_from: STOP.release });
  const held = world(ON_PREVIOUS, { releases: [later] });
  expect((await held.run("--build", DEV_A)).code).toBe(0);
  held.stops.push(STOP.release);
  expect((await held.run(later.release)).err).toContain(`required stop ${STOP.release} comes before ${later.release}, and ${devName(DEV_A)} does not contain it`);
});

test("a self-update during the run: the service carries it on and the worker reports its end", async () => {
  const next = manifest({ ...RELEASE, updater: { "linux-amd64": `sha256:${h("7")}`, "linux-arm64": `sha256:${h("7")}` } });
  const w = world(ON_PREVIOUS, { releases: [next] });
  // The replaced binary is the release's: the service's resume finds its digest.
  w.host.selfReplace = async () => void (w.host.digest = `sha256:${h("7")}`);
  const out = await w.run(RELEASE.release);
  expect(out.lines).toContain("the updater replaced itself; its service carries the update on");
  expect(out.lines.at(-1)).toBe(`${RELEASE.release}: good`);
});

test("guards: the installer reruns the dev build, a forced other commit, a skipped stop, a failed schema probe; a re-run takes the installed updater", async () => {
  const w = world(ON_PREVIOUS);
  await w.run("--build", DEV_A);
  const dev = (await w.store.read())?.to as CoreManifest;
  // No update check offers anything to a dev build, and an installer rerun repairs the build it runs.
  const api = wire(w.opts());
  expect(await api.api.check()).toBeNull();
  expect((await api.newest(true)).manifest.release).toBe(dev.release);
  const other = { ...dev, release: devName(DEV_B), kernel: DEV_B };
  await expect(runUpgrade(w.host, w.store, other, { origin: "install", manifestSha256: h("9") })).rejects.toThrow(`${other.release} is a dev build: this path does not install a dev build`);
  expect((await w.run("--build", DEV_B, "--force")).err).toContain(`--force re-runs only the running build: ${DEV_B.slice(0, 12)} is not running`);
  // A release taken from a dev build may not jump a stop past the dev build's base either; the stop itself may be taken.
  w.stops.push(STOP.release);
  expect((await w.run(RELEASE.release)).err).toContain(`required stop ${STOP.release} comes before ${RELEASE.release}`);
  expect((await w.run(STOP.release)).lines.at(-1)).toBe(`${STOP.release}: good`);
  const skipped = world(ON_PREVIOUS, { stops: ["core-2026.12.14"] });
  expect((await skipped.run("--build", DEV_B)).err).toContain("the release line's required stop core-2026.12.14 is ahead of this host");
  expect((await world(ON_PREVIOUS, { noSchema: true }).run("--build", DEV_A)).err).toContain("does not say how many migrations it packages (exit 125): no such entrypoint");
  // The dev build recorded an updater since replaced (a release ran, then its dump was restored): the re-run binds the running one.
  const arch = process.arch === "arm64" ? "linux-arm64" : "linux-amd64";
  const r = world(state("good", { to: { ...dev, updater: { ...dev.updater, [arch]: `sha256:${h("7")}` } }, from: PREVIOUS, settled: true }));
  expect((await r.run("--build", DEV_A, "--force")).code).toBe(0);
  expect(r.log).not.toContain("selfReplace");
  expect((await r.store.read())?.to.updater[arch]).toBe(r.host.digest);
});

test("the command starts its worker in a transient systemd unit, and the worker is what runs the update", async () => {
  const w = world(ON_PREVIOUS);
  const out: string[] = [];
  const log0 = console.log;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    expect(await ownerVerb("update", [RELEASE.release, "--detach"], w.opts())).toBe(0);
  } finally {
    console.log = log0;
  }
  const start = w.docker.calls.find((c) => c[0] === "systemd-run") ?? [];
  expect(start).toContain("--setenv=AIDENHQ_UPDATE_WORKER=1");
  expect(start.slice(-3)).toEqual([process.execPath, "update", RELEASE.release]);
  expect(out[0]).toMatch(/^started aidenhq-update-\d+: follow it with/);
  expect(await w.store.read()).toMatchObject({ to: { release: PREVIOUS.release } });
});

test("a commit from before the inventory file builds from the updater's own copy", async () => {
  const w = world(ON_PREVIOUS, { noInventory: true });
  expect((await w.run("--build", DEV_A)).code).toBe(0);
  expect(w.docker.built.map((t) => t.split(":")[0])).toEqual(["ghcr.io/aiden-hq/aidenhq", "ghcr.io/aiden-hq/monitoring-prometheus"]);
});

test("a host on a dev build refuses the night's update and offers nothing on the socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev-hold-"));
  try {
    const dev = manifest({ release: `dev-${"a".repeat(12)}`, kernel: "a".repeat(40), schema: 19, base: PREVIOUS.release });
    writeFileSync(join(dir, "state.json"), JSON.stringify(state("good", { to: dev, from: PREVIOUS, settled: true })));
    const store = fileStore(dir);
    const next = manifest({ release: "core-2026.12.21", kernel: h("c", 40), schema: 19 });
    await expect(runUpgrade(fakeHost([]), store, next, { origin: "kernel", manifestSha256: h("9") })).rejects.toThrow(`this host runs the dev build ${dev.release}`);
    const api = createApi({ store, verify: async () => ({ manifest: next, sha256: h("9") }), selfUpdate: async () => { throw new Error("no updater binary to replace"); }, lock: async () => () => undefined, upgrade: async () => (await store.read())!, check: async () => null, settings: async () => ({ auto_update: true, timezone: "UTC" }), available: () => ({ release: next.release, kernel: next.kernel, manifest_sha256: h("9"), upgrade: "auto", notes: [], manifest: {} }), config: async () => ({ revision: "1", state: "applied" }), disk: async () => ({ free: 1, reserve: 1 }), moduleServices: async () => [], restart: async () => undefined });
    expect(await (await api.fetch(new Request("http://x/status"))).json()).toMatchObject({ running: dev.release, available: null, retry: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core/src/updater/release-images.json names real Dockerfiles, each image once", async () => {
  const root = join(import.meta.dir, "../../..");
  const list = (await Bun.file(join(root, "core/src/updater/release-images.json")).json()) as { key: string; file: string; ctx: string; repo: string }[];
  expect(new Set(list.map((i) => i.key)).size).toBe(list.length);
  expect(new Set(list.map((i) => i.repo)).size).toBe(list.length);
  for (const i of list) expect(existsSync(join(root, i.file)), `${i.key}: ${i.file}`).toBe(true);
});
