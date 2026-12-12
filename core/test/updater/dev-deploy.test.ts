// `aidenhq-updater update --build <sha>` (docs/design/dev-deploy.md): a commit built here into a release-format manifest runs the
// release's own phases, a host on a dev build is held from every automatic update, and the next explicit release returns it to
// the line. The worker queues, does nothing for the running target, and prints its phase timings. State goes through the real
// file store, so a dev manifest round-trips through state.json.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DumpRecord, buildDev, rebuildBase, createApi, isDev, releaseChoice, restoreRefusal, restoreSteps, runningOf, skippedStop, fileStore, forward, Refused, resume, runUpgrade, updateRequest, updateWorker, type CoreManifest, type DevDeps, type Exec, type UpdaterState, type WorkerDeps } from "../../src/updater/index.ts";
import { fakeHost, h, manifest, PREVIOUS, source, state } from "./world.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// Product history: each commit contains every earlier one (main is linear here).
const C1 = h("1", 40); // PREVIOUS's kernel
const DEV_A = h("a", 40);
const DEV_B = h("b", 40);
const LATER = h("c", 40);
const ORDER = [C1, DEV_A, DEV_B, LATER];
const RELEASE = manifest({ release: "core-2026.12.21", kernel: LATER, schema: 19, min_from: PREVIOUS.release });
const OLD = manifest({ release: "core-2026.12.14", kernel: C1, schema: 19 });

/** GitHub as the worker reads it: compare by the order above, ci-required green, the tarball. */
const github: typeof fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  const cmp = url.match(/compare\/([0-9a-f]+|main)\.\.\.([0-9a-f]+|main)$/);
  if (cmp) {
    const at = (r: string) => (r === "main" ? ORDER.length : ORDER.indexOf(r));
    const [a, b] = [at(cmp[1] ?? ""), at(cmp[2] ?? "")];
    return Response.json({ status: a < 0 || b < 0 ? "diverged" : a === b ? "identical" : b > a ? "ahead" : "behind" });
  }
  if (url.includes("/check-runs")) return Response.json({ check_runs: [{ status: "completed", conclusion: "success", started_at: "2026-12-10T00:00:00Z" }] });
  if (url.endsWith(".tar.gz")) return new Response("tarball");
  return new Response("", { status: 404 });
}) as typeof fetch;

type Docker = { classic?: boolean; foreign?: Record<string, unknown>; noSchema?: boolean; noInventory?: boolean };
/** Docker and tar as the build drives them: the tarball unpacks a product tree, a build tags an id, and the containerd store
 *  resolves the official name at that id (the classic store does not). */
