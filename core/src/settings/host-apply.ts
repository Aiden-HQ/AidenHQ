import { z } from "zod";
import { recordNotice } from "../events/index.ts";
import { Actor, Authority, HostConfig, HostResult, WorkspaceId } from "../kinds/index.ts";
import { asEnv, connectedValue, doorService, moduleServices, SERVICE_CORE_SETTINGS, serviceSettings } from "../modhost/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { SettingsPorts } from "./kinds.ts";
import { ctxOf, HOST_KEYS, hostSubjectIn, lockSubjects, save } from "./revisions.ts";
import { Subject } from "./decide.ts";

export { HostConfig, HostResult };
/** Phase 7's updater client: the kernel pushes; the updater never calls the kernel. */
export type UpdaterClient = { config(body: HostConfig): Promise<HostResult>; status(): Promise<{ config?: HostResult }> };

const Pending = z.object({ workspace_id: WorkspaceId, id: z.string(), seq: z.coerce.number(), by: Actor, authority: Authority, via: z.string(), undoes: z.string().nullable() });
// One driver pushes at a time across every kernel process sharing the database.
const HOST_LOCK = 7_204_118_005;
// A name a tunnel can route (the updater's check): lower-case labels of 1 to 63 characters. A shared name that isn't one is never pushed.
const DNS_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const On = z.object({ on: z.boolean() }).catch({ on: false });
const ChangeRow = z.object({ subject_key: z.string(), subject: Subject, after: z.unknown(), rev: z.number() });
type ChangeRow = z.infer<typeof ChangeRow>;
const ModuleRow = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), services: z.unknown() });
type Pending = z.infer<typeof Pending>;
const hasServices = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length > 0;

/**
 * Pushes revisions that touch host settings (or a foreign-runtime module) to the updater, one at a time, oldest first,
 * and settles each: `applied`, `superseded` when newer revisions changed all its host subjects first, or `failed`, whose
 * undo is appended only while the revision is still current. With no updater the revisions stay pending.
 */
