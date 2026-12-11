import { createHash, timingSafeEqual } from "node:crypto";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, cpSync, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type Box, docker, ensureImage, exec, EXTRA, RUN_MS } from "./docker.ts";
import { type Apps, type AppBuilder, type LaunchInputs, Problem, type Runners, type Runtime, RuntimeFailed } from "./runtime.ts";
import { addressesOf, checkServices, dockerApps, forgetKept, noAddress } from "./apps-docker.ts";
import { beginPreparing } from "./preparing.ts";
import { listConfined, Missing, openConfined, readConfined, readConfinedJson } from "./confined.ts";
import { APP_ADDRESSES, claimAddresses, NoRoom, ensureAppNetwork, ensureCanaryNetwork, memberHosts, removeAppNetwork, removeCanaryNetwork, sweepCanaryNetworks } from "./appnet.ts";
import { appNetwork, appVolume, baseDir, composeVolume, type Ctx, imagesDir, inDir, JOB_KEEP_MS, loadedMarker, loginDir, outDir, outRoot, Refused, launchInputs, runDir, secretsDir, serviceInputs, capScript, PKG_CACHE, PKG_CACHE_VOLUME, serviceContainer, sessionSecrets, TRIM_SCRIPT } from "./kinds.ts";
import { APP_BODY_CAP, AppBuildOptions, APP_REQUEST_MAX, APP_REQUEST_TIMEOUT_MS, AppRequest, type AppResponse, type AppSpec, type AppStats, type AppStatus, AppVolume, PinnedImage, type RunnerSpec, appRunId, BuildId, BuildResult, CheckpointManifest, CheckResult, containerName, CONTEXT_MAX, ImageApp, JobResult, PutRun, type RunResult, REPO_IMAGE, RunId, type RunView, SYFT_IMAGE, HOST_SKIP, LABEL, PRODUCT_OUT_OF_SCOPE, SAMPLE_FILE } from "./protocol.ts";
import { TERM_ROUTE, termProxy } from "./term.ts";
import { claudeBox, EXEC_ROUTE } from "./claude-box.ts";
import { dockerRunners } from "./runner.ts";
import { appBuilds, LABELS } from "./appbuild.ts";


const JSON_MAX = 1024 * 1024;
// A ranged file read is bounded here too: a caller asking for a transcript page gets bytes, never the file.
const FILE_RANGE_MAX = 256 * 1024;
// A bulk export file: the kernel's own bound (32 MB) is the most one request may carry.
const WORKSPACE_MAX = 32 * 1024 * 1024;
const PROGRESS_PAGE = 1000;
const digest = (v: string) => createHash("sha256").update(v).digest();

const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

async function body(req: http.IncomingMessage, max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    size += buf.length;
    if (size > max) throw new Problem(413, "too_large", `a body is at most ${max} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// Entries the box side may not smuggle into a context: anything but regular files and folders, or a path that climbs out.
function walkClean(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walkClean(join(dir, e.name));
    else if (!e.isFile()) throw new Problem(400, "bad_context", `${join(dir, e.name)} is not a regular file`);
  }
}

const PROGRESS_BYTES = 256 * 1024;
const LINE_MAX = 16 * 1024;
const AppRequestBody = z.object({ gen: z.number().int().positive(), request: AppRequest, timeoutMs: z.number().int().positive().max(10 * 60_000).default(APP_REQUEST_TIMEOUT_MS) }).strict();
const AppExec = z.object({ gen: z.number().int().positive(), script: z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,63}$/), timeoutMs: z.number().int().min(1000).max(600_000) }).strict();
const TermJson = z.object({ username: z.string().min(1), credential: z.string().min(1) });
const CKPT_FILES = ["state.bundle", "harness.tar", "manifest.json"];
// An image a compose service pulls by name: what `docker pull` takes, never an option, never a local image id.
const PullRef = z.string().regex(/^[a-z0-9][A-Za-z0-9._/:@-]{0,254}$/).refine((r) => !r.startsWith("sha256:"), "a registry reference");

// A finished build's image goes into Docker once, tagged: the record names a loaded image, never a tar. The marker that it
// was imported lives in the launcher's own run folder, since the build's out folder is the builder's to write; the tar is
// read through one confined descriptor, so a link the builder leaves there never points Docker at another file. An image
// that cannot be imported is a failed build (its reason first in the log), never a result that retries forever.
export async function loadBuild(state: string, b: Box): Promise<{ tag: string | null; why?: string }> {
  const out = outDir(state, b.id, b.gen), marker = loadedMarker(state, b.id, b.gen);
  if (b.exitCode !== 0 || !b.tag) return { tag: null };
  const done = () => {
    rmSync(join(out, "image.tar"), { force: true });
    rmSync(baseDir(state, b.id), { recursive: true, force: true });
    return { tag: b.tag };
  };
  const imported = () => {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "");
    return done();
  };
  if (existsSync(marker)) return done();
  let fd: number;
  try {
    fd = openConfined(out, "image.tar");
  } catch (e) {
    if (e instanceof Missing) return { tag: null, why: "the build left no image" };
    throw e;
  }
  let l;
  try {
    l = await docker(["load", "-q"], { timeoutMs: 20 * 60_000, stdin: fd });
  } finally {
    closeSync(fd);
  }
  const loaded = /Loaded image(?: ID)?: (\S+)/.exec(l.stdout)?.[1];
  if (l.exitCode !== 0 || !loaded) return { tag: null, why: `the image could not be imported: ${l.stderr.trim() || "docker load named no image"}` };
  if (loaded !== b.tag && (await docker(["tag", loaded, b.tag])).exitCode !== 0) return { tag: null, why: `the image could not be tagged ${b.tag}` };
  // The marker first: a restart between the two loads the tar again (idempotent), never reports a loaded image as lost.
  return imported();
}

// Jobs long past their deadline: their caller has read the answer or given up. Each container and run folder goes, so a
// caller that died mid-run leaks neither (an app network's few addresses included).
export async function sweepJobs(rt: Pick<Runtime, "remove" | "networks">, state: string, list: Box[], now: number): Promise<void> {
  for (const b of list) {
    if (b.kind !== "job" || b.deadline === null || b.deadline + JOB_KEEP_MS > now) continue;
    await rt.remove(b.name);
    if (rt.networks !== false) await removeCanaryNetwork(b.id);
    rmSync(runDir(state, b.id), { recursive: true, force: true });
  }
  // A canary's network outlives nothing: once its job's container is gone, so is it.
  if (rt.networks !== false) await sweepCanaryNetworks(new Set(list.filter((b) => b.kind === "job").map((b) => b.id)), now);
}

// The app request's fetch, bounded only by the caller's remaining budget (`timeoutMs`); `gone` ends it when the caller stops.
export async function readAppResponse(url: URL, r: AppRequest, timeoutMs: number, gone: AbortSignal): Promise<AppResponse> {
  if (gone.aborted) throw new Problem(409, "caller_gone", "the caller stopped waiting");
  const res = await fetch(url, { method: r.method, headers: r.headers, ...(r.body !== undefined ? { body: r.body } : {}), redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))), gone]) }).catch((e: unknown) => {
    if (gone.aborted) throw new Problem(409, "caller_gone", "the caller stopped waiting");
    throw new Problem(502, "app_unreachable", `the app didn't answer: ${e instanceof Error ? e.message : String(e)}`);
  });
  const headers: Record<string, string | string[]> = {};
  res.headers.forEach((v, k) => (headers[k] = k === "set-cookie" ? res.headers.getSetCookie() : v));
  const reader = res.body?.getReader();
  const dec = new TextDecoder();
  let text = "";
  let cut = false;
  let interrupted = false;
  // The status stands even when the body breaks off: what arrived is returned, marked cut.
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (text.length >= APP_BODY_CAP) {
        await reader.cancel();
        text = text.slice(0, APP_BODY_CAP);
        cut = true;
        break;
      }
    }
  } catch {
    interrupted = true;
  }
  return { status: res.status, headers, body: text, ...(cut ? { cut: true as const } : {}), ...(interrupted ? { interrupted: true as const } : {}) };
}