function fakeDocker(o: Docker = {}): { run: Exec; stream: DevDeps["stream"]; built: string[] } {
  const ids = new Map<string, string>();
  const built: string[] = [];
  const run: Exec = async (argv) => {
    const ok = (out: string) => ({ code: 0, out, err: "" });
    if (argv[0] === "tar") {
      const src = argv[argv.indexOf("-C") + 1] ?? "";
      for (const f of ["core/Dockerfile", "core/modules/monitoring/prometheus/Dockerfile"]) {
        mkdirSync(join(src, f, ".."), { recursive: true });
        writeFileSync(join(src, f), "FROM x\n");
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
    throw new Error(`unexpected ${argv.join(" ")}`);
  };
  const stream: DevDeps["stream"] = async (argv) => {
    const tag = argv[argv.indexOf("--tag") + 1] ?? "";
    built.push(tag);
    ids.set(tag, `sha256:${h(String(ids.size + 1))}`);
    return 0;
  };
  return { run, stream, built };
}

function world(at: UpdaterState | null, o: Docker = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dev-deploy-"));
  roots.push(dir);
  const store = fileStore(dir);
  if (at) writeFileSync(join(dir, "state.json"), JSON.stringify(at));
  const log: string[] = [];
  const host = fakeHost(log);
  const docker = fakeDocker(o);
  const dev: DevDeps = {
    run: docker.run, stream: docker.stream, get: github, dir: join(dir, "dev-builds"), selfDigest: () => host.selfDigest(),
    arch: process.arch === "arm64" ? "linux-arm64" : "linux-amd64", disk: () => host.disk(), say: () => undefined,
  };
  const stops: string[] = [];
  const releases: Record<string, CoreManifest> = { [RELEASE.release]: RELEASE, [OLD.release]: OLD };
  const deps: WorkerDeps = {
    store, dir, host, pollMs: 5,
    verified: async (r) => {
      const m = releases[r];
      if (!m) throw new Refused(`${r} was never cut`);
      // As wire.ts `forwardVerified`: from a dev build, a release must contain it.
      const s = await store.read();
      const running = s ? runningOf(s) : null;
      if (running && isDev(running.release)) await forward(github, running, m);
      return { manifest: m, sha256: h("9") };
    },
    build: (sha, running) => buildDev(dev, sha, running),
    forward: (running, target) => forward(github, running, target),
    stops: async () => stops,
    holds: async (sha, release) => {
      const k = releases[release]?.kernel;
      if (!k) throw new Refused(`${release} was never cut`);
      return ORDER.indexOf(k) >= 0 && ORDER.indexOf(k) <= ORDER.indexOf(sha);
    },
    restartService: async () => void (await resume(host, store)),
  };
  const run = (args: string[]) => updateWorker(deps, updateRequest(args));
  return { dir, store, host, log, docker, deps, run, releases, stops };
}

const ON_PREVIOUS = state("good", { to: PREVIOUS, from: null, settled: true, origin: "install" });
const output = async (fn: () => Promise<number>) => {
  const lines: string[] = [];
  const was = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { code: await fn(), lines };
  } finally {
    console.log = was;
  }
};

test("a dev build runs the release's phases, holds the host from automatic updates, and a later release returns it", async () => {
  const w = world(ON_PREVIOUS);
  const first = await output(() => w.run(["--build", DEV_A]));
  expect(first.code).toBe(0);
  expect(first.lines.at(-1)).toBe(`dev-${DEV_A.slice(0, 12)}: good`);
  expect(first.lines.at(-2)).toMatch(/^phase timings: verified \d+ s, preflight \d+ s, pulled \d+ s, draining \d+ s, stopped \d+ s, dumped \d+ s, migrated \d+ s, started \d+ s, prepared \d+ s, reopening \d+ s, good \d+ s; total \d+ s, board dark \d+ s$/);
  // The local images, by their official names at the local digests, plus the pins; the updater is the running one.
  const s = (await w.store.read()) as UpdaterState;
  expect(s.to).toMatchObject({ release: `dev-${DEV_A.slice(0, 12)}`, kernel: DEV_A, base: PREVIOUS.release, schema: 19, min_from: null });
  expect(s.to.images.aidenhq).toMatch(/^ghcr\.io\/aiden-hq\/aidenhq@sha256:[0-9a-f]{64}$/);
  expect(s.to.images.postgres).toBe(PREVIOUS.images.postgres);
  expect(w.docker.built).toEqual([`ghcr.io/aiden-hq/aidenhq:dev-${DEV_A.slice(0, 12)}`, `ghcr.io/aiden-hq/monitoring-prometheus:dev-${DEV_A.slice(0, 12)}`]);
  expect(JSON.parse(readFileSync(join(w.dir, "dev-builds", `dev-${DEV_A.slice(0, 12)}.json`), "utf8")).release).toBe(s.to.release);
  // The release phases ran, in order: dump, migration, held start, reopen.
  expect(w.log.filter((l) => /^(dump|migrate|up|prepared|heldChecks|open)/.test(l))).toEqual(["dump", "migrate", `up ${s.to.release}`, "prepared", `heldChecks ${s.to.release}`, `open ${s.to.release}`, `up ${s.to.release}`]);

  // Nothing automatic moves it: the kernel's night (and Update now) is refused, the socket offers nothing.
  await expect(runUpgrade(w.host, w.store, RELEASE, { origin: "kernel", manifestSha256: h("9") })).rejects.toThrow(`this host runs the dev build ${s.to.release}`);
  const api = createApi({ store: w.store, verify: async () => ({ manifest: RELEASE, sha256: h("9") }), lock: async () => () => undefined, upgrade: async () => s, check: async () => null, settings: async () => ({ auto_update: true, timezone: "UTC" }), available: () => ({ release: RELEASE.release, kernel: LATER, manifest_sha256: h("9"), upgrade: "auto", notes: [], manifest: {} }), config: async () => ({ revision: "1", state: "applied" }), disk: async () => ({ free: 1, reserve: 1 }), moduleServices: async () => [], restart: async () => undefined });
  const status = (await (await api.fetch(new Request("http://x/status"))).json()) as { running: string; available: unknown; retry: unknown };
  expect(status).toMatchObject({ running: s.to.release, available: null, retry: null });

  // The same commit again does nothing; a dev build on top of a dev build carries the base release.
  const again = await output(() => w.run(["--build", DEV_A]));
  expect(again).toEqual({ code: 0, lines: [`${s.to.release} already runs ${DEV_A.slice(0, 12)}: nothing to do (--force re-runs it)`] });
  expect((await output(() => w.run(["--build", DEV_B]))).code).toBe(0);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: `dev-${DEV_B.slice(0, 12)}`, base: PREVIOUS.release }, from: { release: s.to.release } });

  // A release that does not contain the dev commit is refused (its migrations may be behind); a later one, whose min_from the
  // dev build's base meets, returns the host to the release line.
  await expect(w.run([OLD.release])).rejects.toThrow("does not contain the running");
  expect((await output(() => w.run([RELEASE.release]))).lines.at(-1)).toBe(`${RELEASE.release}: good`);
  expect(await w.store.read()).toMatchObject({ phase: "good", to: { release: RELEASE.release }, from: { release: `dev-${DEV_B.slice(0, 12)}` } });
  // Back on the line: nothing about dev builds is left in the retry record.
  expect(await w.store.retries()).toEqual({});
});

