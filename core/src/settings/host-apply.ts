import { createHash } from "node:crypto";
import { Service, whenKeys } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append, recordNotice } from "../events/index.ts";
import { Actor, Authority, HostConfig, HostResult, IDLE_SERVICES, WorkspaceId, log } from "../kinds/index.ts";
import { asEnv, connectedValue, doorService, inUse, KERNEL_DIGEST, moduleServices, SERVICE_CORE_SETTINGS } from "../modhost/index.ts";
import { serialLane } from "../proc/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { SettingsPorts } from "./kinds.ts";
import { ctxOf, HOST_KEYS, hostSubject, lockSubjects, save } from "./revisions.ts";
import { Subject } from "./decide.ts";

export { HostConfig, HostResult };
/** The updater client: the kernel pushes; the updater never calls the kernel. */
export type UpdaterClient = { config(body: HostConfig): Promise<HostResult>; status(): Promise<{ config?: HostResult; capabilities?: string[] }> };

const Pending = z.object({ workspace_id: WorkspaceId, id: z.string(), seq: z.coerce.number(), by: Actor, authority: Authority, via: z.string(), undoes: z.string().nullable() });
// One driver pushes at a time across every kernel process sharing the database.
const HOST_LOCK = 7_204_118_005;
const On = z.object({ on: z.boolean() }).catch({ on: false });
const ChangeRow = z.object({ subject_key: z.string(), subject: Subject, after: z.unknown(), rev: z.number() });
type Pending = z.infer<typeof Pending>;

/**
 * Pushes revisions that touch host settings (or a foreign-runtime module) to the updater, one at a time, oldest first,
 * and settles each: `applied`, `superseded` when newer revisions changed all its host subjects first, or `failed`, whose
 * undo is appended only while the revision is still current. With no updater the revisions stay pending.
 */
/**
 * Product telemetry consent: the owner's latest saved word on the `telemetry` setting, whatever became of its host apply, and
 * when it was said (`cut`, an ISO time: the updater takes a change only when it is newer than the one it holds). A failed
 * settings apply never rolls it back (`failed` leaves it out), and the rollbacks it made before are not the owner's word.
 */
export async function telemetryConsent(db: Pick<Tx, "query">, ws: WorkspaceId): Promise<{ on: boolean; cut: string | null }> {
  const { rows } = await db.query(
    `select v.at, c.after from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
      where c.workspace_id = $1 and c.subject_key = 'setting:telemetry' and not (v.via = 'updater' and v.undoes is not null) order by v.at desc, v.seq desc limit 1`,
    [ws],
  );
  const r = rows[0];
  // No change saved: the declared default (on). A reset journals no value: the default again.
  return { on: r?.after !== "off", cut: r?.at instanceof Date ? r.at.toISOString() : null };
}