export function controlServer(cfg: Config, rt: Runtime) {
  const runtime = rt.runtimeClass;
  const ctx = (): Ctx => ({ state: cfg.state, runtime, network: cfg.network.name, boxUrl: cfg.boxUrl, user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, now: Date.now() });
  // A run's newest container: an app's main one, never one of its other services.
  const latest = (list: Box[]) => list.filter((b) => b.service === null).sort((a, b) => b.gen - a.gen)[0];
  const builds: AppBuilder = rt.appBuilds ?? appBuilds({ state: cfg.state });
  const locks = new Map<string, Promise<unknown>>();
  // One mutation of a run at a time (launch, publish a context, stop, purge), so two PUTs of one generation make one container.
  // An app's requests in flight (shared): a lifecycle step on the run waits for them, and they wait for it, so a request never
  // reaches a generation other than the one it checked, nor an address another container took over meanwhile.
  const inflight = new Map<string, Set<Promise<unknown>>>();
  const serial = <T>(id: string, f: () => Promise<T>): Promise<T> => {
    const step = async () => {
      await Promise.allSettled([...(inflight.get(id) ?? [])]);
      return f();
    };
    const run = (locks.get(id) ?? Promise.resolve()).then(step, step);
    const tail = run.catch(() => undefined);
    locks.set(id, tail);
    void tail.then(() => locks.get(id) === tail && locks.delete(id));
    return run;
  };

  const shared = async <T>(id: string, f: () => Promise<T>): Promise<T> => {
    for (;;) {
      const tail = locks.get(id);
      await tail;
      if (locks.get(id) === tail) break;
    }
    const p = f();
    const set = inflight.get(id) ?? new Set<Promise<unknown>>();
    inflight.set(id, set.add(p));
    try {
      return await p;
    } finally {
      set.delete(p);
      if (!set.size && inflight.get(id) === set) inflight.delete(id);
    }
  };

  const dir = (b: Box) => outDir(cfg.state, b.id, b.gen);
  const hasResult = (b: Box) => (b.kind === "session" ? has(dir(b), "result.json") : b.state === "exited");
  // What the box's runner left of its top processes by memory (image/runner/sampler.ts): the box writes it, so it is read as a bounded, linkless file and checked.
  const topProcesses = (b: Box) => {
    const top = z.array(z.string().max(400).regex(/^[^\u0000\ud800-\udfff]*$/u)).max(5).safeParse(readConfinedJson(dir(b), SAMPLE_FILE, 8 * 1024));
    return top.success && top.data.length ? { topProcesses: top.data } : {};
  };
  const view = (b: Box): RunView => ({ id: b.id, gen: b.gen, state: b.state === "created" ? "missing" : b.state, exitCode: b.exitCode, oom: b.oom, ...(b.oom && b.kind === "session" ? topProcesses(b) : {}), hasResult: hasResult(b), startedAt: b.startedAt, finishedAt: b.finishedAt, ...(b.kind === "runner" ? { config: b.config } : {}) });

  // A fresh out folder for this generation, made by the launcher alone.
  const freshOut = (id: string, gen: number, kind: string) => {
    const out = outDir(cfg.state, id, gen);
    rmSync(out, { recursive: true, force: true });
    rmSync(loadedMarker(cfg.state, id, gen), { force: true });
    mkdirSync(out, { recursive: true });
    // The builder and a job run as uids of their own, so their out folder must let them write.
    if (kind === "build" || kind === "job") chmodSync(out, 0o777);
    mkdirSync(inDir(cfg.state, id), { recursive: true });
    if (kind === "claude") mkdirSync(loginDir(cfg.state), { recursive: true, mode: 0o700 });
    return out;
  };

  // A stop or removal the runtime refuses fails the call; a box already gone counts as done.
  const failed = (code: string) => (e: unknown) => {
    throw e instanceof RuntimeFailed ? new Problem(500, code, e.message) : e;
  };
  const stopBox = (name: string) => rt.stop(name, cfg.stopGraceS * 1000).catch(failed("docker_stop_failed"));
  const rmBox = (name: string) => rt.remove(name).catch(failed("docker_rm_failed"));

  const logs = async (name: string, tail = 400, since?: number) => {
    let text = "";
    for await (const chunk of rt.logs(name, { follow: false, tail, ...(since ? { since } : {}) })) text += chunk;
    // Postgres keeps no NUL in text or JSON.
    return Array.from(text.replaceAll("\0", "")).slice(-64 * 1024).join("");
  };

  // What runs an app and a CI runner: the runtime's own (hosted), else this server's Docker.
  const apps: Apps = rt.apps ?? dockerApps({ cfg, rt, ctx, freshOut, stopBox, rmBox, latest, logs });
  const runners: Runners = rt.runners ?? dockerRunners(cfg);

  // The caller's verdict on generation `from` failed: it goes, and the kept generation `gen` runs again. Repeating it once done answers the same status.
  async function restoreApp(id: string, gen: number, from: number) {
    const now = latest(await rt.list(id));
    if (now && now.gen !== from && now.gen !== gen) throw new Problem(409, "stale_gen", `app run ${id} runs generation ${now.gen}, not ${from}`);
    await apps.restore(id, gen, from);
    const out = latest(await rt.list(id));
    if (!out) throw new Problem(500, "restore_failed", "the app's workload is gone");
    return apps.status(out);
  }

  // A resumed session gets the checkpoint as /aidenhq-in/checkpoint: a relaunch from its own latest earlier generation, a
  // `continue` from the session it continues (any generation; the kernel authorized it before asking).
  async function stageCheckpoint(id: string, gen: number, from: string, n: number) {
    const root = outRoot(cfg.state, from);
    const prev = listConfined(root, "")
      .flatMap((x) => (/^g\d+$/.test(x) && (from !== id || Number(x.slice(1)) < gen) ? [Number(x.slice(1))] : []))
      .sort((a, b) => b - a)
      .find((g) => listConfined(root, `g${g}/checkpoint/${n}`).length > 0);
    if (prev === undefined) throw new Problem(409, "resume_missing", `run ${from} has no checkpoint ${n} to resume`);
    const stage = join(runDir(cfg.state, id), `ckpt-${randomBytes(6).toString("hex")}`);
    mkdirSync(stage, { recursive: true });
    try {
      for (const name of listConfined(root, `g${prev}/checkpoint/${n}`).filter((x) => CKPT_FILES.includes(x))) {
        const fd = openConfined(root, `g${prev}/checkpoint/${n}/${name}`);
        await pipeline(createReadStream("", { fd }), createWriteStream(join(stage, name)));
      }
      mkdirSync(inDir(cfg.state, id), { recursive: true });
      rmSync(join(inDir(cfg.state, id), "checkpoint"), { recursive: true, force: true });
      renameSync(stage, join(inDir(cfg.state, id), "checkpoint"));
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  // A check that inventories images gets an SBOM of each image a running container uses, and of its own, made here by the
  // pinned syft with no network (one image saved at a time, its tar removed after), so the box sees SBOMs, never layers.
  // `index.tsv` (file, ref, error, out-of-scope reason; `-` for an empty one) is written last, so its presence means staged; until then the launch answers busy and
  // the kernel asks again. `complete` marks an enumeration Docker answered in full.
  // A run's staging job in flight; removing the run cancels it, so it never publishes into a removed run.
  const staging = new Map<string, { cancelled: boolean }>();
  // Volumes a trim runs on (the shared cache's cap too), with the promise that settles when it ends and a way to end it early.
  const trimming = new Map<string, { end: Promise<void>; stop: () => void }>();
  // A trim container a restart left running still holds its volume: the mark lived in the process that started it.
  const trimRunning = async (volume: string) => (await docker(["ps", "-q", "--filter", `name=aidenhq-trim-${volume}`])).stdout.trim() !== "";
  // How long a launch waits for a cap it ended to go away before it answers busy.
  const CACHE_WAIT_MS = 5_000;
  // Session launches in flight that mount the shared cache: a cap waits for them, so it never deletes under one.
  let cacheLaunches = 0;
  let cacheIdle: (() => void)[] = [];
  // A cap yields to a launch: it is stopped, then the launch waits for its container to go, and joins the launches a later cap waits for.
  const holdCacheLaunch = async (): Promise<() => void> => {
    for (;;) {
      const held = trimming.get(PKG_CACHE_VOLUME);
      if (held === undefined) {
        if (await trimRunning(PKG_CACHE_VOLUME)) throw new Problem(503, "busy", "the shared package cache is being capped");
        break;
      }
      held.stop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([held.end.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), CACHE_WAIT_MS)))]);
      clearTimeout(timer);
      if (!done) throw new Problem(503, "busy", "the shared package cache is being trimmed");
    }
    cacheLaunches++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--cacheLaunches === 0) for (const wake of cacheIdle.splice(0)) wake();
    };
  };
  const cacheLaunchesDone = () => (cacheLaunches ? new Promise<void>((r) => cacheIdle.push(r)) : Promise.resolve());
  const startStaging = (id: string, job: (token: { cancelled: boolean }) => Promise<void>, what: string) => {
    const token = { cancelled: false };
    staging.set(id, token);
    void job(token)
      .catch((e: unknown) => console.error(`launcher: staging ${what} for ${id}:`, e))
      .finally(() => {
        if (staging.get(id) === token) staging.delete(id);
      });
  };
  const oneLine = (s: string, or: string) => (s.trim() || or).replace(/\s+/g, " ").slice(-300);
  // The room a scan target needs: the launcher's disk must stay above the floor (legacy's 30 GB) with the target's own size taken.
  const floorBytes = cfg.sbomMinFreeGb * 1024 ** 3;
  const freeBytes = () => {
    const s = statfsSync(cfg.state);
    return Number(s.bavail) * Number(s.bsize);
  };
  const gb = (bytes: number) => Math.max(0, Math.floor(bytes / 1024 ** 3));
  const tsv = (file: string, ref: string, err = "", reason = "") => [file || "-", ref, err || "-", reason || "-"].join("\t");
  // A container runs the product's own code when it is a computer (every launcher kind but an app) or a release image run by the
  // release's own stack. An image is the product's only while every container running it is (legacy's rule).
  const isProduct = (ref: string, kind: string, project: string) => (kind !== "" && kind !== "app") || (project === cfg.composeProject && cfg.productImages.has(ref));
  async function stageImages(id: string, own: string, scanProduct: boolean, job: { cancelled: boolean }) {
    const dir = imagesDir(cfg.state, id), next = `${dir}.next`, work = join(next, "work");
    const ps = await docker(["ps", "-q", "--no-trunc"]);
    const running = ps.stdout.split("\n").filter(Boolean);
    const pairs = running.length ? await docker(["inspect", "-f", `{{.Image}}\t{{.Config.Image}}\t{{index .Config.Labels "${LABEL.kind}"}}\t{{index .Config.Labels "com.docker.compose.project"}}`, ...running]) : { exitCode: 0, stdout: "", stderr: "" };
    const mine = await docker(["image", "inspect", "-f", "{{.Id}}", own]);
    // Each (image, name) pair is inventoried: an alias is a target of its own, and two images under one tag (a rolling
    // update) are two SBOMs of one target, which the scan reconciles as one inventory.
    // An image id (and a tag) is the product's only while every use of it is.
    const seen = new Map<string, { ref: string; img: string }>();
    const imgProduct = new Map<string, boolean>();
    const note = (img: string, ref: string, product: boolean) => {
      seen.set(`${img}\t${ref}`, { ref, img });
      imgProduct.set(img, product && (imgProduct.get(img) ?? true));
    };
    for (const l of pairs.stdout.split("\n")) {
      const [img, ref, kind = "", project = ""] = l.split("\t");
      if (img && ref) note(img, ref, isProduct(ref, kind, project));
    }
    // The check's own image is the release's computer image.
    if (mine.exitCode === 0) note(mine.stdout.trim(), own, cfg.productImages.has(own));
    const refProduct = new Map<string, boolean>();
    for (const { ref, img } of seen.values()) refProduct.set(ref, (imgProduct.get(img) ?? false) && (refProduct.get(ref) ?? true));
    rmSync(next, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    // Whatever stays in the temp folder (a failure, a removal) is deleted; a published one has been renamed away.
    try {
      const lines: string[] = [];
      if (mine.exitCode !== 0) lines.push(tsv("", own, oneLine(mine.stderr, "docker image inspect failed")));
      let n = 0;
      for (const { ref, img } of seen.values()) {
        if (job.cancelled) break;
        // Left out only when every image inventoried under the tag is product-only (the scan drops a target on any one member's reason).
        if (refProduct.get(ref) && !scanProduct) {
          lines.push(tsv("", ref, "", PRODUCT_OUT_OF_SCOPE));
          continue;
        }
        const file = `${String(++n).padStart(3, "0")}.json`, name = `aidenhq-sbom-${id}-${n}`;
        // The archive and the layers syft unpacks from it are each about the image's size: both must fit above the floor.
        const sized = await docker(["image", "inspect", "-f", "{{.Size}}", img]);
        const size = Number(sized.stdout.trim());
        if (sized.exitCode !== 0 || !Number.isFinite(size) || size <= 0) {
          lines.push(tsv("", ref, oneLine(sized.stderr, "the image's size could not be read")));
          continue;
        }
        if (freeBytes() - 2 * size < floorBytes) {
          lines.push(tsv("", ref, `skipped: ${gb(freeBytes())} GB free, and the ${gb(size)} GB image does not leave room to save and unpack it above the ${cfg.sbomMinFreeGb} GB floor`));
          continue;
        }
        const save = await docker(["save", "-o", join(work, "image.tar"), img], { timeoutMs: 30 * 60_000 });
        if (job.cancelled) break;
        const scan = save.exitCode === 0
          ? await docker([
              "run", "--rm", "--name", name, "--network", "none", `--runtime=${runtime}`, "--user", ctx().user, "--memory", "6144m", "--cpus", "2", "--pids-limit", "1024",
              "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-e", "TMPDIR=/work", "-e", "XDG_CACHE_HOME=/work", "-v", `${work}:/work`, SYFT_IMAGE,
              "scan", "docker-archive:/work/image.tar", "--source-name", `image:${ref}`, "-q", "-o", "syft-json=/work/sbom.json",
            ], { timeoutMs: 30 * 60_000 })
          : save;
        // A scan cut off at its limit leaves its container behind otherwise.
        if (scan.timedOut) await docker(["rm", "-f", name]);
        const sbom = scan.exitCode === 0 ? stripConfig(join(work, "sbom.json"), join(next, file)) : false;
        lines.push(sbom ? tsv(file, ref) : tsv("", ref, oneLine(scan.stderr, "the image could not be inventoried")));
        rmSync(work, { recursive: true, force: true });
        mkdirSync(work);
      }
      rmSync(work, { recursive: true, force: true });
      if (job.cancelled) return;
      await stageHost(id, next, job);
      if (job.cancelled) return;
      if (ps.exitCode === 0 && pairs.exitCode === 0 && mine.exitCode === 0) writeFileSync(join(next, "complete"), "");
      // The scope this inventory was made under: a launch under another one stages again.
      writeFileSync(join(next, "scope"), scanProduct ? "product" : "own");
      writeFileSync(join(next, "index.tsv"), lines.map((l) => `${l}\n`).join(""));
      rmSync(dir, { recursive: true, force: true });
      renameSync(next, dir);
    } finally {
      rmSync(next, { recursive: true, force: true });
    }
  }

  // The host's own OS packages (legacy's `host` target): syft over the root filesystem, read-only, as the launcher's user (so its work folder stays private), with no network,
  // in Docker's default runtime (the sandbox runtime is for untrusted images). The scan leaves out the install's own folders,
  // Docker's storage and what no apt upgrade clears (homes, caches, node_modules). `host.json` is its SBOM, or `host.err` says
  // why there is none; aidenhq-sbom turns either into the `host` line of the batch.
  async function stageHost(id: string, next: string, job: { cancelled: boolean }) {
    const work = join(next, "hostwork"), name = `aidenhq-sbom-${id}-host`;
    mkdirSync(work, { recursive: true });
    // The launcher's stderr is the check's log: a scan that overruns its budget is named here, never only by a silent job cancel.
    const started = Date.now();
    try {
      if (freeBytes() < floorBytes) {
        writeFileSync(join(next, "host.err"), `skipped: ${gb(freeBytes())} GB free, under the ${cfg.sbomMinFreeGb} GB floor`);
        return;
      }
      console.error(`launcher: host scan for ${id} started`);
      const skip = [...HOST_SKIP, cfg.state, ...cfg.hostSkip].flatMap((p) => ["--exclude", `./${p.replace(/^\/+/, "")}/**`]);
      const scan = await docker([
        "run", "--rm", "--name", name, "--network", "none", "--runtime=runc", "--user", ctx().user, "--memory", "6144m", "--cpus", "2", "--pids-limit", "1024",
        "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-e", "TMPDIR=/work", "-e", "XDG_CACHE_HOME=/work", "-v", `${work}:/work`, "-v", "/:/host:ro", SYFT_IMAGE,
        "scan", "dir:/host", ...skip, "--exclude", "**/node_modules/**", "--source-name", "host", "-q", "-o", "syft-json=/work/sbom.json",
      ], { timeoutMs: 30 * 60_000 });
      console.error(`launcher: host scan for ${id} ended after ${Math.round((Date.now() - started) / 1000)}s (exit ${scan.exitCode ?? "none"}${scan.timedOut ? ", timed out" : ""})`);
      if (scan.timedOut) await docker(["rm", "-f", name]);
      if (job.cancelled) return;
      if (scan.exitCode === 0 && stripConfig(join(work, "sbom.json"), join(next, "host.json"))) return;
      writeFileSync(join(next, "host.err"), oneLine(scan.stderr, "the host could not be inventoried"));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // A build's base, saved from Docker and unpacked as the OCI layout BuildKit reads (`index.json` last means staged).
  async function stageBase(id: string, image: string, job: { cancelled: boolean }) {
    const dir = baseDir(cfg.state, id), next = `${dir}.next`;
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { recursive: true });
    try {
      await saveBase(image, next, job);
      // Published only if the run was not removed meanwhile.
      if (job.cancelled) return;
      rmSync(dir, { recursive: true, force: true });
      renameSync(next, dir);
    } finally {
      rmSync(next, { recursive: true, force: true });
    }
  }
  async function saveBase(image: string, next: string, job: { cancelled: boolean }) {
    // A base no session has pulled yet (a fresh install, a new computer image) is fetched here, the way a launch would.
    const hold = await beginPreparing(cfg.state);
    if (!hold) throw new Error("an image sweep is running, so the base image was not pulled: it will be staged again");
    try {
      await ensureImage(image, RUN_MS, (e) => new Error(`docker pull ${image}: ${e}`));
      hold.touch();
      if (job.cancelled) return;
      const save = await docker(["save", "-o", join(next, "base.tar"), image], { timeoutMs: 30 * 60_000 });
      if (save.exitCode !== 0) throw new Error(`docker save ${image}: ${save.stderr.trim()}`);
      if (job.cancelled) return;
      const x = await exec("tar", ["-xf", join(next, "base.tar"), "-C", next, "--no-same-owner"], { timeoutMs: 10 * 60_000 });
      rmSync(join(next, "base.tar"), { force: true });
      if (x.exitCode !== 0) throw new Error(`unpacking ${image}: ${x.stderr.trim()}`);
    } finally {
      hold.done();
    }
  }
  const baseDigest = (id: string) => z.object({ manifests: z.array(z.object({ digest: z.string() })).min(1) }).parse(JSON.parse(readFileSync(join(baseDir(cfg.state, id), "index.json"), "utf8"))).manifests[0]?.digest ?? "";

  // The kernel's runs. The claude box is the launcher's own (claude-box.ts): no caller names it or makes another box of its kind.
  async function put(id: string, raw: unknown) {
    const run = PutRun.parse(raw);
    if (id === cfg.claudeRun || run.spec.kind === "claude") throw new Problem(400, "refused", "the claude box is the launcher's own");
    return serial(id, async () => {
      // Another launcher's claude box on this Docker is no caller's either.
      if ((await rt.list(id)).some((b) => b.kind === "claude")) throw new Problem(400, "refused", "the claude box is the launcher's own");
      // A marker a launch took goes whatever ends it, so a failed launch never keeps the image sweep waiting.
      const release = new Set<() => void>();
      try {
        return await launch(id, run, release);
      } finally {
        for (const done of release) done();
      }
    });
  }

  async function launch(id: string, { gen, spec }: PutRun, release = new Set<() => void>()) {
    const have = await rt.list(id);
    if (have.some((b) => b.gen > gen)) throw new Problem(409, "stale_gen", `run ${id} is at a higher generation`);
    const same = have.find((b) => b.gen === gen && b.service === null);
    // A container that never started (the launch was cut off) is removed and run again; an app's generation counts as
    // started only with every one of its services.
    const whole = spec.kind !== "app" || (spec.services ?? []).every((x) => have.some((b) => b.gen === gen && b.service === x.name && b.state !== "created"));
    if (same && same.state !== "created" && whole) return view(same);
    if (spec.kind === "runner") return launchRunner(id, gen, spec, have);
    if (spec.kind === "app") {
      checkServices(cfg, spec);
      await (async () => apps.start(id, gen, spec, launchInputs(id, gen, spec, ctx())))().catch((e: unknown) => {
        throw e instanceof Refused ? new Problem(400, "refused", e.message) : e instanceof RuntimeFailed ? new Problem(500, "docker_run_failed", e.message) : e;
      });
      const made = latest(await rt.list(id));
      if (!made) throw new Problem(500, "docker_run_failed", "the app's workload is gone");
      return view(made);
    }
    // A repo image is local only: one Docker lost is refused (the kernel falls back to the computer image), never pulled
    // from a registry. Any other missing image is pulled, and a failed pull is retried.
    // A job joins an app's network only while the app has one: the launcher never makes one for it.
    const onApp = spec.kind === "job" && spec.network !== "boxes" ? ("app" in spec.network ? spec.network.app : spec.network.canary) : undefined;
    // A server gives a job on an app's network that app alone; a Kubernetes namespace's static policies cannot pair one job with
    // one app, so such a job is refused there (a page canary goes through the gate's test door, which works everywhere).
    if (spec.kind === "job" && spec.network !== "boxes" && "app" in spec.network && rt.networks === false) throw new Problem(400, "refused", "rendering an app at its own address does not run on this host: render its shared address instead");
    if (onApp !== undefined && !(rt.networks === false ? (await rt.list(appRunId(onApp))).some((b) => b.kind === "app" && b.state === "running") : (await docker(["network", "inspect", appNetwork(appRunId(onApp))])).exitCode === 0))
      throw new Problem(409, "no_app_network", `app ${onApp} has no network: it isn't running`);
    // A volume being trimmed is not mounted: the kernel asks again.
    if (spec.kind === "session" && spec.volume && (trimming.has(spec.volume) || (await trimRunning(spec.volume)))) throw new Problem(503, "busy", `${spec.volume} is being trimmed`);
    let prepared: { done(): void } | undefined;
    if (spec.kind === "session" || spec.kind === "check" || spec.kind === "job") {
      const hold = await beginPreparing(cfg.state);
      if (!hold) throw new Problem(503, "busy", "an image sweep is running: start the run again");
      release.add(hold.done);
      prepared = hold;
      const image = spec.image;
      const repo = image.startsWith(REPO_IMAGE);
      await rt.ensureImage?.(image, { pull: !repo, timeoutMs: RUN_MS }).catch((e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        throw repo ? new Problem(400, "no_image", why) : new Problem(503, "busy", `pulling ${image}: ${why.slice(0, 300)}`);
      });
    }
    // A check runs only on the snapshot the kernel sent; without it the run is refused, never started on an empty tree.
    if (spec.kind === "check" && !existsSync(join(inDir(cfg.state, id), "ws"))) throw new Problem(409, "no_context", `run ${id} has no workspace snapshot`);
    // A hosted build service pulls the base itself.
    if (spec.kind === "build" && spec.base && !rt.builds && !existsSync(join(baseDir(cfg.state, id), "index.json"))) {
      if (!staging.has(id)) startStaging(id, (t) => stageBase(id, spec.base ?? "", t), "the base");
      throw new Problem(503, "busy", "staging the base image");
    }
    const scopeFile = join(imagesDir(cfg.state, id), "scope");
    const stagedScope = spec.kind === "check" && spec.images && existsSync(scopeFile) ? readFileSync(scopeFile, "utf8") : undefined;
    if (spec.kind === "check" && spec.images && stagedScope !== (spec.scanProduct ? "product" : "own")) {
      if (stagedScope !== undefined && !staging.has(id)) rmSync(imagesDir(cfg.state, id), { recursive: true, force: true });
      if (!staging.has(id)) startStaging(id, (t) => stageImages(id, spec.image, spec.scanProduct === true, t), "images");
      throw new Problem(503, "busy", "staging the images to scan");
    }
    const canary = spec.kind === "job" && spec.network !== "boxes" && "canary" in spec.network ? { hosts: rt.canaryHosts ? await rt.canaryHosts() : [`gate:${await ensureCanaryNetwork(id, cfg.apps.pool, cfg.apps.members)}`] } : undefined;
    for (const b of have) await rmBox(b.name);
    const out = freshOut(id, gen, spec.kind);
    if (spec.kind === "job") {
      // The input may carry a short-lived credential: a file only the job and the launcher read, gone with the run.
      const file = join(inDir(cfg.state, id), "input.json");
      writeFileSync(file, spec.input, { mode: 0o444 });
      chmodSync(file, 0o444);
      chmodSync(inDir(cfg.state, id), 0o755);
      // Only the launcher passes through the run folder on the host; the job sees its mounts whatever this mode is.
      chmodSync(runDir(cfg.state, id), 0o700);
    }
    if (spec.kind === "session") {
      const resume = spec.sessionJson.mode === "agent" ? undefined : spec.sessionJson.resumeFrom;
      if (resume) await stageCheckpoint(id, gen, resume.sandbox, resume.checkpoint);
      writeFileSync(join(out, "session.json"), JSON.stringify(spec.sessionJson));
    }
    // A check's spec and the trees its spec names, sent in its context under out/, start in its out folder.
    if (spec.kind === "check") {
      if (existsSync(join(inDir(cfg.state, id), "out"))) cpSync(join(inDir(cfg.state, id), "out"), out, { recursive: true });
      // The recipe's HOME, its own to write.
      mkdirSync(join(out, "home"), { recursive: true });
      chmodSync(join(out, "home"), 0o777);
    }
    const token = spec.kind === "session" || spec.kind === "check" ? spec.token : undefined;
    const envFile = token ? join(cfg.state, "env", `${id}-g${gen}.env`) : undefined;
    if (envFile && token) {
      mkdirSync(join(cfg.state, "env"), { recursive: true, mode: 0o700 });
      writeFileSync(envFile, Object.entries(sessionSecrets(token)).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
    }
    // A job on an app's network takes an address none of the app's containers holds, so a stopped service gets its own back.
    const onAppNet = spec.kind === "job" && spec.network !== "boxes" && "app" in spec.network ? appRunId(spec.network.app) : undefined;
    const claim = onAppNet && rt.networks !== false ? await claimAddresses(appNetwork(onAppNet), 1, { reserved: [...(await addressesOf(await rt.list(onAppNet), appNetwork(onAppNet), true)).values()] }).catch((e: unknown) => {
      throw noAddress(e);
    }) : undefined;
    // A session mounting the shared cache joins the launches a cap waits for; a cap already running is waited out first.
    const cacheHeld = spec.kind === "session" && !spec.ownCache ? await holdCacheLaunch() : undefined;
    const made: string[] = [];
    try {
      const base = { ...ctx(), ...(envFile ? { envFile } : {}), ...(spec.kind === "build" && spec.base && !rt.builds ? { baseDigest: baseDigest(id) } : {}) };
      const run = async (i: LaunchInputs) => {
        made.push(i.name);
        await rt.start(i).catch((e: unknown) => {
          throw e instanceof RuntimeFailed ? new Problem(500, "docker_run_failed", e.message) : e;
        });
      };
      const i = launchInputs(id, gen, spec, { ...base, ...(canary ? { hosts: canary.hosts } : {}), ...(claim ? { ip: claim.ips[0] ?? "" } : {}) });
      if (spec.kind === "build" && rt.builds) {
        made.push(i.name);
        await rt.builds.start(id, gen, { context: inDir(cfg.state, id), tag: spec.tag, timeoutMs: spec.timeoutMs, ...(spec.base ? { base: spec.base } : {}) });
      } else await run(i);
    } catch (e) {
      for (const n of made) await rt.remove(n).catch(() => undefined);
      throw e instanceof Refused ? new Problem(400, "refused", e.message) : e;
    } finally {
      claim?.release();
      cacheHeld?.();
      if (envFile) rmSync(envFile, { force: true });
      // The generation's containers exist now, so the sweep may take its images once it no longer needs them.
      prepared?.done();
    }
    const now = latest(await rt.list(id));
    if (!now) throw new Problem(500, "docker_run_failed", "the container is gone");
    return view(now);
  }

  // A runner: the launcher's own image, only on a CI network that is exactly computer-net.sh's; an earlier container of the
  // run (exited, or never started) is removed first. `--rm` takes the container when its one job ends.
  async function launchRunner(id: string, gen: number, spec: RunnerSpec, have: Box[]) {
    const image = cfg.ciRunnerImage;
    if (!image) throw new Problem(409, "no_runner_image", "this release has no CI runner image");
    await runners.prepare?.(image);
    for (const b of have) await rmBox(b.name);
    try {
      await runners.start(id, gen, spec, image);
    } catch (e) {
      throw new Problem(500, "docker_run_failed", e instanceof Error ? e.message : String(e));
    }
    const made = latest(await rt.list(id));
    if (!made) throw new Problem(500, "docker_run_failed", "the runner container is gone");
    return view(made);
  }

  // Every running app's CPU and memory, its services together.
  const appStats = () =>
    rt.stats().catch((e: unknown) => {
      throw e instanceof RuntimeFailed ? new Problem(502, "stats_failed", e.message) : e;
    });

  // The kernel's request to an app (AppPort.request): sent from the host, which reaches every app network, to the address
  // inspected now, so it can't land elsewhere if the app's IP changed hands. Redirects are not followed; the body is capped.
  async function appRequest(id: string, gen: number, r: AppRequest, deadlineAt: number, gone: AbortSignal): Promise<AppResponse> {
    const run = latest(await rt.list(id));
    const at = run?.kind === "app" && run.gen === gen ? await apps.address(run) : undefined;
    if (!at) throw new Problem(409, "not_running", `app run ${id} is not running generation ${gen}`);
    const base = `http://${at.address}`;
    const url = new URL(base + r.path);
    if (url.origin !== base) throw new Problem(400, "bad_path", "the path leaves the app's origin");
    // Checked last, right before the send: a request whose budget a lifecycle step used up, or whose caller left, is never sent.
    const left = deadlineAt - Date.now();
    if (left <= 0) throw new Problem(408, "budget_spent", "the call's time ran out before the app was reached");
    return readAppResponse(url, r, left, gone);
  }

  // The upload is staged under names of its own and published atomically under the run's lock.
  async function putContext(id: string, req: http.IncomingMessage) {
    if (Number(req.headers["content-length"] ?? 0) > CONTEXT_MAX) throw new Problem(413, "too_large");
    const run = runDir(cfg.state, id), tag = randomBytes(6).toString("hex");
    const tar = join(run, `context-${tag}.tar`), next = join(run, `stage-${tag}`);
    mkdirSync(run, { recursive: true });
    let size = 0;
    req.on("data", (c: Buffer) => ((size += c.length) > CONTEXT_MAX && req.destroy()));
    try {
      await pipeline(req, createWriteStream(tar));
      if (size > CONTEXT_MAX) throw new Problem(413, "too_large");
      mkdirSync(next);
      await unpack(tar, next);
      walkClean(next);
      await serial(id, async () => {
        rmSync(inDir(cfg.state, id), { recursive: true, force: true });
        renameSync(next, inDir(cfg.state, id));
      });
    } finally {
      rmSync(tar, { force: true });
      rmSync(next, { recursive: true, force: true });
    }
  }

  // A running session generation's image and its own workspace volume, for an export file's write or removal: only a volume
  // the run itself mounts at /workspace, never one the caller names.
  async function workspaceVolume(id: string, gen: number) {
    const box = latest(await rt.list(id));
    if (!box || box.kind !== "session" || box.state !== "running" || box.gen !== gen) throw new Problem(409, "not_running", `run ${id} is not a running session generation ${gen}`);
    const seen = await docker(["inspect", "-f", "{{.Config.Image}}\t{{json .Mounts}}", box.name]);
    const [image = "", mounts = "[]"] = seen.stdout.trim().split("\t");
    const mount = z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string() })).parse(JSON.parse(mounts || "[]")).find((m) => m.Type === "volume" && m.Destination === "/workspace");
    if (seen.exitCode !== 0 || !/^[a-z0-9][a-z0-9._/:@-]*$/.test(image) || !mount?.Name || !/^ws-[0-9a-f]{12}$/.test(mount.Name)) {
      throw new Problem(409, "no_workspace", `run ${id} has no workspace volume to write into`);
    }
    return { image, mount };
  }

  // A bulk export writes into the session's own workspace through a helper container mounting only that volume, so a
  // symlink in the workspace can never reach the package cache or another mount; a temporary name is renamed into place.
  async function putWorkspace(id: string, req: http.IncomingMessage, url: URL) {
    const gen = z.coerce.number().int().positive().parse(url.searchParams.get("gen") ?? "");
    const name = z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}\.jsonl$/).parse(url.searchParams.get("name") ?? "");
    const { image, mount } = await workspaceVolume(id, gen);
    const buf = await body(req, WORKSPACE_MAX);
    const dir = runDir(cfg.state, id);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `workspace-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(tmp, buf, { mode: 0o600 });
      const fd = openSync(tmp, "r");
      try {
        // The canonical path must be the export path itself: a symlinked parent or pre-made leaf would redirect the bytes.
        const script = [
          "set -eu",
          "umask 077",
          "mkdir -p /workspace/.aidenhq/exports",
          'tmp="/workspace/.aidenhq/exports/.$1.part"',
          'rm -f "$tmp"',
          'cat > "$tmp"',
          'target="/workspace/.aidenhq/exports/$1"',
          '[ ! -e "$target" ] && [ ! -L "$target" ] || { echo "a file already holds this export name" >&2; exit 3; }',
          'mv -f "$tmp" "$target"',
          'resolved=$(readlink -f "$target")',
          '[ "$resolved" = "$target" ] || { rm -f "$target"; echo "the export path is not inside the workspace" >&2; exit 3; }',
        ].join("\n");
        const helper = `aidenhq-export-${randomBytes(6).toString("hex")}`;
        const r = await docker(["run", "--rm", "-i", "--name", helper, "--network", "none", `--runtime=${runtime}`, "--user", ctx().user, "-v", `${mount.Name}:/workspace`, "--entrypoint", "sh", image, "-c", script, "sh", name], { stdin: fd, timeoutMs: 60_000 });
        if (r.timedOut) await docker(["rm", "-f", helper]);
        if (r.exitCode === 3) throw new Problem(409, "workspace_refused", (r.stderr || r.stdout).trim().slice(0, 300));
        if (r.exitCode !== 0) throw new Problem(500, "workspace_write_failed", (r.stderr || r.stdout).trim().slice(0, 300));
      } finally {
        closeSync(fd);
      }
    } finally {
      rmSync(tmp, { force: true });
    }
    return { file: `/workspace/.aidenhq/exports/${name}`, bytes: buf.length };
  }

  // A refused export (a grant revoked during its write) removes the file again through the same workspace-only helper, so
  // the caller keeps none of the rows. A file already gone counts as removed.
  async function deleteWorkspace(id: string, url: URL) {
    const gen = z.coerce.number().int().positive().parse(url.searchParams.get("gen") ?? "");
    const name = z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}\.jsonl$/).parse(url.searchParams.get("name") ?? "");
    const { image, mount } = await workspaceVolume(id, gen);
    const helper = `aidenhq-export-${randomBytes(6).toString("hex")}`;
    const r = await docker(["run", "--rm", "--name", helper, "--network", "none", `--runtime=${runtime}`, "--user", ctx().user, "-v", `${mount.Name}:/workspace`, "--entrypoint", "sh", image, "-c", 'rm -f -- "/workspace/.aidenhq/exports/$1"', "sh", name], { timeoutMs: 60_000 });
    if (r.timedOut) await docker(["rm", "-f", helper]);
    if (r.exitCode !== 0) throw new Problem(500, "workspace_remove_failed", (r.stderr || r.stdout).trim().slice(0, 300));
    return { ok: true };
  }

  // An app build's context: the app's folder at one commit, as a tar the build reads on its stdin. A build already running
  // or ready is joined, its upload left unread.
  async function putAppBuild(app: string, id: string, req: http.IncomingMessage, o: AppBuildOptions) {
    const now = await builds.status(app, id);
    if (now.state === "building" || now.state === "ready") return req.resume(), now;
    if (Number(req.headers["content-length"] ?? 0) > CONTEXT_MAX) throw new Problem(413, "too_large");
    if (await builds.held?.()) throw new Problem(503, "busy", "the instance is held (paused, upgrading or offboarded): builds start once it resumes");
    const at = builds.dir(id), tar = join(at, "context.tar"), ctx = builds.context(id);
    rmSync(at, { recursive: true, force: true });
    mkdirSync(ctx, { recursive: true });
    let size = 0;
    req.on("data", (c: Buffer) => ((size += c.length) > CONTEXT_MAX && req.destroy()));
    try {
      await pipeline(req, createWriteStream(tar));
      if (size > CONTEXT_MAX) throw new Problem(413, "too_large");
      // A folder, so the build reads its `.dockerignore` as legacy's checkout did; its links stay links (BuildKit sends them as
      // links). The files buildx itself opens here must be the commit's own files, never a link out of the folder.
      await unpack(tar, ctx, "-dl");
      // The Dockerfile (walked: no link on any component) must be there; its own ignore file and the folder's may be.
      const dockerfile = o.dockerfile ?? "Dockerfile";
      for (const [f, needed] of [[dockerfile, true], [`${dockerfile}.dockerignore`, false], [".dockerignore", false]] as const) {
        if (!needed && lstatSync(join(ctx, f), { throwIfNoEntry: false }) === undefined) continue;
        try {
          closeSync(openConfined(ctx, f));
        } catch {
          throw new Problem(400, "bad_context", `${f} is not a regular file in the build context`);
        }
      }
    } catch (e) {
      rmSync(at, { recursive: true, force: true });
      throw e;
    } finally {
      rmSync(tar, { force: true });
    }
    return builds.start(app, id, o);
  }


  async function resultOf(b: Box): Promise<RunResult> {
    const out = dir(b);
    let record: unknown = null;
    if (b.kind === "session") record = readConfinedJson(out, "result.json");
    else if (b.state === "exited" && b.kind === "check") {
      const timedOut = b.deadline !== null && b.finishedAt !== null && Date.parse(b.finishedAt) > b.deadline;
      record = CheckResult.parse({ exitCode: timedOut ? null : b.exitCode, timedOut, verdict: ownText(out, "verdict.json", 64 * 1024), result: ownText(out, "result.json", RESULT_MAX), log: await logs(b.name) });
    } else if (b.state === "exited" && b.kind === "job") {
      record = JobResult.parse({ exitCode: b.exitCode, timedOut: b.deadline !== null && b.finishedAt !== null && Date.parse(b.finishedAt) > b.deadline, log: await logs(b.name) });
    } else if (b.state === "exited" && b.kind === "build") {
      // A hosted build's tag is the image its build service pushed.
      const built = rt.builds ? { tag: b.exitCode === 0 ? b.tag : null } : await serial(b.id, () => loadBuild(cfg.state, b));
      record = BuildResult.parse({ exitCode: b.exitCode, tag: built.tag, log: `${"why" in built && built.why ? `${built.why}\n` : ""}${await logs(b.name)}` });
    }
    return { result: record, checkpoint: checkpoint(out) };
  }

  // Where the run's ttyd is: the box's address, and the credential its runner wrote to term.json (the box's own address field is not trusted).
  const target = async (id: string) => {
    if (id === cfg.claudeRun) return undefined;
    const b = latest((await rt.list(id)).filter((x) => x.state === "running"));
    if (!b) return undefined;
    const t = TermJson.safeParse(readConfinedJson(dir(b), "term.json", 64 * 1024));
    const r = await docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${cfg.network.name}").IPAddress}}`, b.name]);
    const host = r.exitCode === 0 ? r.stdout.trim() : "";
    if (!t.success || !host) return undefined;
    return { host, authorization: `Basic ${Buffer.from(`${t.data.username}:${t.data.credential}`).toString("base64")}` };
  };
  const term = termProxy(target);

  function progress(folder: string, after: number) {
    let fd: number;
    try {
      fd = openConfined(folder, "progress.jsonl");
    } catch (e) {
      if (e instanceof Missing) return { lines: [], next: after };
      throw e;
    }
    try {
      const buf = Buffer.alloc(Math.min(PROGRESS_BYTES, Math.max(0, fstatSync(fd).size - after)));
      const n = buf.length ? readSync(fd, buf, 0, buf.length, after) : 0;
      const chunk = buf.subarray(0, n);
      // Whole lines only; a line that fills the page without ending is cut at the page.
      const end = chunk.lastIndexOf(10) + 1 || (n === PROGRESS_BYTES ? n : 0);
      const lines = chunk.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map((l) => l.slice(0, LINE_MAX));
      return { lines, next: after + end };
    } finally {
      closeSync(fd);
    }
  }

  const authorized = (req: http.IncomingMessage) => timingSafeEqual(digest(String(req.headers.authorization ?? "")), digest(`Bearer ${cfg.key}`));

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://launcher");
    const m = req.method ?? "GET", p = url.pathname;
    if (m === "GET" && p === "/health") return json(res, 200, { ok: true });
    if (!authorized(req)) throw new Problem(401, "unauthorized");
    // The disk the launcher's state (and with it Docker's volumes: the updater measures the same folder) sits on.
    if (m === "GET" && p === "/disk") return json(res, 200, await rt.disk());
    if (m === "GET" && p === "/runs") {
      const by = new Map<string, Box[]>();
      // Apps are listed through their own port (status per app), so a sandbox reconciler never sees one.
      for (const b of await rt.list()) if (b.kind !== "app" && b.kind !== "claude") by.set(b.id, [...(by.get(b.id) ?? []), b]);
      return json(res, 200, [...by.values()].flatMap((l) => (latest(l) ? [view(latest(l)!)] : [])).sort((a, b) => a.id.localeCompare(b.id)));
    }
    // Every running app's CPU and memory in one `docker stats` read (the apps platform's health look), by app name.
    if (m === "GET" && p === "/apps/stats") return json(res, 200, await appStats());
    if (TERM_ROUTE.test(p)) return term.http(req, res);
    // An image a container still uses (a running or kept run) is refused by Docker itself: 409, kept for another pass.
    const img = /^\/images\/(.+)$/.exec(p);
    if (m === "DELETE" && img) {
      const ref = decodeURIComponent(img[1] ?? "");
      // A hosted install's repo images are the build service's, in the platform's registry: the kernel's record goes, nothing here.
      if (rt.builds && PinnedImage.safeParse(ref).success) return json(res, 200, { removed: ref });
      if (!/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_.-]+$/.test(ref)) throw new Problem(400, "bad_ref", "an image tag");
      const r = await docker(["rmi", ref]);
      if (r.exitCode === 0 || /No such image/i.test(r.stderr)) return json(res, 200, { removed: ref });
      throw new Problem(409, "in_use", r.stderr.trim().slice(0, 300));
    }
    // An agent's workspace volume (`ws-<12 hex>`), reclaimed by the kernel when its task is done or idle. Docker refuses a
    // volume a container (even a stopped one) still mounts: 409, kept for another pass; one already gone counts as removed.
    const wv = /^\/volumes\/(.+)$/.exec(p);
    if (m === "DELETE" && wv) {
      const name = decodeURIComponent(wv[1] ?? "");
      if (!/^ws-[0-9a-f]{12}$/.test(name)) throw new Problem(400, "bad_volume", "an agent workspace volume");
      const r = await docker(["volume", "rm", name]);
      if (r.exitCode === 0 || /no such volume/i.test(r.stderr)) return json(res, 200, { removed: name });
      throw new Problem(409, "in_use", r.stderr.trim().slice(0, 300));
    }
    // A closed task's volume loses what a reinstall brings back (dependencies, package caches, ignored build output of each repo
    // clone); the checkouts and their changes stay. A box on the given image does it, with no network, as the box's user.
    const tv = /^\/volumes\/(ws-[0-9a-f]{12})\/trim$/.exec(p), cap = p === "/pkg-cache/cap";
    if (m === "POST" && (tv || cap)) {
      const image = url.searchParams.get("image") ?? "";
      if (!/^[a-z0-9][a-z0-9._/:@-]*$/.test(image) || (await docker(["image", "inspect", image])).exitCode !== 0) throw new Problem(400, "no_image", `${image} is not in Docker`);
      const volume = tv?.[1] ?? PKG_CACHE_VOLUME, max = Number(url.searchParams.get("max"));
      if (cap && !(max > 0)) throw new Problem(400, "bad_max", "a byte count");
      if (trimming.has(volume)) throw new Problem(409, "in_use", "already being trimmed");
      // Docker makes a named volume on first mount: one already gone is nothing to trim or cap.
      if ((await docker(["volume", "inspect", volume])).exitCode !== 0) return json(res, 200, { trimmed: volume });
      // Held here, in the launcher that outlives a kernel restart, so a run on the volume waits for the end of the trim (see PUT).
      const name = `aidenhq-trim-${volume}`;
      let release!: () => void;
      let stopped = false;
      trimming.set(volume, {
        end: new Promise<void>((r) => (release = r)),
        // A session launch that mounts the cache takes it over: its install matters more than an optional cap.
        stop: () => {
          stopped = true;
          if (cap) void docker(["rm", "-f", name]);
        },
      });
      try {
        // A cap runs only once the launches in flight have their container, and never beside one that already mounts it.
        if (cap) {
          await cacheLaunchesDone();
          if (stopped) return json(res, 200, { trimmed: volume });
          if ((await docker(["ps", "-q", "--filter", `volume=${volume}`])).stdout.trim()) return json(res, 200, { trimmed: volume });
        }
        const script = tv ? TRIM_SCRIPT : capScript(max);
        const args = ["--name", name, "--network", "none", `--runtime=${runtime}`, "--user", ctx().user, "-v", `${volume}:${tv ? "/workspace" : PKG_CACHE}`, "--entrypoint", "sh", image, "-c", script];
        // A cap's container is made before it starts, so a launch that arrives in between stops it too.
        const r = cap
          ? await (async () => {
              const made = await docker(["create", ...args]);
              if (made.exitCode !== 0) return made;
              if (stopped) {
                await docker(["rm", "-f", name]);
                return { ...made, exitCode: 0 };
              }
              const started = await docker(["start", "-a", name], { timeoutMs: 10 * 60_000 });
              await docker(["rm", "-f", name]);
              return started;
            })()
          : await docker(["run", "--rm", ...args], { timeoutMs: 10 * 60_000 });
        // A trim cut off at its limit leaves its container deleting: stopped before the volume is let go.
        if (r.timedOut || cap) await docker(["rm", "-f", name]);
        if (!stopped && r.exitCode !== 0) throw new Problem(500, "trim_failed", r.stderr.trim().slice(0, 300));
      } finally {
        trimming.delete(volume);
        release();
      }
      return json(res, 200, { trimmed: volume });
    }
    const ab = /^\/app-builds\/([^/]+)$/.exec(p);
    if (ab) {
      const id = BuildId.parse(ab[1]), app = ImageApp.parse(url.searchParams.get("app") ?? "");
      if (m === "GET") return json(res, 200, await builds.status(app, id));
      if (m === "PUT") {
        const pairs = url.searchParams.getAll("arg");
        if (pairs.some((x) => !x.includes("="))) throw new Problem(400, "bad_options", "a build arg is NAME=value");
        const opts = AppBuildOptions.safeParse({ dockerfile: url.searchParams.get("dockerfile") ?? undefined, target: url.searchParams.get("target") ?? undefined, args: Object.fromEntries(pairs.map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)])) });
        if (!opts.success) throw new Problem(400, "bad_options", opts.error.issues[0]?.message ?? "bad build options");
        return json(res, 200, await serial(id, () => putAppBuild(app, id, req, opts.data)));
      }
      throw new Problem(404, "not_found");
    }
    // An image a compose service pulls by name (legacy pulled any registry reference): pulled now and answered by its
    // repository's digest, which the generation then names, so a restart or rollback runs exactly it again.
    if (m === "POST" && p === "/app-pulls") {
      const ref = PullRef.parse(z.strictObject({ ref: z.string() }).parse(JSON.parse((await body(req, JSON_MAX)).toString("utf8"))).ref);
      const pinned = PinnedImage.safeParse(ref).success
        ? ref
        : await rt.resolveDigest(ref).catch((e: unknown) => {
            throw e instanceof RuntimeFailed ? new Problem(502, "pull_failed", e.message) : e;
          });
      if (!PinnedImage.safeParse(pinned).success) throw new Problem(502, "pull_failed", `${ref} has no registry digest to pin`);
      // On this host before any start needs it (a runtime that pulls at start leaves this out).
      await rt.ensureImage?.(pinned, { pull: true, timeoutMs: RUN_MS }).catch((e: unknown) => {
        throw e instanceof RuntimeFailed ? new Problem(502, "pull_failed", e.message) : e;
      });
      return json(res, 200, { image: pinned });
    }
    const ai = /^\/app-images\/([^/]+)$/.exec(p);
    if (m === "DELETE" && ai) {
      const keep = url.searchParams.getAll("keep").map((k) => z.string().regex(/^sha256:[0-9a-f]{64}$/).parse(k));
      return json(res, 200, { removed: await builds.prune(ImageApp.parse(ai[1]), keep) });
    }
    const r = /^\/runs\/([^/]+)(?:\/(context|workspace|result|progress|app|logs|exec|request|restore|files\/.+))?$/.exec(p);
    if (!r) throw new Problem(404, "not_found");
    const id = RunId.parse(r[1]), sub = r[2];
    if (id === cfg.claudeRun) throw new Problem(404, "not_found");
    if (m === "PUT" && !sub) return json(res, 200, await put(id, JSON.parse((await body(req, JSON_MAX)).toString("utf8"))));
    if (m === "PUT" && sub === "context") return await putContext(id, req), json(res, 200, { ok: true });
    if (m === "POST" && sub === "workspace") return json(res, 200, await putWorkspace(id, req, url));
    if (m === "DELETE" && sub === "workspace") return json(res, 200, await deleteWorkspace(id, url));
    if (m === "DELETE" && !sub) {
      if ((await rt.list(id)).some((b) => b.kind === "claude")) throw new Problem(404, "not_found");
      const gen = z.coerce.number().int().positive().parse(url.searchParams.get("gen") ?? "");
      const mode = url.searchParams.get("purge") === "1" ? "purge" : url.searchParams.get("remove") === "1" ? "remove" : "stop";
      // `idle=1`: a runner running a job keeps it (409), so a plan change never cancels a job; it is replaced when the job ends.
      const idle = url.searchParams.get("idle") === "1";
      return json(
        res,
        200,
        await serial(id, async () => {
          const run = latest(await rt.list(id));
          if (idle && run?.kind === "runner" && run.state === "running" && (await runners.busy(run.name))) throw new Problem(409, "busy", `runner ${id} is running a job`);
          return stop(id, gen, mode);
        }),
      );
    }
    if (m === "POST" && sub === "restore") {
      const a = z.strictObject({ gen: z.number().int().positive(), from: z.number().int().positive() }).parse(JSON.parse((await body(req, JSON_MAX)).toString("utf8")));
      return json(res, 200, await serial(id, () => restoreApp(id, a.gen, a.from)));
    }
    if (m === "POST" && sub === "exec") {
      const a = AppExec.parse(JSON.parse((await body(req, JSON_MAX)).toString("utf8")));
      const run = latest(await rt.list(id));
      if (!run || run.kind !== "app" || run.state !== "running" || run.gen !== a.gen) throw new Problem(409, "not_running", `app run ${id} is not running generation ${a.gen}`);
      return json(res, 200, await apps.run(run, a.script, a.timeoutMs));
    }
    if (m === "POST" && sub === "request") {
      const a = AppRequestBody.parse(JSON.parse((await body(req, APP_REQUEST_MAX)).toString("utf8")));
      const deadlineAt = Date.now() + a.timeoutMs;
      // A caller that gave up never has the request sent, and one that gives up mid-flight ends the fetch: a long budget never holds the
      // app's lifecycle lock for nobody.
      const gone = new AbortController();
      const stop = () => gone.abort();
      req.socket.once("close", stop);
      try {
        return json(res, 200, await shared(id, () => (req.socket.destroyed ? Promise.reject(new Problem(409, "caller_gone", "the caller stopped waiting")) : appRequest(id, a.gen, a.request, deadlineAt, gone.signal))));
      } finally {
        req.socket.off("close", stop);
      }
    }
    if (m !== "GET" || !sub) throw new Problem(404, "not_found");
    const b = latest(await rt.list(id));
    // A removed run's files stay readable from its newest folder until it is purged (a collected session's checkpoint).
    const folder = b ? dir(b) : newestOut(id);
    if (!folder) throw new Problem(404, "not_found");
    // With no container left, a run's latest checkpoint still answers, so a relaunch resumes from it.
    // A session's own result stays in its generation's folder: `gen` reads it when Docker has removed the container.
    if (sub === "result") {
      const gen = z.coerce.number().int().positive().optional().catch(undefined).parse(url.searchParams.get("gen") ?? undefined);
      if (b && (gen === undefined || b.gen === gen)) return json(res, 200, await resultOf(b));
      const out = gen === undefined ? undefined : outDir(cfg.state, id, gen);
      return json(res, 200, { result: out && existsSync(out) ? readConfinedJson(out, "result.json") : null, checkpoint: checkpoint(folder) });
    }
    // A generation's progress file, read from its own folder (kept after its container is gone); no `gen`, the latest box's.
    if (sub === "progress") {
      const gen = z.coerce.number().int().positive().optional().catch(undefined).parse(url.searchParams.get("gen") ?? undefined);
      const out = gen === undefined ? (b ? dir(b) : undefined) : outDir(cfg.state, id, gen);
      if (!out || !existsSync(out)) throw new Problem(404, "not_found");
      return json(res, 200, progress(out, z.coerce.number().int().nonnegative().catch(0).parse(url.searchParams.get("after") ?? "0")));
    }
    if (sub === "logs" || sub === "app") {
      if (!b) throw new Problem(404, "not_found");
      if (sub === "logs") {
        const tail = z.coerce.number().int().min(1).max(1000).catch(400).parse(url.searchParams.get("tail") ?? "400");
        const since = z.coerce.number().int().min(1).max(86_400).optional().catch(undefined).parse(url.searchParams.get("since") ?? undefined);
        const service = url.searchParams.get("service");
        return json(res, 200, { log: b.kind === "app" && apps.logs ? await apps.logs(b, service, tail, since) : await logs(b.name, tail, since) });
      }
      if (b.kind !== "app") throw new Problem(404, "not_found");
      return json(res, 200, await apps.status(b));
    }
    const rel = sub.slice(6);
    const asked = url.searchParams.get("max");
    let range: { max: number; from: number } | undefined;
    if (asked !== null) {
      const max = z.coerce.number().int().min(1).max(FILE_RANGE_MAX).catch(0).parse(asked);
      if (!max) throw new Problem(400, "bad_range", `a read is 1 to ${FILE_RANGE_MAX} bytes`);
      range = { max, from: z.coerce.number().int().nonnegative().catch(0).parse(url.searchParams.get("from") ?? "0") };
    }
    let fd: number;
    try {
      fd = openConfined(folder, rel.split("/").map(decodeURIComponent).join("/"));
    } catch (e) {
      throw e instanceof Missing || e instanceof URIError ? new Problem(404, "not_found") : e;
    }
    if (range) {
      const { max, from } = range;
      let size: number;
      try {
        size = fstatSync(fd).size;
      } catch (e) {
        closeSync(fd);
        throw e;
      }
      const start = Math.min(from, size), end = Math.min(size, start + max) - 1;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(Math.max(0, end - start + 1)), "x-file-size": String(size) });
      if (end < start) {
        closeSync(fd);
        return res.end();
      }
      void pipeline(createReadStream("", { fd, start, end }), res).catch(() => res.destroy());
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    // Torn down with the response: a client that stops reading never leaves the file open.
    void pipeline(createReadStream("", { fd }), res).catch(() => res.destroy());
  }

  // Stop keeps the exited containers and the folder, so the result is still there to collect; remove takes the containers
  // and keeps the folder (a collected session's checkpoint and files); purge takes both.
  async function stop(id: string, gen: number, mode: "stop" | "remove" | "purge") {
    const some = (await rt.list(id)).filter((b) => b.gen <= gen);
    for (const b of some) await stopBox(b.name);
    if (mode === "stop") return { stopped: some.map((b) => b.name) };
    for (const b of some) await rmBox(b.name);
    // A kept generation removed is no longer restorable.
    forgetKept(cfg.state, id, gen);
    // Staged images and a build's base are large and read only by the run: they go with its containers, unless a newer generation
    // of the run still runs (an app's release of the generations its routed one replaced). A job still staging them stops publishing
    // and removes its own temp folder; with none in flight a leftover one is removed here.
    if (!(await rt.list(id)).some((b) => b.gen > gen)) {
      const job = staging.get(id);
      if (job) job.cancelled = true;
      for (const d of [imagesDir(cfg.state, id), baseDir(cfg.state, id)]) {
        rmSync(d, { recursive: true, force: true });
        if (!job) rmSync(`${d}.next`, { recursive: true, force: true });
      }
    }
    // Acknowledged only once they are gone: the kernel records the removal and stops asking.
    const left = (await rt.list(id)).filter((b) => b.gen <= gen);
    if (left.length) throw new Problem(500, "remove_failed", `${left.map((b) => b.name).join(", ")} could not be removed`);
    // The folder, and an app's network and data, go only when no container of the run remains.
    if (mode === "purge" && (await rt.list(id)).length === 0) {
      // A purged app (a preview torn down) takes the images built for it (legacy `compose down --rmi local`).
      if (id.startsWith("app-")) await builds.prune(id.slice("app-".length), []);
      if (id.startsWith("app-")) await apps.purge(id);
      if (rt.networks !== false) await removeCanaryNetwork(id);
      rmSync(runDir(cfg.state, id), { recursive: true, force: true });
    }
    return { removed: some.map((b) => b.name) };
  }

  const newestOut = (id: string) => {
    const g = Math.max(...listConfined(outRoot(cfg.state, id), "").flatMap((x) => (/^g\d+$/.test(x) ? [Number(x.slice(1))] : [])));
    return Number.isFinite(g) ? outDir(cfg.state, id, g) : undefined;
  };

  const server = http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof Problem) return json(res, e.status, { error: e.code, message: e.message });
      if (e instanceof z.ZodError || e instanceof SyntaxError) return json(res, 400, { error: "bad_request", message: e.message.slice(0, 500) });
      console.error("launcher:", e);
      json(res, 500, { error: "internal", message: e instanceof Error ? e.message : String(e) });
    });
  });
  const claude = claudeBox({ run: cfg.claudeRun, rt, login: loginDir(cfg.state), image: cfg.claudeImage, serial, launch, log: console.error });
  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    if (!authorized(req) || !(TERM_ROUTE.test(url) || EXEC_ROUTE.test(url))) return void socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    // A failed lookup (Docker restarting) ends this socket only, never the launcher.
    (EXEC_ROUTE.test(url) ? claude.upgrade(req, socket, head) : term.upgrade(req, socket, head)).catch((e: unknown) => {
      console.error("launcher: upgrade:", e instanceof Error ? e.message : String(e));
      socket.destroy();
    });
  });
  // Upgraded runs are not the server's connections: the launcher ends them itself when it stops.
  return Object.assign(server, { closeClaude: claude.close });
}

