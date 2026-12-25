import { connect } from "node:net";
import { z } from "zod";
import { HostFns } from "./host-fns.ts";
import type { HostApi, ModuleDef } from "./module.ts";
import { NeedsAuthorization, retryAtOf } from "./source-module.ts";
import { isRefused } from "./util.ts";
import { encode, ERR, HOOKS, KernelNotice, KernelRequest, lineReader, MAX_LINE, opParts, parseJson, Response, type CallId, type Invoke } from "./protocol.ts";

const RESULTS: ReadonlyMap<string, z.ZodType> = new Map(Object.entries(HostFns).map(([name, f]) => [name, f.result]));

export type LoadedModule = { name: string; def: ModuleDef } | { name: string; failed: string };

class HostError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())), rowCount: z.number() });
const Appended = z.union([z.object({ position: z.string() }), z.object({ duplicate: z.literal(true) })]);
const Fetched = z.object({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string(), body_base64: z.string().exactOptional(), app: z.string().exactOptional() });
const Handle = z.object({ handle: z.string() });

type Live = { abort: AbortController; deadline: number; onFrame?: (frame: unknown) => void; named?: Map<string, (frame: unknown) => void> };

// Finds the handler an op names, or says why there is none.
function handlerFor(def: ModuleDef, op: string): ((input: unknown, ctx: HostApi) => unknown) | string {
  const p = opParts(op);
  if (!p) return `bad op ${op}`;
  const dot = p.rest.indexOf(".");
  const [a, b] = dot > 0 ? [p.rest.slice(0, dot), p.rest.slice(dot + 1)] : [p.rest, ""];
  const pick = (table: Record<string, Record<string, (input: unknown, ctx: HostApi) => unknown>> | undefined) => {
    const f = table?.[a]?.[b];
    return f ?? `no handler for ${op}`;
  };
  switch (p.ns) {
    case "tool":
      return pick(def.tools);
    case "plan":
      return pick(def.plans);
    case "setup":
      return pick(def.setup);
    case "hook": {
      const name = HOOKS.find((h) => h === p.rest);
      const f = name ? def.hooks?.[name] : undefined;
      return f ?? `no handler for ${op}`;
    }
    default: {
      const f = def.ops?.[p.ns];
      return f ? (input, ctx) => f(p.rest, input, ctx) : `no handler for ${op}`;
    }
  }
}