export function startHostApply(store: Store, ports: SettingsPorts, updater: UpdaterClient | undefined, o: { pollMs?: number; now?: () => Date; startup?: boolean } = {}) {
  const now = o.now ?? (() => new Date());
  let closed = false;
  // The updater has been told the current state once since this kernel started.
  let started = false;
  // What the updater's last status listed; `telemetry` is pushed only to one that does (an older one refuses an unknown key).
  let caps = new Set<string>();
  // What the host state that follows no settings revision (the foreign modules and their derived values) was when the updater last took
  // it (null: not yet since this kernel started, so the startup push carries it).
  let lastSent: string | null = null;
  const signature = (b: HostConfig) => JSON.stringify([b.foreign_enabled, b.foreign_env, b.module_services, b.module_door, b.foreign_hold, b.telemetry]);

  const changesOf = async (tx: Tx, ws: WorkspaceId, id: string) =>
    (await tx.query("select subject_key, subject, after, rev from core.revision_changes where workspace_id = $1 and revision_id = $2", [ws, id])).rows.map((r) => ChangeRow.parse(r)).filter((c) => hostSubject(c.subject, ws, ports));

  const mark = async (tx: Tx, ws: WorkspaceId, id: string, state: "applied" | "superseded" | "failed", detail?: string) =>
    (await tx.query("update core.revisions set host_state = $3, host_detail = $4 where workspace_id = $1 and id = $2 and host_state = 'pending'", [ws, id, state, detail ?? null])).rowCount === 1;
  // A settled revision is told to the Board (`settings.applied`): the Settings page shows "applying" until it hears it. Last in the
  // transaction, so the event-head lock comes after the subject locks, the order a save takes them.
  const told = (tx: Tx, ws: WorkspaceId, id: string, state: "applied" | "superseded" | "failed") =>
    append(tx, ws, { source: "core", sourceId: `settings.applied:${id}`, kind: "settings.applied", actor: { kind: "system" }, body: { revision: id, state } });
  const settledSuperseded = async (tx: Tx, r: Pending) => {
    if (await mark(tx, r.workspace_id, r.id, "superseded")) await told(tx, r.workspace_id, r.id, "superseded");
  };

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
      return rows[0]?.after ?? ctx.catalog.decl(key)?.decl.default ?? null;
    };
    const out: Record<string, unknown> = {};
    for (const key of HOST_KEYS) out[key] = await asOf(key);
    // Each foreign-runtime module as of r too: its latest change at or before r that did not fail, else what the host ran
    // before the module's first change (never a later revision's `before`, which may be a failed switch), else its row now.
    const foreign: string[] = [];
    const own: string[] = [];
    for (const m of ports.modules(ws).filter((x) => x.foreign)) {
      const key = `module:${m.name}`;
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
      const now$ = asOf.rows[0] || first?.rows[0] ? undefined : await tx.query("select enabled from core.modules where workspace_id = $1 and name = $2", [ws, m.name]);
      // A reset journals `after: null` and restored the manifest's seeded value; `before` is always the effective value.
      const seeded = async () => (await tx.query("select seeded from core.subject_revs where workspace_id = $1 and subject_key = $2", [ws, key])).rows[0]?.seeded;
      const was = asOf.rows[0] ? (asOf.rows[0].after ?? (await seeded())) : first?.rows[0]?.before;
      const on = asOf.rows[0] || first?.rows[0] ? On.parse(was ?? {}).on : now$?.rows[0]?.enabled === true;
      if (on) (m.tier === "official" ? foreign : own).push(m.name);
    }
    foreign.sort();
    // An enabled official adapter's environment: each variable's setting as of r (a list joined by commas, as an adapter reads it).
    const foreignEnv: Record<string, Record<string, string>> = {};
    for (const m of ports.modules(ws).filter((x) => x.tier === "official" && foreign.includes(x.name) && x.adapterEnv)) {
      const env: Record<string, string> = {};
      for (const [name, ref] of Object.entries(m.adapterEnv ?? {})) {
        const v = await asOf(/^\$\{settings\.(.+)\}$/.exec(ref)?.[1] ?? "");
        env[name] = Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
      }
      foreignEnv[m.name] = env;
    }
    // An enabled official module's own services fill `${settings.<key>}` (and test `when`) in the release's entries: the values of the
    // settings their manifest reads, its own and the owner's name and email, by key, in the same channel.
    for (const m of ports.modules(ws).filter((x) => x.tier === "official" && foreign.includes(x.name) && !x.adapterEnv && x.serviceSettings?.length)) {
      const values: Record<string, string> = {};
      for (const k of m.serviceSettings ?? []) {
        // A setting of the module's own (or the owner's name and email) first; a service that serves a connection runs only while it is
        // connected (Whisper for the Telegram bot's voice notes).
        if (ctx.catalog.decl(k)?.module === m.name || SERVICE_CORE_SETTINGS.includes(k)) values[k] = asEnv(await asOf(k));
        else {
          const served = await connectedValue(tx, ws, k);
          if (served !== undefined) values[k] = served;
        }
      }
      foreignEnv[m.name] = values;
    }
    // An official module's on-demand services nobody has set up are named, so the updater leaves them out.
    for (const m of ports.modules(ws).filter((x) => x.tier === "official" && foreign.includes(x.name) && x.onDemand?.length)) {
      const idle: string[] = [];
      for (const s of m.onDemand ?? []) if (!(await inUse(tx, ws, s.needs, asOf))) idle.push(s.service);
      if (idle.length) foreignEnv[m.name] = { ...foreignEnv[m.name], [IDLE_SERVICES]: idle.join(",") };
    }
    // A module's own service reads the settings the catalog gives that module and the owner's name and email, as of r.
    const services = await moduleServices(tx, ws, own, async (module, key) => (ctx.catalog.decl(key)?.module === module ? asOf(key) : undefined), asOf);
    // The module door exists while an enabled official module serves a `share` service (the gate's own predicate, on these values): 8447 follows it.
    const doorValues = new Map<string, string>();
    const shares = z.record(z.string(), Service).catch({});
    for (const m of (await tx.query("select services from core.modules where workspace_id = $1 and tier = 'official' and state = 'loaded'", [ws])).rows) {
      for (const s of Object.values(shares.parse(m.services))) {
        if (s.share) for (const k of whenKeys(s.when)) if (!doorValues.has(k)) doorValues.set(k, String((await asOf(k)) ?? ""));
      }
    }
    const moduleDoor = Boolean(await doorService(tx, ws, (k) => doorValues.get(k) ?? "", foreign));
    // An enabled module the registry doesn't hold (loading, or refused) is unknown, not off: the updater keeps what it runs of it.
    const loaded = new Set(ports.modules(ws).map((m) => m.name));
    const hold = (await tx.query("select name from core.modules where workspace_id = $1 and enabled and digest <> $2 order by name", [ws, KERNEL_DIGEST])).rows.map((r) => String(r.name)).filter((n) => !loaded.has(n));
    const opt = (k: string) => (out[k] === null || out[k] === undefined ? {} : { [k]: out[k] });
    // Telemetry consent is the owner's latest saved word, not this revision's: an older revision still waiting to be pushed, or a
    // failed apply's rollback, never turns it back on.
    const consent = caps.has("telemetry") ? await telemetryConsent(tx, ws) : undefined;
    return HostConfig.parse({ revision: r.id, auto_update: out.auto_update ?? null, timezone: out.timezone ?? null, exposure: out.exposure === "cloudflare" ? null : (out.exposure ?? null), ...opt("app_front"), ...opt("deadman_url"), ...(consent ? { telemetry: consent.on, ...(consent.cut ? { telemetry_cut: consent.cut } : {}) } : {}), foreign_enabled: foreign, module_door: moduleDoor, foreign_env: foreignEnv, module_services: services, foreign_hold: hold });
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
      const marked = await mark(tx, ws, r.id, "failed", detail);
      const rollback = r.via === "updater" && r.undoes !== null;
      let current = false;
      if (!rollback) {
        const changes = [];
        // Only the subjects this revision still holds: one a newer save changed stands, and the rest still roll back. Locked
        // first, in the one order every save takes, so no save moves one between this check and the rollback.
        const held = await changesOf(tx, ws, r.id);
        const locks = await lockSubjects(tx, ws, held.map((c) => c.subject));
        // Telemetry consent is not host state: a failed apply never undoes the owner's opt-out (or opt-in).
        for (const c of held) if (c.subject_key !== "setting:telemetry" && locks.get(c.subject_key)?.rev === c.rev) changes.push({ subject: c.subject, value: await lastApplied(tx, ws, c.subject_key, r.seq), base: c.rev });
        const u = changes.length ? await save(tx, ws, { changes, by: { kind: "system" }, authority: r.authority, via: "updater" }, ctxOf(ws, ports, now()), { undoes: r.id }) : undefined;
        current = u !== undefined && !("kind" in u);
      }
      await recordNotice(tx, ws, {
        source: "core",
        key: `host-failed:${r.id}`,
        actor: { kind: "system" },
        notice: { kind: "alert", text: `${rollback ? "Undoing a settings change" : "A settings change"} failed on the server: ${detail.slice(0, 500)}.${current ? " It was undone." : rollback ? "" : " A newer change stands."}` },
      });
      if (marked) await told(tx, ws, r.id, "failed");
    });
  }

  async function settle(r: Pending, res: HostResult): Promise<void> {
    if (res.state === "applied") await store.tx(async (tx) => ((await mark(tx, r.workspace_id, r.id, "applied")) ? told(tx, r.workspace_id, r.id, "applied") : undefined));
    else await failed(r, res.detail ?? "the updater could not apply it");
  }

  // Setups asked for and not linked yet, as `<connection> <when>`: read after a body in its transaction, so none it holds is missed.
  const onDemandConnections = (ws: WorkspaceId) => ports.modules(ws).flatMap((m) => (m.onDemand ?? []).flatMap((s) => ("connection" in s.needs ? [s.needs.connection] : [])));
  const PENDING_SETUP = "workspace_id = $1 and name = any($2) and setup_started_at is not null and last_ok_at is null and status <> 'connected'";
  const placed = new Set<string>();
  const attempts = async (tx: Tx, ws: WorkspaceId): Promise<string[]> =>
    (await tx.query(`select name || ' ' || setup_started_at as attempt from core.connections where ${PENDING_SETUP}`, [ws, onDemandConnections(ws)])).rows.map((r) => String(r.attempt));
  // A push failed: the setups it held that the host never ran are withdrawn and told on their own Connect dialog, so the rest goes through.
  async function withdraw(ws: WorkspaceId, tried: string[], detail: string): Promise<boolean> {
    const fresh = tried.filter((a) => !placed.has(a));
    if (!fresh.length) return false;
    const r = await store.pool.query(`update core.connections set setup_started_at = null, setup_problem = $4 where ${PENDING_SETUP} and name || ' ' || setup_started_at = any($3)`, [ws, onDemandConnections(ws), fresh, detail]);
    return (r.rowCount ?? 0) > 0;
  }

  const bodyAndSetups = (r: Pending) => store.tx(async (tx) => ({ b: await body(tx, r), tried: await attempts(tx, r.workspace_id) }));

  async function pass(): Promise<void> {
    if (!updater) return;
    const lock = await store.pool.connect();
    try {
      if (!(await lock.query("select pg_try_advisory_lock($1) as ok", [HOST_LOCK])).rows[0]?.ok) return;
      await drain();
    } finally {
      await lock.query("select pg_advisory_unlock($1)", [HOST_LOCK]).catch(() => undefined);
      lock.release();
    }
  }

  // With nothing pending, the current host state goes to the updater as it stands; it changes nothing that is the same.
  // The first push after a start (the startup push) is unconditional: it places an adapter enabled by default, or by an import that
  // changed no setting, after a cutover or an updater reinstall. Later pushes follow what is not a settings revision: a connection coming
  // or going (which services run), sent only when it differs.
  async function pushHostState(): Promise<void> {
    const startup = !started;
    if (!updater || (startup ? o.startup === false : lastSent === null)) return;
    const row = (await store.pool.query("select w.id as workspace_id, coalesce((select max(seq) from core.revisions v where v.workspace_id = w.id), 0) as seq from core.workspaces w order by w.created_at limit 1")).rows[0];
    if (!row) return;
    const ws = WorkspaceId.parse(row.workspace_id);
    const { b, tried } = await bodyAndSetups(Pending.parse({ workspace_id: row.workspace_id, id: startup ? "startup" : `hosts:${Date.now()}`, seq: row.seq, by: { kind: "system" }, authority: "owner", via: "updater", undoes: null }));
    if (!startup && signature(b) === lastSent) return;
    const res = HostResult.safeParse(await updater.config(b));
    if (res.success && res.data.state === "applied") {
      started = true;
      lastSent = signature(b);
      for (const a of tried) placed.add(a);
    } else log("error", "settings", `the updater did not take the ${startup ? "startup" : "host"} state${startup || !res.success ? "" : ` (${res.data.detail ?? "failed"})`}; it is pushed again at the next pass`);
    if (!res.success || res.data.state !== "failed") return;
    const detail = (res.data.detail ?? "it gave no reason").slice(0, 500);
    if (await withdraw(ws, tried, detail)) return;
    // No revision settles for this state (a module just turned on, whose service can't start), so the owner hears it here: once a
    // day for one state, whichever kernel tries it.
    const text = `The server could not start what your apps and connections need: ${detail}. It is tried again every minute.`;
    const key = `host-failed:${createHash("sha256").update(signature(b)).digest("hex").slice(0, 16)}:${now().toISOString().slice(0, 10)}`;
    await store.tx((tx) => recordNotice(tx, ws, { source: "core", key, actor: { kind: "system" }, notice: { kind: "alert", text } }));
  }

  async function drain(): Promise<void> {
    if (!updater) return;
    const pendingRows = async () => (await store.pool.query("select workspace_id, id, seq, by, authority, via, undoes from core.revisions where host_state = 'pending' order by seq")).rows.map((r) => Pending.parse(r));
    // A kernel that restarted mid-push reconciles from the last config the updater finished, before pushing again.
    const st = await updater.status();
    caps = new Set(st.capabilities);
    const done = st.config ? HostResult.safeParse(st.config).data : undefined;
    if (done) {
      const r = (await pendingRows()).find((p) => p.id === done.revision);
      // A failure whose answer never arrived withdraws its setups too, and the revision is pushed again below.
      const retry = r && done.state === "failed" && (await withdraw(r.workspace_id, await store.tx((tx) => attempts(tx, r.workspace_id)), (done.detail ?? "it gave no reason").slice(0, 500)));
      if (r && !retry) await settle(r, done);
    }
    for (;;) {
      if (closed) return;
      const [r] = await pendingRows();
      if (!r) return pushHostState();
      const superseded = await store.tx(async (tx) => {
        const mine = await changesOf(tx, r.workspace_id, r.id);
        // Nothing the updater applies (its module is no longer foreign): settle it rather than block the queue.
        if (!mine.length) return (await settledSuperseded(tx, r), true);
        for (const c of mine) {
          const newer = await tx.query(
            "select 1 from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 and v.seq > $3",
            [r.workspace_id, c.subject_key, r.seq],
          );
          if (!newer.rowCount) return false;
        }
        await settledSuperseded(tx, r);
        return true;
      });
      if (superseded) continue;
      const { b, tried } = await bodyAndSetups(r);
      // Only an answer for this revision settles it; anything else leaves it pending for the next pass's status check.
      const res = HostResult.safeParse(await updater.config(b));
      if (!res.success || res.data.revision !== r.id) {
        log("error", "settings", `the updater answered ${res.success ? `for revision ${res.data.revision}` : "malformed"} while applying ${r.id}; it stays pending`);
        return;
      }
      // A setup the owner just started is withdrawn first and the revision pushed again without it: its failure never undoes their settings.
      if (res.data.state === "failed" && (await withdraw(r.workspace_id, tried, (res.data.detail ?? "it gave no reason").slice(0, 500)))) continue;
      await settle(r, res.data);
      if (res.data.state === "applied") {
        lastSent = signature(b);
        for (const a of tried) placed.add(a);
      }
    }
  }

  // One pass at a time; an unreachable updater leaves revisions pending for the next pass.
  const lane = serialLane("settings: host apply", () =>
    pass().then(
      () => false,
      (err: unknown) => (log("error", "settings", "host apply waits for the updater:", err), false),
    ),
  );
  const kick = lane.kick;
  const sub = store.listen("core_settings", { notify: () => void kick(), reconnected: () => void kick() });
  const timer = setInterval(() => void kick(), o.pollMs ?? 60_000);
  void kick();
  // A save made after that pass and before the listener was up notified nobody.
  void sub.then(kick, () => undefined);
  return {
    kick,
    async close() {
      closed = true;
      clearInterval(timer);
      await (await sub).close();
      await lane.close();
    },
  };
}