const RESULT_MAX = 256 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// A check's own file as its exact text, a BOM kept (the receipt hashes the bytes written): null only when nothing is
// there; "" when something is there but is not a regular file of valid UTF-8 within `max` bytes with no NUL (a link, a
// folder, too large, binary), so the kernel fails it.
function ownText(out: string, name: string, max: number): string | null {
  try {
    lstatSync(join(out, name));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
    return "";
  }
  const buf = readConfined(out, name, max);
  try {
    const text = buf ? utf8.decode(buf) : "";
    return text.includes("\0") ? "" : text;
  } catch {
    // ignore: bytes that are not UTF-8 are unreadable output, which the kernel fails
    return "";
  }
}

// An image's SBOM without the raw image config and manifest (its environment and build history): the box gets what a
// vulnerability match reads, never an image's baked-in settings.
function stripConfig(from: string, to: string): boolean {
  try {
    const doc = z.object({ source: z.object({ metadata: z.record(z.string(), z.unknown()).optional() }).loose() }).loose().parse(JSON.parse(readFileSync(from, "utf8")));
    delete doc.source.metadata?.["config"];
    delete doc.source.metadata?.["manifest"];
    writeFileSync(to, JSON.stringify(doc));
    return true;
  } catch {
    // ignore: an SBOM that is not syft's JSON is a failed inventory, said on its index line
    return false;
  }
}

