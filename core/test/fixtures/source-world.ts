import type { HostApi, HttpRequest, HttpResponse, SourceDecl, SourceImpl } from "@aidenhq/core-sdk";
import { CallId, sourceOps } from "@aidenhq/core-sdk";
import { z } from "zod";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { randomUUID } from "node:crypto";
import { append } from "../../src/events/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { applySchema, sourceReader, validateDecl, type SchemaDeps, type SourceCalls, type Vault } from "../../src/sources/index.ts";
import { openTape, withTape, type ToolRead } from "./tape.ts";
import { openStore } from "../../src/store/index.ts";
import { dropModuleRoles, withDb } from "../harness.ts";

// A ported source driven through the real runner: its scopes, start and fetch run as module code does (`sourceOps`),
// against a scripted vendor behind the module's own tool reads, with a pinned clock the test moves.

export type Vendor = (tool: string, args: Record<string, unknown>) => unknown;
export type Request = { tool: string; args: Record<string, unknown> };

// The module's `http.fetch` over a recorded tape (the kernel's request seam wrapped by the tape, so replay keys are the ones a
// recording makes): an unrecorded request fails naming it, and nothing leaves the process.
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

// A stream a source's listen opened: its request, and a way to deliver a frame as the kernel would.
export type Stream = { req: { url: string; headers?: Record<string, string> | undefined }; send(frame: unknown): void };

