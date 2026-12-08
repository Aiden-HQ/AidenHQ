import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../events/index.ts";
import { Actor, Authority, refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { syncTeams } from "../modhost/index.ts";
import type { Tx } from "../store/index.ts";
import { catalogOf, type Catalog } from "./catalog.ts";
import { CORE_SETTINGS } from "./core-settings.ts";
import { planUndo, Subject, subjectKey, ModuleValue, type JournalChange } from "./decide.ts";
import { legacyWriteReplacements } from "./grants.ts";
import { kindOf, type KindCtx, type SettingsPorts } from "./kinds.ts";

export type Via = "board" | "mcp" | "page" | "agent" | "module" | "import" | "updater";
/** A refusal with the conflicting subject, its current value and revision, for `stale_base` and `changed_since`. */
export type SaveRefusal = Refusal & { subject?: string; value?: unknown; rev?: number; errors?: { field: string; message: string }[] };
export type Change = { subject: Subject; value: unknown; base: number };
export type Saved = { revision: string; rev: Record<string, number> };
export type SaveInput = { changes: Change[]; by: Actor; authority: Authority; via: Via; effectKey?: string };

// The settings the updater applies: a revision touching one (or a foreign-runtime module) waits for the host.
// The settings pushed to the updater: exactly those the core declares `apply: host`.
export const HOST_KEYS = Object.entries(CORE_SETTINGS).filter(([, d]) => d.apply === "host").map(([k]) => k);

const Rev = z.object({ rev: z.number(), overridden: z.boolean(), seeded: z.unknown() });
type Locked = z.infer<typeof Rev>;

export const ctxOf = (ws: WorkspaceId, ports: SettingsPorts, now: Date): KindCtx => ({ catalog: catalogOf(ports.modules(ws)).catalog, ports, now });

// Every subject's counter, locked in sorted key order so two saves never deadlock. The rev-0 placeholder is the one
// write allowed before a refusal: an un-overridden rev 0 means exactly what no row means.
async function lockAll(tx: Tx, ws: WorkspaceId, keys: string[]): Promise<Map<string, Locked>> {
  // A module publish holds the declarations lock while it writes agent, grant, schedule and module rows, then seeds their
  // counters: a save of those kinds takes the same lock first, so the two never lock a row and a counter in opposite orders.
  // A teams save writes member agents and grants too (syncTeams).
  if (keys.some((k) => !k.startsWith("setting:") || k === "setting:teams")) await tx.query("select pg_advisory_xact_lock(hashtext('core.declarations:' || $1))", [ws]);
  const out = new Map<string, Locked>();
  for (const key of [...keys].sort()) {
    await tx.query("insert into core.subject_revs (workspace_id, subject_key) values ($1, $2) on conflict do nothing", [ws, key]);
    const { rows } = await tx.query("select rev, overridden, seeded from core.subject_revs where workspace_id = $1 and subject_key = $2 for update", [ws, key]);
    out.set(key, Rev.parse(rows[0]));
  }
  return out;
}

/** The subjects' counters locked in the one order every save takes; for callers that classify before saving. */
export const lockSubjects = (tx: Tx, ws: WorkspaceId, subjects: Subject[]) => lockAll(tx, ws, subjects.map(subjectKey));

/** A subject's current value and whether it follows its default (no setting row, or a home subject nobody saved). */
export async function current(tx: Tx, ws: WorkspaceId, s: Subject, locked: Locked, ctx: KindCtx): Promise<{ value: unknown; inherited: boolean } | undefined> {
  const kind = kindOf(s);
  const read = await kind.read(tx, ws, s, ctx);
  if (!read) return undefined;
  // A home value inherits only while it follows a manifest's seeded value; an unseeded one is explicit.
  if (kind.stored === "home") return { value: read.value, inherited: !locked.overridden && locked.seeded !== null && locked.seeded !== undefined };
  const row = s.kind === "setting" ? await tx.query("select 1 from core.settings where workspace_id = $1 and key = $2", [ws, s.key]) : undefined;
  return { value: read.value, inherited: !row?.rowCount };
}

/** What a change stores: a reset (`null`) of a home subject writes its seeded manifest value, else the kind's blank. */
function stored(s: Subject, value: unknown, locked: Locked): { value: unknown } | undefined {
  const kind = kindOf(s);
  if (value !== null || kind.stored === "row") return { value };
  if (locked.seeded !== null && locked.seeded !== undefined) return { value: locked.seeded };
  return kind.blank?.(s);
}

/** The value a change leaves in effect: a setting reset shows its declaration default. */
export function effectiveAfter(s: Subject, value: unknown, locked: Locked, catalog: Catalog): unknown {
  if (s.kind === "setting" && value === null) return catalog.decl(s.key)?.decl.default ?? null;
  return stored(s, value, locked)?.value ?? null;
}

/** Parses every change against its kind and declaration; nothing is locked yet. */
export function parseChanges(changes: Change[], ctx: KindCtx): { changes: Change[] } | SaveRefusal {
  const seen = new Set<string>();
  const out: Change[] = [];
  for (const c of changes) {
    const key = subjectKey(c.subject);
    if (seen.has(key)) return { ...refuse("invalid", `${key} appears twice in one save`), subject: key };
    seen.add(key);
    const schema = kindOf(c.subject).schema(c.subject, ctx);
    if ("kind" in schema && schema.kind === "refused") return { ...schema, subject: key };
    if (c.value === null) {
      out.push(c);
      continue;
    }
    if (!(schema instanceof z.ZodType)) return { ...refuse("invalid", `${key} has no schema`), subject: key };
    const v = schema.safeParse(c.value);
    if (!v.success) return { ...refuse("invalid", v.error.issues.map((i) => i.message).join("; ")), subject: key };
    out.push({ ...c, value: v.data });
  }
  if (!out.length) return refuse("invalid", "a save changes at least one subject");
  return { changes: out };
}

async function stale(tx: Tx, ws: WorkspaceId, c: Change, locked: Locked, ctx: KindCtx): Promise<SaveRefusal> {
  const key = subjectKey(c.subject);
  const cur = await current(tx, ws, c.subject, locked, ctx);
  return { ...refuse("stale_base", `${key} changed elsewhere (now revision ${locked.rev}): reload and save again`), subject: key, value: cur?.value ?? null, rev: locked.rev };
}

/** A subject the updater applies: one of its settings, or a module that runs a foreign-runtime service. */
export function hostSubject(s: Subject, ws: WorkspaceId, ports: SettingsPorts): boolean {
  if (s.kind === "setting") return HOST_KEYS.some((k) => k === s.key) || ports.modules(ws).some((m) => (m.foreign && (m.serviceSettings ?? []).includes(s.key)) || (m.foreign && m.tier === "official" && Object.values(m.adapterEnv ?? {}).some((v) => v === `\${settings.${s.key}}`)));
  if (s.kind === "module") {
    const name = s.module;
    return ports.modules(ws).some((m) => m.name === name && m.foreign);
  }
  return false;
}
const touchesHost = (changes: Change[], ctx: KindCtx, ws: WorkspaceId) => changes.some((c) => hostSubject(c.subject, ws, ctx.ports));

/**
 * One revision. Refusals all come before the first write (Decision 2): parse, lock in sorted order, compare every base,
 * read every subject and run each kind's check. Then the values, counters, revision, changes, event and notify commit
 * together; a failure after the first write throws and rolls back.
 */
export async function save(tx: Tx, ws: WorkspaceId, b: SaveInput, ctx: KindCtx, o: { undoes?: string } = {}): Promise<Saved | SaveRefusal> {
  if (b.effectKey) {
    // Retries of one keyed save wait for each other, so the second finds the first's revision.
    await tx.query("select pg_advisory_xact_lock(hashtext('core.revisions:' || $1))", [b.effectKey]);
    const had = await storedResult(tx, ws, b.effectKey);
    if (had) return had;
  }
  const parsed = parseChanges(b.changes, ctx);
  if ("kind" in parsed) return parsed;
  const changes = parsed.changes;
  const locks = await lockAll(tx, ws, changes.map((c) => subjectKey(c.subject)));
  const lockOf = (c: Change) => {
    const l = locks.get(subjectKey(c.subject));
    if (!l) throw new Error(`settings: ${subjectKey(c.subject)} was not locked`);
    return l;
  };
  for (const c of changes) if (lockOf(c).rev !== c.base) return stale(tx, ws, c, lockOf(c), ctx);
  const plan: { c: Change; key: string; before: { value: unknown; inherited: boolean }; store: { value: unknown } }[] = [];
  // The organisation switch writes the vault, outside this transaction: its check runs after every other check has passed.
  const lastCheck = (c: Change) => (c.subject.kind === "setting" && c.subject.key === "organisation" ? 1 : 0);
  for (const c of [...changes].sort((a, b) => lastCheck(a) - lastCheck(b))) {
    const key = subjectKey(c.subject);
    const before = await current(tx, ws, c.subject, lockOf(c), ctx);
    if (!before) return { ...refuse("not_found", `there is no ${key.replace(/:/g, " ")}`), subject: key };
    const store = stored(c.subject, c.value, lockOf(c));
    if (!store) return { ...refuse("no_default", `${key} has no default to reset to: save a value instead`), subject: key };
    const kind = kindOf(c.subject);
    if (store.value !== null || kind.stored === "home" || c.subject.kind === "setting") {
      const bad = await kind.check?.(tx, ws, c.subject, store.value, ctx);
      if (bad) return { ...bad, subject: key };
    }
    plan.push({ c, key, before, store });
  }
  // Home rows are written in subject-key order too, so two batches touching the same rows take their locks alike.
  plan.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Host revisions take their sequence number in commit order, so the updater applies them in the order they landed. The
  // lock comes before any write (and so before the event head an effect may take).
  const host = touchesHost(changes, ctx, ws);
  if (host) await tx.query("select pg_advisory_xact_lock(hashtext('core.revisions.host:' || $1))", [ws]);
  // ---- Writes from here on.
  const revision = randomUUID();
  const rev: Record<string, number> = {};
  for (const p of plan) {
    const kind = kindOf(p.c.subject);
    await kind.write(tx, ws, p.c.subject, p.store.value);
    const after = effectiveAfter(p.c.subject, p.c.value, lockOf(p.c), ctx.catalog);
    await kind.effect?.(tx, ws, p.c.subject, p.before.value, after, ctx);
    const r = await tx.query("update core.subject_revs set rev = rev + 1, overridden = $3 where workspace_id = $1 and subject_key = $2 returning rev", [ws, p.key, p.c.value !== null]);
    rev[p.key] = z.number().parse(r.rows[0]?.rev);
  }
  await tx.query(
    "insert into core.revisions (workspace_id, id, by, authority, via, undoes, effect_key, host_state) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [ws, revision, JSON.stringify(b.by), b.authority, b.via, o.undoes ?? null, b.effectKey ?? null, host ? "pending" : null],
  );
  for (const p of plan) {
    await tx.query(
      "insert into core.revision_changes (workspace_id, revision_id, subject_key, subject, before, before_inherited, after, rev) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [ws, revision, p.key, JSON.stringify(p.c.subject), JSON.stringify(p.before.value ?? null), p.before.inherited, p.c.value === null ? null : JSON.stringify(p.c.value), rev[p.key]],
    );
  }
  // After the home rows and before the event head: the order a claim takes them (grants, then autonomy, then the head),
  // so a claim either commits first or waits and reads the new value (index.ts `autonomy`).
  if (plan.some((p) => p.key === "setting:autonomy")) await tx.query("select pg_advisory_xact_lock(hashtext('core.autonomy:' || $1))", [ws]);
  // The team members the `teams` setting lists are agents: written now, so a saved team routes its next task.
  // A template's handbook or grants changing reaches its members in the same save.
  if (plan.some((p) => p.key === "setting:teams" || p.key.startsWith("agent:") || p.key.startsWith("grant:")))
    await syncTeams(tx, ws, (t, w, s, v) => seedDefault(t, w, s, v, ctx));
  // Each changed setting's declaring module, from the catalog, so a module subscriber hears only its own keys.
  const modules = Object.fromEntries(plan.flatMap((p) => (p.c.subject.kind === "setting" ? [[p.c.subject.key, ctx.catalog.decl(p.c.subject.key)?.module ?? "core"]] : [])));
  await append(tx, ws, { source: "core", sourceId: `settings.changed:${revision}`, kind: "settings.changed", actor: b.by, body: { revision, subjects: plan.map((p) => p.key), modules } });
  // The module host starts or stops a module, or loads its new source, from this event.
  for (const p of plan) {
    if (p.c.subject.kind !== "module") continue;
    const after = ModuleValue.parse(effectiveAfter(p.c.subject, p.c.value, lockOf(p.c), ctx.catalog));
    await append(tx, ws, { source: "settings", sourceId: `module.changed:${revision}:${p.c.subject.module}`, kind: "module.changed", actor: b.by, body: { module: p.c.subject.module, ...after } });
  }
  await tx.query("select pg_notify('core_settings', $1)", [ws]);
  return { revision, rev };
}

async function storedResult(tx: Tx, ws: WorkspaceId, effectKey: string): Promise<Saved | undefined> {
  const { rows } = await tx.query(
    "select r.id, c.subject_key, c.rev from core.revisions r join core.revision_changes c on c.workspace_id = r.workspace_id and c.revision_id = r.id where r.workspace_id = $1 and r.effect_key = $2",
    [ws, effectKey],
  );
  if (!rows.length) return undefined;
  return { revision: z.string().parse(rows[0]?.id), rev: Object.fromEntries(rows.map((r) => [z.string().parse(r.subject_key), z.number().parse(r.rev)])) };
}

const ChangeRow = z.object({ subject_key: z.string(), subject: Subject, before: z.unknown(), before_inherited: z.boolean(), rev: z.number() });

/** Undo is a new revision applying each change's `before`, an inherited one as a reset; it refuses if a later save touched any subject. */
export async function undo(tx: Tx, ws: WorkspaceId, revision: string, b: { by: Actor; authority: Authority; via: Via }, ctx: KindCtx): Promise<Saved | SaveRefusal> {
  const { rows } = await tx.query("select subject_key, subject, before, before_inherited, rev from core.revision_changes where workspace_id = $1 and revision_id = $2", [ws, revision]);
  if (!rows.length) return refuse("not_found", "no such revision");
  const journal: JournalChange[] = rows.map((r) => {
    const c = ChangeRow.parse(r);
    return { key: c.subject_key, subject: c.subject, before: c.before, beforeInherited: c.before_inherited, rev: c.rev };
  });
  const locks = await lockAll(tx, ws, journal.map((j) => j.key));
  const plan = planUndo(journal, new Map([...locks].map(([k, l]) => [k, l.rev])));
  if ("kind" in plan) return plan;
  return save(tx, ws, { changes: plan.changes, by: b.by, authority: b.authority, via: b.via }, ctx, { undoes: revision });
}

async function lastVia(tx: Tx, ws: WorkspaceId, key: string): Promise<string | undefined> {
  const [row] = (await tx.query(
    "select r.via from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 order by c.rev desc limit 1",
    [ws, key],
  )).rows;
  return row ? z.object({ via: z.string() }).parse(row).via : undefined;
}

/**
 * Puts back the manifest tools that replace a legacy write kind on a grant the cutover import narrowed. The old import
 * could not see a profile-held write kind in the legacy tool list, so it dropped their new tools; the manifest's own
 * replacement tools are the only record left after the cutover, and an owner save (or any later save) stops the repair.
 */
async function restoreImportNarrowed(tx: Tx, ws: WorkspaceId, s: Extract<Subject, { kind: "grant" }>, seed: string[]): Promise<string[] | undefined> {
  const replaced = new Set(legacyWriteReplacements(s.connection, seed));
  if (!replaced.size) return undefined;
  const { rows: currentRows } = await tx.query("select tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3", [ws, s.agent, s.connection]);
  const current = currentRows.map((r) => z.object({ tool: z.string() }).parse(r).tool);
  const missing = seed.filter((tool) => replaced.has(tool) && !current.includes(tool));
  return missing.length ? [...current, ...missing].sort() : undefined;
}

/**
 * The loader's one way to write a manifest value (Decision 3): it records the value as the subject's seeded default and
 * writes the home table only while nobody has saved the subject.
 */
export async function seedDefault(tx: Tx, ws: WorkspaceId, s: Subject, value: unknown, ctx?: KindCtx): Promise<"written" | "kept"> {
  // A setting's default is its declaration's, never a stored row.
  if (kindOf(s).stored !== "home") throw new Error(`seedDefault: ${s.kind} defaults come from declarations`);
  const key = subjectKey(s);
  const [locked] = [...(await lockAll(tx, ws, [key])).values()];
  await tx.query("update core.subject_revs set seeded = $3 where workspace_id = $1 and subject_key = $2", [ws, key, JSON.stringify(value ?? null)]);
  if (locked?.overridden) {
    // A grant the cutover import last wrote gets back the manifest's replacement tools for a legacy write kind; any later
    // save, the owner's included, is kept as it is. Recorded as a revision, so an editor's stale save is refused.
    if (s.kind === "grant" && ctx) {
      const seed = z.array(z.string()).safeParse(value);
      if (seed.success && (await lastVia(tx, ws, key)) === "import") {
        const next = await restoreImportNarrowed(tx, ws, s, seed.data);
        if (next) {
          const repaired = await save(tx, ws, { changes: [{ subject: s, value: next, base: locked.rev }], by: { kind: "system" }, authority: "owner", via: "import" }, ctx);
          return "kind" in repaired ? "kept" : "written";
        }
      }
    }
    return "kept";
  }
  await kindOf(s).write(tx, ws, s, s.kind === "module" ? ModuleValue.parse(value) : value);
  return "written";
}

type ReadRow = { subject: Subject; key: string; value: unknown; default?: unknown; rev: number; overridden: boolean };

/** Current values: every declared setting when no subjects are named. */
export async function read(tx: Tx, ws: WorkspaceId, subjects: Subject[] | undefined, ctx: KindCtx): Promise<ReadRow[]> {
  const list: Subject[] = subjects ?? ctx.catalog.all().map(([key]) => ({ kind: "setting", key }));
  const keys = list.map(subjectKey);
  const { rows } = await tx.query("select subject_key, rev, overridden, seeded from core.subject_revs where workspace_id = $1 and subject_key = any($2)", [ws, keys]);
  const revs = new Map(rows.map((r) => [z.string().parse(r.subject_key), Rev.parse(r)]));
  const out: ReadRow[] = [];
  for (const s of list) {
    const key = subjectKey(s);
    const l = revs.get(key) ?? { rev: 0, overridden: false, seeded: null };
    const cur = await current(tx, ws, s, l, ctx);
    if (!cur) continue;
    const dflt = s.kind === "setting" ? ctx.catalog.decl(s.key)?.decl.default : l.seeded;
    out.push({ subject: s, key, value: cur.value, ...(dflt !== undefined && dflt !== null ? { default: dflt } : {}), rev: l.rev, overridden: !cur.inherited });
  }
  return out;
}

const RevisionRow = z.object({ id: z.string(), seq: z.coerce.number(), by: Actor, via: z.string(), undoes: z.string().nullable(), host_state: z.string().nullable(), at: z.date(), changes: z.array(z.object({ subject_key: z.string(), before: z.unknown(), after: z.unknown() })) });
type RevisionRow = z.infer<typeof RevisionRow>;

/** The newest revisions, optionally of one subject or of any of `subjects`, for the Board's history and Undo. */
export async function revisions(tx: Tx, ws: WorkspaceId, o: { subject?: string; subjects?: string[]; limit: number }): Promise<RevisionRow[]> {
  const { rows } = await tx.query(
    `select r.id, r.seq, r.by, r.via, r.undoes, r.host_state, r.at,
            (select json_agg(json_build_object('subject_key', c.subject_key, 'before', c.before, 'after', c.after)) from core.revision_changes c where c.workspace_id = r.workspace_id and c.revision_id = r.id) as changes
     from core.revisions r where r.workspace_id = $1
       and ($2::text is null or exists (select 1 from core.revision_changes c where c.workspace_id = r.workspace_id and c.revision_id = r.id and c.subject_key = $2))
       and ($4::text[] is null or exists (select 1 from core.revision_changes c where c.workspace_id = r.workspace_id and c.revision_id = r.id and c.subject_key = any($4)))
     order by r.seq desc limit $3`,
    [ws, o.subject ?? null, Math.min(Math.max(o.limit, 1), 200), o.subjects ?? null],
  );
  return rows.map((r) => RevisionRow.parse(r));
}

/**
 * Each subject's host apply state: that of the newest revision that changed it (or of the failed one it undid), with a
 * failure's reason. `waiting_updater`
 * is a pending state while no updater has ever settled a revision here (none wired, or none has answered yet).
 */
export async function hostStates(tx: Tx, ws: WorkspaceId, subjects: string[]): Promise<Map<string, { state: string | null; detail: string | null }>> {
  const { rows } = await tx.query(
    // A failed apply's automatic undo is the newest revision, so the failure and its reason come from what it undid.
    `select distinct on (c.subject_key) c.subject_key,
       case when u.host_state = 'failed' then 'failed' else r.host_state end as host_state,
       case when u.host_state = 'failed' then u.host_detail else r.host_detail end as host_detail,
       exists (select 1 from core.revisions x where x.workspace_id = $1 and x.host_state in ('applied', 'failed')) as acked
     from core.revision_changes c
     join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id
     left join core.revisions u on u.workspace_id = r.workspace_id and u.id = r.undoes
     where c.workspace_id = $1 and c.subject_key = any($2) order by c.subject_key, r.seq desc`,
    [ws, subjects],
  );
  const Row = z.object({ subject_key: z.string(), host_state: z.string().nullable(), host_detail: z.string().nullable(), acked: z.boolean() });
  return new Map(rows.map((x) => Row.parse(x)).map((r) => [r.subject_key, { state: r.host_state === "pending" && !r.acked ? "waiting_updater" : r.host_state, detail: r.host_detail }]));
}
