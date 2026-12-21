// `aidenhq-updater update --build <sha>` (docs/design/dev-deploy.md): a product main commit built on this host into a manifest of
// the release format, which the normal update then runs. The host only moves forward along product main: a dev build contains the
// running kernel, and a release taken after one contains it, so no migration is ever left behind and no release is revisited.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CoreManifest, compareCore, isDev, preflight, untrustedImage } from "./decide.ts";
import { type ReleaseSource, Refused, fetchPublished, github, rateLimited, readChannel } from "./manifest.ts";
import { writeWhole, type Exec } from "./host.ts";
import { devUpdaterFile } from "./run.ts";
import bundledImages from "./release-images.json" with { type: "json" };

const PRODUCT = "Aiden-HQ/AidenHQ";
const CHECK = "ci-required";
const SHA = /^[0-9a-f]{40}$/;

/**
 * The official images the release builds and a dev build rebuilds: `core/src/updater/release-images.json` at the commit lists them
 * (manifest key, Dockerfile and context from the product root, the official repository each is tagged in); the distro's release-core.yml
 * reads the same file. A commit from before the file existed (a restore rebuilds its dev build's exact commit) uses this updater's
 * copy. A Dockerfile the commit lacks keeps the image `core/release-pins.json` pins, as the release does.
 */
const INVENTORY = "core/src/updater/release-images.json";
const ReleaseImages = z.array(z.strictObject({ key: z.string().min(1), file: z.string().min(1), ctx: z.string().min(1), repo: z.string().min(1) }));

type DevDeps = {
  run: Exec;
  /** A long command whose output goes straight to this process's own (the journal of the update's unit). Resolves to its exit code. */
  stream(argv: string[], cwd: string): Promise<number>;
  get: typeof fetch;
  /** The distro's releases, signatures verified. */
  source: ReleaseSource;
  /** Where the commit's source is unpacked (removed after) and its manifest written. */
  dir: string;
  selfDigest(): Promise<string>;
  /** The binary at the updater's path now (host.ts `installedDigest`), which differs from `selfDigest()` after a replacement. */
  installedDigest(): Promise<string>;
  arch: "linux-amd64" | "linux-arm64";
  disk(): Promise<{ free: number; total: number }>;
  say(line: string): void;
};

async function api(get: typeof fetch, path: string): Promise<unknown> {
  const url = `https://api.github.com/${path}`;
  const r = await get(url, { headers: { "user-agent": "aidenhq-updater", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000) });
  const limited = await rateLimited(r, url);
  if (limited) throw limited;
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
  return r.json();
}

/** Whether `head` contains `base` in the product's history (GitHub's compare: ahead of it, or the same commit). */
export async function contains(get: typeof fetch, base: string, head: string): Promise<boolean> {
  const c = z.object({ status: z.string() }).parse(await api(get, `repos/${PRODUCT}/compare/${base}...${head}`));
  return c.status === "ahead" || c.status === "identical";
}

/** The sources compiled into the updater binary (`core/bin/updater.ts`, `core/src/updater/index.ts`, the launcher script `host.ts`
 *  embeds, and the dependencies bundled with them): the target's own `release-images.json` is read from its unpacked source, so a
 *  change there needs no new binary. */
const Tree = z.object({ truncated: z.boolean(), tree: z.array(z.object({ path: z.string(), type: z.string(), sha: z.string() })) });
const ReleasePin = z.object({ release: z.string(), kernel: z.string().regex(SHA), updater: z.record(z.string(), z.string()) });
const compiled = (path: string): boolean =>
  path === "core/bin/updater.ts" ||
  path === "core/launcher/computer-net.sh" ||
  path === "core/package.json" ||
  path === "core/bun.lock" ||
  (path !== INVENTORY && (path.startsWith("core/src/updater/") || path.startsWith("core/src/kinds/")));

/** The product commit the installed updater binary was built from, or null when no manifest names its digest (an updater installed
 *  by hand). Its digest names the release whose manifest pins it, so a binary replaced without changing the running release
 *  (restore step 3, a self-update) still resolves to its own source; a dev manifest names its `updater_kernel`, and one written
 *  before that field falls back to its base release's kernel. `recorded` is the last run's target from state: after a rollback
 *  the installed binary can be the failed target's, which no channel or release name may still list. */