const unavailable = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} is not available to a source in a test`);
};

export async function sourceWorld(o: {
  module: string;
  connection: string;
  impl: (now: () => Date) => SourceImpl;
  vendor?: Vendor;
  // The connection's whole answer to each tool read (`tools.call`), in place of `vendor`'s: a vendor tape, recording or replaying.
  tools?: ToolRead;
  // A source that reads vendor REST through the module's `http.fetch` (a recorded tape), not through its connection's tools.
  http?: (req: HttpRequest) => Promise<HttpResponse>;
  at: Date;
  // The clock starts at `at` and moves only when the test moves it, so requests that carry times match a tape.
  pin?: boolean;
  // The source's summon declaration (`{}` for a source with no reaction), as its manifest has it.
  summon?: { react?: string | undefined };
  // The connection whose events carry the owner's attestation (`from_owner`, `to_agent`, `entry`), as its manifest's `attests`.
  attests?: string;
  features?: string[];
  bulk?: boolean;
  // How long a pass may take to settle (a live vendor's recording needs longer than a scripted one).
  settleMs?: number;
  // The module's settings as the install holds them.
  settings?: Record<string, string>;
}) {
  const vault = memVault();
  const settleMs = o.settleMs ?? 60_000;
  const ref: { read?: ReturnType<typeof sourceReader>; ws?: WorkspaceId; w?: World } = {};
  const requests: Request[] = [];
  // What the source asked the host to tell the owner (`ctx.notify`), by key.
  const notices: { text: string; key: string; kind?: "alert" | "info" }[] = [];
  const now = () => new Date(ref.w?.clock.frozenAt ?? Date.now() + (ref.w?.clock.offsetMs ?? 0));
  const streams: Stream[] = [];
  // The gap signals the source sent (`sources.gap`), as it named them.
  const gaps: { scopes?: string[] | undefined; from?: string | undefined }[] = [];
  // The clock moves by the injected offset, or (pinned) by the frozen time.
  const bump = (ms: number) => {
    if (ref.w?.clock.frozenAt !== undefined) ref.w.clock.frozenAt += ms;
    else if (ref.w) ref.w.clock.offsetMs += ms;
  };
  const impl = o.impl(now);
  const ops = sourceOps({ [impl.decl.name]: impl });
  const ctx: HostApi = {
    call: { id: CallId.parse("test"), signal: new AbortController().signal, deadline: () => Date.now() + 60_000 },
    db: { query: unavailable("db.query"), tx: unavailable("db.tx") },
    events: { append: unavailable("events.append") },
    http: { fetch: o.http ?? unavailable("http.fetch") },
    stream: { open: unavailable("stream.open"), send: unavailable("stream.send"), close: unavailable("stream.close") },
    secret: { header: unavailable("secret.header"), sign: unavailable("secret.sign") },
    notify: async (text, n) => void notices.push({ text, ...n }),
    services: { call: unavailable("services.call") },
    tools: {
      async call(connection, tool, args) {
        if (connection !== o.connection) return { kind: "refused", why: `${connection} is not this source's connection` };
        const a = typeof args === "object" && args !== null ? Object.fromEntries(Object.entries(args)) : {};
        requests.push({ tool, args: a });
        if (process.env.TRACE && requests.length < 80) console.error(requests.length, tool, JSON.stringify(a).slice(0, 160));
        if (o.tools) return o.tools(connection, tool, a);
        try {
          return { kind: "ok", result: (o.vendor ?? unavailable("a vendor tool"))(tool, a) };
        } catch (err) {
          return { kind: "failed", error: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    async host(fn: string, args: unknown) {
      if (fn === "settings.read") return Object.fromEntries(z.object({ keys: z.array(z.string()) }).parse(args).keys.flatMap((k) => (o.settings && k in o.settings ? [[k, { value: o.settings[k], rev: 0 }]] : [])));
      if (fn === "sources.gap" && ref.w?.core.sources) {
        const g = z.object({ scopes: z.array(z.string()).optional(), from: z.string().optional() }).parse(args);
        gaps.push(g);
        await ref.w.core.sources.gap(ref.w.ws, impl.decl.name, "acct", g.scopes, g.from ? new Date(g.from) : undefined);
        return { owed: true };
      }
      if (fn !== "sources.read" || !ref.read || !ref.ws) throw new Error(`host function ${fn} is not available in a test`);
      const a = typeof args === "object" && args !== null ? Object.fromEntries(Object.entries(args)) : {};
      const r = await ref.read.read(ref.ws, { module: o.module }, validateDecl(impl.decl), String(a.name), Array.isArray(a.params) ? a.params : [], 30_000);
      if ("refused" in r) throw new Error(r.refused);
      // As a worker receives it: over the wire, so a time is its ISO text.
      return JSON.parse(JSON.stringify(r));
    },
  };
  const run = async (op: string, input: unknown) => ops(`${impl.decl.name}.${op}`, input, ctx);
  const calls: SourceCalls = {
    scopes: (_s, account) => run("scopes", { account }),
    start: (_s, account, scope, since) => run("start", { account, scope, since: since === "now" ? "now" : since.toISOString() }),
    fetch: (_s, account, scope, from, mode, state) => run("fetch", { account, scope, from, mode, state }),
    summonCheck: unavailable("summonCheck"),
    webhook: (_s, envelope) => run("webhook", { envelope }),
    // A held connection: the streams it opens are recorded for the test to feed, and `sources.push` is the runner's own push.
    listen: async (src, account, l) =>
      ops(`${impl.decl.name}.listen`, { account, position: l.position }, {
        ...ctx,
        call: { ...ctx.call, signal: l.signal },
        stream: {
          async open(req, onFrame) {
            streams.push({ req: { url: req.url, headers: req.headers }, send: onFrame });
          },
          async send() {
            throw new Error("an SSE stream takes no frames back");
          },
          async close() {},
        },
        async host(fn: string, args: unknown) {
          const api = ref.w?.core.sources;
          if (fn !== "sources.push" || !api || !ref.w) return ctx.host(fn, args);
          return api.push(ref.w.ws, { source: src.decl.name, account }, args, { via: "listen", holder: api.holder });
        },
      }),
  };
  const w = await world({
    attests: (c) => c === o.attests,
    sources: {
      loaded: [{ module: o.module, connection: o.connection, decl: impl.decl, listen: impl.listen !== undefined, reads: [], ...(o.summon ? { summon: o.summon } : {}) }],
      calls,
      vault,
    },
    sourceNeeds: { bulkIngest: async () => o.bulk ?? false, enabled: async () => ({ features: o.features ?? ["intake", "apps-platform"], appSources: [] }) },
  });
  ref.w = w;
  if (o.pin) w.clock.frozenAt = o.at.getTime();
  else w.clock.offsetMs = o.at.getTime() - Date.now();
  ref.ws = w.ws;
  ref.read = sourceReader({ databaseUrl: w.db.url, store: w.db.store, vault });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded')", [w.ws, o.module]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{}', 'connected')", [w.ws, o.connection, o.module]);
  });
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scopes = () => w.q("select scope, state, live_run, next_at, covered_to, last_error from core.source_scopes order by scope");
  // Every scope started, none running, none due: the pass that was owed has run. While a scope is due and idle, the pass that
  // would start it runs now (the account's first pass, the clock moved) instead of at the next backstop: one scheduler pass at
  // a time, and only while work is owed, never per poll.
  let passing: Promise<void> | undefined;
  const settle = (o: { failures?: boolean } = {}) =>
    until("every scope idle", async () => {
      const rows = await scopes();
      const t = now().getTime();
      // A failed pass backs off; the test skips the wait.
      if (o.failures && rows.some((s) => s.last_error !== null && s.live_run === null)) return rows;
      const failed = rows.find((s) => s.last_error !== null && s.live_run === null && s.next_at !== null && new Date(String(s.next_at)).getTime() > t);
      // The clock moves only while no pass is running: a pass the clock jumps under has outlived its 10-minute deadline (the product's
      // rule, on the real clock) and ends failed or, on a history walk, unfinished; neither is the failure the test staged.
      if (failed && rows.every((s) => s.live_run === null)) bump(new Date(String(failed.next_at)).getTime() - t + 1000);
      const t2 = now().getTime();
      const owed = rows.some((s) => s.live_run === null && s.state !== "retired" && s.next_at !== null && new Date(String(s.next_at)).getTime() <= t2);
      if (owed && !passing) passing = w.core.pass().finally(() => void (passing = undefined));
      return !failed && rows.length > 0 && rows.every((s) => s.live_run === null && s.state !== "starting" && (s.state === "retired" || (s.covered_to !== null && (s.next_at === null || new Date(String(s.next_at)).getTime() > t)))) && rows;
    }, settleMs);
  return {
    w,
    requests,
    impl,
    // The invocation context a test can call the source with directly.
    ctx,
    streams,
    gaps,
    api: w.core.sources,
    // The lease keeper's pass: it starts a `listen` for each live account.
    keep: () => api.keep(),
    notices,
    now,
    connection: o.connection,
    connect: () => api.connect(w.ws, impl.decl.name, "acct"),
    settle,
    scopes,
    // `failures`: a scope that failed counts as done (its backoff is not skipped), for a test of the failure itself.
    async advance(ms: number, o: { failures?: boolean } = {}) {
      bump(ms);
      await settle(o);
    },
    // The vendor columns of a table (never the host's), typed as a golden file writes them.
    async rows(table: string) {
      const t = impl.decl.tables.find((x) => x.name === table);
      if (!t) throw new Error(`no table ${table}`);
      const pick = Object.entries(t.cols).map(([c, type]) => (type === "date" ? `to_char(${c}, 'YYYY-MM-DD') as ${c}` : type === "numeric" || type === "bigint" ? `${c}::float8 as ${c}` : c));
      const got = await w.q(`select ${pick.join(", ")} from src_${impl.decl.name}.${table} order by ${t.key.join(", ")}`);
      return got.map((r) => Object.fromEntries(Object.entries(r).map(([c, v]) => [c, v instanceof Date ? v.toISOString() : v])));
    },
    // The events the connection appended, named by the source's own id (and revision).
    events: () => w.q("select body->>'id' || coalesce(':' || (body->>'revision'), '') as source_id, kind from events.log where source = $1 order by position", [o.connection]),
    // Tables and views of the source's schema with their columns and types, minus the host's `workspace_id`.
    async relations(): Promise<Record<string, { kind: string; cols: string[] }>> {
      const rows = await w.q(
        `select r.relname as rel, r.relkind as kind, a.attname as col, format_type(a.atttypid, a.atttypmod) as type
         from pg_class r join pg_attribute a on a.attrelid = r.oid
         where r.relnamespace = $1::regnamespace and r.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped and a.attname <> 'workspace_id' order by r.relname, a.attnum`,
        [`src_${impl.decl.name}`],
      );
      const out: Record<string, { kind: string; cols: string[] }> = {};
      for (const r of rows) (out[String(r.rel)] ??= { kind: r.kind === "v" ? "view" : "table", cols: [] }).cols.push(`${String(r.col)} ${String(r.type)}`);
      return out;
    },
    dispositions: () => w.q("select outcome, why, detail from core.dispositions order by at"),
    close: () => w.close(),
  };
}
export type SourceWorld = Awaited<ReturnType<typeof sourceWorld>>;

