// The service images built in a build box (config/local-builds.json, written by the compile: scripts/compiler/services.ts):
// the instance repo's modules' and the marketplace modules'. The host never builds them. For each one this host lacks, the
// apply (ops/apply-config-work.sh, before the switch) runs `ensure`, which:
//   1. stages the build context with `git archive` of the exact commit (bytes and modes): the instance's, or a marketplace
//      module's pinned commit in the sources cache; and refuses unless its content hash is the one the compile named the
//      image by: the image is built from the commit, never a checkout;
//   2. builds it in a build box (the computer launcher's /build: rootless BuildKit under gVisor, the context read-only, no
//      socket, secret or private network; services/computer/builder.ts);
//   3. checks the box's tarball names exactly its own tag (aidenhq-local/<service>:<input>) before `docker load` could
//      overwrite any other image's tag, loads it, and checks the loaded image is the digest BuildKit reported;
//   4. records one artifact per image: where its source came from, the input hash (the cache key) and the verified output
//      digest. An image is present only while its tag still names that digest.
// A marketplace module's image runs only as the digest its owner saved (`digest`; the Library's preview built it and showed
// it): the apply never builds one, since a build's digest is new each time. It is present as exactly that digest, or the apply
// is refused until the owner saves the image again. `previewImages` is the Library's build: it builds what is missing and
// returns each image's digest, for the owner to save.
// Builds run one at a time. Every failure throws one `local image: …` line.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { contextHash, localInput, localTag, type LocalBuild, type LocalBuilds } from "../../scripts/compiler/services.ts";
import { cacheRepo, defaultCache } from "../../scripts/compiler/sources.ts";
import { BUILDER_REF, LOCAL_TAG } from "../../services/computer/builder.ts";
import { launcherClient } from "./boxes.ts";

type Call = (route: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Run = { exitCode: number; stdout: string; stderr: string };

/**
 * One built image (PR4's sharing reads the same record): `source` is the instance repository (its origin, credentials
 * stripped; null without one), the commit it was built from and the module's build context in it; `input` the cache key;
 * `digest` the image ID the loaded tag named, checked against BuildKit's own report of what it built.
 */
export type Artifact = { tag: string; service: string; module: string; source: { repo: string | null; commit: string; path: string }; input: string; builder: string; digest: string; built: string };

export type LocalImageDeps = {
  instanceDir: string; commit: string;
  /** The host's work_dir (computers.json): the launcher mounts `<workDir>/builds/<id>/{ctx,out}` and nothing else. */
  workDir: string;
  /** Where the artifact records live (`<data>/kernel/local-images`). */
  store: string;
  /** The sources cache (scripts/compiler/sources.ts) a marketplace module's commit is read from: the compile fetched it. */
  cacheDir?: string;
  call: Call;
  docker(args: string[], o?: { timeoutMs?: number }): Promise<Run>;
  sleep?(ms: number): Promise<void>;
  log?(...a: unknown[]): void;
};

/** How long one build may take, and how long a build waits for a free computer (the launcher answers 503 while all are busy). */
export const LOCAL_BUILD_TIMEOUT_MS = 30 * 60_000;
const BUSY_WAIT_MS = 60 * 60_000, BUSY_RETRY_MS = 30_000;
const TAIL = 64 * 1024;

const fail = (msg: string): never => { throw new Error(`local image: ${msg}`); };
const recordFile = (store: string, tag: string) => join(store, `${tag.slice("aidenhq-local/".length).replace(":", "@")}.json`);

/** The record of an image whose tag still names the digest it was built as, else null. */
async function presentAs(b: LocalBuild, d: LocalImageDeps): Promise<Artifact | null> {
  const file = recordFile(d.store, b.tag);
  if (!existsSync(file)) return null;
  const rec = JSON.parse(readFileSync(file, "utf8")) as Artifact;
  const id = (await d.docker(["image", "inspect", "-f", "{{.Id}}", b.tag])).stdout.trim();
  return rec.input === b.input && rec.digest === id ? rec : null;
}

/** What the owner is told when a marketplace image isn't the one he saved. */
const saveAgain = (b: LocalBuild) => `save ${b.module}'s images again in the Library (#/fleet/library?entry=${b.module}), which shows the digest it runs`;

/**
 * The apply's step: every image present as the one its compile named. An instance image this host lacks is built; a
 * marketplace image must already be here as exactly the digest its owner saved.
 */
export async function ensureLocalImages(plan: LocalBuilds, d: LocalImageDeps): Promise<{ built: string[]; present: string[] }> {
  const built: string[] = [], present: string[] = [];
  await eachImage(plan, d, async (b, rec, build) => {
    if (b.from) {
      if (!b.digest) return fail(`${b.service}: no image digest is saved for it: ${saveAgain(b)}`);
      if (!rec) return fail(`${b.service}: the image you saved (${b.digest}) isn't on this host, and a new build would be another image: ${saveAgain(b)}`);
      if (rec.digest !== b.digest) fail(`${b.service}: built from ${b.from.sha.slice(0, 12)} it is ${rec.digest}, not the image you saved (${b.digest}): ${saveAgain(b)}`);
    }
    if (rec) present.push(b.tag);
    else (await build(), built.push(b.tag));
  });
  return { built, present };
}

/**
 * The Library's preview of a marketplace module's images (`from` set): each one built in a box from its pinned commit unless
 * this host has it already, and its digest by tag: the one an owner's save binds, and the apply then requires.
 */
export async function previewImages(plan: LocalBuilds, d: LocalImageDeps): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await eachImage(plan, d, async (b, rec, build) => {
    if (!b.from) fail(`${b.service}: only a marketplace module's image is previewed`);
    out[b.tag] = (rec ?? (await build())).digest;
  });
  return out;
}

