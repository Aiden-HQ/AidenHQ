// The service images built in a build box (config/local-builds.json, written by the compile: scripts/compiler/services.ts):
// the instance repo's modules' and the marketplace modules' (each from the source its owner saved). The host never builds
// them. For each one this host lacks, the apply (ops/apply-config-work.sh, before the switch) runs `ensure`, which:
//   1. stages the build context with `git archive` of the exact commit (bytes and modes): the instance's, or a marketplace
//      module's pinned commit in the sources cache; and refuses unless its content hash is the one the compile named the
//      image by: the image is built from the commit, never a checkout;
//   2. builds it in a build box (the computer launcher's /build: rootless BuildKit under gVisor, the context read-only, no
//      socket, secret or private network; services/computer/builder.ts);
//   3. checks the box's tarball names exactly its own tag (aidenhq-local/<service>:<input>) before `docker load` could
//      overwrite any other image's tag, loads it, and checks the loaded image is the digest BuildKit reported;
//   4. records one artifact per image: where its source came from, the input hash (the cache key) and the verified output
//      digest. An image is present only while its tag still names that digest.
// A marketplace image built again (a product release that moved the BuildKit pin (self-hosted: hosted keys by HOSTED_BUILDER), a new host, a pruned image) is listed in
// `rebuilt`, which the CLI leaves for the board's module page (rebuilt.json beside the generations mirror).
// Hosted (`remote`, kube/cloudbuild.ts): step 1 is the same, Cloud Build builds the staged context instead of a box, and the
// record's `image` (repo@digest) is what deploys; no docker, builder pull or launcher.
// Builds run one at a time. Every failure throws one `local image: …` line.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { sha256 } from "./http.ts";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { contextHash, dockerfilePins, localInput, localTag, type LocalBuild, type LocalBuilds } from "../../scripts/compiler/services.ts";
import { cacheRepo, defaultCache } from "../../scripts/compiler/sources.ts";
import { ensureOptionalSecrets } from "../../scripts/modules.ts";
import { BUILDER_REF, HOSTED_BUILDER, LOCAL_TAG } from "../../services/computer/builder.ts";
import { launcherClient } from "./boxes.ts";

