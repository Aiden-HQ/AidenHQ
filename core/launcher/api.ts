import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, constants, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type Box, boxes, docker, exec, removeBox } from "./docker.ts";
import { CACHES, type Ctx, inDir, loginDir, outDir, Refused, runArgs, runDir, sessionSecrets } from "./kinds.ts";
import { BuildResult, CheckpointManifest, CheckResult, containerName, PutRun, type RunResult, RunId, type RunView } from "./protocol.ts";
import { TERM_ROUTE, termProxy } from "./term.ts";

class Problem extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CONTEXT_MAX = 2 * 1024 ** 3;
const JSON_MAX = 1024 * 1024;
const PROGRESS_PAGE = 1000;
const digest = (v: string) => createHash("sha256").update(v).digest();

const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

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

// A symlink anywhere below the root, or a path that leaves it, is not a file of the run: 404 whatever the box planted.
function safeFile(root: string, rel: string) {
  let parts: string[];
  try {
    parts = rel.split("/").map((p) => decodeURIComponent(p));
  } catch {
    throw new Problem(404, "not_found");
  }
  if (parts.some((p) => !p || p === "." || p === ".." || p.includes("\0") || p.includes(sep))) throw new Problem(404, "not_found");
  let at = root;
  for (const p of parts) {
    at = join(at, p);
    try {
      if (lstatSync(at).isSymbolicLink()) throw new Problem(404, "not_found");
    } catch (e) {
      throw e instanceof Problem ? e : new Problem(404, "not_found");
    }
  }
  if (!lstatSync(at).isFile() || realpathSync(at) !== join(realpathSync(root), ...parts)) throw new Problem(404, "not_found");
  return at;
}

// Entries the box side may not smuggle into a context: anything but regular files and folders, or a path that climbs out.
function walkClean(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walkClean(join(dir, e.name));
    else if (!e.isFile()) throw new Problem(400, "bad_context", `${join(dir, e.name)} is not a regular file`);
  }
}

