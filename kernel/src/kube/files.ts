// A hosted job attempt's files (docs/design/hosted.md): the kernel keeps every job's workspace and engine home on its own
// volume, where boxes.ts puts them; a job pod has only empty folders. Its bootstrap (aidenhq-pod) asks here, with the attempt's
// files token (kind `files`, naming the attempt), for the index (its roots and its env file), then each root as a tar.gz; after
// the run it sends back each root the kernel takes (`out`), each unpacked into a staging folder, and a commit swaps them all in
// and writes the attempt's `.committed` marker, which follow.ts waits for before it reports the run's exit. A run that never
// commits leaves the kernel's folders exactly as they were.
//   GET  /v1/jobtools/files            { roots: [{ name, at, out }], env }
//   GET  /v1/jobtools/files/<root>     the root as a tar.gz
//   POST /v1/jobtools/files/<root>     a tar.gz of an `out` root, staged (a link leaving the root: 400; over FILES_MAX: 413)
//   POST /v1/jobtools/files/commit     every staged root swapped in, then the marker
//   PUT  /v1/jobtools/bundle/<sha>     an Engineer's `aidenhq publish` bundle into its workspace now (the job's own token), so the
//                                      code host reads it while the job still runs
// and on the backplane, for a code host (privileged: [git-credential]) that has no workspaces mount here:
//   GET  /v1/bundles/<ident>/<sha>     that bundle, read the one no-follow way (sdk box-bundle.ts copyBoxBundle)
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createGunzip } from "node:zlib";
import { verifyToken } from "../gateway/token.ts";
import type { Whoami } from "../identity.ts";
import { sendJson } from "../http.ts";
import { insideNoLinks } from "../jobs.ts";
import { copyBoxBundle } from "../../sdk/src/box-bundle.ts";
import { createReadStream, createWriteStream, mkdtempSync } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The most a root may unpack to (the owner's number, 2026-12-01). */
export const FILES_MAX = 2 * 1024 ** 3;
const BUNDLE_MAX = 1 << 30;
const NAME = /^a[jc]-[a-z0-9-]{1,60}$/;
const ROOT = /^[a-z][a-z0-9-]{0,30}$/;
const SHA = /^[0-9a-f]{40}$/;

/** One root of an attempt: the kernel's folder, where the pod mounts it, whether it comes back, and names never sent. */
export type Root = { name: string; dir: string; at: string; out: boolean; ro?: boolean; exclude?: string[] };
export type Registry = { roots: Root[]; envFile?: string; committed: string };

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
export const registryFile = (runsDir: string, name: string) => join(runsDir, `${name}.json`);
export function writeRegistry(runsDir: string, name: string, r: Registry) {
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  writeFileSync(registryFile(runsDir, name), JSON.stringify(r), { mode: 0o600 });
}
const staging = (dir: string, run: string) => join(dirname(dir), `.${basename(dir)}.in-${run}`);
const basename = (p: string) => p.split(sep).filter(Boolean).at(-1) ?? "root";

/** Moves `p` aside and removes it: a swap never waits on a big delete. */
function trash(p: string) {
  if (!existsSync(p)) return;
  const away = `${p}.gone-${randomBytes(4).toString("hex")}`;
  renameSync(p, away);
  setImmediate(() => rmSync(away, { recursive: true, force: true }));
}

/** Every symlink under `root` must name a path inside it; anything else (an absolute target, a `..` that leaves) refuses all. */
/** Where `target` lands from `start` as the filesystem walks it: segment by segment, each link on the way expanded (a `..`
 * after a link climbs from where the link points, never from its name). A missing part is taken as written. */
function landing(start: string, target: string, depth = 0): string {
  if (depth > 40) throw fail(400, "a link loop");
  let cur = isAbsolute(target) ? "/" : start;
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { cur = dirname(cur); continue; }
    const next = join(cur, seg), st = lstatSync(next, { throwIfNoEntry: false });
    cur = st?.isSymbolicLink() ? landing(cur, readlinkSync(next), depth + 1) : next;
  }
  return cur;
}
export function linksStayInside(root: string) {
  const real = realpathSync(root);
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n), st = lstatSync(p);
      if (st.isSymbolicLink()) {
        const t = readlinkSync(p);
        const rel = relative(real, landing(realpathSync(dirname(p)), t));
        if (isAbsolute(t) || rel.startsWith("..") || isAbsolute(rel)) throw fail(400, `${relative(root, p)} links outside the folder (${t.slice(0, 100)})`);
      } else if (st.isDirectory()) walk(p);
      else if (!st.isFile()) throw fail(400, `${relative(root, p)} is not a file, folder or link`);
    }
  };
  walk(root);
}