type Call = (route: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Run = { exitCode: number; stdout: string; stderr: string };

/**
 * One built image (PR4's sharing reads the same record): `source` is the instance repository (its origin, credentials
 * stripped; null without one), the commit it was built from and the module's build context in it; `input` the cache key;
 * `digest` the image ID the loaded tag named, checked against BuildKit's own report of what it built.
 */
export type Artifact = { tag: string; service: string; module: string; source: { repo: string | null; commit: string; path: string }; input: string; builder: string; digest: string; built: string; /** A hosted build's pushed image (repo@digest): no docker image holds it. */ image?: string };

export type LocalImageDeps = {
  instanceDir: string; commit: string;
  /** The host's work_dir (computers.json): the launcher mounts `<workDir>/builds/<id>/{ctx,out}` and nothing else. */
  workDir: string;
  /** Where the artifact records live (`<data>/kernel/local-images`). */
  store: string;
  /** The sources cache (scripts/compiler/sources.ts) a marketplace module's commit is read from: the compile fetched it. */
  cacheDir?: string;
  call: Call;
  /** Hosted: Cloud Build builds the staged context (kube/cloudbuild.ts); no docker, build box or launcher is used. */
  remote?: (b: LocalBuild, ctxDir: string) => Promise<{ image: string; digest: string }>;
  docker(args: string[], o?: { timeoutMs?: number }): Promise<Run>;
  sleep?(ms: number): Promise<void>;
  log?(...a: unknown[]): void;
};

/** How long one build may take, and how long a build waits for a free computer (the launcher answers 503 while all are busy). */
export const LOCAL_BUILD_TIMEOUT_MS = 30 * 60_000;
const BUSY_WAIT_MS = 60 * 60_000, BUSY_RETRY_MS = 30_000, LAUNCHER_WAIT_MS = 60_000, LAUNCHER_RETRY_MS = 5_000;
const TAIL = 64 * 1024;

const fail = (msg: string): never => { throw new Error(`local image: ${msg}`); };
/** A failure the commit itself causes (its context, its Dockerfile, its build): `build: true`, unlike a host or box problem. */
const failBuild = (msg: string): never => { throw Object.assign(new Error(`local image: ${msg}`), { build: true }); };
const recordFile = (store: string, tag: string) => join(store, `${tag.slice("aidenhq-local/".length).replace(":", "@")}.json`);

/** A hosted build's pushed image (repo@digest) for a tag, from its record. */
export function imageOf(store: string, tag: string): string | undefined {
  try { return (JSON.parse(readFileSync(recordFile(store, tag), "utf8")) as Artifact).image; } catch { return undefined; }
}
function saveRecord(d: LocalImageDeps, rec: Artifact) {
  mkdirSync(d.store, { recursive: true });
  const file = recordFile(d.store, rec.tag);
  writeFileSync(`${file}.tmp`, JSON.stringify(rec, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}
/** A staged context's content hash, with the check that every image its Dockerfile names is a stage or pinned by digest; a failure is the context's own. */
function hashed(dir: string, service: string, context: string, at: string): string {
  try {
    const hash = contextHash(dir);
    dockerfilePins(service, context, readFileSync(join(dir, "Dockerfile"), "utf8"));
    return hash;
  } catch (e) { return failBuild(`${service}: ${context} ${at}: ${(e as Error).message}`); }
}

/** The record of an image whose tag still names the digest it was built as, else null. */
async function presentAs(b: LocalBuild, d: LocalImageDeps): Promise<Artifact | null> {
  const file = recordFile(d.store, b.tag);
  if (!existsSync(file)) return null;
  const rec = JSON.parse(readFileSync(file, "utf8")) as Artifact;
  if (d.remote) return rec.input === b.input && rec.image ? rec : null;
  const id = (await d.docker(["image", "inspect", "-f", "{{.Id}}", b.tag])).stdout.trim();
  return rec.input === b.input && rec.digest === id ? rec : null;
}

export async function ensureLocalImages(plan: LocalBuilds, d: LocalImageDeps): Promise<{ built: string[]; present: string[]; rebuilt: { module: string; service: string; commit: string }[] }> {
  const built: string[] = [], present: string[] = [], rebuilt: { module: string; service: string; commit: string }[] = [];
  if (!plan.builds.length) return { built, present, rebuilt };
  if (d.remote ? plan.builder !== HOSTED_BUILDER : !BUILDER_REF.test(plan.builder)) fail(`the builder ${plan.builder} isn't ${d.remote ? "this runtime's build recipe" : "moby/buildkit by digest"}`);
  let pulled = false;
  for (const b of plan.builds) {
    // The tag is re-derived here: the record and the compose file must name what the context hashes to.
    if (b.input !== localInput(plan.builder, b.hash) || b.tag !== localTag(b.service, b.input) || !LOCAL_TAG.test(b.tag)) fail(`${b.service}: its tag doesn't match its inputs (recompile)`);
    if (await presentAs(b, d)) { present.push(b.tag); continue; }
    // The builder is pulled here, by digest, so the launcher's /build only starts the box.
    if (!d.remote && !pulled && (await d.docker(["image", "inspect", plan.builder])).exitCode !== 0) {
      const p = await d.docker(["pull", "-q", plan.builder], { timeoutMs: 10 * 60_000 });
      if (p.exitCode !== 0) fail(`couldn't pull the builder: ${p.stderr.trim().slice(-300)}`);
    }
    pulled = true;
    // A marketplace image this host had built before from this same source (another builder, or the image is gone): built again.
    const again = b.from && existsSync(d.store) && readdirSync(d.store).some((f) => {
      if (!f.startsWith(`${b.service}@`)) return false;
      try { const r = JSON.parse(readFileSync(join(d.store, f), "utf8")) as Artifact; return r.source.commit === b.from!.sha && r.source.path === b.context; } catch { return false; }
    });
    await buildOne(plan.builder, b, d);
    built.push(b.tag);
    if (again) rebuilt.push({ module: b.module, service: b.service, commit: b.from!.sha });
  }
  return { built, present, rebuilt };
}

/**
 * What apps-mcp may have built for a local module's app (POST /v1/builds/app): only an app the compile marked `source: instance`
 * (config/apps.modules.yaml `apps`), at its pin or a commit below it (a rollback to an earlier healthy deploy; apps-mcp's own
 * checkout ceiling), a folder of its own path, with that folder's Dockerfile. Throws a 400 otherwise.
 */
export function appBuildOf(b: Record<string, unknown>, apps: { name?: string; module?: string; source?: string; path?: string; pin?: string }[], reachable: (commit: string, pin: string) => boolean) {
  const bad = (msg: string): never => { throw Object.assign(new Error(msg), { status: 400 }); };
  const app = apps.find((a) => a.name === b.app && a.source === "instance") ?? bad(`${String(b.app).slice(0, 64)} isn't a local module's app`);
  if (typeof b.commit !== "string" || !/^[0-9a-f]{40}$/.test(b.commit) || !app.pin || !(b.commit === app.pin || reachable(b.commit, app.pin))) bad(`${app.name}: builds only at its pin ${String(app.pin).slice(0, 12)} or a commit below it`);
  const context = posix.normalize(String(b.context ?? ""));
  if (context.startsWith("..") || posix.isAbsolute(context) || !(context === app.path || context.startsWith(`${app.path}/`))) bad(`${app.name}: a build context is a folder of its own path ${app.path}`);
  if ((b.dockerfile ?? "Dockerfile") !== "Dockerfile") bad(`${app.name}: an instance app's build uses its context's Dockerfile`);
  const service = appService(String(app.name), String(b.service ?? ""), bad);
  return { module: String(app.module), service, context, commit: b.commit as string };
}

/**
 * A Compose service name ([a-zA-Z0-9._-]) as an app's image key: lower-cased, other characters as `-`, and a short hash of the
 * name whenever that changed it, so `api_worker` and `api-worker` never share a tag.
 */
export function appService(app: string, name: string, bad: (msg: string) => never): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) bad(`${app}: service ${name.slice(0, 64)} isn't a Compose service name`);
  const plain = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const service = `app-${app}-${plain}${plain === name ? "" : `-${sha256(name).slice(0, 8)}`}`;
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(service)) bad(`${app}: service ${name} makes too long an image name`);
  return service;
}