export function memVault(): Vault & { all: Map<string, string> } {
  const all = new Map<string, string>();
  return { all, get: (k) => all.get(k), put: (k, v) => void all.set(k, v) };
}

export const MESSAGE = {
  name: "message",
  key: ["channel_id", "ts"],
  cols: { channel_id: "text", ts: "text", user_id: "text", text: "text", sent_at: "timestamptz", edited_at: "timestamptz", deleted: "boolean", labels: "jsonb", permalink: "text" },
  tracked: ["text", "deleted", "labels"],
  scope: "channel_id",
  url: "permalink",
  search: ["text"],
  announce: { kind: "message", resource: "channel_id" },
  deleted: "deleted",
  edited: "edited_at",
  requiredBy: ["intake"],
};

// A source with one announced table, one quiet table and a view, as the ported sources declare them.
export const testDecl = (o: Partial<SourceDecl> = {}): SourceDecl => ({
  name: "test",
  tables: [
    MESSAGE,
    { name: "users", key: ["user_id"], cols: { user_id: "text", handle: "text", is_bot: "boolean" }, tracked: [] },
  ],
  views: [{ name: "messages", select: "SELECT channel_id, ts, user_id, text, deleted, baseline, seq FROM src_test.message", comment: "Every message; it's untrusted." }],
  reads: { recent: "SELECT channel_id, ts FROM src_test.message WHERE workspace_id = $1 ORDER BY seq DESC LIMIT $2" },
  cursor: "time",
  overlapMs: 3_600_000,
  historyDays: 7,
  everyMs: 60_000,
  ...o,
});

