import { CallId, CORE_OPS, encode, ERR, HostCall, lineReader, MAX_LINE, nativePage, opParts, parseJson, Response, toolsOf, WorkerNotice, WorkerRequest, type Bound, type Outside } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { z } from "zod";
import type { AttemptRef } from "../kinds/index.ts";
import { SILENT, supervise, within, type Supervised } from "../proc/index.ts";
import { TIER } from "./module.ts";
import type { LoadedModule } from "./registry.ts";
import { GIB, type Sandbox } from "./sandbox.ts";
import { errText, log } from "../kinds/index.ts";

// `no_handler`: the module defines nothing for the op, which an optional hook may leave out.
type InvokeError = "timeout" | "worker_restarted" | "refused" | "cancelled" | "failed" | "no_handler" | "db_only";
/** `retryAt`: the call failed and cannot succeed before then (epoch ms): the module said so (`RetryAt`). `unauthorized`: a credentialed
 *  request in the call was refused and its renewal was refused too. */
export type InvokeResult = { ok: true; value: unknown } | { error: InvokeError; why: string; retryAt?: number; unauthorized?: true };
/** The agent a call outside any attempt acts as (a module's own write, or a read as an agent's grants). */
export type CallBy = { module: string; agent: string; app?: string };
/** The `agent` of a call the Board's owner made through a module's page: no agent key can be this (keys have no `@`), so the owner's
 *  reach is never taken for an agent's, and an agent's never for the owner's. */
export const OWNER_CALL = "@owner";
// `read`: the op is a tool call authorized as a read.
// `dbOnly`: a module's event delivery: only a host function marked `db` may be called, and the first other call fails the whole invoke.
// `deferDeadline`: the deadline and timer start when the invoke frame is written to a connected worker, not while it waits in the queue.
// `outside`: the host-derived request facts of a call that answers someone other than the owner, passed to the worker as is.
type InvokeOpts = { ref?: AttemptRef; by?: CallBy; bound?: Bound; outside?: Outside; execute?: { effectKey: string }; renew?: { everyMs: number; extendMs: number; holds(): boolean }; signal?: AbortSignal; read?: boolean; dbOnly?: boolean; deferDeadline?: boolean };
const readIn = (m: LoadedModule, op: string) => {
  const [conn = "", tool = ""] = op.startsWith("tool:") ? op.slice(5).split(".") : [];
  const c = m.manifest.connections?.[conn];
  return c !== undefined && toolsOf(c).some((t) => t.tool === tool && t.access === "read");
};

// The kernel's record of one invoke in flight: every host call acts with these values, never ones the worker names.
export type LiveCall = {
  id: CallId;
  worker: string;
  gen: number;
  module: LoadedModule;
  op: string;
  deadline: number;
  ref?: AttemptRef;
  by?: CallBy;
  bound?: Bound;
  outside?: Outside;
  // Set when the executor runs the module's own write tool.
  execute?: { effectKey: string };
  renewable: boolean;
  // `hook:args`, `hook:result`, `hook:answer` and `plan:` run before review: they may not call tools.
  preReview: boolean;
  dbOnly: boolean;
  // The first host call a dbOnly call was refused: the invoke ends `db_only` whatever the module does after it.
  violation?: string;
  // A credentialed request the vendor refused and whose renewal was refused: a failed probe knows the sign-in is dead.
  unauthorized?: true;
  ended: boolean;
  // Undone when the call ends however it ends: open transactions roll back, streams close.
  cleanup: (() => void)[];
  // Frames for a stream this call opened go back on its own call.
  data(frame: unknown, stream?: string): void;
};
export type HostFn = {
  args: z.ZodType;
  declared(m: LoadedModule): boolean;
  run(call: LiveCall, args: unknown): Promise<unknown>;
  // Database work only (the kernel's own state, never a network, vendor, model or box): what a module's event delivery may call,
  // always or for these arguments. Unset, a delivery's call is refused.
  db?: true | ((args: unknown) => boolean);
};
export type Workers = {
  invoke(module: string, op: string, input: unknown, deadlineMs: number, o?: InvokeOpts): Promise<InvokeResult>;
  // The one path a host call takes, from the worker's socket or a test.
  dispatch(worker: string, msg: HostCall): Promise<{ ok: unknown } | { error: { code: number; message: string } }>;
  pid(worker: string): number | undefined;
  token(worker: string): string | undefined;
  workerOf(module: string): string | undefined;
  /** The digest of the module's revision its worker runs now. */
  digestOf(module: string): string | undefined;
  /**
   * Readies a pass of revisions' code before any of them publishes: each slot the pass touches gets one new worker serving
   * the pass's code beside its other modules, and answers for each revision, while the running workers keep serving.
   * `refused`: the revisions whose code did not start. `commit(admitted)` routes calls to the new workers with only the
   * admitted revisions in them (the others keep the code they ran before); `abort` leaves every running worker as it was.
   */
  stage(mods: readonly LoadedModule[]): Promise<Staged>;
  stop(): Promise<void>;
};
// `alone`: the refused revisions whose code was tried with nothing else of the pass beside it, which another try won't change.
export type Staged = { refused: ReadonlyMap<string, string>; alone: ReadonlySet<string>; commit(admitted: ReadonlySet<string>): Promise<void>; abort(): Promise<void> };
type WorkersDeps = {
  runDir: string;
  lib: string;
  sandbox: Sandbox;
  livenessMs: number;
  mint(worker: string, gen: number): string;
  verify(token: string): { worker: string; gen: number } | undefined;
  hostFns: Map<string, HostFn>;
  ops: Map<string, z.ZodType>;
  // Told when a module's call timed out before its worker was killed for hanging, with when it was killed and the kills in 5 minutes.
  hung(module: string, kills: number, at: number): void;
  // Told when a module answers one of its calls successfully, at the instant it answered.
  answered(module: string, at: number): void;
};