/**
 * One image of a context in the instance at `d.commit` (a local module's app service, which apps-mcp deploys): its content is
 * hashed from `git archive` of that commit, so its tag is named the way the compile names a service's, and the image is built in
 * a box when this host lacks it. Returns the tag.
 */
export async function ensureContextImage(o: { module: string; service: string; context: string; builder: string }, d: LocalImageDeps): Promise<string> {
  const dir = join(d.workDir, "builds", `h-${randomBytes(8).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  let hash = "";
  try {
    // A context the commit doesn't have as a folder (missing, or a file) is the commit's own (a build failure), unlike git or
    // the disk failing while staging.
    const type = await new Promise<string>((done) => {
      const p = spawn("git", ["-C", d.instanceDir, "cat-file", "-t", `${d.commit}:${o.context}`], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.on("close", (c) => done(c === 0 ? out.trim() : "missing")).on("error", () => done("tree"));
    });
    if (type !== "tree") failBuild(`${o.service}: ${o.context} isn't a folder of commit ${d.commit.slice(0, 12)}`);
    await stage(d.instanceDir, d.commit, o.context, dir);
    // As the compile checks a service's: every image its Dockerfile names is a stage or pinned by digest, so its tag names one image.
    hash = hashed(dir, o.service, o.context, `at ${d.commit.slice(0, 12)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const input = localInput(o.builder, hash);
  const b: LocalBuild = { service: o.service, module: o.module, context: o.context, hash, input, tag: localTag(o.service, input) };
  await ensureLocalImages({ builder: o.builder, builds: [b] }, d);
  return d.remote ? imageOf(d.store, b.tag)! : b.tag;
}

/**
 * Hosted: one image of a build context the caller sent (PUT /v1/builds/context), unpacked in `dir`: named and cached as a
 * commit's context is (its content hash and the builder name the tag), built by Cloud Build. Returns repo@digest.
 */
export async function ensureUploadedImage(o: { module: string; service: string; dir: string; builder: string }, d: LocalImageDeps & { remote: NonNullable<LocalImageDeps["remote"]> }): Promise<string> {
  const hash = hashed(o.dir, o.service, ".", "as uploaded"), input = localInput(o.builder, hash);
  const b: LocalBuild = { service: o.service, module: o.module, context: ".", hash, input, tag: localTag(o.service, input) };
  const have = await presentAs(b, d);
  if (have) return have.image!;
  const r = await d.remote(b, o.dir);
  saveRecord(d, { tag: b.tag, service: b.service, module: b.module, source: { repo: null, commit: "", path: "." }, input, builder: o.builder, digest: r.digest, image: r.image, built: new Date().toISOString() });
  return r.image;
}

async function buildOne(builder: string, b: LocalBuild, d: LocalImageDeps) {
  const id = `b-${randomBytes(8).toString("hex")}`;
  const dir = join(d.workDir, "builds", id), ctx = join(dir, "ctx"), out = join(dir, "out");
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  mkdirSync(ctx, { recursive: true });
  mkdirSync(out);
  chmodSync(out, 0o777); // the builder runs as the image's uid 1000, whoever this host's user is
  try {
    // A marketplace module's commit from the sources cache (the compile fetched it there), the instance's from its checkout.
    const [repo, commit] = b.from ? [cacheRepo(b.from.url, { cacheDir: d.cacheDir ?? defaultCache() }), b.from.sha] : [d.instanceDir, d.commit];
    await stage(repo, commit, b.context, ctx);
    let hash = "";
    try { hash = contextHash(ctx); } catch (e) { failBuild(`${b.service}: ${b.context} at ${commit.slice(0, 12)}: ${(e as Error).message}`); }
    if (hash !== b.hash) fail(`${b.service}: ${b.context} in the checkout differs from commit ${commit.slice(0, 12)} (an uncommitted or untracked file?)`);
    d.log?.(`local image: building ${b.tag} from ${b.context} at ${commit.slice(0, 12)}`);
    const source = { repo: b.from ? b.from.url : await originOf(d.instanceDir), commit, path: b.context };
    if (d.remote) {
      const r = await d.remote(b, ctx);
      saveRecord(d, { tag: b.tag, service: b.service, module: b.module, source, input: b.input, builder, digest: r.digest, image: r.image, built: new Date().toISOString() });
      d.log?.(`local image: ${b.tag} is ${r.image}`);
      return;
    }
    let box: { container: string } | undefined;
    // A launcher that isn't answering yet (a fresh install's, starting once the apply seeded its computers.json) is waited for
    // a minute; one whose computers are all busy (503), up to an hour.
    for (let busy = 0, down = 0; !box;) {
      try {
        box = (await d.call("/build", { build: id, builder, tag: b.tag, timeoutMs: LOCAL_BUILD_TIMEOUT_MS })) as { container: string };
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status === 404) fail(`the computer launcher has no build route: apply a product that has it (this one's launcher starts at its switch) before enabling an instance service`);
        // Only a refused connection is known never to have reached the launcher: anything else may have started a box.
        if (status === undefined && /ECONNREFUSED/.test(`${(e as Error).message} ${String((e as { cause?: { code?: string } }).cause?.code ?? "")}`) && down < LAUNCHER_WAIT_MS) { down += LAUNCHER_RETRY_MS; await sleep(LAUNCHER_RETRY_MS); continue; }
        if (status !== 503 || busy >= BUSY_WAIT_MS) fail(`${b.service}: no build box: ${(e as Error).message}`);
        busy += BUSY_RETRY_MS;
        await sleep(BUSY_RETRY_MS);
      }
    }
    let exit = "", tail = "", waitFailed = "";
    try {
      const started = Date.now();
      const w = await d.docker(["wait", box.container], { timeoutMs: LOCAL_BUILD_TIMEOUT_MS });
      exit = w.exitCode === 0 ? w.stdout.trim() : "";
      // `docker wait` failing before the deadline (the daemon restarted, the box went) says nothing of the build: the host's.
      if (w.exitCode !== 0 && Date.now() - started < LOCAL_BUILD_TIMEOUT_MS - 1000) waitFailed = w.stderr.trim().slice(-300) || "docker wait failed";
      const l = await d.docker(["logs", "--tail", "400", box.container], { timeoutMs: 60_000 });
      tail = `${l.stdout}${l.stderr}`.slice(-TAIL);
    } finally {
      // ignore: releasing the box is best effort after the run ended
      await d.call("/job/release", { container: box.container, destroy: true }).catch(() => {});
    }
    if (waitFailed) fail(`${b.service}: the build box was lost before it finished: ${waitFailed}`);
    if (exit === "") failBuild(`${b.service}: the build didn't finish within ${LOCAL_BUILD_TIMEOUT_MS / 60_000} minutes`);
    if (exit !== "0") failBuild(`${b.service}: the build failed: ${tail.trim().split("\n").slice(-20).join("\n")}${libc6Hint(tail, ctx)}`);
    const tar = join(out, "image.tar");
    checkArchive(tar, b.tag);
    const meta = metaDigests(join(out, "meta.json"));
    const load = await d.docker(["load", "-i", tar], { timeoutMs: 10 * 60_000 });
    if (load.exitCode !== 0) fail(`${b.service}: docker load failed: ${load.stderr.trim().slice(-300)}`);
    // What the load says it named: this tag, or an image ID (the classic image store), nothing else.
    // The classic store also notes that the tag moved off the image it named before (a rebuild of a changed one).
    const moved = `The image ${b.tag} already exists, renaming the old one with ID `;
    for (const line of load.stdout.split("\n").filter(Boolean)) if (!(line === `Loaded image: ${b.tag}` || /^Loaded image ID: sha256:[0-9a-f]{64}$/.test(line) || (line.startsWith(moved) && /^sha256:[0-9a-f]{64} to empty string$/.test(line.slice(moved.length))))) fail(`${b.service}: docker load reported ${line.slice(0, 120)}`);
    const insp = await d.docker(["image", "inspect", "-f", '{{.Id}} {{index .Config.Labels "aidenhq.local"}}', b.tag]);
    const [digest = "", local = ""] = insp.stdout.trim().split(" ");
    // The containerd image store names an image by its manifest digest, the classic one by its config digest.
    if (insp.exitCode !== 0 || local !== "1" || !meta.includes(digest)) fail(`${b.service}: the loaded ${b.tag} is ${digest || "missing"}, not the image the build reported (${meta.join(", ")})`);
    saveRecord(d, { tag: b.tag, service: b.service, module: b.module, source, input: b.input, builder, digest, built: new Date().toISOString() });
    d.log?.(`local image: ${b.tag} is ${digest}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `git archive <commit>:<context>`, unpacked into `into`: the commit's bytes and modes, nothing from the checkout. */
function stage(instanceDir: string, commit: string, context: string, into: string): Promise<void> {
  return new Promise((done, reject) => {
    const git = spawn("git", ["-C", instanceDir, "archive", "--format=tar", `${commit}:${context}`], { stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar", ["-xf", "-", "-C", into, "--no-same-owner"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    git.stderr.on("data", (c) => (err += c));
    tar.stderr.on("data", (c) => (err += c));
    git.stdout.pipe(tar.stdin);
    tar.stdin.on("error", () => {});
    let left = 2, bad = false;
    const end = (code: number | null) => {
      if (code !== 0) bad = true;
      if (--left) return;
      if (bad) reject(new Error(`local image: ${context} isn't in commit ${commit.slice(0, 12)}: ${err.trim().slice(-300)}`));
      else done();
    };
    git.on("close", end);
    tar.on("close", end);
  });
}