function has(root: string, rel: string) {
  try {
    closeSync(openConfined(root, rel));
    return true;
  } catch (e) {
    if (e instanceof Missing) return false;
    throw e;
  }
}

function checkpoint(out: string) {
  for (const n of listConfined(out, "checkpoint").filter((x) => /^\d+$/.test(x)).sort((a, b) => Number(b) - Number(a))) {
    const m = CheckpointManifest.safeParse(readConfinedJson(out, `checkpoint/${n}/manifest.json`));
    if (m.success) return m.data;
  }
  return null;
}

// The archive is listed before it is unpacked: no link or device member, no absolute or climbing path.
// The archive is listed before it is unpacked: no device or other special member, no absolute or climbing path. `types`: the
// member kinds allowed (tar -tv's first letter): a box context holds files and folders, an app build's links too, and then no
// member may sit under a link (unpacking it would write through the link).
async function unpack(tar: string, into: string, types = "-d") {
  const names = await exec("tar", ["-tf", tar], { timeoutMs: 10 * 60_000 }), kinds = await exec("tar", ["-tvf", tar], { timeoutMs: 10 * 60_000 });
  if (names.exitCode !== 0) throw new Problem(400, "bad_context", `not a tar archive: ${names.stderr.trim()}`);
  const list = names.stdout.split("\n").filter(Boolean), modes = kinds.stdout.split("\n").filter(Boolean);
  for (const n of list) if (n.startsWith("/") || n.split("/").includes("..")) throw new Problem(400, "bad_context", `member ${n} leaves the folder`);
  for (const l of modes) if (!types.includes(l[0] ?? "?")) throw new Problem(400, "bad_context", `member is not a regular file or folder: ${l.slice(0, 120)}`);
  if (list.length !== modes.length) throw new Problem(400, "bad_context", "the archive's listings differ");
  const plain = (n: string) => n.replace(/^\.\//, "").replace(/\/$/, "");
  const links = new Set(list.filter((_, i) => modes[i]?.startsWith("l")).map(plain));
  for (const n of list) {
    const parts = plain(n).split("/");
    for (let i = 1; i < parts.length; i++) if (links.has(parts.slice(0, i).join("/"))) throw new Problem(400, "bad_context", `member ${n} is under a link`);
  }
  const r = await exec("tar", ["-xf", tar, "-C", into, "--no-same-owner"], { timeoutMs: 10 * 60_000 });
  if (r.exitCode !== 0) throw new Problem(400, "bad_context", r.stderr.trim());
}
