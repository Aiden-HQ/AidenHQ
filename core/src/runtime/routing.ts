import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import { reactions, reactTarget, type LoadedSource } from "../sources/index.ts";
import type { Store } from "../store/index.ts";
import { dropParked, HandlerRetry, Selector, syncModuleSubscriptions, type ConsumerPorts } from "../work/index.ts";
import { tapFromChannel, type TapDeps } from "../notify/index.ts";
import type { Writes } from "../writes/index.ts";

// Routing and subscriber wiring: the consumer's ports bound to the module host and the write path, and each loaded
// module's `subscribes:` block turned into its subscription rows.

const HandlerName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
// `subscribes: { <connection>: { handler, filter } }` as the port writes it; a connection ending `?` is optional.
const Subscribes = z.record(z.string().min(1), z.strictObject({ handler: HandlerName, filter: z.record(z.string(), z.unknown()), history: z.boolean().optional() }));

export function consumerPorts(o: { host?: ModuleHost; writes: () => Writes | undefined; sources: () => LoadedSource[]; tapDeps?: (ws: WorkspaceId) => TapDeps | undefined }): ConsumerPorts {
  const host = o.host;
  // A connection a module declares a source on is read only through that source's designated read tools, from the
  // manifest, so a source whose declaration failed to load still exposes nothing. With a module host, a connection no
  // loaded module declares (a removed module's backlog) exposes nothing either.
  const readsOf = (connection: string): readonly string[] | undefined => {
    if (!host) {
      const s = o.sources().filter((x) => x.connection === connection);
      return s.length ? s.flatMap((x) => x.reads) : undefined;
    }
    const owner = [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection]);
    if (!owner) return [];
    const entries = Object.values(owner.manifest.sources ?? {}).filter((e) => e.connection === connection);
    return entries.length ? entries.flatMap((e) => e.reads) : undefined;
  };
  const moduleCall: ConsumerPorts["moduleCall"] = async (ws, c) => {
    const w = o.writes();
    if (!w) return { kind: "refused", code: "not_wired", why: "the write path is not started" };
    return w.moduleWrite(ws, { connection: c.connection, tool: c.tool, args: c.args, module: c.module, agent: c.agent, authority: c.authority, key: c.key, gated: gated(c.module, c.connection, c.tool), pausedBy: pausedBy(c.module) });
  };
  // A destructive tool its owner declares gated by its own check (`tools.gated`), which the calling module lists under its
  // own `calls`: the one kind of destructive write module code makes with no agent and no review.
  // The module's own kill switch: its key and declared default (a fresh install has no saved value).
  const pausedBy = (module: string): { key: string; default: boolean } | undefined => {
    const m = host?.registry.modules.get(module)?.manifest;
    const key = m?.calls?.paused_by;
    return typeof key === "string" ? { key, default: m?.settings?.[key]?.default === true } : undefined;
  };
  // Only an official module's: a gated tool's own check may rest on what its caller hands it (Ship's repair plan, as legacy
  // trusted Ship's), so a module from elsewhere makes it through an agent's reviewed attempt.
  const gated = (module: string, connection: string, tool: string): boolean => {
    if (!host) return false;
    const owner = [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection]);
    const caller = host.registry.modules.get(module);
    if (caller?.tier !== "official") return false;
    const listed = caller.manifest.calls?.[connection];
    return (owner?.manifest.connections?.[connection]?.tools.gated ?? []).includes(tool) && Array.isArray(listed) && listed.includes(tool);
  };
  const ownerOf = (connection: string) => (host ? [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection])?.name : o.sources().find((x) => x.connection === connection)?.module);
  const tap: ConsumerPorts["tap"] = async (tx, ws, connection, t) => {
    const d = o.tapDeps?.(ws);
    return d ? tapFromChannel(tx, ws, d, connection, t) : "Decisions can't be made from here yet: open it on the Board.";
  };
  if (!host) return { readsOf, moduleCall, ownerOf, tap };
  return {
    readsOf,
    moduleCall,
    ownerOf,
    tap,
    workspace: host.registry.ws,
    subscribers: {
      async handle(module, handler, events, deadlineMs) {
        const r = await host.workers.invoke(module, `subscriber:${module}.${handler}`, { events }, deadlineMs);
        if ("ok" in r) return r.value;
        if (r.retryAt !== undefined) throw new HandlerRetry(`${r.error}: ${r.why}`, r.retryAt);
        throw new Error(`${r.error}: ${r.why}`);
      },
    },
    trusted: (module) => (host.registry.modules.get(module)?.tier ?? "third-party") !== "third-party",
    callsOf(module) {
      const calls = host.registry.modules.get(module)?.manifest.calls;
      if (!calls) return undefined;
      const tools: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(calls)) if (k !== "as" && Array.isArray(v)) tools[k] = v;
      return { ...(typeof calls.as === "string" ? { as: calls.as } : {}), tools };
    },
  };
}

// Each loaded module's subscribers, synced at start: a filter that does not parse (a setting reference not yet bound)
// leaves that module's subscriptions as they were, loudly, and syncs the rest.
export async function syncSubscribers(store: Store, ws: WorkspaceId, host: ModuleHost): Promise<void> {
  const names = [...host.registry.modules.keys()];
  // A module no longer loaded keeps no subscriber.
  await store.pool.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and not (module = any($2))", [ws, names]);
  for (const m of host.registry.modules.values()) {
    const parsed = Subscribes.safeParse(m.later.subscribes ?? {});
    const entries = parsed.success
      ? Object.entries(parsed.data).map(([conn, s]) => ({ handler: s.handler, filter: Selector.safeParse({ ...s.filter, connection: conn.replace(/\?$/, "") }), history: s.history === true }))
      : undefined;
    // One subscription per handler: two connections naming one handler would overwrite each other's selector.
    const unique = entries !== undefined && new Set(entries.map((e) => e.handler)).size === entries.length;
    const valid = unique ? entries?.flatMap((e) => (e.filter.success ? [{ handler: e.handler, filter: e.filter.data, history: e.history }] : [])) : undefined;
    // A block that does not parse (a setting not bound yet) changes nothing: its existing rows keep their checkpoints, so
    // no event is skipped while it is fixed.
    if (!entries || !valid || valid.length !== entries.length) {
      console.error(`runtime: module ${m.name}'s subscribes block does not parse (or names one handler twice); its subscriptions are left as they were`);
      continue;
    }
    await store.tx(async (tx) => {
      await syncModuleSubscriptions(tx, ws, m.name, valid);
      // Loaded, its routines and handlers made again from where they stood: nothing parked is owed any more.
      await dropParked(tx, ws, m.name);
    });
  }
}

// A summon reaction is a kernel receipt only when the module declares it a reversible write on the source's connection.
export function reactionAllowed(host: ModuleHost | undefined, src: LoadedSource): boolean {
  if (!src.summon) return false;
  if (!host) return true;
  // A tool of the source's own connection, or `<connection>.<tool>` of another connection of the same module.
  return reactions(src.summon).every((react) => {
    const target = reactTarget(src.connection, react);
    return host.registry.modules.get(src.module)?.manifest.connections?.[target.connection]?.tools.write.includes(target.tool) === true;
  });
}