export async function installedUpdater(source: ReleaseSource, running: CoreManifest, digest: string, arch: DevDeps["arch"], recorded?: CoreManifest | null): Promise<string | null> {
  for (const m of [running, recorded]) {
    if (m?.updater[arch] !== digest) continue;
    if (!isDev(m.release)) return m.kernel;
    if (m.updater_kernel) return m.updater_kernel;
  }
  const from = async (name: string | undefined): Promise<string | null> => {
    if (!name || isDev(name)) return null;
    // Only a signed, published manifest counts: an unsigned or invalid one reads as no match.
    const got = await fetchPublished(source, name).catch((e: unknown) => { if (e instanceof Refused) return null; throw e; });
    const m = got && ReleasePin.safeParse(got.raw);
    return m && m.success && m.data.release === name && m.data.updater[arch] === digest ? m.data.kernel : null;
  };
  for (const name of [running.release, running.base]) {
    const kernel = await from(name);
    if (kernel) return kernel;
  }
  const channel = await readChannel(source);
  for (const name of [channel.newest ?? undefined, ...channel.stops]) {
    const kernel = await from(name);
    if (kernel) return kernel;
  }
  return null;
}

/** Each compiled source's blob sha at `sha`; a truncated tree cannot be compared, so it is refused rather than read as empty. */
async function updaterSources(get: typeof fetch, sha: string): Promise<Map<string, string>> {
  const tree = Tree.parse(await api(get, `repos/${PRODUCT}/git/trees/${sha}?recursive=1`));
  if (tree.truncated) throw new Refused(`GitHub's tree for ${PRODUCT}@${sha.slice(0, 12)} is truncated: cannot compare the updater's source`);
  return new Map(tree.tree.filter((e) => e.type === "blob" && compiled(e.path)).map((e) => [e.path, e.sha]));
}

/** The commit whose updater runs the dev build of `sha`: the installed binary's own source when it has the target's updater
 *  sources, or when it is newer than the target (the restore path renders an older commit with the newer updater). Null when the
 *  target needs its own updater: its sources differ, or the installed binary's source is unknown. The build then compiles it. */
export async function updaterSource(source: ReleaseSource, get: typeof fetch, running: CoreManifest, sha: string, digest: string, arch: DevDeps["arch"], recorded?: CoreManifest | null): Promise<string | null> {
  const installed = await installedUpdater(source, running, digest, arch, recorded);
  if (!installed) return null;
  const [have, want] = await Promise.all([updaterSources(get, installed), updaterSources(get, sha)]);
  if (have.size === want.size && [...have].every(([path, blob]) => want.get(path) === blob)) return installed;
  return (await contains(get, installed, sha)) ? null : installed;
}

/** The updater compiled from the unpacked commit as release-core compiles it (aidenhq-distro release-core.yml), for this host's
 *  architecture, in the pinned Bun image the commit's own core/Dockerfile builds from (a host has Docker, not Bun). It runs after the
 *  images, whose contexts its `bun install` would fill. The file is this worker's own (builds run outside the lock) until the
 *  worker binds its run (update-cli.ts moves it to `devUpdaterFile`). Returns it and its digest. */
async function compileUpdater(d: DevDeps, src: string, release: string): Promise<{ file: string; digest: string }> {
  const image = /^FROM\s+(oven\/bun:\S+@sha256:[0-9a-f]{64})/m.exec(readFileSync(join(src, "core/Dockerfile"), "utf8"))?.[1];
  if (!image) throw new Error(`${release}'s core/Dockerfile names no pinned oven/bun image to compile the updater in`);
  const target = d.arch === "linux-arm64" ? "bun-linux-arm64" : "bun-linux-x64";
  const out = `aidenhq-updater-${d.arch}`;
  d.say(`compiling the updater from ${release} (${target}): its source differs from the installed one's`);
  const code = await d.stream(["docker", "run", "--rm", "--volume", `${src}:/src`, "--workdir", "/src/core", image, "sh", "-c", `bun install --frozen-lockfile && bun build --compile --target=${target} --outfile /src/${out} bin/updater.ts`], src);
  if (code !== 0) throw new Error(`compiling the updater from ${release} failed (exit ${code})`);
  const file = `${devUpdaterFile(d.dir, release, d.arch)}.${process.pid}`;
  renameSync(join(src, out), file);
  return { file, digest: `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}` };
}

