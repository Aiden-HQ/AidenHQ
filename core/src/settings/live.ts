import { z } from "zod";
import { WorkspaceId, log } from "../kinds/index.ts";
import { validZone } from "../schedule/index.ts";
import type { Limits } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Catalog, ModuleFacts } from "./catalog.ts";
import { AUTONOMY, whenActive, type Autonomy } from "./decide.ts";
import { CORE_CONNECTION } from "./executor.ts";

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
    // A setting whose condition names a changed key may read differently now: it is reported too.
    for (const entry of changed) {
      const [ws, keys] = entry;
      const all = new Set(keys);
      for (let grew = true; grew; ) {
        grew = false;
        for (const [k, d] of catalogOf(ws).all()) if (!all.has(k) && Object.keys(d.decl.when ?? {}).some((c) => all.has(c))) (all.add(k), (grew = true));
      }
      entry[1] = [...all];
    }
    for (const [ws, keys] of changed) for (const fn of listeners) fn(ws, keys);
  };
  // Reloads run one at a time, and notifications that arrive while one runs coalesce into one follow-up: two overlapping
  // loads may finish out of order and let the older snapshot win, and the coalesced follow-up reads every change it covers.
  let queued: { full: boolean; workspaces: Set<WorkspaceId> } | undefined;
  let running: Promise<void> | undefined;
  const drain = async () => {
    for (;;) {
      const next = queued;
      if (!next) {
        running = undefined;
        return;
      }
      queued = undefined;
      const only = next.full || next.workspaces.size > 1 ? undefined : [...next.workspaces][0];
      await load(only).catch((err: unknown) => log("error", "settings", "reload failed", err));
    }
  };
  const reload = (only?: WorkspaceId) => {
    const next = (queued ??= { full: false, workspaces: new Set() });
    if (only === undefined) next.full = true;
    else next.workspaces.add(only);
    if (!running) running = drain();
  };
  await load();
  // A setting whose `when` is unmet reads as its default; its saved value is kept for when the condition holds again.
  // A cycle of conditions reads as unmet.
  const get = (ws: WorkspaceId, key: string, seen: ReadonlySet<string> = new Set()): unknown => {
    const d = catalogOf(ws).decl(key)?.decl;
    if (d?.when) {
      const path = new Set([...seen, key]);
      if (!whenActive(d, (k) => (path.has(k) ? Symbol("cycle") : get(ws, k, path)))) return d.default;
    }
    return snap.get(ws)?.has(key) ? snap.get(ws)?.get(key) : d?.default;
  };
  const sub = await store.listen("core_settings", {
    notify: (p) => reload(WorkspaceId.safeParse(p).data),
    reconnected: () => reload(),
  });
  const timer = setInterval(() => reload(), o.backstopMs ?? 30_000);
  return {
    get,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async close() {
      clearInterval(timer);
      await sub.close();
      await running;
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
  const dflt = (key: string) => Usd.parse(catalog.decl(key)?.decl.default);
  // One statement, so the three caps come from one snapshot.
  const { rows } = await tx.query(
    `select (select min(coalesce((s.value #>> '{}')::numeric, $2)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_day_usd')::float8 as day,
            (select min(coalesce((s.value #>> '{}')::numeric, $3)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_month_usd')::float8 as month,
            coalesce((select (value #>> '{}')::numeric from core.settings where workspace_id = $1 and key = 'task_usd'), $4)::float8 as task,
            -- The owner's day: midnight in the install's timezone (its first workspace's, as the caps are install-wide) starts the next day's spend, whichever workspace is reserving.
            (select s.value from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'timezone' order by w.created_at, w.id limit 1) as timezone`,
    [ws, dflt("spend_day_usd"), dflt("spend_month_usd"), dflt("task_usd")],
  );
  const r = z.object({ day: Usd, month: Usd, task: Usd }).parse(rows[0]);
  const tz = z.string().refine(validZone).optional().catch(undefined).parse(rows[0]?.timezone ?? undefined);
  return { dayUsd: r.day, monthUsd: r.month, taskUsd: r.task, ...(tz ? { timezone: tz } : {}) };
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

export type LoginPolicy = { oidc: boolean; issuer: string | undefined; clientId: string | undefined; ownerSubject: string | undefined; requireMfa: boolean };
/** The board's sign-in policy from its rows, read in the transaction that issues a session. */
export async function loginIn(tx: Tx, ws: WorkspaceId, catalog: Catalog): Promise<LoginPolicy> {
  // One statement, so the policy comes from one snapshot.
  const { rows } = await tx.query("select key, value from core.settings where workspace_id = $1 and key = any($2)", [ws, ["login", "oidc_issuer", "oidc_client_id", "oidc_owner_subject", "oidc_require_mfa"]]);
  const saved = new Map(rows.map((r) => [z.string().parse(r.key), r.value as unknown]));
  const value = (key: string): unknown => (saved.has(key) ? saved.get(key) : catalog.decl(key)?.decl.default);
  const str = (key: string) => z.string().min(1).optional().catch(undefined).parse(value(key));
  return { oidc: value("login") === "oidc", issuer: str("oidc_issuer"), clientId: str("oidc_client_id"), ownerSubject: str("oidc_owner_subject"), requireMfa: value("oidc_require_mfa") !== false };
}

/** Whether the owner's summons are on (the setting `summon`, default on), as committed: read inside the caller's transaction, so a save is honoured at once. */
export async function summonsOn(tx: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }, ws: WorkspaceId): Promise<boolean> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = 'summon'", [ws]);
  return rows[0]?.value !== "off";
}

/**
 * May a phone's Approve or Reject decide this write (`push_decide`, read from its row in the caller's transaction: it gates
 * authority)? all; standard: everything but a change to settings, modules or agents (the core's own tools, and any tool a
 * setting names as its writer); none, or a value it doesn't know: nothing.
 */
export async function phoneDecides(tx: Tx, ws: WorkspaceId, call: { connection: string; tool: string }, catalog: Catalog): Promise<boolean> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = 'push_decide'", [ws]);
  const v: unknown = rows[0] ? rows[0].value : catalog.decl("push_decide")?.decl.default;
  if (v === "all") return true;
  if (v !== "standard") return false;
  const writes = catalog.all().some(([, d]) => (d.decl.writers ?? []).includes(`${call.connection}.${call.tool}`));
  return call.connection !== CORE_CONNECTION && !writes;
}

/** The agent signature template, live. */
export const signatureOf = (view: SettingsView, ws: WorkspaceId, fallback: string): string =>
  z.string().refine((t) => t.trim().length > 0).catch(fallback).parse(view.get(ws, "agent_signature"));