/** The body, gunzipped in this process (its unpacked bytes counted against `max`), into tar extracting into the empty `into`. */
export function untarCapped(body: NodeJS.ReadableStream, into: string, max: number): Promise<void> {
  return new Promise((ok, no) => {
    let n = 0, done = false;
    const end = (e?: Error) => { if (done) return; done = true; if (e) { t.kill("SIGKILL"); no(e); } else ok(); };
    const t = spawn("tar", ["-xf", "-", "-C", into, "--no-same-owner", "--no-same-permissions"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    t.stderr.on("data", (d) => (err += d));
    t.on("error", (e) => end(e));
    t.on("close", (code) => end(code === 0 ? undefined : fail(400, `the archive didn't unpack: ${err.trim().slice(0, 300) || `tar ${code}`}`)));
    t.stdin.on("error", () => {});
    const gz = createGunzip();
    gz.on("error", (e) => end(fail(400, `not a gzip archive (${e.message})`)));
    body.on("error", (e: Error) => end(e));
    gz.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) { body.unpipe?.(gz); gz.destroy(); end(fail(413, `the archive unpacks past ${max} bytes`)); return; }
      if (!t.stdin.write(c)) gz.pause(), t.stdin.once("drain", () => gz.resume());
    });
    gz.on("end", () => t.stdin.end());
    body.pipe(gz);
  });
}

