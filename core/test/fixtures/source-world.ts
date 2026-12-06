import type { FetchFrom, FetchResult, HttpRequest, HttpResponse, Json, ListenCtx, ScopeDecl, SourceDecl, StartResult, SourceImpl } from "@aidenhq/core-sdk";
import { world } from "../fixture.ts";
import { memVault } from "../sources-fixture.ts";
import { until } from "../until.ts";
import { openTape, withTape, type SourceCalls } from "../../src/sources/index.ts";

// The module's `http.fetch` over a recorded tape: the kernel's request seam wrapped by the tape, so the replay keys are the
// ones a recording makes. An unrecorded request fails, naming it; nothing leaves the process.
export function tapedHttp(path: string): (req: HttpRequest) => Promise<HttpResponse> {
  const net = withTape(
    async () => {
      throw new Error("a tape test makes no live call");
    },
    openTape({ replay: path }),
  );
  return async (req) => {
    const r = await net(new URL(req.url), { method: req.method ?? "GET", headers: req.headers ?? {} });
    return { status: r.status, headers: r.headers, body: r.body.toString("utf8") };
  };
}

// A source's module code over the invocation context `C` it uses (a real call's HostApi, or the part tests supply).
export type Impl<C> = {
  decl: SourceDecl;
  scopes(account: string, ctx: C): Promise<ScopeDecl[]>;
  start(k: { account: string; scope: string }, since: Date | "now", ctx: C): Promise<StartResult>;
  fetch(k: { account: string; scope: string }, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: C): Promise<FetchResult>;
  webhook?: SourceImpl["webhook"];
  listen?: SourceImpl["listen"];
};

// `SourceCalls` over ported sources' module code, as the runtime's worker binding would route it by source name.
export function callsOf<C>(impls: Impl<C>[], ctx: C, listenCtx: (source: string, account: string, o: { signal: AbortSignal }) => ListenCtx): SourceCalls {
  const of = (name: string) => {
    const impl = impls.find((i) => i.decl.name === name);
    if (!impl) throw new Error(`no source ${name}`);
    return impl;
  };
  return {
    scopes: (src, account) => of(src.decl.name).scopes(account, ctx),
    start: (src, account, scope, since) => of(src.decl.name).start({ account, scope }, since, ctx),
    fetch: (src, account, scope, from, mode, state) => {
      const json: Record<string, Json> = JSON.parse(JSON.stringify(state));
      return of(src.decl.name).fetch({ account, scope }, from, mode, json, ctx);
    },
    summonCheck: async () => {
      throw new Error("no ported source in these tests summons");
    },
    webhook: async (src, envelope) => {
      const hook = of(src.decl.name).webhook;
      if (!hook) throw new Error(`source ${src.decl.name} has no webhook`);
      return hook(envelope);
    },
    listen: async (src, account, o) => {
      const listen = of(src.decl.name).listen;
      if (!listen) throw new Error(`source ${src.decl.name} does not listen`);
      await listen({ account, position: o.position }, listenCtx(src.decl.name, account, o));
    },
  };
}

// The real runner over ported sources: one module, one connection, the sources' declarations, and a clock tests move.
// A stream a source's listen opened: its request, and a way to deliver frames as the kernel would.
export type Stream = { req: { url: string; headers?: Record<string, string> | undefined }; send(frame: unknown): void };

// What a held `listen` sees in tests: the streams it opens are recorded, and `sources.push` is the runner's own push for
// the account the call is bound to, answering after the commit.
function listenCtx(ref: { w?: Awaited<ReturnType<typeof world>> }, source: string, account: string, signal: AbortSignal, streams: Stream[], settings: Record<string, unknown>): ListenCtx {
  return {
    call: { signal },
    stream: {
      async open(req, onFrame) {
        streams.push({ req: { url: req.url, headers: req.headers }, send: onFrame });
      },
      async send() {
        throw new Error("an SSE stream takes no frames back");
      },
    },
    host: async (fn, args) => {
      if (fn === "settings.read") return Object.fromEntries(Object.entries(settings).map(([k, value]) => [k, { value, rev: 1 }]));
      const api = ref.w?.core.sources;
      if (fn !== "sources.push" || !api || !ref.w) throw new Error(`no host function ${fn}`);
      return api.push(ref.w.ws, { source, account }, args, { via: "listen", holder: api.holder });
    },
  };
}

export async function sourceWorld<C>(o: { module: string; connection: string; make: (now: () => Date) => Impl<C>[]; ctx: C; features?: string[]; bulk?: boolean; epoch?: number; settings?: Record<string, unknown> }) {
  const ref: { w?: Awaited<ReturnType<typeof world>> } = {};
  const now = () => new Date((o.epoch ?? Date.now()) + (ref.w?.clock.offsetMs ?? 0));
  const impls = o.make(now);
  const streams: Stream[] = [];
  const settings = o.settings ?? {};
  const needs = { bulk: o.bulk ?? false, features: new Set(o.features ?? ["intake", "aria", "meetings"]) };
  const w = await world({
    ...(o.epoch === undefined ? {} : { epoch: o.epoch }),
    attests: (c) => c === o.connection,
    sources: {
      loaded: impls.map((i) => ({ module: o.module, connection: o.connection, decl: i.decl, listen: i.listen !== undefined, reads: [] })),
      calls: callsOf(impls, o.ctx, (source, account, o) => listenCtx(ref, source, account, o.signal, streams, settings)),
      vault: memVault(),
      needs: { bulkIngest: async () => needs.bulk, enabled: async () => ({ features: [...needs.features], appSources: [] }) },
    },
  });
  ref.w = w;
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded')", [w.ws, o.module]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{}', 'connected')", [w.ws, o.connection, o.module]);
  });
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scope = async (source: string, name: string) => (await w.q("select * from core.source_scopes where source = $1 and scope = $2", [source, name]))[0];
  return {
    w,
    api,
    needs,
    streams,
    // The injected clock, moved by `advance`; the sources read the same one.
    now,
    advance: (ms: number) => void (w.clock.offsetMs += ms),
    scope,
    connect: (source: string, account: string) => api.connect(w.ws, source, account),
    keep: () => api.keep(),
    // Idle after a pass that reached live.
    idle: (source: string, name: string) =>
      until(`scope ${source}/${name} is idle`, async () => {
        const s = await scope(source, name);
        return s && s.live_run === null && s.state !== "starting" && (s.state !== "live" || s.polled_at !== null) && s;
      }),
    // Moves the clock past the next pass and waits for that pass to finish.
    async nextPass(source: string, name: string, ms = 2 * 60_000) {
      const before = Number((await scope(source, name)).runs);
      w.clock.offsetMs += ms;
      await until(`another pass of ${source}/${name}`, async () => {
        const s = await scope(source, name);
        return Number(s.runs) > before && s.live_run === null;
      });
    },
    // A pushed or polled event's dedupe key carries its account (`<account>/<id>`); tests name events by the id the module gave.
    events: async (connection: string) => (await w.q("select source_id, kind, body from events.log where source = $1 order by position", [connection])).map((r) => ({ id: String(r.source_id).replace(/^[^/]+\//, ""), kind: String(r.kind), body: r.body })),
    dispositions: () => w.q("select outcome, why, detail from core.dispositions order by at"),
    close: () => w.close(),
  };
}
