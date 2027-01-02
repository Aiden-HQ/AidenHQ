import { DeclResult, HostFns, opParts } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { openAskThread } from "../policy/index.ts";
import { HostRefused, type LiveCall, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { applySchema, recordConnection, connectAccount, owe, push, sourceReader, type LoadedSource, type PushDeps, type SchemaDeps, type SourceCalls, type SourceCoverage, type SourcesDeps, type SourceWebhook, type Summon } from "../sources/index.ts";
import { errText, log } from "../kinds/index.ts";

// The source runner's binding to module workers: the `source` and `subscriber` op namespaces, `SourceCalls` on
// `Workers.invoke`, each module's declarations read through its `decl` op, and the `sources.*` host functions.

const SOURCE_OPS = ["decl", "scopes", "start", "fetch", "webhook", "listen", "summon_check"] as const;
const DECL_MS = 60_000;
const LEASE_MS = 60_000;
const RENEW_MS = 20_000;

// The one place a `LoadedSource` is built: the module, its manifest entry and the declaration the kernel applied.
export function loadedSource(
  module: string,
  entry: { connection: string; webhook?: SourceWebhook | undefined; reads?: string[] | undefined; summon?: Summon | undefined; chats?: boolean | undefined; coverage?: SourceCoverage | undefined },
  decl: LoadedSource["decl"],
  listen: boolean,
): LoadedSource {
  return { module, connection: entry.connection, decl, listen, reads: entry.reads ?? [], ...(entry.webhook ? { webhook: entry.webhook } : {}), ...(entry.summon ? { summon: entry.summon } : {}), ...(entry.chats ? { chats: true } : {}), ...(entry.coverage ? { coverage: entry.coverage } : {}) };
}

export function registerSourceOps(host: ModuleHost): void {
  host.registerOpNamespace("source", z.string().regex(new RegExp(`^[a-z][a-z0-9_]{0,39}\\.(${SOURCE_OPS.join("|")})$`)));
  host.registerOpNamespace("subscriber", z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*$/));
}

const ok = (source: string, op: string, r: Awaited<ReturnType<ModuleHost["workers"]["invoke"]>>): unknown => {
  if ("ok" in r) return r.value;
  // `invoke`: how the call ended, typed (a lost listener is counted by it: sources/push.ts). `source`: whose call it was (product telemetry).
  throw Object.assign(new Error(`source ${source}.${op}: ${r.error}: ${r.why}`), { invoke: r.error, source });
};

// The kernel's `now` goes with every `start` and `fetch`: a module times "now" by it, never by its own clock, so a replay at another
// time sends the requests its tape holds.
export function workerSourceCalls(host: ModuleHost): SourceCalls {
  const call = async (src: LoadedSource, op: (typeof SOURCE_OPS)[number], input: unknown, deadlineMs: number, account?: string) =>
    ok(src.decl.name, op, await host.workers.invoke(src.module, `source:${src.decl.name}.${op}`, input, deadlineMs, account === undefined ? {} : { bound: { connection: src.connection, account } }));
  return {
    scopes: (src, account, ms) => call(src, "scopes", { account }, ms, account),
    start: (src, account, scope, since, ms, now) => call(src, "start", { account, scope, since: since === "now" ? "now" : since.toISOString(), now: now.toISOString() }, ms, account),
    fetch: (src, account, scope, from, mode, state, ms, now) => call(src, "fetch", { account, scope, from, mode, state, now: now.toISOString() }, ms, account),
    // A webhook names its account in its answer, so the call is bound to none.
    webhook: (src, envelope, ms) => call(src, "webhook", { envelope }, ms),
    summonCheck: (src, account, input, ms) => call(src, "summon_check", { account, ...input }, ms, account),
    listen: async (src, account, o) =>
      ok(
        src.decl.name,
        "listen",
        await host.workers.invoke(src.module, `source:${src.decl.name}.listen`, { account, position: o.position }, LEASE_MS, {
          bound: { connection: src.connection, account },
          renew: { everyMs: RENEW_MS, extendMs: LEASE_MS, holds: o.holds },
          signal: o.signal,
        }),
      ),
  };
}