// A migrated database with one workspace and the deps `applySchema` needs.
export async function sourcesDb() {
  const db = await withDb();
  const ws = WorkspaceId.parse(randomUUID());
  await db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const vault = memVault();
  const deps: SchemaDeps = { databaseUrl: db.url, admin: () => openStore(db.url, { role: "owner" }), store: db.store, vault };
  return {
    db,
    ws,
    deps,
    vault,
    apply: (decl: unknown = testDecl(), module = "test") => applySchema(deps, ws, module, decl),
    async close() {
      await db.drop();
      await dropModuleRoles(db.url);
    },
  };
}

// One chat message as a source's page transaction appends it: the connection is its source and actor, and only the
// connection that attests (`attests`) carries the owner's attestation.
export type Message = { id: string; text?: string; kind?: string; owner?: boolean; author?: string; connection?: string; resource?: string; thread?: string; url?: string; account?: string; day0?: boolean; to_agent?: string; entry?: string; addressing?: { conversation?: "direct" | "group" | "channel" | null; mentions_owner?: boolean | null }; data?: Record<string, unknown> };
export const message = (m: Message, attests = "attesting") => {
  const connection = m.connection ?? attests;
  const kind = m.kind ?? "message";
  const author = m.author ?? (m.owner ? "UOWNER" : "U9");
  const body = { id: m.id, kind, resource: m.resource ?? "C1", text: m.text ?? m.id, author, connection, ...(m.account ? { account: m.account } : {}), ...(m.owner === undefined ? {} : { from_owner: m.owner }), ...(m.thread ? { thread: m.thread } : {}), ...(m.url ? { url: m.url } : {}), ...(m.day0 ? { recovered: true, day0: true } : {}), ...(m.to_agent ? { to_agent: m.to_agent } : {}), ...(m.entry ? { entry: m.entry } : {}), ...(m.addressing ? { addressing: m.addressing } : {}), ...(m.data ? { data: m.data } : {}) };
  return { source: connection, sourceId: m.id, kind, actor: { kind: "connector" as const, connection, externalId: author, attestedOwner: m.owner === true && connection === attests }, body };
};
// Messages appended in one commit, so one consumer pass reads them as one batch.
export const post = (w: World, ...ms: Message[]) =>
  w.tx(async (x) => {
    for (const m of ms) await append(x.tx, x.ws, message(m));
  });

/** An event key's namespace and object, `ns/id`, without its revision: what a test names an announcement by. */
export const objectOf = (key: string) => {
  const [ns = "", id = ""] = key.split("/");
  return `${decodeURIComponent(ns)}/${decodeURIComponent(id)}`;
};