export function controlServer(cfg: Config, runtime: string) {
  const ctx = (): Ctx => ({ state: cfg.state, runtime, network: cfg.network, boxUrl: cfg.boxUrl, user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, now: Date.now() });
  const latest = (list: Box[]) => list.sort((a, b) => b.gen - a.gen)[0];
  const locks = new Map<string, Promise<unknown>>();
  // One launch of a run at a time, so two PUTs of one generation make one container.
  const serial = <T>(id: string, f: () => Promise<T>): Promise<T> => {
    const run = (locks.get(id) ?? Promise.resolve()).then(f, f);
    const tail = run.catch(() => undefined);
    locks.set(id, tail);
    void tail.then(() => locks.get(id) === tail && locks.delete(id));
    return run;
  };

  const hasResult = (b: Box) => (b.kind === "session" ? existsSync(join(outDir(cfg.state, b.id), "result.json")) : b.state === "exited");
  const view = (b: Box): RunView => ({ id: b.id, gen: b.gen, state: b.state, exitCode: b.exitCode, oom: b.oom, hasResult: hasResult(b), startedAt: b.startedAt, finishedAt: b.finishedAt });

  const prepare = (id: string, kind: string) => {
    const out = outDir(cfg.state, id);
    mkdirSync(out, { recursive: true });
    mkdirSync(kind === "check" ? join(inDir(cfg.state, id), "ws") : inDir(cfg.state, id), { recursive: true });
    // The builder runs as its own uid, so its out folder must let it write.
    if (kind === "build") chmodSync(out, 0o777);
    for (const n of CACHES) mkdirSync(join(cfg.state, "cache", n), { recursive: true });
    if (kind === "claude") mkdirSync(loginDir(cfg.state), { recursive: true, mode: 0o700 });
  };

  async function put(id: string, raw: unknown) {
    const { gen, spec } = PutRun.parse(raw);
    return serial(id, async () => {
      const have = await boxes(id);
      if (have.some((b) => b.gen > gen)) throw new Problem(409, "stale_gen", `run ${id} is at a higher generation`);
      const same = have.find((b) => b.gen === gen);
      if (same) return view(same);
      // A lower generation shares the out folder: it goes before anything is written.
      for (const b of have) await removeBox(b.name);
      prepare(id, spec.kind);
      const out = outDir(cfg.state, id);
      rmSync(join(out, "result.json"), { force: true });
      if (spec.kind === "session") writeFileSync(join(out, "session.json"), JSON.stringify(spec.sessionJson));
      const envFile = spec.kind === "session" ? join(cfg.state, "env", `${id}-g${gen}.env`) : undefined;
      if (envFile && spec.kind === "session") {
        mkdirSync(join(cfg.state, "env"), { recursive: true, mode: 0o700 });
        writeFileSync(envFile, Object.entries(sessionSecrets(spec.token)).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
      }
      try {
        const r = await docker(runArgs(id, gen, spec, { ...ctx(), ...(envFile ? { envFile } : {}) }));
        if (r.exitCode !== 0) {
          await removeBox(containerName(id, gen));
          throw new Problem(500, "docker_run_failed", r.stderr.trim());
        }
      } catch (e) {
        throw e instanceof Refused ? new Problem(400, "refused", e.message) : e;
      } finally {
        if (envFile) rmSync(envFile, { force: true });
      }
      const made = latest(await boxes(id));
      if (!made) throw new Problem(500, "docker_run_failed", "the container is gone");
      return view(made);
    });
  }

  async function putContext(id: string, req: http.IncomingMessage) {
    if (Number(req.headers["content-length"] ?? 0) > CONTEXT_MAX) throw new Problem(413, "too_large");
    const run = runDir(cfg.state, id), tar = join(run, "context.tar"), next = join(run, "in.new");
    mkdirSync(run, { recursive: true });
    let size = 0;
    req.on("data", (c: Buffer) => ((size += c.length) > CONTEXT_MAX && req.destroy()));
    try {
      await pipeline(req, createWriteStream(tar));
      if (size > CONTEXT_MAX) throw new Problem(413, "too_large");
      rmSync(next, { recursive: true, force: true });
      mkdirSync(next);
      await unpack(tar, next);
      walkClean(next);
      rmSync(inDir(cfg.state, id), { recursive: true, force: true });
      renameSync(next, inDir(cfg.state, id));
    } finally {
      rmSync(tar, { force: true });
      rmSync(next, { recursive: true, force: true });
    }
  }

  function result(b: Box): RunResult {
    const out = outDir(cfg.state, b.id);
    return {
      result: b.kind === "session" ? readJson(join(out, "result.json")) : null,
      checkpoint: checkpoint(out),
    };
  }

  const finished = async (b: Box) => {
    if (b.state !== "exited") return null;
    const out = outDir(cfg.state, b.id);
    if (b.kind === "check") {
      const timedOut = b.deadline !== null && b.finishedAt !== null && Date.parse(b.finishedAt) > b.deadline;
      return CheckResult.parse({ exitCode: timedOut ? null : b.exitCode, timedOut, verdict: readJson(join(out, "verdict.json")), result: readJson(join(out, "result.json")), log: await logs(b.name) });
    }
    if (b.kind === "build") return BuildResult.parse({ exitCode: b.exitCode, tag: b.exitCode === 0 ? b.tag : null, log: await logs(b.name) });
    return null;
  };

  const logs = async (name: string) => {
    const r = await docker(["logs", "--tail", "400", name]);
    return (r.stdout + r.stderr).slice(-64 * 1024);
  };

  const address = async (id: string) => {
    const b = latest((await boxes(id)).filter((x) => x.state === "running"));
    if (!b) return undefined;
    const r = await docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${cfg.network}").IPAddress}}`, b.name]);
    return r.exitCode === 0 ? r.stdout.trim() || undefined : undefined;
  };
  const term = termProxy(address);

  const authorized = (req: http.IncomingMessage) => timingSafeEqual(digest(String(req.headers.authorization ?? "")), digest(`Bearer ${cfg.key}`));

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://launcher");
    const m = req.method ?? "GET", p = url.pathname;
    if (m === "GET" && p === "/health") return json(res, 200, { ok: true });
    if (!authorized(req)) throw new Problem(401, "unauthorized");
    if (m === "GET" && p === "/runs") {
      const by = new Map<string, Box[]>();
      for (const b of await boxes()) by.set(b.id, [...(by.get(b.id) ?? []), b]);
      return json(res, 200, [...by.values()].flatMap((l) => (latest(l) ? [view(latest(l)!)] : [])).sort((a, b) => a.id.localeCompare(b.id)));
    }
    if (TERM_ROUTE.test(p)) return term.http(req, res);
    const r = /^\/runs\/([^/]+)(?:\/(context|result|progress|files\/.+))?$/.exec(p);
    if (!r) throw new Problem(404, "not_found");
    const id = RunId.parse(r[1]), sub = r[2];
    if (m === "PUT" && !sub) return json(res, 200, await put(id, JSON.parse((await body(req, JSON_MAX)).toString("utf8"))));
    if (m === "PUT" && sub === "context") return await putContext(id, req), json(res, 200, { ok: true });
    if (m === "GET" && sub === "result") {
      const b = latest(await boxes(id));
      if (!b) throw new Problem(404, "not_found");
      const base = result(b);
      return json(res, 200, { ...base, result: (await finished(b)) ?? base.result });
    }
    if (m === "GET" && sub === "progress") {
      const after = z.coerce.number().int().nonnegative().catch(0).parse(url.searchParams.get("after") ?? "0");
      let text = "";
      try {
        text = readFileSync(join(outDir(cfg.state, id), "progress.jsonl"), "utf8");
      } catch {}
      // A line still being written has no newline yet.
      const lines = text.split("\n").slice(0, -1).slice(after, after + PROGRESS_PAGE);
      return json(res, 200, { lines, next: after + lines.length });
    }
    if (m === "GET" && sub?.startsWith("files/")) {
      const file = safeFile(outDir(cfg.state, id), sub.slice(6));
      let fd: number;
      try {
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch {
        throw new Problem(404, "not_found");
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return void createReadStream(file, { fd }).on("error", () => res.destroy()).pipe(res);
    }
    if (m === "DELETE" && !sub) {
      const gen = z.coerce.number().int().positive().parse(url.searchParams.get("gen") ?? "");
      const gone = (await boxes(id)).filter((b) => b.gen <= gen);
      for (const b of gone) {
        await docker(["stop", "-t", "10", b.name], { timeoutMs: 30_000 });
        await removeBox(b.name);
      }
      // The folder goes only when no container of the run remains.
      if (url.searchParams.get("purge") === "1" && (await boxes(id)).length === 0) rmSync(runDir(cfg.state, id), { recursive: true, force: true });
      return json(res, 200, { removed: gone.map((b) => b.name) });
    }
    throw new Problem(404, "not_found");
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof Problem) return json(res, e.status, { error: e.code, message: e.message });
      if (e instanceof z.ZodError || e instanceof SyntaxError) return json(res, 400, { error: "bad_request", message: e.message.slice(0, 500) });
      console.error("launcher:", e);
      json(res, 500, { error: "internal", message: e instanceof Error ? e.message : String(e) });
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (!authorized(req) || !TERM_ROUTE.test(req.url ?? "")) return void socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    void term.upgrade(req, socket, head);
  });
  return server;
}