// Every source a loaded module declares, read through its `decl` op (untrusted: `applySchema` validates it) and applied.
type SourceEntry = { connection: string; webhook?: SourceWebhook | undefined; reads?: string[] | undefined; summon?: Summon | undefined; chats?: boolean | undefined; coverage?: { settings: string[] } | undefined };
/** What reading declarations needs of the module host. */
type DeclHost = {
  registry: { modules: ReadonlyMap<string, { name: string; manifest: { sources?: Record<string, SourceEntry> | undefined; settings?: Record<string, { title?: string } | undefined> | undefined } }> };
  workers: { invoke: ModuleHost["workers"]["invoke"] };
};

// A source whose declaration fails is logged and left out; the rest load. `failed` collects `<module>/<source>` of each, so the
// caller can read just those again (a worker's slow first start must not leave a source unloaded until the next restart);
// `only` names the sources to read, of the modules in `modules`.
export async function hostSources(host: DeclHost, schema: SchemaDeps, ws: WorkspaceId, modules?: string[], failed?: Set<string>, only?: ReadonlySet<string>): Promise<LoadedSource[]> {
  const out: LoadedSource[] = [];
  for (const m of host.registry.modules.values()) {
    if (modules && !modules.includes(m.name)) continue;
    for (const [name, entry] of Object.entries(m.manifest.sources ?? {})) {
      if (only && !only.has(`${m.name}/${name}`)) continue;
      try {
        const r = DeclResult.parse(ok(name, "decl", await host.workers.invoke(m.name, `source:${name}.decl`, {}, DECL_MS)));
        // Checked before any schema exists, so a module gets one only for a source its manifest declares.
        if (!z.object({ name: z.literal(name) }).safeParse(r.decl).success) throw new Error(`the declaration does not name source ${name}`);
        const decl = await applySchema(schema, ws, m.name, r.decl);
        // The module owns the setting keys; its settings page owns their labels.
        const { coverage, ...rest } = entry;
        const loaded = loadedSource(m.name, { ...rest, ...(coverage ? { coverage: { settings: coverage.settings.map((key) => ({ key, title: m.manifest.settings?.[key]?.title ?? key })) } } : {}) }, decl, r.listen);
        await recordConnection(schema.store, ws, decl.name, loaded.connection);
        out.push(loaded);
      } catch (err) {
        log("error", "sources", `module ${m.name} source ${name} not loaded`, err);
        failed?.add(`${m.name}/${name}`);
      }
    }
  }
  return out;
}

// The one account of a source the module serves from its own worker connection (its product state, no vendor sign-in).
const BUILTIN_ACCOUNT = "local";

// A source whose connection is the module's own worker connection has nothing to sign in to: it is connected under
// `local` when its module loads, once. A row already there (connected, or disconnected by the owner) is left as it is.
export async function connectBuiltinSources(host: ModuleHost, d: SourcesDeps, ws: WorkspaceId, only: LoadedSource[] = d.loaded()): Promise<void> {
  for (const src of only) {
    const kind = host.registry.modules.get(src.module)?.manifest.connections?.[src.connection]?.transport.kind;
    if (kind !== "worker") continue;
    const held = await d.store.pool.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3", [ws, src.decl.name, BUILTIN_ACCOUNT]);
    if (held.rowCount) continue;
    // One source failing (a worker that times out listing its scopes) never stops the kernel starting; the periodic scope reconcile retries it.
    const r = await connectAccount(d, ws, src.decl.name, BUILTIN_ACCOUNT).catch((err: unknown) => ({ why: errText(err) }));
    if (r) log("error", "sources", `built-in source ${src.decl.name} not connected`, r.why);
  }
}

const Read = HostFns["sources.read"].args;
const Approve = z.strictObject({ account: z.string().min(1), resources: z.array(z.string().min(1)) });

// The source a live call runs for: its op is `source:<name>.<op>` and the source is its own module's.
function callerSource(call: LiveCall, source: (name: string) => LoadedSource | undefined): { src: LoadedSource; op: string } {
  const p = opParts(call.op);
  const dot = p?.ns === "source" ? p.rest.lastIndexOf(".") : -1;
  const src = p && dot > 0 ? source(p.rest.slice(0, dot)) : undefined;
  if (!p || !src || src.module !== call.module.name) throw new HostRefused("only a source's own invocation may call sources.*");
  return { src, op: p.rest.slice(dot + 1) };
}

// `sources.push` (the ack: it answers only after the commit), `sources.read` and `sources.approve`. The source and
// account come from the kernel's record of the call, never from the worker's arguments.
const Gap = HostFns["sources.gap"].args;