test("--force re-runs the running dev build without building it again; a release's own commit is re-run as that release", async () => {
  const w = world(ON_PREVIOUS);
  await output(() => w.run(["--build", DEV_A]));
  const built = w.docker.built.length;
  w.log.length = 0;
  const forced = await output(() => w.run(["--build", DEV_A, "--force"]));
  expect(forced.code).toBe(0);
  expect(w.docker.built.length).toBe(built);
  expect(await w.store.read()).toMatchObject({ phase: "good", force: true, to: { release: `dev-${DEV_A.slice(0, 12)}` } });
  const r = world(ON_PREVIOUS);
  await expect(r.run(["--build", C1, "--force"])).rejects.toThrow(`is ${PREVIOUS.release}'s commit: re-run it with \`aidenhq-updater update ${PREVIOUS.release} --force\``);
  expect((await output(() => r.run(["--build", C1]))).lines).toEqual([`${PREVIOUS.release} already runs ${C1.slice(0, 12)}: nothing to do (--force re-runs it)`]);
});

test("a release already running is a no-op; --force re-runs it", async () => {
  const w = world(state("good", { to: RELEASE, from: PREVIOUS, settled: true }));
  expect((await output(() => w.run([RELEASE.release]))).lines).toEqual([`${RELEASE.release} already runs here: nothing to do (--force re-runs it)`]);
  expect(w.log).toEqual([]);
  expect((await output(() => w.run([RELEASE.release, "--force"]))).code).toBe(0);
  expect(await w.store.read()).toMatchObject({ phase: "good", force: true });
});

test("a second request queues behind an unfinished update and runs once it has settled", async () => {
  const w = world(state("pulled", { to: RELEASE, from: PREVIOUS }));
  setTimeout(() => void w.store.write(state("good", { to: PREVIOUS, from: null, settled: true })), 30);
  const out = await output(() => w.run(["--build", DEV_A]));
  expect(out.lines[0]).toBe(`queued: the update to ${RELEASE.release} is unfinished (pulled); this update runs once it is done`);
  expect(out.lines.at(-1)).toBe(`dev-${DEV_A.slice(0, 12)}: good`);
});

test("a build refuses what it cannot run: off main, the classic image store, module images it neither builds nor pins", async () => {
  await expect(world(ON_PREVIOUS).run(["--build", h("f", 40)])).rejects.toThrow("is not on Aiden-HQ/AidenHQ main");
  await expect(world(ON_PREVIOUS, { classic: true }).run(["--build", DEV_A])).rejects.toThrow("dev builds need Docker's containerd image store");
  await expect(world(ON_PREVIOUS, { foreign: { voice: { services: { whisper: { image: "voice-whisper" } } } } }).run(["--build", DEV_A])).rejects.toThrow("module images it neither builds nor pins: voice-whisper");
  expect(() => updateRequest(["--build", "abc"])).toThrow(Refused);
});