export function startHostApply(store: Store, ports: SettingsPorts, updater: UpdaterClient | undefined, o: { pollMs?: number; now?: () => Date; startup?: boolean } = {}) {
  const now = o.now ?? (() => new Date());
  let running: Promise<void> = Promise.resolve();
  let closed = false;
  // The updater has been told the current state once since this kernel started.
  let started = false;
  // What the host state that follows no settings revision (app hostnames, the foreign modules and their derived values) was when the updater last took
  // it (null: not yet since this kernel started, so the startup push carries it).
  let lastSent: string | null = null;
  // A forced full push (a reapply) has not reached the updater yet: it is retried on the next pass rather than lost with its signature.
  let forced = false;
  const signature = (b: HostConfig) => JSON.stringify([b.app_hosts ?? [], b.foreign_enabled, b.foreign_env, b.module_services, b.module_door, b.retain ?? []]);

  const changesOf = async (tx: Tx, ws: WorkspaceId, id: string) => {
    const rows = (await tx.query("select subject_key, subject, after, rev from core.revision_changes where workspace_id = $1 and revision_id = $2", [ws, id])).rows.map((r) => ChangeRow.parse(r));
    const out: ChangeRow[] = [];
    for (const c of rows) if (await hostSubjectIn(tx, c.subject, ws, ports)) out.push(c);
    return out;
  };

  const mark = (tx: Tx, ws: WorkspaceId, id: string, state: "applied" | "superseded" | "failed", detail?: string) =>
    tx.query("update core.revisions set host_state = $3, host_detail = $4 where workspace_id = $1 and id = $2 and host_state = 'pending'", [ws, id, state, detail ?? null]);

  // The body for revision r: every host value as of r (its latest change at or before r), leaving out revisions whose
  // apply failed, so a newer revision is never pushed with an older failed value; nothing changed yet means the default.
  async function body(tx: Tx, r: Pending): Promise<HostConfig> {
    const ws = r.workspace_id;
    const ctx = ctxOf(ws, ports, now());
    // A setting as of r: its latest change at or before r, leaving out failed and superseded ones, else the default.
    const asOf = async (key: string) => {
      const { rows } = await tx.query(
        `select c.after from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
         where c.workspace_id = $1 and c.subject_key = $2 and v.seq <= $3 and coalesce(v.host_state, '') not in ('failed', 'superseded') order by v.seq desc limit 1`,
        [ws, `setting:${key}`, r.seq],
      );
      // A reset journals `after: null`; it shows the manifest's declaration default, as it does on the settings page.
      const seeded = (await tx.query("select seeded from core.subject_revs where workspace_id = $1 and subject_key = $2", [ws, `setting:${key}`])).rows[0]?.seeded;
      if (rows[0] && rows[0].after !== null) return rows[0].after;
      return seeded ?? ctx.catalog.decl(key)?.decl.default ?? null;
    };
    const out: Record<string, unknown> = {};
    for (const key of HOST_KEYS) out[key] = await asOf(key);
    // Every module row, not only the loaded ones. A module enabled in core.modules but not loaded yet (a cutover importing,
    // convergence retrying, a start race) must still count as desired host state: its compose services exist already and must
    // not be pruned by a push that only saw the loaded registry.
    const facts = ports.modules(ws);
    const factByName = new Map(facts.map((m) => [m.name, m]));
    const rows = (await tx.query("select name, tier, enabled, services from core.modules where workspace_id = $1", [ws])).rows.map((r) => ModuleRow.parse(r));
    const rowByName = new Map(rows.map((r) => [r.name, r]));
    const adapters = new Set((await tx.query("select distinct module from core.connections where workspace_id = $1 and transport->>'kind' = 'adapter'", [ws])).rows.map((r) => String(r.module)));
    // Each candidate as of r: its latest change at or before r that did not fail, else what the host ran before the module's first
    // change (never a later revision's `before`, which may be a failed switch), else its row now.
    const foreign: string[] = [];
    const own: string[] = [];
    // An enabled module whose manifest has not loaded, so its environment cannot be resolved: the set is incomplete.
    let partial = false;
    const deferred: string[] = [];
    for (const name of [...new Set([...factByName.keys(), ...rowByName.keys()])].sort()) {
      const fact = factByName.get(name);
      const row = rowByName.get(name);
      const official = (fact?.tier ?? row?.tier) === "official";
      // Loaded facts are the manifest's truth. Without them, the row's persisted service declarations (and an adapter connection) say
      // whether this enabled module owns a compose service; a non-service module is never sent as foreign.
      const capable = fact ? fact.foreign : official ? hasServices(row?.services) || adapters.has(name) : hasServices(row?.services);
      if (!capable) continue;
      const key = `module:${name}`;
      const asOf = await tx.query(
        `select c.after from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
         where c.workspace_id = $1 and c.subject_key = $2 and v.seq <= $3 and coalesce(v.host_state, '') not in ('failed', 'superseded') order by v.seq desc limit 1`,
        [ws, key, r.seq],
      );
      const first = asOf.rows[0] ? undefined : await tx.query(
        `select c.before from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
         where c.workspace_id = $1 and c.subject_key = $2 order by v.seq limit 1`,
        [ws, key],
      );
      // A reset journals `after: null` and restored the manifest's seeded value; `before` is always the effective value.
      const seeded = async () => (await tx.query("select seeded from core.subject_revs where workspace_id = $1 and subject_key = $2", [ws, key])).rows[0]?.seeded;
      const was = asOf.rows[0] ? (asOf.rows[0].after ?? (await seeded())) : first?.rows[0]?.before;
      const on = asOf.rows[0] || first?.rows[0] ? On.parse(was ?? {}).on : row?.enabled === true;
      if (!on) continue;
      // An unloaded adapter's variables are named only by its manifest (`adapter_env`): pushing it with none would restart it without
      // the owner's exclusions. Defer it (the push prunes nothing, so it keeps running); the next sync places it with its settings.
      if (!fact && official && !hasServices(row?.services) && adapters.has(name)) {
        partial = true;
        deferred.push(name);
        continue;
      }
      (official ? foreign : own).push(name);
    }
    foreign.sort();
    // An enabled official adapter's environment: each variable's setting as of r (a list joined by commas, as an adapter reads it).
    const foreignEnv: Record<string, Record<string, string>> = {};
    for (const m of facts.filter((x) => x.tier === "official" && foreign.includes(x.name) && x.adapterEnv)) {
      const env: Record<string, string> = {};
      for (const [name, ref] of Object.entries(m.adapterEnv ?? {})) {
        const v = await asOf(/^\$\{settings\.(.+)\}$/.exec(ref)?.[1] ?? "");
        env[name] = Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
      }
      foreignEnv[m.name] = env;
    }
    // An enabled official module's own services fill `${settings.<key>}` (and test `when`) in the release's entries: the values of the
    // settings their manifest reads, its own and the owner's name and email, by key, in the same channel.
    for (const name of foreign) {
      const m = factByName.get(name);
      if ((m?.tier ?? rowByName.get(name)?.tier) !== "official" || m?.adapterEnv) continue;
      const keys = m?.serviceSettings?.length ? m.serviceSettings : serviceSettings(rowByName.get(name)?.services);
      if (!keys.length) continue;
      const values: Record<string, string> = {};
      for (const k of keys) {
        // A setting of the module's own (or the owner's name and email) first; a service that serves a connection runs only while it is
        // connected (Whisper for the Telegram bot's voice notes).
        if (ctx.catalog.decl(k)?.module === name || SERVICE_CORE_SETTINGS.includes(k)) values[k] = asEnv(await asOf(k));
        else {
          const served = await connectedValue(tx, ws, k);
          if (served !== undefined) values[k] = served;
          // A key from an unloaded module's persisted service declarations is still its own setting, even though the catalog has no manifest.
          else if (!m) values[k] = asEnv(await asOf(k));
        }
      }
      foreignEnv[name] = values;
    }
    // An unloaded module's own services name settings the catalog cannot see yet: its persisted service declarations say which are its own.
    const ownServiceSettings = new Map(own.map((name) => [name, new Set(serviceSettings(rowByName.get(name)?.services))]));
    const settingOf = async (module: string, key: string) => {
      const decl = ctx.catalog.decl(key);
      return decl?.module === module || (decl === undefined && ownServiceSettings.get(module)?.has(key)) ? asOf(key) : undefined;
    };
    const services = await moduleServices(tx, ws, own, settingOf);
    // The module door exists while an enabled official module serves a `share` service (the gate's own predicate, on these values): 8447 follows it.
    const doorValues = new Map<string, string>();
    const shares = z.record(z.string(), z.object({ share: z.boolean().optional(), when: z.record(z.string(), z.string()).optional() })).catch({});
    for (const m of (await tx.query("select services from core.modules where workspace_id = $1 and tier = 'official' and state = 'loaded'", [ws])).rows) {
      for (const s of Object.values(shares.parse(m.services))) {
        if (s.share) for (const k of Object.keys(s.when ?? {})) if (!doorValues.has(k)) doorValues.set(k, String((await asOf(k)) ?? ""));
      }
    }
    const moduleDoor = Boolean(await doorService(tx, ws, (k) => doorValues.get(k) ?? "", foreign));
    // Every hostname an enabled app (or My apps) is shared at, but never the Board's own: the tunnel routes each, whatever its zone.
    const mine = z.object({ host: z.string() }).safeParse(out.my_apps);
    const hosts = await tx.query(
      `select x.host from core.app_access x join core.apps a on a.workspace_id = x.workspace_id and a.name = x.app
         join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
        where x.workspace_id = $1 and a.enabled and x.host is not null`,
      [ws],
    );
    const board = new Set(typeof out.domain === "string" ? [`board.${out.domain}`] : []);
    const appHosts = [...new Set([...hosts.rows.map((r) => String(r.host)), ...(mine.success ? [mine.data.host] : [])])].filter((h) => !board.has(h) && DNS_NAME.test(h)).sort();
    // Pull request previews answer at pr-<n>.<host> of each shared app (runtime/app-previews.ts): one wildcard rule per app.
    const previews = out.app_previews === true ? hosts.rows.map((r) => String(r.host)).filter((h) => DNS_NAME.test(h)).map((h) => `*.${h}`).sort() : [];
    const opt = (k: string) => (out[k] === null || out[k] === undefined ? {} : { [k]: out[k] });
    return HostConfig.parse({ revision: r.id, auto_update: out.auto_update ?? null, timezone: out.timezone ?? null, exposure: out.exposure ?? null, ...opt("domain"), ...opt("app_front"), app_hosts: [...appHosts, ...previews], ...opt("deadman_url"), foreign_enabled: foreign, module_door: moduleDoor, foreign_env: foreignEnv, module_services: services, ...(partial ? { keep_orphans: true, retain: deferred.sort() } : {}) });
  }

  // What the host last ran for a subject: its latest change applied before r, else its value before the first change.
  async function lastApplied(tx: Tx, ws: WorkspaceId, key: string, seq: number): Promise<unknown> {
    const applied = await tx.query(
      `select c.after from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
       where c.workspace_id = $1 and c.subject_key = $2 and v.seq < $3 and v.host_state = 'applied' order by v.seq desc limit 1`,
      [ws, key, seq],
    );
    if (applied.rows[0]) return applied.rows[0].after ?? null;
    const first = await tx.query(
      `select c.before, c.before_inherited from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
       where c.workspace_id = $1 and c.subject_key = $2 order by v.seq limit 1`,
      [ws, key],
    );
    return first.rows[0]?.before_inherited ? null : (first.rows[0]?.before ?? null);
  }

  // A failed apply puts its host subjects back to what the host last ran, only while the revision is still current (the
  // save's base check refuses otherwise, and a newer save stands and is pushed next). A failed rollback is never rolled
  // back again: the owner is told.
  async function failed(r: Pending, detail: string): Promise<void> {
    await store.tx(async (tx) => {
      const ws = r.workspace_id;
      await mark(tx, ws, r.id, "failed", detail);
      const rollback = r.via === "updater" && r.undoes !== null;
      let current = false;
      if (!rollback) {
        const changes = [];
        // Only the subjects this revision still holds: one a newer save changed stands, and the rest still roll back. Locked
        // first, in the one order every save takes, so no save moves one between this check and the rollback.
        const held = await changesOf(tx, ws, r.id);
        const locks = await lockSubjects(tx, ws, held.map((c) => c.subject));
        for (const c of held) if (locks.get(c.subject_key)?.rev === c.rev) changes.push({ subject: c.subject, value: await lastApplied(tx, ws, c.subject_key, r.seq), base: c.rev });
        const u = changes.length ? await save(tx, ws, { changes, by: { kind: "system" }, authority: r.authority, via: "updater" }, ctxOf(ws, ports, now()), { undoes: r.id }) : undefined;
        current = u !== undefined && !("kind" in u);
      }
      await recordNotice(tx, ws, {
        source: "core",
        key: `host-failed:${r.id}`,
        actor: { kind: "system" },
        notice: { kind: "alert", text: `${rollback ? "Undoing a settings change" : "A settings change"} failed on the server: ${detail.slice(0, 500)}.${current ? " It was undone." : rollback ? "" : " A newer change stands."}` },
      });
    });
  }

  async function settle(r: Pending, res: HostResult): Promise<void> {
    if (res.state === "applied") await store.tx((tx) => mark(tx, r.workspace_id, r.id, "applied"));
    else await failed(r, res.detail ?? "the updater could not apply it");
  }

  async function pass(force = false): Promise<void> {
    if (!updater) return;
    const lock = await store.pool.connect();
    try {
      if (!(await lock.query("select pg_try_advisory_lock($1) as ok", [HOST_LOCK])).rows[0]?.ok) return;
      await drain(force);
    } finally {
      await lock.query("select pg_advisory_unlock($1)", [HOST_LOCK]).catch(() => undefined);
      lock.release();
    }
  }

  // Once per start with nothing pending: the current host state goes to the updater as it stands, so an adapter enabled by default (or
  // by an import that changed no setting) is placed after a cutover or an updater reinstall. `reapply` asks the updater to render and
  // start that state even when config.json already says the same: an earlier apply may have left compose without its module services.
  async function startup(): Promise<void> {
    if (started || !updater || o.startup === false) return;
    const row = (await store.pool.query("select w.id as workspace_id, coalesce((select max(seq) from core.revisions v where v.workspace_id = w.id), 0) as seq from core.workspaces w order by w.created_at limit 1")).rows[0];
    if (!row) return;
    const b = await store.tx((tx) => body(tx, Pending.parse({ workspace_id: row.workspace_id, id: "startup", seq: row.seq, by: { kind: "system" }, authority: "owner", via: "updater", undoes: null })));
    const res = HostResult.safeParse(await updater.config({ ...b, reapply: true }));
    started = res.success && res.data.state === "applied";
    if (started) {
      lastSent = signature(b);
      forced = false;
    }
    if (!started) console.error("settings: the updater did not take the startup state; it is pushed again at the next pass");
  }

  async function drain(force = false): Promise<void> {
    if (!updater) return;
    const pendingRows = async () => (await store.pool.query("select workspace_id, id, seq, by, authority, via, undoes from core.revisions where host_state = 'pending' order by seq")).rows.map((r) => Pending.parse(r));
    // A kernel that restarted mid-push reconciles from the last config the updater finished, before pushing again.
    const st = await updater.status();
    const done = st.config ? HostResult.safeParse(st.config).data : undefined;
    if (done) {
      const r = (await pendingRows()).find((p) => p.id === done.revision);
      if (r) await settle(r, done);
    }
    for (;;) {
      if (closed) return;
      const [r] = await pendingRows();
      if (!r) return started ? syncHosts(force) : startup().then(() => syncHosts(false));
      const superseded = await store.tx(async (tx) => {
        const mine = await changesOf(tx, r.workspace_id, r.id);
        // Nothing the updater applies (its module is no longer foreign): settle it rather than block the queue.
        if (!mine.length) return (await mark(tx, r.workspace_id, r.id, "superseded"), true);
        for (const c of mine) {
          const newer = await tx.query(
            "select 1 from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 and v.seq > $3",
            [r.workspace_id, c.subject_key, r.seq],
          );
          if (!newer.rowCount) return false;
        }
        await mark(tx, r.workspace_id, r.id, "superseded");
        return true;
      });
      if (superseded) continue;
      const b = await store.tx((tx) => body(tx, r));
      // Only an answer for this revision settles it; anything else leaves it pending for the next pass's status check.
      const res = HostResult.safeParse(await updater.config(b));
      if (!res.success || res.data.revision !== r.id) {
        console.error(`settings: the updater answered ${res.success ? `for revision ${res.data.revision}` : "malformed"} while applying ${r.id}; it stays pending`);
        return;
      }
      await settle(r, res.data);
      if (res.data.state === "applied") lastSent = signature(b);
    }
  }

  // With nothing pending: an app shared at another hostname (a Board change that is no settings revision) is a change of the
  // tunnel's routes, and a connection coming or going changes which services run; both are pushed as the current state; the updater
  // changes nothing that is the same.
  async function syncHosts(force = false): Promise<void> {
    if (!updater || !started || lastSent === null) return;
    const row = (await store.pool.query("select w.id as workspace_id, coalesce((select max(seq) from core.revisions v where v.workspace_id = w.id), 0) as seq from core.workspaces w order by w.created_at limit 1")).rows[0];
    if (!row) return;
    const b = await store.tx((tx) => body(tx, Pending.parse({ workspace_id: row.workspace_id, id: `hosts:${Date.now()}`, seq: row.seq, by: { kind: "system" }, authority: "owner", via: "updater", undoes: null })));
    const replay = force || forced;
    if (!replay && signature(b) === lastSent) return;
    const res = HostResult.safeParse(await updater.config(replay ? { ...b, reapply: true } : b));
    if (res.success && res.data.state === "applied") {
      lastSent = signature(b);
      forced = false;
    } else console.error(`settings: the updater did not take the host state (${res.success ? (res.data.detail ?? "failed") : "malformed"}); it is pushed again at the next pass`);
  }

  // One pass at a time; an unreachable updater leaves revisions pending for the next pass.
  const kick = (force = false): Promise<void> => {
    if (force) forced = true;
    running = running.then(() => pass(force)).catch((err: unknown) => console.error("settings: host apply waits for the updater:", err instanceof Error ? err.message : err));
    return running;
  };
  const sub = store.listen("core_settings", { notify: () => void kick(), reconnected: () => void kick() });
  const timer = setInterval(() => void kick(), o.pollMs ?? 60_000);
  void kick();
  return {
    kick,
    // A module started or stopped (or the kernel's load finished): replay the complete host state, never only when its signature moved.
    reconcile: () => kick(true),
    async close() {
      closed = true;
      clearInterval(timer);
      await (await sub).close();
      await running;
    },
  };
}