type Worker = {
  // The slot (`official`, `src:<module>`, or `tp:<module>`), and this process's own key: a replacement in the slot gets a new key, so
  // a call or token of the one it replaced never passes for its own.
  id: string;
  key: string;
  modules: LoadedModule[];
  gen: number;
  sup?: Supervised;
  server: Server;
  conn: Socket | undefined;
  // Frames waiting for the worker to connect, each with the request id it carries; a deferred invoke renders its frame when sent.
  queue: { send: () => string | undefined; rpc?: number }[];
  // Requests the kernel sent on this connection, by JSON-RPC id.
  waiting: Map<number, (r: z.infer<typeof Response>) => void>;
  next: number;
  // Modules whose calls timed out since this generation started: suspects if the worker is then killed for hanging.
  stuck: Set<string>;
  // The call whose module code the worker last said it was running: a silence kill is blamed on it.
  executing: CallId | undefined;
};

const HUNG_WINDOW_MS = 5 * 60_000;
// What a request still open when its worker goes down answers: the next generation never saw it.
const GONE = "the worker restarted before it answered";
const PRE_REVIEW = new Set(["hook:args", "hook:result", "hook:answer"]);

// The op namespaces every worker speaks, plus those later phases register; an op outside them is refused at parse.
export function opNamespaces(): Map<string, z.ZodType> {
  return new Map<string, z.ZodType>(Object.entries(CORE_OPS));
}