// Disaster recovery (docs/operations/restore.md): a dev build was never published, so a clean server cannot install it. A dump's
// record carries its manifest, base release and commit included: the base release is installed, the commit built again on it,
// and the server then runs exactly the release `restore` requires.
test("a backup taken on a dev build restores via its base release and a rebuild of its commit; an unknown commit fails loudly", async () => {
  const old = world(ON_PREVIOUS);
  await output(() => old.run(["--build", DEV_A]));
  // The dump's record as `backup` writes it and `restore` reads it back: the running manifest, base release and commit included.
  const rec = DumpRecord.parse(JSON.parse(JSON.stringify({ from: runningOf((await old.store.read()) as UpdaterState), sha256: h("9"), roles: h("8"), key: "k" })));
  const dumped = rec.from as CoreManifest;
  expect(dumped).toMatchObject({ release: `dev-${DEV_A.slice(0, 12)}`, kernel: DEV_A, base: PREVIOUS.release });
  expect(restoreSteps(dumped)).toEqual({ install: PREVIOUS.release, build: DEV_A });
  // `restore` on a server that does not run the dump's release refuses with the steps, the folder quoted for the shell.
  expect(restoreRefusal(PREVIOUS.release, dumped, "/root/my backup")).toBe(`the dump is ${dumped.release}'s database, and this server runs ${PREVIOUS.release}: restore it onto a clean server with \`aidenhq-updater install --release ${PREVIOUS.release}\`, then the newest updater (docs/operations/restore.md, step 3), then \`aidenhq-updater update --build ${DEV_A}\`, then \`aidenhq-updater restore '/root/my backup'\``);
  // A release's dump needs only that release.
  expect(restoreRefusal(null, PREVIOUS, "/root/backup")).toBe(`the dump is ${PREVIOUS.release}'s database, and this server runs no release: restore it onto a clean server with \`aidenhq-updater install --release ${PREVIOUS.release}\`, then the newest updater (docs/operations/restore.md, step 3), then \`aidenhq-updater restore /root/backup\``);

  // The clean server, after `install --release <base>`, once the release line has a required stop cut after the dev commit (the
  // rebuild does not jump it): the rebuild leaves it running the dump's own release and commit.
  const fresh = world(ON_PREVIOUS);
  fresh.stops.push(RELEASE.release);
  expect((await output(() => fresh.run(["--build", restoreSteps(dumped).build as string]))).code).toBe(0);
  expect(runningOf((await fresh.store.read()) as UpdaterState)).toMatchObject({ release: dumped.release, kernel: dumped.kernel, base: dumped.base });
  // A stop the commit contains is still a stop.
  const behind = world(ON_PREVIOUS);
  behind.releases["core-2026.12.15"] = manifest({ release: "core-2026.12.15", kernel: DEV_A, schema: 19 });
  behind.stops.push("core-2026.12.15");
  await expect(behind.run(["--build", DEV_B])).rejects.toThrow("the release line's required stop core-2026.12.15 is ahead of this host");

  // A base the distro has pruned gives way to the newest required stop the commit contains; with none, the restore says so.
  const pruned = { published: async () => false, holds: async (sha: string, r: string) => r === "core-2026.12.10" || r === OLD.release, stops: ["core-2026.12.10", OLD.release, RELEASE.release] };
  expect(await rebuildBase(PREVIOUS.release, DEV_A, { ...pruned, published: async () => true })).toBe(PREVIOUS.release);
  expect(await rebuildBase(PREVIOUS.release, DEV_A, pruned)).toBe(OLD.release);
  await expect(rebuildBase(PREVIOUS.release, DEV_A, { ...pruned, stops: [RELEASE.release] })).rejects.toThrow("is no longer published, and no required stop is in that commit");
  expect(restoreRefusal(null, dumped, "/b", OLD.release)).toContain(`\`aidenhq-updater install --release ${OLD.release}\`, then the newest updater`);
  // The clean server on that stop rebuilds the commit all the same.
  const onStop = world(state("good", { to: OLD, from: null, settled: true, origin: "install" }));
  expect((await output(() => onStop.run(["--build", DEV_A]))).code).toBe(0);
  expect(runningOf((await onStop.store.read()) as UpdaterState)).toMatchObject({ release: dumped.release, kernel: DEV_A });

  // A commit main does not hold is refused by the rebuild, and a record that cannot name its base or commit is refused at once.
  const unknown = { ...dumped, release: `dev-${h("f", 12)}`, kernel: h("f", 40) };
  await expect(world(ON_PREVIOUS).run(["--build", restoreSteps(unknown).build as string])).rejects.toThrow("is not on Aiden-HQ/AidenHQ main");
  expect(() => restoreSteps({ ...dumped, base: undefined })).toThrow("names no base release or another commit");
  expect(() => restoreSteps({ ...dumped, kernel: DEV_B })).toThrow("names no base release or another commit");
});