/** The repository the instance came from, as a name only: its origin URL without credentials, or null. */
async function originOf(instanceDir: string): Promise<string | null> {
  const url = await new Promise<string>((r) => {
    const g = spawn("git", ["-C", instanceDir, "remote", "get-url", "origin"], { stdio: ["ignore", "pipe", "ignore"] });
    let s = "";
    g.stdout.on("data", (c) => (s += c));
    g.on("close", (code) => r(code === 0 ? s.trim() : ""));
  });
  return url ? url.replace(/\/\/[^/@]*@/, "//") : null;
}

/** A failed build whose log or Dockerfile upgrades libc6: gVisor can't run that RUN step, which kills the box. */
function libc6Hint(tail: string, ctx: string) {
  const dockerfile = (() => { try { return readFileSync(join(ctx, "Dockerfile"), "utf8"); } catch { return ""; } })();
  if (!/libc6/.test(tail) && !/apt(-get)?\s+(\S+\s+)*(dist-|full-)?upgrade/.test(dockerfile)) return "";
  return "\n(a RUN step that upgrades libc6 can't run in the build box (gVisor): start FROM a base image, pinned by digest, that already has the libc6 it needs)";
}

/** A file the box wrote: a regular file (never a link it planted), at most `max` bytes. */
function boxFile(file: string, max: number) {
  let st;
  try { st = lstatSync(file); } catch { return fail(`the build box wrote no ${file.split("/").pop()}`); }
  if (!st.isFile() || st.size > max) fail(`${file.split("/").pop()} from the build box isn't a regular file of at most ${max} bytes`);
  return st;
}