function checkpoint(out: string) {
  let names: string[] = [];
  try {
    names = readdirSync(join(out, "checkpoint"));
  } catch {}
  for (const n of names.filter((x) => /^\d+$/.test(x)).sort((a, b) => Number(b) - Number(a))) {
    const m = CheckpointManifest.safeParse(readJson(join(out, "checkpoint", n, "manifest.json")));
    if (m.success) return m.data;
  }
  return null;
}

// The archive is listed before it is unpacked: no link or device member, no absolute or climbing path.
async function unpack(tar: string, into: string) {
  const names = await exec("tar", ["-tf", tar]), kinds = await exec("tar", ["-tvf", tar]);
  if (names.exitCode !== 0) throw new Problem(400, "bad_context", `not a tar archive: ${names.stderr.trim()}`);
  for (const n of names.stdout.split("\n").filter(Boolean)) if (n.startsWith("/") || n.split("/").includes("..")) throw new Problem(400, "bad_context", `member ${n} leaves the folder`);
  for (const l of kinds.stdout.split("\n").filter(Boolean)) if (!"-d".includes(l[0] ?? "?")) throw new Problem(400, "bad_context", `member is not a regular file or folder: ${l.slice(0, 120)}`);
  const r = await exec("tar", ["-xf", tar, "-C", into, "--no-same-owner"], { timeoutMs: 10 * 60_000 });
  if (r.exitCode !== 0) throw new Problem(400, "bad_context", r.stderr.trim());
}