/**
 * The apply planner's check (apply-tier.ts) of the marketplace images a commit runs: each one built here as exactly the digest
 * its owner saved, read from the artifact records (the apply checks the loaded image again). A problem per one that isn't.
 */
export function savedImageProblems(builds: LocalBuild[], store: string): string[] {
  return builds.filter((b) => b.from).flatMap((b) => {
    const file = recordFile(store, b.tag);
    const rec = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Artifact) : undefined;
    return rec?.input === b.input && rec.digest === b.digest ? [] : [`${b.service} would run code whose image you haven't saved (${rec ? `it is ${rec.digest}` : "not built here"}): ${saveAgain(b)}`];
  });
}

/**
 * The kernel's preview for the Library (settings-change.ts libraryPlan): one build per set of images at a time, shared by
 * every plan that asks for it; a plan waits at most `waitMs` (the board's request is short), then is told to look again
 * while the build goes on. A failed build answers the next plan, which starts it again.
 */
export function imagePreview(d: LocalImageDeps, waitMs = 150_000) {
  const running = new Map<string, Promise<Record<string, string>>>();
  return (plan: LocalBuilds): Promise<Record<string, string>> => {
    const key = plan.builds.map((b) => b.tag).sort().join(",");
    let p = running.get(key);
    if (!p) {
      p = previewImages(plan, d).finally(() => running.delete(key));
      running.set(key, p);
      p.catch((e) => d.log?.(`local image: preview failed: ${(e as Error).message}`));
    }
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<never>((_, no) => (timer = setTimeout(() => no(Object.assign(new Error(`its services are being built in a build box from their source: open it again in a few minutes`), { status: 409 })), waitMs)));
    return Promise.race([p, wait]).finally(() => clearTimeout(timer));
  };
}

/** Each build, its tag checked against its inputs, with its artifact when present and a build that pulls the builder once. */
async function eachImage(plan: LocalBuilds, d: LocalImageDeps, each: (b: LocalBuild, rec: Artifact | null, build: () => Promise<Artifact>) => Promise<void>) {
  if (!plan.builds.length) return;
  if (!BUILDER_REF.test(plan.builder)) fail(`the builder ${plan.builder} isn't moby/buildkit by digest`);
  let pulled = false;
  for (const b of plan.builds) {
    // The tag is re-derived here: the record and the compose file must name what the context hashes to.
    if (b.input !== localInput(plan.builder, b.hash) || b.tag !== localTag(b.service, b.input) || !LOCAL_TAG.test(b.tag)) fail(`${b.service}: its tag doesn't match its inputs (recompile)`);
    await each(b, await presentAs(b, d), async () => {
      // The builder is pulled here, by digest, so the launcher's /build only starts the box.
      if (!pulled && (await d.docker(["image", "inspect", plan.builder])).exitCode !== 0) {
        const p = await d.docker(["pull", "-q", plan.builder], { timeoutMs: 10 * 60_000 });
        if (p.exitCode !== 0) fail(`couldn't pull the builder: ${p.stderr.trim().slice(-300)}`);
      }
      pulled = true;
      return buildOne(plan.builder, b, d);
    });
  }
}