/** The digests BuildKit's metadata file says it built: the manifest's and the config's. */
function metaDigests(file: string): string[] {
  boxFile(file, 64 * 1024);
  const m = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const ds = [m["containerimage.digest"], m["containerimage.config.digest"]].filter((x): x is string => typeof x === "string" && /^sha256:[0-9a-f]{64}$/.test(x));
  return ds.length ? ds : fail("the build's metadata names no image digest");
}

const DIGEST_ENTRY = /^blobs\/sha256\/[0-9a-f]{64}$/;
const MEMBERS = new Set(["manifest.json", "index.json", "oci-layout", "blobs", "blobs/sha256"]);
const MANIFEST_TYPES = new Set(["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"]);

/**
 * The box's image tarball names `tag` and nothing else: one manifest.json entry whose RepoTags are exactly [tag], one
 * index.json manifest (an image, not another index) whose names are that tag, and only blobs besides. Read from the tar's
 * own headers, never unpacked: a duplicate member, a link or anything else refuses the whole archive, so `docker load`
 * reads exactly what this checked.
 */
export function checkArchive(tar: string, tag: string): void {
  const size = boxFile(tar, 20 * 1024 ** 3).size;
  const fd = openSync(tar, "r");
  try {
    const members = new Map<string, { at: number; size: number }>();
    const head = Buffer.alloc(512);
    for (let pos = 0; ;) {
      if (pos + 512 > size || readSync(fd, head, 0, 512, pos) !== 512) fail("the image tarball is truncated");
      if (head.every((x) => x === 0)) break;
      const str = (o: number, n: number) => head.subarray(o, o + n).toString("latin1").replace(/\0.*$/s, "");
      const len = /^[0-7]{1,11}$/.test(str(124, 12).trim()) ? parseInt(str(124, 12).trim(), 8) : fail("the image tarball has an unreadable member size");
      const prefix = head.subarray(257, 262).toString("latin1") === "ustar" ? str(345, 155) : "";
      const name = (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100)).replace(/^\.\//, "").replace(/\/$/, "");
      const type = str(156, 1) || "0";
      const ok = (type === "5" && MEMBERS.has(name) && name.startsWith("blobs")) || (type === "0" && (DIGEST_ENTRY.test(name) || (MEMBERS.has(name) && !name.startsWith("blobs"))));
      if (!ok) fail(`the image tarball holds ${name.slice(0, 120)} (type ${type}), which no image of ours has`);
      if (members.has(name)) fail(`the image tarball holds ${name} twice`);
      members.set(name, { at: pos + 512, size: len });
      pos += 512 + Math.ceil(len / 512) * 512;
    }
    const json = (name: string) => {
      const m = members.get(name);
      if (!m || m.size > 1024 * 1024) return fail(`the image tarball has no ${name}`);
      const buf = Buffer.alloc(m.size);
      readSync(fd, buf, 0, m.size, m.at);
      try { return JSON.parse(buf.toString("utf8")) as unknown; } catch { return fail(`the image tarball's ${name} isn't JSON`); }
    };
    const manifest = json("manifest.json") as { RepoTags?: unknown }[];
    if (!Array.isArray(manifest) || manifest.length !== 1) fail("the image tarball's manifest.json holds more than one image");
    // Docker's classic store reads these keys case-insensitively: only the exact ones are allowed.
    for (const k of Object.keys(manifest[0] ?? {})) if (!["Config", "RepoTags", "Layers", "LayerSources"].includes(k)) fail(`the image tarball's manifest.json has a key ${k.slice(0, 40)}`);
    const tags = manifest[0]!.RepoTags;
    if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== tag) fail(`the image tarball names ${JSON.stringify(tags).slice(0, 200)}, not ${tag}`);
    const index = json("index.json") as { manifests?: { mediaType?: unknown; annotations?: Record<string, unknown> }[] };
    // containerd reads these keys case-insensitively too: only the exact ones are allowed (annotations are a map, exact).
    for (const k of Object.keys(index ?? {})) if (!["schemaVersion", "mediaType", "manifests", "annotations"].includes(k)) fail(`the image tarball's index.json has a key ${k.slice(0, 40)}`);
    if (!Array.isArray(index?.manifests) || index.manifests.length !== 1) fail("the image tarball's index.json holds more than one image");
    const entry = index.manifests![0]!;
    for (const k of Object.keys(entry ?? {})) if (!["mediaType", "digest", "size", "annotations", "platform", "urls"].includes(k)) fail(`the image tarball's index.json has a key ${k.slice(0, 40)}`);
    if (!MANIFEST_TYPES.has(String(entry.mediaType))) fail(`the image tarball's index.json names a ${String(entry.mediaType).slice(0, 80)}, not an image`);
    const a = entry.annotations ?? {};
    const named = a["io.containerd.image.name"], ref = a["org.opencontainers.image.ref.name"];
    if (named !== undefined && named !== tag && named !== `docker.io/${tag}`) fail(`the image tarball names ${String(named).slice(0, 200)}, not ${tag}`);
    if (ref !== undefined && ref !== tag.split(":")[1] && ref !== tag) fail(`the image tarball names ${String(ref).slice(0, 200)}, not ${tag}`);
  } finally {
    closeSync(fd);
  }
}