/** A dev manifest is bound to the binary this process runs. If another update replaced the installed binary while this build
 *  ran, the service that resumes the run would no longer match that digest: refuse before the run is bound and name the re-run. */
export function replacedUpdater(self: string, installed: string, sha: string): void {
  if (self === installed) return;
  const short = (d: string) => d.replace(/^sha256:/, "").slice(0, 12);
  throw new Refused(`the installed updater was replaced while this dev build ran (${short(self)} ran, ${short(installed)} is installed): run \`aidenhq-updater update --build ${sha}\` again so the installed updater checks and runs it`);
}

/** The release cut's own check (aidenhq-distro .github/core/cut.ts `kernelOk`): on product main, with `ci-required` green on it. */
async function onGreenMain(get: typeof fetch, sha: string): Promise<void> {
  if (!SHA.test(sha)) throw new Refused(`${JSON.stringify(sha.slice(0, 60))} is not a full 40-hex product sha`);
  if (!(await contains(get, sha, "main"))) throw new Refused(`${sha} is not on ${PRODUCT} main`);
  const runs = z.object({ check_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable(), started_at: z.string().nullable() })) }).parse(await api(get, `repos/${PRODUCT}/commits/${sha}/check-runs?check_name=${CHECK}&per_page=20`)).check_runs;
  const latest = runs.sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))[0];
  if (!latest || latest.status !== "completed" || latest.conclusion !== "success") throw new Refused(`${CHECK} on ${PRODUCT}@${sha.slice(0, 12)} is not green`);
}

/** Whether product commit `sha` contains the published release's commit. */
export async function holdsRelease(get: typeof fetch, sha: string, release: string, source = github(get)): Promise<boolean> {
  return contains(get, z.object({ kernel: z.string() }).parse((await fetchPublished(source, release)).raw).kernel, sha);
}

/** The published release a clean server installs to rebuild dev commit `sha` on (docs/operations/restore.md): its base while the
 *  distro still publishes it, else the newest required stop the commit contains, which is kept forever ([R:core.release-stops]). */
export async function rebuildBase(base: string, sha: string, d: { published(release: string): Promise<boolean>; stops: string[]; holds(sha: string, release: string): Promise<boolean> }): Promise<string> {
  if (await d.published(base)) return base;
  for (const stop of [...d.stops].sort(compareCore).reverse()) if (await d.holds(sha, stop)) return stop;
  throw new Refused(`${base}, the base of dev-${sha.slice(0, 12)}, is no longer published, and no required stop is in that commit: install a published release the commit contains, then build it`);
}

/** The forward-only rule: the target commit contains the running one's. */
export async function forward(get: typeof fetch, running: CoreManifest | null, target: { release: string; kernel: string }): Promise<void> {
  if (!running || (await contains(get, running.kernel, target.kernel))) return;
  throw new Refused(`${target.release} (${target.kernel.slice(0, 12)}) does not contain the running ${running.release} (${running.kernel.slice(0, 12)}): an update only moves forward along ${PRODUCT} main${isDev(running.release) ? `; take a release cut at or after ${running.kernel.slice(0, 12)}, or restore the pre-upgrade dump first (aidenhq-updater restore-dump)` : ""}`);
}

/** A dev manifest bound to what runs now: its base release (which stands for it in a later release's `min_from`) and this host's
 *  updater `digest` (the running binary, or the one the build compiled from its own commit), with the product commit that binary
 *  was built from. */
export function devOnto(m: CoreManifest, running: CoreManifest, digest: string, arch: DevDeps["arch"]): CoreManifest {
  const builtFrom = m.updater_kernel ?? (isDev(running.release) ? running.updater_kernel : running.kernel);
  return CoreManifest.parse({ ...m, base: isDev(running.release) ? running.base : running.release, updater: { ...running.updater, [arch]: digest }, ...(builtFrom ? { updater_kernel: builtFrom } : {}) });
}