test("a self-update during the run: the service carries it on and the worker reports its end", async () => {
  const w = world(ON_PREVIOUS);
  w.releases[RELEASE.release] = manifest({ ...RELEASE, updater: { "linux-amd64": `sha256:${h("7")}`, "linux-arm64": `sha256:${h("7")}` } });
  // The replaced binary is the release's: the service's resume finds its digest.
  w.host.selfReplace = async () => void (w.host.digest = `sha256:${h("7")}`);
  const out = await output(() => w.run([RELEASE.release]));
  expect(out.lines).toContain("the updater replaced itself; its service carries the update on");
  expect(out.lines.at(-1)).toBe(`${RELEASE.release}: good`);
});

test("guards: the installer reruns the dev build, a forced other commit, a skipped stop, a failed schema probe; a re-run takes the installed updater", async () => {
  const w = world(ON_PREVIOUS);
  await output(() => w.run(["--build", DEV_A]));
  const dev = (await w.store.read())?.to as CoreManifest;
  // The installer reruns (repairs) the dev build it runs; no update check offers anything.
  const choice = releaseChoice({ source: source(), running: async () => dev, arch: "linux-amd64", selfUpdate: async () => { throw new Error("no self-update"); } });
  expect((await choice.choose(true))?.manifest.release).toBe(dev.release);
  expect(await choice.choose(false)).toBeNull();
  const other = { ...dev, release: `dev-${DEV_B.slice(0, 12)}`, kernel: DEV_B };
  await expect(runUpgrade(w.host, w.store, other, { origin: "install", manifestSha256: h("9") })).rejects.toThrow(`${other.release} is a dev build: only the root`);
  await expect(w.run(["--build", DEV_B, "--force"])).rejects.toThrow(`--force re-runs only the running build: ${DEV_B.slice(0, 12)} is not running`);
  // A release taken from a dev build may not jump a stop past the dev build's base either; the stop itself may be taken.
  expect(skippedStop(dev, ["core-2026.12.14"], RELEASE.release)).toBe("core-2026.12.14");
  expect(skippedStop(dev, ["core-2026.12.14"], "core-2026.12.14")).toBeNull();
  w.stops.push("core-2026.12.14");
  await expect(w.run(["--build", DEV_B])).rejects.toThrow("the release line's required stop core-2026.12.14 is ahead of this host");
  await expect(world(ON_PREVIOUS, { noSchema: true }).run(["--build", DEV_A])).rejects.toThrow("does not say how many migrations it packages (exit 125): no such entrypoint");
  // The dev build recorded an updater since replaced (a release ran, then its dump was restored): the re-run binds the running one.
  const arch = process.arch === "arm64" ? "linux-arm64" : "linux-amd64";
  const r = world(state("good", { to: { ...dev, updater: { ...dev.updater, [arch]: `sha256:${h("7")}` } }, from: PREVIOUS, settled: true }));
  expect((await output(() => r.run(["--build", DEV_A, "--force"]))).code).toBe(0);
  expect(r.log).not.toContain("selfReplace");
  expect((await r.store.read())?.to.updater[arch]).toBe(r.host.digest);
});

test("core/src/updater/release-images.json names real Dockerfiles, each image once", async () => {
  const root = join(import.meta.dir, "../../..");
  const list = (await Bun.file(join(root, "core/src/updater/release-images.json")).json()) as { key: string; file: string; ctx: string; repo: string }[];
  expect(new Set(list.map((i) => i.key)).size).toBe(list.length);
  expect(new Set(list.map((i) => i.repo)).size).toBe(list.length);
  for (const i of list) expect(existsSync(join(root, i.file)), `${i.key}: ${i.file}`).toBe(true);
});

test("a commit from before the inventory file builds from the updater's own copy", async () => {
  const w = world(ON_PREVIOUS, { noInventory: true });
  expect((await output(() => w.run(["--build", DEV_A]))).code).toBe(0);
  expect(w.docker.built.map((t) => t.split(":")[0])).toEqual(["ghcr.io/aiden-hq/aidenhq", "ghcr.io/aiden-hq/monitoring-prometheus"]);
});