/**
 * A fresh install's first build (no generation has switched yet): the computer launcher waits for config/computers.json, which
 * only the switch writes, and reads launcher_kernel_key once when it starts. So, in this order, the key is made (compile's own
 * generator, which only an unstaged compile runs) and the staged computers.json beside the plan goes live; the launcher then
 * starts with both. A host with a live computers.json is left as it is. Returns whether it seeded.
 */
export function firstInstall(planFile: string, configDir: string, secretsDir: string): boolean {
  const live = join(configDir, "computers.json"), staged = join(dirname(planFile), "computers.json");
  if (existsSync(live) || !existsSync(staged) || resolve(staged) === resolve(live)) return false;
  ensureOptionalSecrets(secretsDir, ["launcher_kernel_key"], "paperclip_auth_secret", true);
  writeFileSync(`${live}.tmp`, readFileSync(staged));
  renameSync(`${live}.tmp`, live);
  return true;
}

// CLI: node kernel/src/local-images.ts ensure <local-builds.json> <instance dir> <commit>   (ops/apply-config-work.sh)
if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const [cmd, planFile, instanceDir, commit] = process.argv.slice(2);
  try {
    if (cmd !== "ensure" || !planFile || !instanceDir || !commit) fail("usage: local-images.ts ensure <local-builds.json> <instance dir> <commit>");
    const plan = JSON.parse(readFileSync(planFile!, "utf8")) as LocalBuilds;
    if (plan.builds.length) {
      const secrets = process.env.AIDENHQ_SECRETS_DIR ?? fail("AIDENHQ_SECRETS_DIR is not set");
      if (firstInstall(planFile!, resolve(process.env.AIDENHQ_CONFIG_DIR ?? "config"), secrets)) console.log("local images: a fresh install: the launcher's config and key are in place");
      const key = (() => { try { return readFileSync(join(secrets, "launcher_kernel_key"), "utf8").trim(); } catch { return ""; } })() || fail("no launcher_kernel_key in the secrets dir");
      // One attempt per call: a /build whose answer was lost may have started its box (the lease reaps it), so it is never sent twice.
      const call = launcherClient(process.env.AIDENHQ_LAUNCHER_URL ?? "http://10.231.0.1:8199", () => key);
      // The running launcher's work dir (it mounts only folders under it), which a staged config can't move before the switch.
      const workDir = (JSON.parse(readFileSync(join(resolve(process.env.AIDENHQ_CONFIG_DIR ?? "config"), "computers.json"), "utf8")) as { work_dir: string }).work_dir;
      const r = await ensureLocalImages(plan, {
        instanceDir: instanceDir!, commit: commit!, workDir, call, docker: dockerRun,
        store: join(resolve(process.env.AIDENHQ_DATA_DIR ?? "data"), "kernel", "local-images"),
        log: (...a) => console.log(...a),
      });
      console.log(`local images: ${r.built.length} built, ${r.present.length} present`);
      // The board's module page notes a marketplace module rebuilt here (from the same source its owner saved): rebuilt.json
      // in the board's read-only state folder, the newest build per module.
      const mirror = process.env.AIDENHQ_GENERATIONS_MIRROR;
      if (mirror && r.rebuilt.length) {
        const file = join(dirname(mirror), "rebuilt.json");
        const was = (() => { try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return {}; } })();
        const at = new Date().toISOString();
        for (const x of r.rebuilt) was[x.module] = { at, commit: x.commit };
        writeFileSync(`${file}.tmp`, JSON.stringify(was));
        renameSync(`${file}.tmp`, file);
      }
    }
  } catch (e) {
    const msg = (e as Error).message;
    console.error(msg.startsWith("local image:") ? msg : `local image: ${msg}`);
    process.exit(1);
  }
}

export function dockerRun(args: string[], { timeoutMs = 120_000 }: { timeoutMs?: number } = {}): Promise<Run> {
  return new Promise((done) => {
    const p = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout = (stdout + c).slice(-TAIL)));
    p.stderr.on("data", (c) => (stderr = (stderr + c).slice(-TAIL)));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", (code) => { clearTimeout(t); done({ exitCode: code ?? -1, stdout, stderr }); });
    p.on("error", (e) => { clearTimeout(t); done({ exitCode: -1, stdout, stderr: e.message }); });
  });
}