/** The newest core release the host has passed: the running release, or for a dev build the newest required stop its commit
 *  contains, else its base. That commit packages the stop's migrations and settles and ran them as it started, which is what the
 *  stop guarantees ([R:core.release-stops]); a ledger a squash cannot replace is refused by `migrate` itself. */
export async function reached(running: CoreManifest, stops: string[], holds: (sha: string, release: string) => Promise<boolean>): Promise<string | undefined> {
  if (!isDev(running.release)) return running.release;
  const base = running.base;
  for (const stop of stops.filter((s) => base && compareCore(s, base) > 0).sort(compareCore).reverse()) if (await holds(running.kernel, stop)) return stop;
  return base;
}

/** A required stop of the release line past the release the host has `reached` that `target` would jump: every one for a dev
 *  build, those before it for a release. */
export function skippedStop(at: string | undefined, stops: string[], target: string): string | null {
  return stops.filter((s) => at && compareCore(s, at) > 0 && (isDev(target) || compareCore(s, target) < 0)).sort(compareCore)[0] ?? null;
}

/** Every image key a foreign service names (`foreign.<m>.image`, `foreign.<m>.services.<s>.image`). */
function foreignImages(foreign: Record<string, unknown>): string[] {
  const Mod = z.object({ image: z.string().optional(), services: z.record(z.string(), z.object({ image: z.string().optional() }).passthrough()).optional() }).passthrough();
  return Object.values(foreign).flatMap((m) => {
    const p = Mod.safeParse(m);
    if (!p.success) return [];
    return [p.data.image, ...Object.values(p.data.services ?? {}).map((s) => s.image)].filter((x): x is string => typeof x === "string");
  });
}

/** The UTC ISO week (`2026-W51`), the `SECURITY_REFRESH` release and app builds pass (core/launcher/appbuild.ts). The updater
 *  compiles standalone, so it keeps this copy: a week's first image build re-runs each Dockerfile's distro security upgrade. */
function securityRefresh(at: number): string {
  const d = new Date(at);
  const day = d.getUTCDay() || 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 4 - day));
  const year = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/**
 * Build `sha` on this host and write its manifest. `running` is the release the host runs (its updater digests are carried). This
 * host's slot names the running binary when it has the commit's updater sources, else the updater compiled from the commit
 * (`updater`, the file the run's self-update installs). Checks first, then the source, then the updater and each image.
 */