export function createFiles({ secret, runsDir, tasksDir, whoami, mayReadBundles = () => false, max = FILES_MAX, log = () => {} }: {
  /** Whether a module may read job bundles (its compiled `privileged` holds git-credential, as a workspaces mount needs). */
  mayReadBundles?: (module: string) => boolean;
  /** gateway_job_secret, read fresh. */
  secret: () => string; runsDir: string;
  /** The work dir's tasks/: where a job's workspace is (its identifier). */
  tasksDir: string; whoami: Whoami; max?: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  const bearer = (req: IncomingMessage) => String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  /** The attempt the files token names, and its registry. */
  function attempt(req: IncomingMessage): { name: string; reg: Registry } {
    const p = verifyToken(secret(), bearer(req));
    const name = String(p?.c ?? "");
    if (p?.k !== "files" || !NAME.test(name)) throw fail(401, "an attempt's files token is required");
    let reg: Registry;
    try { reg = JSON.parse(readFileSync(registryFile(runsDir, name), "utf8")); } catch { throw fail(410, "this attempt is over"); }
    return { name, reg };
  }
  /** The root's entries, never its own `.`: the pod unpacks into a mount point whose owner and mode are the kubelet's. */
  function tarOut(res: ServerResponse, r: Root) {
    const names = existsSync(r.dir) ? readdirSync(r.dir).filter((n) => !(r.exclude ?? []).includes(n)) : [];
    const t = spawn("tar", ["-czf", "-", ...(r.exclude ?? []).flatMap((x) => ["--exclude", x]), "-C", existsSync(r.dir) ? r.dir : "/", "--null", "-T", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    t.on("error", () => res.destroy());
    t.stdin.on("error", () => {}); // a pod that hangs up mid-list: only this answer ends
    t.stdin.end(names.map((n) => `${n}\0`).join(""));
    res.writeHead(200, { "content-type": "application/gzip" });
    t.stdout.pipe(res);
    t.on("close", (code) => { if (code !== 0) res.destroy(new Error(`tar ${code}`)); });
    res.on("close", () => t.kill());
  }
  /** Unpacked into a private folder and checked; only then does it become the attempt's staged root, which a commit takes. */
  async function stage(req: IncomingMessage, name: string, r: Root) {
    const part = `${staging(r.dir, name)}.part-${randomBytes(6).toString("hex")}`;
    mkdirSync(part, { recursive: true, mode: 0o700 });
    try {
      await untarCapped(req, part, max);
      linksStayInside(part);
    } catch (e) {
      rmSync(part, { recursive: true, force: true });
      throw e;
    }
    await serial(name, () => { rmSync(staging(r.dir, name), { recursive: true, force: true }); renameSync(part, staging(r.dir, name)); });
  }
  /** One attempt's staging swaps and its commit, one at a time. */
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(name: string, fn: () => T): Promise<T> {
    const p = (queues.get(name) ?? Promise.resolve()).then(fn, fn);
    // ignore: the queue's tail ignores a failed step; its own caller gets the error
    const tail = p.catch(() => {});
    queues.set(name, tail);
    void tail.then(() => { if (queues.get(name) === tail) queues.delete(name); });
    return p;
  }
  function commit(name: string, reg: Registry) {
    const outs = reg.roots.filter((r) => r.out);
    const missing = outs.filter((r) => !existsSync(staging(r.dir, name)));
    if (missing.length) throw fail(409, `not sent yet: ${missing.map((r) => r.name).join(", ")}`);
    // The previous roots stay beside them until the marker is written; any failure puts every one back as it was.
    const moved: { r: Root; old?: string }[] = [];
    try {
      for (const r of outs) {
        mkdirSync(dirname(r.dir), { recursive: true });
        const old = existsSync(r.dir) ? `${r.dir}.old-${randomBytes(4).toString("hex")}` : undefined;
        if (old) renameSync(r.dir, old);
        moved.push({ r, ...(old ? { old } : {}) });
        renameSync(staging(r.dir, name), r.dir);
      }
      writeFileSync(reg.committed, `${new Date().toISOString()}\n`);
    } catch (e) {
      for (const { r, old } of moved.reverse()) {
        try { if (existsSync(r.dir)) renameSync(r.dir, staging(r.dir, name)); if (old) renameSync(old, r.dir); } catch (u) { log("job files: a root couldn't be put back", { attempt: name, root: r.name, err: (u as Error).message }); }
      }
      throw e;
    }
    for (const { old } of moved) if (old) trash(old);
    log("job files returned", { attempt: name, roots: outs.map((r) => r.name) });
  }
  /** `aidenhq publish`'s bundle, written into the job's own workspace by a fresh name and a rename. */
  async function bundle(req: IncomingMessage, sha: string) {
    // ignore: a token that doesn't resolve is no job; refused below
    const who = await whoami(bearer(req)).catch(() => undefined);
    if (who?.kind !== "run" || !who.workspace || who.profile === "check") throw fail(401, "a live agent job's own token is required");
    const ws = insideNoLinks(tasksDir, join(tasksDir, who.workspace), "workspace");
    const dir = join(ws, ".aidenhq", "bundles");
    mkdirSync(dir, { recursive: true });
    if (!realpathSync(dir).startsWith(ws + sep)) throw fail(400, "the workspace's bundle folder leaves it");
    const tmp = join(dir, `.${sha}.${randomBytes(6).toString("hex")}.tmp`);
    let n = 0;
    try {
      await pipeline(req, new Transform({ transform(c: Buffer, _e, next) { n += c.length; next(n > BUNDLE_MAX ? fail(413, "the bundle is too large") : null, c); } }), createWriteStream(tmp, { mode: 0o600, flags: "wx" }));
      renameSync(tmp, join(dir, `${sha}.bundle`));
    } finally { rmSync(tmp, { force: true }); }
  }
  /** The box listener's files routes; false when the path is none of them. */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = String(req.url ?? "").split("?")[0]!;
    const b = /^\/v1\/jobtools\/bundle\/([0-9a-f]{40})$/.exec(path);
    const m = /^\/v1\/jobtools\/files(?:\/([a-z0-9-]+))?$/.exec(path);
    if (!b && !m) return false;
    try {
      if (b) {
        if (req.method !== "PUT" || !SHA.test(b[1]!)) throw fail(405, "PUT a bundle");
        await bundle(req, b[1]!);
        sendJson(res, 200, { ok: true });
        return true;
      }
      const { name, reg } = attempt(req);
      const which = m![1];
      if (!which && req.method === "GET") {
        sendJson(res, 200, { roots: reg.roots.map(({ name: n, at, out }) => ({ name: n, at, out })), env: reg.envFile ? readFileSync(reg.envFile, "utf8") : "" });
      } else if (which === "commit" && req.method === "POST") {
        await serial(name, () => commit(name, reg));
        sendJson(res, 200, { committed: true });
      } else {
        const r = reg.roots.find((x) => x.name === which);
        if (!r || !ROOT.test(which!)) throw fail(404, `no root ${which}`);
        if (req.method === "GET") tarOut(res, r);
        else if (req.method === "POST" && r.out) { await stage(req, name, r); sendJson(res, 200, { staged: r.name }); }
        else throw fail(405, `${r.name} is not taken back`);
      }
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      if (status >= 500) log("job files route failed", { path, err: (e as Error).message.slice(0, 300) });
      if (!res.headersSent) sendJson(res, status, { error: (e as Error).message.slice(0, 300) });
      else res.destroy();
    }
    return true;
  }
  /** The backplane's bundle route for a code host; false when the path is not it. */
  async function serveBundle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const m = /^\/v1\/bundles\/([A-Za-z][A-Za-z0-9]*-\d+)\/([0-9a-f]{40})$/.exec(String(req.url ?? "").split("?")[0]!);
    if (!m || req.method !== "GET") return false;
    // ignore: a token that doesn't resolve is no job; refused below
    const who = await whoami(bearer(req)).catch(() => undefined);
    if (who?.kind !== "module" || (who as { own?: boolean }).own !== true || !mayReadBundles(String(who.module))) { sendJson(res, 403, { error: "only a code host reads job bundles" }); return true; }
    const scratch = mkdtempSync(join(runsDir, ".bundle-"));
    try {
      const copy = copyBoxBundle(tasksDir, scratch, m[1]!, m[2]!, `${m[1]} at ${m[2]!.slice(0, 12)}`);
      res.writeHead(200, { "content-type": "application/octet-stream" });
      await new Promise<void>((ok, no) => createReadStream(copy).on("error", no).on("end", () => ok()).pipe(res));
    } catch (e) {
      if (!res.headersSent) sendJson(res, (e as { status?: number }).status ?? 500, { error: (e as Error).message.slice(0, 300) });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return true;
  }
  return { handle, serveBundle };
}