// The worker side of the protocol: connects to the kernel's socket, answers pings from its own event loop, runs each
// invoke against its module and makes host calls with the capability token. It exits when the socket closes.
export async function runWorker(socketPath: string, cap: string, modules: LoadedModule[]): Promise<void> {
  const byName = new Map(modules.map((m) => [m.name, m]));
  const live = new Map<CallId, Live>();
  const pending = new Map<number, { call: CallId; resolve(v: unknown): void; reject(e: Error): void }>();
  let next = 1;
  let closed!: () => void;
  const done = new Promise<void>((r) => (closed = r));
  const socket = connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const read = lineReader(
    (line) => handle(parseJson(line)),
    () => socket.destroy(),
  );
  socket.on("data", read);
  socket.on("close", () => closed());
  socket.on("error", () => closed());
  const send = (msg: unknown) => {
    if (!socket.destroyed) socket.write(encode(msg));
  };
  const executing = (call: CallId, running: boolean) => send({ jsonrpc: "2.0", method: "executing", params: { call, running } });
  // Runs one synchronous turn of a call's code; a block inside it leaves the call named for the kernel's hang report.
  const turn = <T>(call: CallId, f: () => T): T => {
    executing(call, true);
    try {
      return f();
    } finally {
      executing(call, false);
    }
  };
  // Settling a host call resumes the call's code in microtasks (after any `.then` chains); the clear runs once the
  // microtasks drain, or never runs if a continuation blocked the worker.
  const resume = (call: CallId, settle: () => void) => {
    executing(call, true);
    settle();
    setTimeout(() => executing(call, false), 0);
  };

  const host = (call: CallId, fn: string, args: unknown): Promise<unknown> => {
    const id = next++;
    return new Promise((resolve, reject) => {
      pending.set(id, { call, resolve, reject });
      send({ jsonrpc: "2.0", id, method: "host", params: { cap, call, fn, args } });
    });
  };

  const api = (inv: Invoke, l: Live): HostApi => {
    const h = (fn: string, args: unknown) => host(inv.call, fn, args);
    const query = async (sql: string, params: unknown[] = [], tx?: string) => {
      return Rows.parse(await h("db.query", { sql, params, ...(tx ? { tx } : {}) }));
    };
    return {
      call: { id: inv.call, ...(inv.ref ? { ref: inv.ref } : {}), ...(inv.bound ? { bound: inv.bound } : {}), ...(inv.outside ? { outside: inv.outside } : {}), ...(inv.execute ? { effectKey: inv.execute.effectKey } : {}), signal: l.abort.signal, deadline: () => l.deadline },
      db: {
        query: (sql, params) => query(sql, params),
        async tx(fn) {
          const tx = String(await h("db.tx", { op: "begin" }));
          try {
            const out = await fn({ query: (sql, params) => query(sql, params, tx) });
            await h("db.tx", { op: "commit", tx });
            return out;
          } catch (err) {
            // ignore: the kernel rolls back an open transaction when the call ends anyway.
            await h("db.tx", { op: "rollback", tx }).catch(() => undefined);
            throw err;
          }
        },
      },
      events: { append: async (e) => Appended.parse(await h("events.append", e)) },
      http: { fetch: async (req) => Fetched.parse(await h("http.fetch", req)) },
      stream: {
        async open(req, onFrame) {
          // Frames may arrive before the open is answered, so the handler is set first; a refused open gives the earlier one back.
          const named = (l.named ??= new Map());
          const was = req.name === undefined ? l.onFrame : named.get(req.name);
          if (req.name === undefined) l.onFrame = onFrame;
          else named.set(req.name, onFrame);
          try {
            await h("stream.open", req);
          } catch (err) {
            if (req.name === undefined) {
              if (was) l.onFrame = was;
              else delete l.onFrame;
            } else if (was) named.set(req.name, was);
            else named.delete(req.name);
            throw err;
          }
        },
        async close(name) {
          await h("stream.close", name === undefined ? {} : { name });
        },
        async send(frame, name) {
          await h("stream.send", { frame, ...(name === undefined ? {} : { name }) });
        },
      },
      secret: {
        header: async (name) => Handle.parse(await h("secret.header", { name })),
        sign: async (name, alg, payload) => String(await h("secret.sign", { name, alg, payload })),
      },
      notify: async (text, o) => void (await h("notify.send", { text, ...o })),
      tools: { call: (connection, tool, args) => h("tools.call", { connection, tool, args }) },
      services: { call: async (service, req) => Fetched.parse(await h("services.call", { service, ...req })) },
      // as: one implementation of both overloads; a listed function's answer is parsed here, once, by its own result schema.
      host: (async (fn: string, args: unknown) => {
        const out = await h(fn, args);
        const result = RESULTS.get(fn);
        return result ? result.parse(out) : out;
      }) as HostApi["host"],
    };
  };

  // An answer over the frame limit would drop the whole worker; this call alone gets a short error instead.
  const answer = (id: number | string, body: { result: unknown } | { error: { code: number; message: string; data?: unknown } }) => {
    const line = encode({ jsonrpc: "2.0", id, ...body });
    if (Buffer.byteLength(line) - 1 > MAX_LINE) send({ jsonrpc: "2.0", id, error: { code: ERR.failed, message: "the answer is over the protocol's 16 MiB frame limit" } });
    else if (!socket.destroyed) socket.write(line);
  };
  const invoke = async (id: number | string, inv: Invoke) => {
    const m = byName.get(inv.module);
    const f = !m ? `module ${inv.module} is not in this worker` : "failed" in m ? m.failed : handlerFor(m.def, inv.op);
    if (typeof f === "string") return send({ jsonrpc: "2.0", id, error: { code: m && !("failed" in m) && f.startsWith("no handler for ") ? ERR.none : ERR.method, message: f } });
    const l: Live = { abort: new AbortController(), deadline: inv.deadline };
    live.set(inv.call, l);
    try {
      const result = await turn(inv.call, () => f(inv.input, api(inv, l)));
      answer(id, { result: result === undefined ? null : result });
    } catch (err) {
      const at = retryAtOf(err);
      if (at !== undefined) answer(id, { error: { code: ERR.later, message: err instanceof Error ? err.message : String(err), data: { at } } });
      else answer(id, { error: { code: isRefused(err) ? ERR.declined : err instanceof HostError ? err.code : ERR.failed, message: err instanceof Error ? err.message : String(err) } });
    } finally {
      live.delete(inv.call);
    }
  };

  function handle(msg: unknown) {
    const req = KernelRequest.safeParse(msg);
    if (req.success) {
      if (req.data.method === "ping") send({ jsonrpc: "2.0", id: req.data.id, result: "pong" });
      else void invoke(req.data.id, req.data.params);
      return;
    }
    const note = KernelNotice.safeParse(msg);
    if (note.success) {
      const l = live.get(note.data.params.call);
      if (!l) return;
      if (note.data.method === "renew") l.deadline = note.data.params.deadline;
      else if (note.data.method === "cancel") l.abort.abort(new Error("cancelled"));
      else if (note.data.params.stream === undefined) l.onFrame?.(note.data.params.frame);
      else l.named?.get(note.data.params.stream)?.(note.data.params.frame);
      return;
    }
    const res = Response.safeParse(msg);
    if (res.success && typeof res.data.id === "number") {
      const p = pending.get(res.data.id);
      if (!p) return;
      pending.delete(res.data.id);
      const data = res.data;
      // A host call that found no usable credential for its account is the same authorization signal a source's read raises.
      if ("error" in data) {
        const err = data.error.code === ERR.unauthorized ? new NeedsAuthorization({ cause: "expired", message: data.error.message.slice(0, 1000) }) : new HostError(data.error.code, data.error.message);
        resume(p.call, () => p.reject(err));
      } else resume(p.call, () => p.resolve(data.result));
    }
  }

  await done;
  for (const p of pending.values()) p.reject(new HostError(ERR.cancelled, "the kernel closed the socket"));
}