async function buildOne(builder: string, b: LocalBuild, d: LocalImageDeps): Promise<Artifact> {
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
    try { hash = contextHash(ctx); } catch (e) { fail(`${b.service}: ${b.context} at ${commit.slice(0, 12)}: ${(e as Error).message}`); }
    if (hash !== b.hash) fail(`${b.service}: ${b.context} in the checkout differs from commit ${commit.slice(0, 12)} (an uncommitted or untracked file?)`);
    d.log?.(`local image: building ${b.tag} from ${b.context} at ${commit.slice(0, 12)}`);
    let box: { container: string } | undefined;
    for (let waited = 0; !box; waited += BUSY_RETRY_MS) {
      try {
        box = (await d.call("/build", { build: id, builder, tag: b.tag, timeoutMs: LOCAL_BUILD_TIMEOUT_MS })) as { container: string };
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status === 404) fail(`the computer launcher has no build route: apply a product that has it (this one's launcher starts at its switch) before enabling an instance service`);
        if (status !== 503 || waited >= BUSY_WAIT_MS) fail(`${b.service}: no build box: ${(e as Error).message}`);
        await sleep(BUSY_RETRY_MS);
      }
    }
    let exit = "", tail = "";
    try {
      const w = await d.docker(["wait", box.container], { timeoutMs: LOCAL_BUILD_TIMEOUT_MS });
      exit = w.exitCode === 0 ? w.stdout.trim() : "";
      const l = await d.docker(["logs", "--tail", "400", box.container], { timeoutMs: 60_000 });
      tail = `${l.stdout}${l.stderr}`.slice(-TAIL);
    } finally {
      await d.call("/job/release", { container: box.container, destroy: true }).catch(() => {});
    }
    if (exit === "") fail(`${b.service}: the build didn't finish within ${LOCAL_BUILD_TIMEOUT_MS / 60_000} minutes`);
    if (exit !== "0") fail(`${b.service}: the build failed: ${tail.trim().split("\n").slice(-20).join("\n")}${libc6Hint(tail, ctx)}`);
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
    const rec: Artifact = { tag: b.tag, service: b.service, module: b.module, source: { repo: b.from ? b.from.url : await originOf(d.instanceDir), commit, path: b.context }, input: b.input, builder, digest, built: new Date().toISOString() };
    mkdirSync(d.store, { recursive: true });
    const file = recordFile(d.store, b.tag);
    writeFileSync(`${file}.tmp`, JSON.stringify(rec, null, 2) + "\n");
    renameSync(`${file}.tmp`, file);
    d.log?.(`local image: ${b.tag} is ${digest}`);
    return rec;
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

// CLI: node kernel/src/local-images.ts ensure <local-builds.json> <instance dir> <commit>   (ops/apply-config-work.sh)
if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const [cmd, planFile, instanceDir, commit] = process.argv.slice(2);
  try {
    if (cmd !== "ensure" || !planFile || !instanceDir || !commit) fail("usage: local-images.ts ensure <local-builds.json> <instance dir> <commit>");
    const plan = JSON.parse(readFileSync(planFile!, "utf8")) as LocalBuilds;
    if (plan.builds.length) {
      const secrets = process.env.AIDENHQ_SECRETS_DIR ?? fail("AIDENHQ_SECRETS_DIR is not set");
      const key = (() => { try { return readFileSync(join(secrets, "launcher_kernel_key"), "utf8").trim(); } catch { return ""; } })() || fail("no launcher_kernel_key in the secrets dir");
      // One attempt per call: a /build whose answer was lost may have started its box (the lease reaps it), so it is never sent twice.
      const call = launcherClient(process.env.AIDENHQ_LAUNCHER_URL ?? "http://10.231.0.1:8199", () => key);
      // The running launcher's work dir (it mounts only folders under it), which a staged config can't move before the switch.
      const workDir = (JSON.parse(readFileSync("config/computers.json", "utf8")) as { work_dir: string }).work_dir;
      const r = await ensureLocalImages(plan, {
        instanceDir: instanceDir!, commit: commit!, workDir, call, docker: dockerRun,
        store: join(resolve(process.env.AIDENHQ_DATA_DIR ?? "data"), "kernel", "local-images"),
        log: (...a) => console.log(...a),
      });
      console.log(`local images: ${r.built.length} built, ${r.present.length} present`);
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