export async function buildDev(d: DevDeps, sha: string, running: CoreManifest, recorded?: CoreManifest | null): Promise<{ manifest: CoreManifest; sha256: string; updater?: string }> {
  const digest = await d.selfDigest();
  replacedUpdater(digest, await d.installedDigest(), sha);
  await onGreenMain(d.get, sha);
  const name = `dev-${sha.slice(0, 12)}`;
  await forward(d.get, running, { release: name, kernel: sha });
  const installed = await updaterSource(d.source, d.get, running, sha, digest, d.arch, recorded);
  // About the room the running images take, on top of the disk's reserve: a build that fills the disk stops the running release too.
  const sizes = await Promise.all(Object.values(running.images).map(async (ref) => Number((await d.run(["docker", "image", "inspect", "--format", "{{.Size}}", ref])).out.trim()) || 0));
  const room = preflight({ ...(await d.disk()), missingImages: sizes.reduce((a, b) => a + b, 0), dbBytes: 0, dumpDue: false });
  if (!room.ok) throw new Refused(`not enough disk to build ${name}: ${room.why}`);
  // Per process: two requests for one commit never share (or delete) each other's source.
  const src = join(d.dir, `src-${sha}-${process.pid}`);
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  const started = Date.now();
  let own: { file: string; digest: string } | null = null;
  try {
    const tarball = `${src}.tar.gz`;
    const r = await d.get(`https://github.com/${PRODUCT}/archive/${sha}.tar.gz`, { headers: { "user-agent": "aidenhq-updater" }, signal: AbortSignal.timeout(600_000) });
    if (!r.ok) throw new Error(`downloading ${PRODUCT}@${sha.slice(0, 12)}: ${r.status}`);
    await Bun.write(tarball, r);
    const untar = await d.run(["tar", "-xzf", tarball, "-C", src, "--strip-components=1"]);
    rmSync(tarball, { force: true });
    if (untar.code !== 0) throw new Error(`unpacking ${PRODUCT}@${sha.slice(0, 12)}: ${untar.err.trim().slice(0, 300)}`);
    const pins = z.object({ images: z.record(z.string(), z.string()).default({}), foreign: z.record(z.string(), z.unknown()).default({}) }).parse(JSON.parse(readFileSync(join(src, "core/release-pins.json"), "utf8")));
    const listed = join(src, INVENTORY);
    const inventory = ReleaseImages.parse(existsSync(listed) ? JSON.parse(readFileSync(listed, "utf8")) : bundledImages);
    const built: Record<string, string> = {};
    const refresh = securityRefresh(Date.now());
    for (const img of inventory) {
      if (!existsSync(join(src, img.file))) {
        d.say(`${img.key}: ${img.file} is not in ${sha.slice(0, 12)}, the pinned image stays`);
        continue;
      }
      const tag = `${img.repo}:${name}`;
      d.say(`building ${img.key} (${img.file})`);
      const revision = img.key === "aidenhq" ? ["--label", `org.opencontainers.image.revision=${sha}`, "--build-arg", `REVISION=${sha}`] : [];
      const code = await d.stream(["docker", "build", "--file", img.file, "--provenance=false", "--sbom=false", ...revision, "--build-arg", `SECURITY_REFRESH=${refresh}`, "--tag", tag, img.ctx], src);
      if (code !== 0) throw new Error(`building ${img.key} from ${img.file} failed (exit ${code})`);
      const id = (await d.run(["docker", "image", "inspect", "--format", "{{.Id}}", tag])).out.trim();
      const ref = `${img.repo}@${id}`;
      // On Docker's containerd image store a local build's id is its manifest digest, so the official name at that digest
      // resolves with no registry. The classic store cannot name a local build by digest.
      if (!/^sha256:[0-9a-f]{64}$/.test(id) || (await d.run(["docker", "image", "inspect", "--format", "{{.Id}}", ref])).code !== 0) {
        throw new Refused(`this host's Docker cannot name the local build ${tag} by digest (${ref}): dev builds need Docker's containerd image store (the default for a fresh Docker 29 install)`);
      }
      built[img.key] = ref;
    }
    if (installed === null) own = await compileUpdater(d, src, name);
    const aidenhq = built.aidenhq;
    if (!aidenhq) throw new Error("core/Dockerfile is missing: nothing to run");
    const probe = await d.run(["docker", "run", "--rm", "--network", "none", aidenhq, "schema", "--packaged"], { timeoutMs: 120_000 });
    if (probe.code !== 0 || !/^\d+$/.test(probe.out.trim())) throw new Error(`${name}'s image does not say how many migrations it packages (exit ${probe.code}): ${(probe.err || probe.out).trim().slice(0, 300)}`);
    const schema = Number(probe.out.trim());
    const images = { ...pins.images, ...built };
    const missing = foreignImages(pins.foreign).filter((k) => !images[k]);
    if (missing.length) throw new Error(`${name} names module images it neither builds nor pins: ${missing.join(", ")} (release-images.json lacks them)`);
    const manifest: CoreManifest = { ...devOnto({ release: name, format: 1, kernel: sha, images, foreign: pins.foreign, updater: running.updater, schema, min_from: null, upgrade: "auto", notes: [`dev build of ${PRODUCT}@${sha}`] }, running, own?.digest ?? digest, d.arch), updater_kernel: installed ?? sha };
    const outside = untrustedImage(manifest);
    if (outside) throw new Refused(`${name}'s ${outside} is outside the official registry`);
    const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
    writeWhole(join(d.dir, `${name}.json`), bytes, { mode: 0o600 });
    d.say(`built ${name} in ${Math.round((Date.now() - started) / 1000)} s`);
    return { manifest, sha256: createHash("sha256").update(bytes).digest("hex"), ...(own ? { updater: own.file } : {}) };
  } catch (e) {
    if (own) rmSync(own.file, { force: true });
    throw e;
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
}
