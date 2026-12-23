import type { WorkspaceId } from "../kinds/index.ts";
import { TIER, type ModuleHost } from "../modhost/index.ts";
import { reactions, reactTarget } from "../conversation/index.ts";
import type { LoadedSource } from "../sources/index.ts";
import type { Store } from "../store/index.ts";
import { dropParked, HandlerBreach, HandlerRetry, Selector, syncModuleSubscriptions, WorkerRestarted, type ConsumerPorts, type ModuleGate, type WorklistPorts } from "../work/index.ts";
import { answerQuestion, tapFromChannel, type TapDeps } from "../notify/index.ts";
import type { Writes } from "../writes/index.ts";

// Routing and subscriber wiring: the consumer's ports bound to the module host and the write path, and each loaded
// module's `subscribes:` block turned into its subscription rows.

// A module's own kill switch: its key and declared default (a fresh install has no saved value).
export const pausedByOf = (host: Pick<ModuleHost, "registry"> | undefined, module: string): { key: string; default: boolean } | undefined => {
  const m = host?.registry.modules.get(module)?.manifest;
  const key = m?.calls?.paused_by;
  return key !== undefined ? { key, default: m?.settings?.[key]?.default === true } : undefined;
};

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
    return w.moduleWrite(ws, { connection: c.connection, tool: c.tool, args: c.args, module: c.module, agent: c.agent, authority: c.authority, key: c.key, ...(c.of ? { of: c.of } : {}), gated: gated(c.module, c.connection, c.tool), pausedBy: pausedByOf(host, c.module) });
  };
  // A destructive tool its owner declares gated by its own check (`tools.gated`), which the calling module lists under its
  // own `calls.tools`: the one kind of destructive write module code makes with no agent and no review.
  // Open to every tier: the owner's install consent covers what the caller hands the tool's check.
  const gated = (module: string, connection: string, tool: string): boolean => {
    if (!host) return false;
    const owner = [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection]);
    const caller = host.registry.modules.get(module);
    if (!caller) return false;
    const tools = caller.manifest.calls?.tools ?? {};
    return (owner?.manifest.connections?.[connection]?.tools.gated ?? []).includes(tool) && Object.hasOwn(tools, connection) && tools[connection]?.includes(tool) === true;
  };
  const ownerOf = (connection: string) => (host ? [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection])?.name : o.sources().find((x) => x.connection === connection)?.module);
  const tap: ConsumerPorts["tap"] = async (tx, ws, connection, t) => {
    const d = o.tapDeps?.(ws);
    return d ? tapFromChannel(tx, ws, d, connection, t) : "Decisions can't be made from here yet: open it on the Board.";
  };
  const answer: ConsumerPorts["answer"] = async (tx, ws, connection, a) => {
    const d = o.tapDeps?.(ws);
    if (!d || !(await d.covers(tx, { connection: "questions", tool: "question" }))) return "Your Phone approvals setting keeps answers on the Board: answer it there.";
    const r = await answerQuestion(tx, ws, { id: a.question, option: a.option, by: { channel: connection }, shown: { text: a.shown, label: a.label } });
    return "answer" in r ? undefined : `Not counted. ${r.why}.`;
  };
  if (!host) return { readsOf, moduleCall, ownerOf, tap, answer };
  return {
    readsOf,
    moduleCall,
    ownerOf,
    tap,
    answer,
    workspace: host.registry.ws,
    subscribers: {
      async handle(module, handler, events, o) {
        const r = await host.workers.invoke(module, `subscriber:${module}.${handler}`, { events }, o.deadlineMs, { deferDeadline: true, ...(o.dbOnly ? { dbOnly: true } : {}) });
        if ("ok" in r) return r.value;
        if (r.error === "worker_restarted") throw new WorkerRestarted(`${r.error}: ${r.why}`);
        if (r.error === "timeout" || r.error === "db_only") throw new HandlerBreach(`${r.error}: ${r.why}`, r.error);
        if (r.retryAt !== undefined) throw new HandlerRetry(`${r.error}: ${r.why}`, r.retryAt);
        throw new Error(`${r.error}: ${r.why}`);
      },
    },
    ownerVoice: (module) => {
      const m = host.registry.modules.get(module);
      return m !== undefined && TIER[m.tier].ownerNotices;
    },
    closesLabelled: (module) => host.registry.modules.get(module)?.manifest.closes_labelled ?? [],
    callsOf(module) {
      const calls = host.registry.modules.get(module)?.manifest.calls;
      if (!calls) return undefined;
      return { ...(calls.as !== undefined ? { as: calls.as } : {}), tools: calls.tools ?? {} };
    },
  };
}

/** The read gate delivery applies, without the consumer: module reads the detector must judge as delivery would. */
export function consumerGate(host: ModuleHost | undefined): ModuleGate & WorklistPorts {
  const ports = consumerPorts({ ...(host ? { host } : {}), writes: () => undefined, sources: () => [] });
  return {
    ...(ports.readsOf ? { readsOf: ports.readsOf } : {}),
    ...(ports.ownerOf ? { ownerOf: ports.ownerOf } : {}),
    ...(ports.callsOf ? { callsOf: ports.callsOf } : {}),
    ...(host
      ? {
          worklists: () => [...host.registry.modules.values()].flatMap((m) => (m.manifest.worklist ?? []).map((w) => ({ module: m.name, ...w }))),
          readOwn: (module, sql, params) => host.ownRows(module, sql, params),
        }
      : {}),
  };
}

// Each loaded module's subscribers (`subscribes:`, checked with its manifest), synced at start.
export async function syncSubscribers(store: Store, ws: WorkspaceId, host: ModuleHost): Promise<void> {
  const names = [...host.registry.modules.keys()];
  // A module no longer loaded keeps no subscriber.
  await store.pool.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and not (module = any($2))", [ws, names]);
  for (const m of host.registry.modules.values()) {
    const subs = Object.entries(m.manifest.subscribes ?? {}).map(([conn, s]) => ({ handler: s.handler, filter: Selector.parse({ ...s.filter, connection: conn.replace(/\?$/, "") }), history: s.history === true, ...(s.on_behind ? { onBehind: s.on_behind } : {}) }));
    await store.tx(async (tx) => {
      await syncModuleSubscriptions(tx, ws, m.name, subs);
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