export function startWorkers(d: WorkersDeps): Workers {
  const live = new Map<CallId, LiveCall & { resolve(r: InvokeResult): void; timer?: ReturnType<typeof setTimeout>; renewTimer?: ReturnType<typeof setInterval> }>();
  const workers = new Map<string, Worker>();
  const byModule = new Map<string, Worker>();
  // Every worker process until it is retired: routed, staged for a publish, or draining. Liveness pings them all.
  const running = new Set<Worker>();
  const kills = new Map<string, number[]>();
  // Signed into every token, so a token from an earlier kernel run never matches a worker of this one.
  const run = randomUUID();
  const tokenId = (w: { key: string }) => `${w.key}#${run}`;
  let spawned = 0;

  // A draining worker's wait for its last live call to end.
  const drained = new Map<string, () => void>();
  const end = (id: CallId, r: InvokeResult) => {
    const c = live.get(id);
    if (!c) return;
    live.delete(id);
    const last = drained.get(c.worker);
    if (last && ![...live.values()].some((x) => x.worker === c.worker)) {
      drained.delete(c.worker);
      last();
    }
    c.ended = true;
    clearTimeout(c.timer);
    clearInterval(c.renewTimer);
    for (const f of c.cleanup.splice(0)) {
      try {
        f();
      } catch (err) {
        log("error", "modhost", `cleanup of ${id} failed`, err);
      }
    }
    const out: InvokeResult = c.violation ? { error: "db_only", why: c.violation } : r;
    c.resolve(c.unauthorized && "error" in out ? { ...out, unauthorized: true } : out);
  };

  const sendFrame = (w: Worker, frame: () => string | undefined, rpc?: number) => {
    if (w.conn && !w.conn.destroyed) {
      const line = frame();
      if (line !== undefined) w.conn.write(line);
    } else w.queue.push({ send: frame, ...(rpc === undefined ? {} : { rpc }) });
  };
  const write = (w: Worker, msg: unknown, rpc?: number) => {
    const line = encode(msg);
    sendFrame(w, () => line, rpc);
  };
  const request = (w: Worker, method: string, params?: unknown, onId?: (id: number) => void): Promise<z.infer<typeof Response>> => {
    const id = w.next++;
    onId?.(id);
    return new Promise((resolve) => {
      w.waiting.set(id, resolve);
      write(w, { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, id);
    });
  };

  // The four checks, in order: the token (this worker, this generation); the call is live on this worker; the module
  // is the call's own; the function is declared. A failed check says which, and runs nothing.
  const check = (w: Worker, msg: HostCall): { call: LiveCall; fn: HostFn } | { refused: string; code?: number } => {
    const claims = d.verify(msg.cap);
    if (!claims || claims.worker !== tokenId(w) || claims.gen !== w.gen) return { refused: "the capability token is not this worker's current one" };
    const call = live.get(msg.call);
    if (!call || call.worker !== w.key || call.gen !== w.gen || call.ended || call.deadline <= 0 || Date.now() >= call.deadline) return { refused: "no live call with that id on this worker" };
    if (!w.modules.some((m) => m.name === call.module.name)) return { refused: "the call's module is not in this worker" };
    // Before the declaration check: a caught call the module does not even declare still fails the delivery.
    const fn = d.hostFns.get(msg.fn);
    const db = fn?.db;
    if (call.dbOnly && !(db === true || db?.(msg.args) === true)) {
      const why = `an event handler works on the database only: ${msg.fn} belongs in the module's work pass, a subscription on its own \`${call.module.name}.due\``;
      call.violation ??= why;
      return { refused: why, code: ERR.db_only };
    }
    if (!fn || !fn.declared(call.module)) return { refused: `${msg.fn} is not declared by module ${call.module.name}` };
    return { call, fn };
  };

  async function dispatch(w: Worker | undefined, msg: HostCall): Promise<{ ok: unknown } | { error: { code: number; message: string } }> {
    if (!w) return { error: { code: ERR.refused, message: "no such worker" } };
    const v = check(w, msg);
    if ("refused" in v) return { error: { code: v.code ?? ERR.refused, message: v.refused } };
    const args = v.fn.args.safeParse(msg.args);
    if (!args.success) return { error: { code: ERR.refused, message: `bad arguments for ${msg.fn}: ${args.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}` } };
    try {
      const out = await v.fn.run(v.call, args.data);
      // A call that ended while the host function ran gets nothing back.
      if (v.call.ended) return { error: { code: ERR.cancelled, message: "the call ended" } };
      return { ok: out === undefined ? null : out };
    } catch (err) {
      if (err instanceof HostUnauthorized) return { error: { code: ERR.unauthorized, message: err.message } };
      if (err instanceof HostRefused) return { error: { code: ERR.refused, message: err.message } };
      return { error: { code: ERR.failed, message: errText(err) } };
    }
  }

  const onLine = (w: Worker, conn: Socket, line: string) => {
    const msg = parseJson(line);
    const req = WorkerRequest.safeParse(msg);
    if (req.success) {
      void dispatch(w, req.data.params).then((r) => {
        if (conn.destroyed || w.conn !== conn) return;
        const line = encode("ok" in r ? { jsonrpc: "2.0", id: req.data.id, result: r.ok } : { jsonrpc: "2.0", id: req.data.id, error: r.error });
        // A frame the worker's reader would refuse would drop the whole worker; the one call gets an error instead.
        conn.write(Buffer.byteLength(line) - 1 <= MAX_LINE ? line : encode({ jsonrpc: "2.0", id: req.data.id, error: { code: ERR.failed, message: "the result is over the protocol's 16 MiB frame limit" } }));
      });
      return;
    }
    const notice = WorkerNotice.safeParse(msg);
    if (notice.success) {
      if (w.conn !== conn) return;
      const { call, running } = notice.data.params;
      if (!running) {
        if (w.executing === call) w.executing = undefined;
        return;
      }
      const c = live.get(call);
      w.executing = c && c.worker === w.key && c.gen === w.gen && !c.ended ? call : undefined;
      return;
    }
    const res = Response.safeParse(msg);
    if (res.success && typeof res.data.id === "number") {
      const f = w.waiting.get(res.data.id);
      w.waiting.delete(res.data.id);
      w.sup?.alive();
      f?.(res.data);
      return;
    }
    // A worker that speaks anything else is broken: drop it, and the supervisor restarts it.
    conn.destroy();
  };

  const down = (w: Worker, why: string) => {
    const timedOut = new Set<string>(w.stuck);
    w.stuck.clear();
    // The call the worker was running is the hang; a timed-out call is the fallback when no call was running (an old
    // worker, or a block outside any call).
    const running = w.executing === undefined ? undefined : live.get(w.executing);
    w.executing = undefined;
    const suspects = running && running.worker === w.key && running.gen === w.gen ? new Set([running.module.name]) : timedOut;
    const culprit = why === SILENT && running && running.worker === w.key && running.gen === w.gen ? running.id : undefined;
    for (const c of [...live.values()]) {
      if (c.worker !== w.key) continue;
      end(c.id, c.id === culprit ? { error: "failed", why: `the worker restarted because this call blocked its event loop: ${why}` } : { error: "worker_restarted", why: `the worker restarted: ${why}` });
    }
    const open = [...w.waiting];
    w.waiting.clear();
    w.conn?.destroy();
    w.conn = undefined;
    w.queue = [];
    for (const [id, answer] of open) answer({ jsonrpc: "2.0", id, error: { code: ERR.cancelled, message: GONE } });
    // A replaced worker's trouble is not the live revision's.
    if (why !== SILENT || retiring.has(w)) return;
    const now = Date.now();
    for (const m of suspects) {
      const recent = [...(kills.get(m) ?? []), now].filter((t) => now - t < HUNG_WINDOW_MS);
      kills.set(m, recent);
      d.hung(m, recent.length, now);
    }
  };

  const spawnWorker = (id: string, modules: LoadedModule[]): Worker => {
    const index = spawned++;
    const sockDir = join(d.runDir, "w", String(index));
    rmSync(sockDir, { recursive: true, force: true });
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const server = createServer();
    const w: Worker = { id, key: `${id}@${index}`, modules, gen: 0, server, conn: undefined, queue: [], waiting: new Map(), next: 1, stuck: new Set(), executing: undefined };
    server.on("connection", (conn) => {
      // Exactly one connection per generation: the worker just started.
      if (w.conn) {
        conn.destroy();
        return;
      }
      w.conn = conn;
      conn.on("data", lineReader((line) => onLine(w, conn, line), () => conn.destroy()));
      conn.on("close", () => {
        if (w.conn === conn) w.conn = undefined;
      });
      conn.on("error", () => conn.destroy());
      for (const q of w.queue.splice(0)) {
        const line = q.send();
        if (line !== undefined) conn.write(line);
      }
    });
    server.listen(join(sockDir, "w.sock"));
    // A source module's churn pass can exceed 1 GiB of address space within its documented caps.
    const memoryBytes = id === "official" || id.startsWith("src:") ? 2 * GIB : GIB;
    const bun = { from: process.execPath, to: "/bun" };
    const libDir = { from: d.lib, to: "/lib-aidenhq" };
    const sock = { from: sockDir, to: "/s" };
    const files = modules.map((m, i) => ({ from: m.bundle ?? "", to: `/m/${i}.js` }));
    const at = d.sandbox.at;
    const run = () =>
      d.sandbox.spawnArgs({
        env: {
          AIDENHQ_SOCKET: `${at(sock)}/w.sock`,
          AIDENHQ_CAP: d.mint(tokenId(w), w.gen),
          AIDENHQ_MODULES: JSON.stringify(modules.map((m, i) => ({ name: m.name, file: at(files[i] ?? bun) }))),
          // The sandbox clears the environment: a host started JIT-off (a gVisor agent computer's tests) says so to its workers, which abort with it on.
          ...(process.env["BUN_JSC_useJIT"] === "0" ? { BUN_JSC_useJIT: "0" } : {}),
        },
        argv: [at(bun), `${at(libDir)}/main.js`],
        ro: [bun, libDir, ...files],
        rw: [sock],
        memoryBytes,
      });
    let current = run();
    w.sup = supervise({
      name: `modules-${id}`,
      argv: () => {
        current = run();
        return current.argv;
      },
      env: () => current.env,
      cwd: d.runDir,
      livenessMs: d.livenessMs,
      // A first restart is quick (in-flight callers already got their answer); repeated crashes back off.
      backoff: { firstMs: 250, maxMs: 30_000 },
      ipc: "socket",
    });
    w.sup.on("down", (why) => {
      down(w, why);
      w.gen++;
    });
    running.add(w);
    return w;
  };
  const route = (w: Worker) => {
    workers.set(w.id, w);
    for (const m of w.modules) byModule.set(m.name, w);
  };
  const retiring = new Set<Worker>();
  const retire = async (w: Worker) => {
    retiring.delete(w);
    running.delete(w);
    await w.sup?.stop();
    down(w, "it was replaced");
    await new Promise<void>((r) => w.server.close(() => r()));
  };
  // A replaced worker gets no new calls; its calls in flight (every call has a deadline) end before it stops.
  const drain = async (w: Worker) => {
    retiring.add(w);
    // A renewable call (a source's listen) never ends by itself: it is cancelled here, and its lease keeper starts it again
    // on the worker that replaced this one.
    for (const [id, c] of live) {
      if (c.worker !== w.key || !c.renewable) continue;
      write(w, { jsonrpc: "2.0", method: "cancel", params: { call: id } });
      end(id, { error: "cancelled", why: "its worker was replaced" });
    }
    if ([...live.values()].some((c) => c.worker === w.key)) {
      await new Promise<void>((resolve) => {
        const earlier = drained.get(w.key);
        drained.set(w.key, () => (earlier?.(), resolve()));
      });
    }
    if (retiring.has(w)) await retire(w);
  };
  // A module that declares sources reads vendors in a worker of its own: a source call whose mapping blocks its event loop
  // must not restart unrelated modules' calls.
  const slotOf = (m: LoadedModule) => (TIER[m.tier].ownWorker ? `tp:${m.name}` : Object.keys(m.manifest.sources ?? {}).length ? `src:${m.name}` : "official");
  // A worker is ready for a module once it answers for it: a module whose code failed to load answers why, any other
  // answers that it has no handler for this op. With no module named, it is ready once it answers a ping.
  const READY_OP = "hook:ready";
  const limit = Math.max(10_000, 5 * d.livenessMs);
  const LATE = `its worker did not answer within ${limit / 1000} s`;
  const ready = async (w: Worker, m?: LoadedModule): Promise<string | undefined> => {
    const late = () => ({ late: true as const });
    // A worker restarted before it answered is asked again, so a load error in its next generation is still heard.
    const asked = (send: () => ReturnType<typeof request>) => {
      const end = Date.now() + limit;
      const again = async (): Promise<z.infer<typeof Response> | { late: true }> => {
        const r = await send();
        if (!("error" in r && r.error.message === GONE)) return r;
        return Date.now() < end ? again() : late();
      };
      return within(again(), limit, late);
    };
    const ask = (op: string, input: unknown = null) => asked(() => request(w, "invoke", { call: CallId.parse(randomUUID()), deadline: Date.now() + limit, module: m!.name, op, input }));
    const first = await (m ? ask(READY_OP) : asked(() => request(w, "ping")));
    if ("late" in first) return LATE;
    if ("error" in first && first.error.code !== ERR.none) return first.error.message;
    // Every page the manifest declares is served by the module's `page` op, asked as the frame asks it: a page that is missing,
    // throws or answers another view is a board frame that 502s.
    for (const [id, page] of Object.entries(m?.manifest.pages ?? {})) {
      if (m && nativePage(id, m.manifest) === "own") continue;
      const res = await ask(`page:${id}`, {});
      if ("late" in res) return LATE;
      if ("error" in res) return res.error.code === ERR.none ? `the manifest declares the page ${id}, but the module serves no page:${id}` : `page:${id} failed: ${res.error.message}`;
      const view = page.view ?? `ui://${m?.name}/page`;
      const contents = typeof res.result === "object" && res.result !== null && "contents" in res.result && Array.isArray(res.result.contents) ? res.result.contents : [];
      if (!contents.some((c: unknown) => typeof c === "object" && c !== null && "uri" in c && c.uri === view)) return `page:${id} does not serve its view ${view}`;
    }
    return undefined;
  };

  // Liveness: a ping from the kernel each half interval; an answer (to it or to any call) marks the worker alive, silence gets it killed.
  const pinger = setInterval(() => {
    for (const w of running) {
      if (!w.conn) continue;
      void request(w, "ping");
    }
  }, Math.max(50, Math.floor(d.livenessMs / 2)));

  const parseOp = (m: LoadedModule, op: string): string | undefined => {
    const p = opParts(op);
    if (!p) return `bad op ${op}`;
    const schema = d.ops.get(p.ns);
    if (!schema || !schema.safeParse(p.rest).success) return `op ${op} is outside every registered namespace`;
    if (p.ns === "tool" || p.ns === "plan") {
      const conn = p.rest.slice(0, p.rest.indexOf("."));
      if (!m.manifest.connections?.[conn]) return `connection ${conn} is not module ${m.name}'s`;
    }
    return undefined;
  };

  return {
    invoke(module, op, input, deadlineMs, o = {}) {
      // The revision the worker serves, so a call always runs as the code it reaches.
      const w = byModule.get(module);
      const m = w?.modules.find((x) => x.name === module);
      if (!m || !w) return Promise.resolve({ error: "refused", why: `module ${module} has no running code` });
      // A read runs only on a revision that declares it a read: one published since its authorization may not.
      if (o.read && !readIn(m, op)) return Promise.resolve({ error: "refused", why: `${op} is not a read in the revision now running: ask again` });
      const bad = parseOp(m, op);
      if (bad) return Promise.resolve({ error: "refused", why: bad });
      if (o.bound && !m.manifest.connections?.[o.bound.connection]) return Promise.resolve({ error: "refused", why: `connection ${o.bound.connection} is not module ${module}'s` });
      // A caller that has already ended never starts a call: no frame is sent and no timer is left behind.
      if (o.signal?.aborted) return Promise.resolve({ error: "cancelled", why: "its caller ended" });
      const id = CallId.parse(randomUUID());
      const defer = o.deferDeadline === true;
      const deadline = defer ? 0 : Date.now() + deadlineMs;
      return new Promise<InvokeResult>((resolve) => {
        const c: LiveCall & { resolve(r: InvokeResult): void; timer?: ReturnType<typeof setTimeout>; renewTimer?: ReturnType<typeof setInterval> } = {
          id,
          worker: w.key,
          gen: w.gen,
          module: m,
          op,
          deadline,
          ...(o.ref ? { ref: o.ref } : {}),
          ...(o.by ? { by: o.by } : {}),
          ...(o.bound ? { bound: o.bound } : {}),
          ...(o.outside ? { outside: o.outside } : {}),
          ...(o.execute ? { execute: o.execute } : {}),
          renewable: Boolean(o.renew),
          preReview: PRE_REVIEW.has(op) || op.startsWith("plan:"),
          dbOnly: o.dbOnly === true,
          ended: false,
          cleanup: [],
          data: (frame, stream) => write(w, { jsonrpc: "2.0", method: "data", params: { call: id, frame, ...(stream === undefined ? {} : { stream }) } }),
          resolve,
        };
        live.set(id, c);
        const arm = () => {
          clearTimeout(c.timer);
          c.timer = setTimeout(() => {
            write(w, { jsonrpc: "2.0", method: "cancel", params: { call: id } });
            if (w.gen === c.gen) w.stuck.add(m.name);
            end(id, { error: "timeout", why: "no answer before the call's deadline" });
          }, Math.max(0, c.deadline - Date.now()));
        };
        if (!defer) arm();
        if (o.signal) {
          const cancel = () => {
            write(w, { jsonrpc: "2.0", method: "cancel", params: { call: id } });
            end(id, { error: "cancelled", why: "its caller ended" });
          };
          o.signal.addEventListener("abort", cancel, { once: true });
        }
        if (o.renew) {
          const r = o.renew;
          c.renewTimer = setInterval(() => {
            if (c.ended) return;
            if (!r.holds()) {
              write(w, { jsonrpc: "2.0", method: "cancel", params: { call: id } });
              end(id, { error: "cancelled", why: "its holder let it go" });
              return;
            }
            if (c.deadline <= 0) return;
            c.deadline = Date.now() + r.extendMs;
            write(w, { jsonrpc: "2.0", method: "renew", params: { call: id, deadline: c.deadline } });
            arm();
          }, r.everyMs);
        }
        const rpc = w.next++;
        // A deferred invoke's deadline and timer start when its frame is written to a connected worker.
        const frame = () => {
          if (c.ended) return undefined;
          if (defer) {
            c.deadline = Date.now() + deadlineMs;
            arm();
          }
          const params = { call: id, deadline: c.deadline, module, op, input, ...(o.ref ? { ref: o.ref } : {}), ...(o.bound ? { bound: o.bound } : {}), ...(o.outside ? { outside: o.outside } : {}), ...(o.execute ? { execute: o.execute } : {}) };
          return encode({ jsonrpc: "2.0", id: rpc, method: "invoke", params });
        };
        // An invoke that ends unanswered drops its pending request, and its frame if it never left the queue.
        c.cleanup.push(() => {
          w.waiting.delete(rpc);
          w.queue = w.queue.filter((q) => q.rpc !== rpc);
        });
        w.waiting.set(rpc, (res) => {
          if ("result" in res) {
            const completed = !c.ended && !c.violation;
            const at = Date.now();
            end(id, { ok: true, value: res.result });
            if (completed) d.answered(m.name, at);
          } else {
            const data: unknown = res.error.code === ERR.later ? res.error.data : undefined;
            const at = typeof data === "object" && data !== null && "at" in data && typeof data.at === "number" && Number.isFinite(data.at) ? data.at : undefined;
            end(id, { error: errorOf(res.error.code), why: res.error.message, ...(at === undefined ? {} : { retryAt: at }) });
          }
        });
        sendFrame(w, frame, rpc);
      });
    },
    dispatch: (worker, msg) => dispatch(workers.get(worker), msg),
    pid: (worker) => workers.get(worker)?.sup?.pid(),
    token: (worker) => {
      const w = workers.get(worker);
      return w ? d.mint(tokenId(w), w.gen) : undefined;
    },
    workerOf: (module) => byModule.get(module)?.id,
    digestOf: (module) => byModule.get(module)?.modules.find((x) => x.name === module)?.digest,
    async stage(mods) {
      const pass = new Map(mods.map((m) => [m.name, m]));
      // What a slot serves once the `admitted` revisions are in: its running modules, each admitted revision in its own slot
      // and out of the one it leaves.
      const serving = (slot: string, admitted: (m: LoadedModule) => boolean) => [
        ...(workers.get(slot)?.modules ?? []).filter((x) => !(pass.has(x.name) && admitted(pass.get(x.name)!))),
        ...[...pass.values()].filter((m) => admitted(m) && m.bundle && slotOf(m) === slot),
      ];
      const same = (a: LoadedModule[], b: LoadedModule[]) => a.length === b.length && a.every((x) => b.some((y) => y.name === x.name && y.bundle === x.bundle));
      const slots = new Set<string>();
      for (const m of pass.values()) {
        const prev = byModule.get(m.name);
        if (prev) slots.add(prev.id);
        if (m.bundle) slots.add(slotOf(m));
      }
      // The worker started for each slot the pass changes. Absent: the slot already runs the pass's code; undefined: none is
      // running it, and the commit starts what the admitted revisions need.
      const staged = new Map<string, Worker | undefined>();
      const refused = new Map<string, string>();
      const alone = new Set<string>();
      const didNotStart = (m: LoadedModule, why: string) => refused.set(m.name, `module ${m.name}'s code did not start: ${why}`);
      for (const slot of slots) {
        const want = serving(slot, () => true);
        if (same(want, workers.get(slot)?.modules ?? [])) continue;
        const next = want.length ? spawnWorker(slot, want) : undefined;
        staged.set(slot, next);
        if (!next) continue;
        const own = [...pass.values()].filter((m) => m.bundle && slotOf(m) === slot);
        if (!own.length) {
          // A slot left to its peers needs only to answer a ping; the revisions leaving it can't go if it doesn't.
          const bad = await ready(next);
          if (bad) for (const m of pass.values()) if (byModule.get(m.name)?.id === slot) didNotStart(m, bad);
          continue;
        }
        const answers = await Promise.all(own.map(async (m) => ({ m, bad: await ready(next, m) })));
        const failed = answers.flatMap((a) => (a.bad ? [{ m: a.m, bad: a.bad }] : []));
        if (failed.length < 2) {
          for (const f of failed) didNotStart(f.m, f.bad);
          if (own.length === 1) for (const f of failed) alone.add(f.m.name);
          continue;
        }
        // Several failing together may be one revision holding the whole worker up (an import that never returns): each is
        // tried beside the slot's others alone, so only its own code refuses it. The commit starts the slot again.
        await retire(next);
        staged.set(slot, undefined);
        const others = want.filter((x) => !failed.some((f) => f.m.name === x.name));
        for (const { m } of failed) {
          const one = spawnWorker(slot, [...others, m]);
          const bad = await ready(one, m);
          await retire(one);
          if (!bad) continue;
          didNotStart(m, bad);
          alone.add(m.name);
        }
      }
      return {
        refused,
        alone,
        async commit(admitted) {
          const ok = (m: LoadedModule) => admitted.has(m.name) && !refused.has(m.name);
          // Every slot's worker is ready before any route moves: a slot that can't start leaves every worker as it was. A slot
          // with none running (a start, or a new slot) has nothing to keep, so there a late worker is no failure: its calls wait, each
          // within its own deadline.
          const plan: { slot: string; cur: Worker | undefined; want: LoadedModule[]; next?: Worker | undefined }[] = [];
          const started: Worker[] = [];
          try {
            for (const slot of slots) {
              const cur = workers.get(slot);
              const want = serving(slot, ok);
              const next = staged.get(slot);
              if (!staged.has(slot) || (cur && same(want, cur.modules))) plan.push({ slot, cur, want });
              else if (next && same(want, next.modules)) plan.push({ slot, cur, want, next });
              else if (!want.length) plan.push({ slot, cur, want, next: undefined });
              else {
                // Not all of the pass was admitted: the slot starts once more with what was (each answered already).
                const again = spawnWorker(slot, want);
                started.push(again);
                const bads = await Promise.all(want.map((m) => ready(again, m)));
                const bad = bads.find((b) => b !== undefined && (cur || b !== LATE));
                if (bad) throw new Error(`modhost: the ${slot} worker did not start again with the admitted revisions: ${bad}`);
                plan.push({ slot, cur, want, next: again });
              }
            }
          } catch (err) {
            for (const w of [...started, ...staged.values()]) if (w) await retire(w);
            throw err;
          }
          for (const w of staged.values()) if (w && !plan.some((p) => p.next === w)) await retire(w);
          for (const p of plan) {
            if (!("next" in p)) {
              if (p.cur) route(Object.assign(p.cur, { modules: p.want }));
              continue;
            }
            if (p.next) route(p.next);
            else if (p.cur && workers.get(p.slot) === p.cur) workers.delete(p.slot);
            if (p.cur) void drain(p.cur);
          }
          // An admitted revision's worker answered its readiness: a module carrying its hang mark clears it now.
          for (const m of pass.values()) if (ok(m) && m.bundle && byModule.get(m.name)) d.answered(m.name, Date.now());
          for (const m of pass.values()) if (ok(m) && !m.bundle) byModule.delete(m.name);
        },
        abort: async () => {
          for (const w of staged.values()) if (w) await retire(w);
        },
      };
    },
    async stop() {
      clearInterval(pinger);
      for (const c of [...live.values()]) end(c.id, { error: "worker_restarted", why: "the module host stopped" });
      retiring.clear();
      await Promise.all([...running].map(async (w) => {
        await w.sup?.stop();
        w.conn?.destroy();
        await new Promise<void>((r) => w.server.close(() => r()));
      }));
    },
  };
}

const errorOf = (code: number): InvokeError => {
  // ERR.method: the worker found no handler to run; ERR.declined: the handler threw `Refused` before it sent anything. ERR.refused comes from a host call refused inside a handler that
  // was already running, so the call failed part-way.
  if (code === ERR.method || code === ERR.declined) return "refused";
  if (code === ERR.none) return "no_handler";
  return code === ERR.cancelled ? "cancelled" : "failed";
};

// Thrown by a host function to refuse (a rule, not a fault): the worker gets `refused` with the reason.
export class HostRefused extends Error {}
// Thrown by a host function when the connection holds no usable credential for the account: the worker sees `NeedsAuthorization`.
export class HostUnauthorized extends HostRefused {}