export function bindSourceHostFns(host: ModuleHost, d: PushDeps & { ws: WorkspaceId; holder: string; reader: ReturnType<typeof sourceReader>; wake(source: string, account: string): Promise<boolean> }): void {
  const declared = (m: LoadedModule) => Object.keys(m.manifest.sources ?? {}).length > 0;
  host.registerHostFn(
    "sources.push",
    HostFns["sources.push"].args,
    async (call, envelope) => {
      const { src, op } = callerSource(call, d.source);
      if (op !== "listen" || !call.bound) throw new HostRefused("sources.push runs only inside a source's listen");
      return push(d, d.ws, { source: src.decl.name, account: call.bound.account }, envelope, { via: "listen", holder: d.holder, alive: () => !call.ended });
    },
    declared,
  );
  host.registerHostFn(
    "sources.read",
    Read,
    async (call, args) => {
      const { src } = callerSource(call, d.source);
      const a = Read.parse(args);
      const r = await d.reader.read(d.ws, { module: call.module.name }, src.decl, a.name, a.params, Math.max(1, call.deadline - Date.now()));
      if ("refused" in r) throw new HostRefused(r.refused);
      return r;
    },
    declared,
  );
  // Whether a thread of the calling source's own connection holds an open ask (`openAskThread`).
  host.registerHostFn(
    "sources.open_ask_thread",
    HostFns["sources.open_ask_thread"].args,
    async (call, args) => {
      const { src } = callerSource(call, d.source);
      return { open: await openAskThread(d.store.pool, d.ws, { connection: src.connection, ...HostFns["sources.open_ask_thread"].args.parse(args) }) };
    },
    declared,
  );
  // The accounts of the calling module's own sources that are connected (not disconnected by the owner): a module that keeps its own
  // record of the accounts it has seen (Slack's team of each) reads which are still in use.
  host.registerHostFn(
    "sources.accounts",
    HostFns["sources.accounts"].args,
    async (call) => {
      const names = Object.keys(call.module.manifest.sources ?? {});
      const { rows } = await d.store.pool.query("select account from core.source_accounts where workspace_id = $1 and source = any($2) and disconnected_at is null", [d.ws, names]);
      return { accounts: rows.map((r) => String(r.account)) };
    },
    declared,
  );
  // A connector's gap signal (C1): what its own feed could not prove (a reconnected socket, a failover, a relist that came up
  // short) is owed from the scope's coverage, or from `from` when that is earlier, and read back by the recovery walk. Bound to
  // the call's own account; a scope not declared yet is skipped. Idempotent: a repeat owes the same range again at most.
  host.registerHostFn(
    "sources.gap",
    Gap,
    async (call, args) => {
      const { src } = callerSource(call, d.source);
      const a = Gap.parse(args);
      const account = call.bound?.account;
      if (!account) throw new HostRefused("sources.gap owes only for the account its call is bound to");
      const r = await owe(d, d.ws, src.decl.name, account, a.scopes, a.from ? { from: new Date(a.from) } : {});
      if (r) throw new HostRefused(r.why);
      return { owed: true };
    },
    declared,
  );
  // A pulled source's doorbell (`feedDoorbell`): its listen saw the feed take an update, so the account's scopes read live now.
  // Only from the listen holding the account's lease, for the account its call is bound to.
  host.registerHostFn(
    "sources.wake",
    HostFns["sources.wake"].args,
    async (call) => {
      const { src, op } = callerSource(call, d.source);
      if (op !== "listen" || !call.bound || call.ended) throw new HostRefused("sources.wake runs only inside a source's listen");
      if (!(await d.wake(src.decl.name, call.bound.account))) throw new HostRefused("this listen no longer holds the account");
      return { woken: true };
    },
    declared,
  );
  host.registerHostFn(
    "sources.approve",
    Approve,
    async (call, args) => {
      const { src } = callerSource(call, d.source);
      const a = Approve.parse(args);
      // Only the account the invocation is bound to, never one the worker names.
      const bound = call.bound?.account;
      if (!bound || bound !== a.account) throw new HostRefused("sources.approve sets only the account this call is bound to");
      const r = await d.store.pool.query("update core.source_accounts set approved = $4 where workspace_id = $1 and source = $2 and account = $3", [d.ws, src.decl.name, bound, a.resources]);
      if (r.rowCount !== 1) throw new HostRefused(`source ${src.decl.name} has no account ${a.account}`);
      return { approved: a.resources.length };
    },
    declared,
  );
}
