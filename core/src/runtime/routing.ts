import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { LoadedSource } from "../sources/index.ts";
import type { Store } from "../store/index.ts";
import { Selector, syncModuleSubscriptions, type ConsumerPorts } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

// Routing and subscriber wiring: the consumer's ports bound to the module host and the write path, and each loaded
// module's `subscribes:` block turned into its subscription rows.

const HandlerName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
// `subscribes: { <connection>: { handler, filter } }` as the port writes it; a connection ending `?` is optional.
const Subscribes = z.record(z.string().min(1), z.strictObject({ handler: HandlerName, filter: z.record(z.string(), z.unknown()) }));

export function consumerPorts(o: { host?: ModuleHost; writes: () => Writes | undefined; sources: () => LoadedSource[] }): ConsumerPorts {
  const readsOf = (connection: string) => {
    const s = o.sources().filter((x) => x.connection === connection);
    return s.length ? s.flatMap((x) => x.reads) : undefined;
  };
  const moduleCall: ConsumerPorts["moduleCall"] = async (ws, c) => {
    const w = o.writes();
    if (!w) return { kind: "refused", code: "not_wired", why: "the write path is not started" };
    return w.moduleWrite(ws, { connection: c.connection, tool: c.tool, args: c.args, module: c.module, agent: c.agent, authority: c.authority, key: c.key });
  };
  const host = o.host;
  if (!host) return { readsOf, moduleCall };
  return {
    readsOf,
    moduleCall,
    subscribers: {
      async handle(module, handler, events, deadlineMs) {
        const r = await host.workers.invoke(module, `subscriber:${module}.${handler}`, { events }, deadlineMs);
        if ("ok" in r) return r.value;
        throw new Error(`${r.error}: ${r.why}`);
      },
    },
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
// refuses that module's subscriptions loudly and leaves the rest.
export async function syncSubscribers(store: Store, ws: WorkspaceId, host: ModuleHost): Promise<void> {
  for (const m of host.registry.modules.values()) {
    const raw = m.later.subscribes;
    const parsed = Subscribes.safeParse(raw ?? {});
    const entries = parsed.success
      ? Object.entries(parsed.data).map(([conn, s]) => ({ handler: s.handler, filter: Selector.safeParse({ ...s.filter, connection: conn.replace(/\?$/, "") }) }))
      : undefined;
    const bad = !entries || entries.some((e) => !e.filter.success);
    if (bad) {
      console.error(`runtime: module ${m.name}'s subscribes block does not parse; its subscribers are not started`);
      continue;
    }
    await store.tx((tx) => syncModuleSubscriptions(tx, ws, m.name, entries.flatMap((e) => (e.filter.success ? [{ handler: e.handler, filter: e.filter.data }] : []))));
  }
}
