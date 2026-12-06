import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import type { Limits } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Catalog, ModuleFacts } from "./catalog.ts";
import { AUTONOMY, type Autonomy } from "./decide.ts";

/**
 * Every workspace's setting values, held in memory for kernel readers that may lag a moment (the signature template,
 * the board, prompt context): reloaded on `core_settings`, rescanned when the listener reconnects, and every 30 s.
 * Reads that gate money or authority never use it; they read the row in their own transaction.
 */
export type SettingsView = {
  get(ws: WorkspaceId, key: string): unknown;
  onChange(fn: (ws: WorkspaceId, keys: string[]) => void): () => void;
  close(): Promise<void>;
};

const Row = z.object({ workspace_id: WorkspaceId, key: z.string(), value: z.unknown() });

export async function startSettingsView(store: Store, catalogOf: (ws: WorkspaceId) => Catalog, o: { backstopMs?: number } = {}): Promise<SettingsView> {
  let snap = new Map<WorkspaceId, Map<string, unknown>>();
  const listeners = new Set<(ws: WorkspaceId, keys: string[]) => void>();
  const load = async (only?: WorkspaceId) => {
    const { rows } = await store.pool.query("select workspace_id, key, value from core.settings where ($1::uuid is null or workspace_id = $1)", [only ?? null]);
    const next = new Map(only ? [...snap].filter(([w]) => w !== only) : []);
    if (only) next.set(only, new Map());
    for (const r of rows.map((x) => Row.parse(x))) (next.get(r.workspace_id) ?? next.set(r.workspace_id, new Map()).get(r.workspace_id))?.set(r.key, r.value);
    const changed: [WorkspaceId, string[]][] = [];
    for (const ws of new Set([...snap.keys(), ...next.keys()])) {
      if (only && ws !== only) continue;
      const a = snap.get(ws) ?? new Map();
      const b = next.get(ws) ?? new Map();
      const keys = [...new Set([...a.keys(), ...b.keys()])].filter((k) => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k)));
      if (keys.length) changed.push([ws, keys]);
    }
    snap = next;
    for (const [ws, keys] of changed) for (const fn of listeners) fn(ws, keys);
  };
  const reload = (only?: WorkspaceId) => void load(only).catch((err: unknown) => console.error("settings: reload failed", err));
  await load();
  const sub = await store.listen("core_settings", {
    notify: (p) => reload(WorkspaceId.safeParse(p).data),
    reconnected: () => reload(),
  });
  const timer = setInterval(() => reload(), o.backstopMs ?? 30_000);
  return {
    get: (ws, key) => (snap.get(ws)?.has(key) ? snap.get(ws)?.get(key) : catalogOf(ws).decl(key)?.decl.default),
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async close() {
      clearInterval(timer);
      await sub.close();
    },
  };
}

/** One setting read in the caller's transaction: the row, else the declaration's default. */
async function valueIn(tx: Tx, ws: WorkspaceId, key: string, catalog: Catalog): Promise<unknown> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, key]);
  return rows[0] ? rows[0].value : catalog.decl(key)?.decl.default;
}

const Usd = z.coerce.number().positive();
/**
 * The spend limits from their rows, read in the reservation's own transaction, so a committed save binds the next one.
 * The day and month limits are install-wide like the spend they cap: the lowest any workspace sets (a workspace with no
 * row has the default). The task cap is the task's own workspace's.
 */
export async function limitsIn(tx: Tx, ws: WorkspaceId, catalog: Catalog): Promise<Limits> {
  const install = async (key: string) => {
    const dflt = Usd.parse(catalog.decl(key)?.decl.default);
    const { rows } = await tx.query(
      `select min((s.value #>> '{}')::numeric)::float8 as lowest, count(s.key)::int < count(*)::int as unset from core.workspaces w
       left join core.settings s on s.workspace_id = w.id and s.key = $1`,
      [key],
    );
    const r = rows[0];
    const lowest = r?.lowest === null || r?.lowest === undefined ? dflt : Usd.parse(r.lowest);
    return r?.unset ? Math.min(lowest, dflt) : lowest;
  };
  return { dayUsd: await install("spend_day_usd"), monthUsd: await install("spend_month_usd"), taskUsd: Usd.parse(await valueIn(tx, ws, "task_usd", catalog)) };
}

/** The install's autonomy, read in the caller's transaction (write intent and the claim). */
export async function autonomyIn(tx: Tx, ws: WorkspaceId, catalog: Catalog): Promise<Autonomy> {
  return z.enum(AUTONOMY).catch("off").parse(await valueIn(tx, ws, "autonomy", catalog));
}

/**
 * What a module's worker may see of settings (`settings.get` and the `settings.changed` push): its own keys and those
 * of the modules it requires.
 */
export function moduleScope(module: string, modules: ModuleFacts[], catalog: Catalog): (key: string) => boolean {
  const own = new Set([module, ...(modules.find((m) => m.name === module)?.requires ?? [])]);
  return (key) => {
    const d = catalog.decl(key);
    return d !== undefined && own.has(d.module);
  };
}

/** The agent signature template, live. */
export const signatureOf = (view: SettingsView, ws: WorkspaceId, fallback: string): string =>
  z.string().refine((t) => t.trim().length > 0).catch(fallback).parse(view.get(ws, "agent_signature"));
