import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { symmetricDecrypt } from "better-auth/crypto";
import pg from "pg";
import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import { canRefresh, connectionDir, StoredToken } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import { census } from "./census.ts";
import { legacyReaders, NO_CONSUMER, translatedPosition } from "./cursors.ts";
import { withSqlite, type LegacySources } from "./legacy.ts";
import type { CarriedState } from "./credentials.ts";
import { KIND } from "./idmap.ts";
import { DROP_REASONS } from "./map.ts";
import { companies } from "./tasks.ts";
import { GrantsJson, instanceDir, legacyConnections, legacyOffered, newInCore, ownerGrants, readJson, renamed } from "./settings.ts";
import { warehouseDiff } from "./warehouse.ts";
import { STEPS } from "./import.ts";
import { runProblems } from "./runs.ts";
import { LEGACY_VAPID, Vapid } from "./vault.ts";

// Verification (plan Task 8): the checks that run against the quiesced legacy stores, before the core opens. Each check
// is one function returning the problems it found, each naming its row; a check that throws fails by name too, so nothing
// passes by not running. No vendor call and no refresh happens here.
//
// Only a few checks stop the move (`stop`): the owner could not sign in, an agent could do more than legacy let it, something legacy
// already handled would be done again, or a source would reuse a number its readers have passed. Whatever else is wrong is recorded and Aiden's follow-up task names it (finish.ts):
// legacy's data stays on the server, and a move that rolls back over one row helps nobody.

export type VerifyCheck = { name: string; ok: boolean; stop: boolean; detail: string };
/** `ok`: no check that stops the move failed. */
export type VerifyReport = { ok: boolean; checks: VerifyCheck[] };
/**
 * What verification reads besides the stores: the new vault (the TOTP key, the credentials), the clock, and each carried
 * sign-in as the held kernel holds it (bound and probed through its module host: `credentialsCheck` over the control socket).
 */
export type VerifyDeps = { vault?: { get(name: string): string | undefined }; now?: () => Date; carried?: () => Promise<CarriedState[]> };

const AUTH = "data/kernel/auth/auth.db";
const KERNEL = "data/kernel/kernel.db";
const EVENTS = "data/kernel/events.db";
const PUSH = "data/modules/channel-push/push/push.sqlite";
const PAIRING = "data/modules/slack/slack-live/slack-live.sqlite";
// The steps whose counts are exactly one legacy row to one imported or dropped row, each drop for a reason on the allow-list.
// Every other step (and each kind a step reports) may carry more than it read (a default it also wrote), never less.
const ROW_FOR_ROW = ["pre.warehouse", "final.identity", "final.agents", "final.tasks", "tail.events", "tail.routing", "tail.readers", "tail.scopes", "tail.warehouse", "tail.runs"];
const MAX_LISTED = 20;

type Ctx = { store: Store; ws: WorkspaceId; src: LegacySources; deps: VerifyDeps; rows<T>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<T[]> };
type Check = (c: Ctx) => Promise<string[]>;

const Id = z.object({ id: z.string() });
const Pair = z.object({ a: z.string(), b: z.string() });
const Num = z.object({ n: z.coerce.number() });
const Count = z.object({ legacy: z.number(), imported: z.number(), dropped: z.record(z.string(), z.number()) });
const Counts = z.record(z.string(), Count.extend({ kinds: z.record(z.string(), Count).optional() }));

/** Whether one count accounts for every legacy row it read: carried (written or matched) or skipped with a reason. */
function unaccounted(name: string, n: z.infer<typeof Count>, exact: boolean): string[] {
  const dropped = Object.values(n.dropped).reduce((a, b) => a + b, 0);
  if (exact && n.legacy !== n.imported + dropped) return [`${name}: legacy ${n.legacy} is not imported ${n.imported} + dropped ${dropped}`];
  return n.legacy > n.imported + dropped ? [`${name}: read ${n.legacy} legacy rows and accounted for ${n.imported + dropped} (carried ${n.imported}, skipped ${dropped}): ${n.legacy - n.imported - dropped} lost`] : [];
}

// Every import step completed and accounted for every legacy row it read, each kind it reports too: carried, or skipped with a
// reason the report lists. The row-for-row steps balance exactly, with only decided drop reasons.
const counts: Check = async (c) => {
  const runs = await c.rows(z.object({ stage: z.string(), counts: Counts }), "select stage, counts from cutover.runs where workspace_id = $1 and ended_at is not null order by started_at", [c.ws]);
  // A step run again (`only`) replaces its earlier counts; a step that never completed is a problem.
  const latest = new Map<string, z.infer<typeof Counts>[string]>();
  for (const r of runs) for (const [step, n] of Object.entries(r.counts)) latest.set(`${r.stage}.${step}`, n);
  const problems: string[] = [];
  for (const name of new Set(STEPS.map((s) => `${s.stage}.${s.name}`))) {
    const n = latest.get(name);
    if (!n) {
      problems.push(`${name}: never completed`);
      continue;
    }
    const exact = ROW_FOR_ROW.includes(name);
    problems.push(...unaccounted(name, n, exact));
    for (const [kind, k] of Object.entries(n.kinds ?? {})) problems.push(...unaccounted(`${name} ${kind}`, k, false));
    if (exact) for (const why of Object.keys(n.dropped)) if (!DROP_REASONS.includes(why)) problems.push(`${name}: drop reason "${why}" is not on the allow-list`);
  }
  return problems;
};

const MAPPED: Record<string, string> = { user: "core.users", agent: "core.agents", task: "core.tasks", comment: "core.comments", attachment: "core.attachments", summons: "core.summon_claims", reader: "core.subscriptions" };
const pcName = (c: Ctx) => pg.escapeIdentifier(c.src.pcSchema);

// Core's foreign keys hold every reference between its own rows; what they cannot see is the map from legacy ids: every
// mapped id resolves, and every carried comment, attachment and parent sits where its legacy row did.
const references: Check = async (c) => {
  const problems: string[] = [];
  for (const [kind, table] of Object.entries(MAPPED)) {
    const gone = await c.rows(Id, `select m.legacy_id as id from cutover.idmap m where m.workspace_id = $1 and m.kind = $2 and not exists (select 1 from ${table} t where t.workspace_id = m.workspace_id and t.id::text = m.new_id)`, [c.ws, kind]);
    problems.push(...gone.map((g) => `${kind} ${g.id}: its new row is missing`));
  }
  const mapped = new Map((await c.rows(z.object({ kind: z.string(), legacy_id: z.string(), new_id: z.string() }), "select kind, legacy_id, new_id from cutover.idmap where workspace_id = $1 and kind in ('task', 'comment', 'attachment')", [c.ws])).map((r) => [`${r.kind}:${r.legacy_id}`, r.new_id]));
  // Each table read once into a map (one query per row took minutes on a real install, inside the freeze).
  const Owner = z.object({ id: z.string(), owner: z.string().nullable() });
  const owners = async (sql: string) => new Map((await c.rows(Owner, sql, [c.ws])).map((r) => [r.id, r.owner]));
  const on = async (kind: "comment" | "attachment", table: string, legacy: { id: string; issue: string }[]) => {
    const taskOf = await owners(`select id::text as id, task_id::text as owner from ${table} where workspace_id = $1`);
    for (const l of legacy) {
      const task = mapped.get(`task:${l.issue}`);
      const row = mapped.get(`${kind}:${l.id}`);
      if (!task) continue;
      if (!row) problems.push(`${kind} ${l.id}: not imported`);
      else if (taskOf.get(row) !== task) problems.push(`${kind} ${l.id}: not on the task its legacy row was on`);
    }
  };
  // Every issue of the instance's own company is carried (archived companies are the documented drop).
  const { active } = await companies({ owner: c.store, src: c.src });
  for (const i of await c.rows(Id, `select id::text as id from ${pcName(c)}.issues where company_id = $1`, [active.id])) if (!mapped.has(`task:${i.id}`)) problems.push(`task ${i.id}: not imported`);
  const L = z.object({ id: z.string(), issue: z.string() });
  await on("comment", "core.comments", await c.rows(L, `select id::text as id, issue_id::text as issue from ${pcName(c)}.issue_comments where deleted_at is null`));
  await on("attachment", "core.attachments", await c.rows(L, `select id::text as id, issue_id::text as issue from ${pcName(c)}.issue_attachments`));
  const parentOf = await owners("select id::text as id, parent_id::text as owner from core.tasks where workspace_id = $1");
  for (const p of await c.rows(Pair, `select id::text as a, parent_id::text as b from ${pcName(c)}.issues where parent_id is not null`)) {
    const [task, parent] = [mapped.get(`task:${p.a}`), mapped.get(`task:${p.b}`)];
    if (task && parent && parentOf.get(task) !== parent) problems.push(`task ${p.a}: not under its legacy parent`);
  }
  return problems;
};

// One owner who is the legacy owner, signable with the copied secret, with no session; grants never widen.
const permissions: Check = async (c) => {
  const problems: string[] = [];
  const legacy = await withSqlite(c.src.root, [AUTH], async (dbs) => ({
    owners: dbs.get(AUTH)?.rows(Id, `select id from "user" where owner = 1`) ?? [],
    passwords: dbs.get(AUTH)?.rows(z.object({ id: z.string(), password: z.string() }), `select userId as id, password from account where providerId = 'credential' and password is not null and accountId = userId`) ?? [],
  }));
  const owners = await c.rows(Id, "select id::text as id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null", [c.ws]);
  const legacyOwner = legacy.owners[0];
  if (owners.length !== 1 || legacy.owners.length !== 1 || !legacyOwner) problems.push(`owner: ${owners.length} in the new core and ${legacy.owners.length} marked in legacy, expected one of each`);
  else {
    const [mapped] = await c.rows(Id, "select new_id as id from cutover.idmap where workspace_id = $1 and kind = 'user' and legacy_id = $2", [c.ws, legacyOwner.id]);
    if (mapped?.id !== owners[0]?.id) problems.push(`owner: ${owners[0]?.id} is not the legacy owner ${legacyOwner.id}`);
    problems.push(...(await signInProblems(c, owners[0]?.id ?? "", legacy.passwords.find((p) => p.id === legacyOwner.id)?.password)));
  }
  problems.push(...(await c.rows(Id, `select id::text as id from auth.session`)).map((s) => `session ${s.id}: sessions are not carried`));
  problems.push(...(await grantProblems(c)));
  return problems;
};

// Every phone and paired chat identity legacy had is carried: a lost one is subscribed or paired again.
const devices: Check = async (c) => {
  const problems: string[] = [];
  const legacy = await withSqlite(c.src.root, [PUSH, PAIRING], async (dbs) => ({
    devices: dbs.get(PUSH)?.rows(z.object({ id: z.string(), endpoint: z.string(), p256dh: z.string(), auth: z.string() }), "select id, endpoint, p256dh, auth from device") ?? [],
    paired: dbs.get(PAIRING)?.rows(z.object({ user_id: z.string() }), "select user_id from pair_owner").map((p) => p.user_id) ?? [],
  }));
  // By subscription id, never printing key material.
  const have = new Map((await c.rows(z.object({ endpoint: z.string(), p256dh: z.string(), auth: z.string() }), "select endpoint, p256dh, auth from core.push_subscriptions where workspace_id = $1", [c.ws])).map((r) => [r.endpoint, r]));
  for (const d of legacy.devices) {
    const got = have.get(d.endpoint);
    if (!got) problems.push(`web push ${d.id}: no subscription in the new core`);
    else if (got.p256dh !== d.p256dh || got.auth !== d.auth) problems.push(`web push ${d.id}: its keys differ from legacy`);
  }
  const principals = new Set((await c.rows(Id, "select identity as id from core.connection_owners where workspace_id = $1", [c.ws])).map((r) => r.id));
  problems.push(...legacy.paired.filter((p) => !principals.has(p)).map((p) => `channel pairing ${p}: no paired owner with that identity`));
  return problems;
};

// The imported owner signs in as the legacy owner did: the same password hash, an enrolled authenticator that is verified
// and decrypts with the vault's `auth_secret`.
async function signInProblems(c: Ctx, user: string, legacyPassword: string | undefined): Promise<string[]> {
  const [account] = await c.rows(z.object({ password: z.string().nullable() }), `select password from auth.account where "userId"::text = $1 and "providerId" = 'credential'`, [user]);
  const [factor] = await c.rows(z.object({ secret: z.string(), verified: z.boolean().nullable(), enabled: z.boolean() }), `select f.secret, f.verified, u.two_factor_enabled as enabled from auth.two_factor f join core.users u on u.id = f."userId" where f."userId"::text = $1`, [user]);
  const problems: string[] = [];
  if (!account?.password || account.password !== legacyPassword) problems.push(`password: owner ${user}'s credential is missing or differs from legacy`);
  if (!factor) return [...problems, `totp: owner ${user} has no authenticator`];
  if (!factor.enabled || factor.verified === false) problems.push(`totp: owner ${user}'s authenticator is not enrolled and verified`);
  const key = c.deps.vault?.get("auth_secret");
  if (!key) problems.push("totp: no auth_secret in the vault");
  else if (!(await symmetricDecrypt({ key, data: factor.secret }).catch(() => ""))) problems.push(`totp: owner ${user}'s secret does not decrypt with the vault's auth_secret`);
  return problems;
}

// Each agent's effective tools on the connections the owner overrode in legacy are no more than its mapped legacy grants.
// Narrower is fine (the import report lists it); wider fails. Every other connection follows the new manifests.
async function grantProblems(c: Ctx): Promise<string[]> {
  const legacy = readJson(join(c.src.root, "config/grants/grants.json"), GrantsJson);
  if (!legacy) return [];
  const known = new Map<string, Set<string>>();
  for (const t of await c.rows(Pair, "select connection as a, tool as b from core.tools where workspace_id = $1", [c.ws])) known.set(t.a, (known.get(t.a) ?? new Set()).add(t.b));
  const connections = legacyConnections(c.src.root, legacy);
  const owners = ownerGrants(c.src.root);
  const offered = legacyOffered(c.src.root);
  const problems: string[] = [];
  for (const g of Object.values(legacy.agents)) {
    const [agent] = await c.rows(Id, "select id::text as id from core.agents where workspace_id = $1 and key = $2", [c.ws, g.key]);
    if (!agent) continue;
    for (const connection of connections) {
      if (!owners.has(`${g.key}\0${connection}`)) continue;
      const allowed = new Set((g.tools[connection] ?? []).flatMap((t) => renamed(connection, t, known) ?? []).map((t) => `${t.connection}.${t.tool}`));
      const effective = await c.rows(Pair, "select connection as a, tool as b from core.grants where workspace_id = $1 and agent_id::text = $2 and connection = $3", [c.ws, agent.id, connection]);
      for (const e of effective) if (!allowed.has(`${e.a}.${e.b}`) && !newInCore(offered, e.a, e.b)) problems.push(`grant ${g.key} ${e.a}.${e.b}: wider than its legacy grants`);
    }
  }
  return problems;
}

// An input is the import's own when its key is an obligation's (a summons' opening words are its claim's), or it sits on
// a task the import made for an obligation (the obligation's task or its child, unless that task was itself imported) or
// that it commented on to hold a line.
const OWNED = `
  with imported as (select new_id::uuid as id from cutover.idmap where workspace_id = $1 and kind = 'task'),
       owed as (select task_id as id from cutover.obligations where workspace_id = $1 and task_id is not null),
       made as (select id from owed union select t.id from core.tasks t where t.workspace_id = $1 and t.parent_id in (select id from owed)),
       selfs as (select id from made except select id from imported),
       held as (select c.task_id as id from core.comments c join core.effects e on e.workspace_id = c.workspace_id and e.ref_id = c.id::text and e.effect_key like 'import:%' where c.workspace_id = $1),
       mine as (select id from selfs union select id from held),
       keyed as (select i.id, i.agent_id, i.task_id from core.inputs i where i.workspace_id = $1 and i.key is not null and exists (
         select 1 from cutover.obligations o where o.workspace_id = $1 and o.key in (i.key, replace(i.key, 'import:summon-ask:', 'import:summons:'))))`;

// Nothing the import wrote acts by itself: every input, queued item and event is owed work or a notice.
const history: Check = async (c) => {
  const problems: string[] = [];
  const inputs = await c.rows(Id, `${OWNED} select i.id::text as id from core.inputs i where i.workspace_id = $1 and i.id not in (select id from keyed) and i.task_id not in (select id from mine)`, [c.ws]);
  problems.push(...inputs.map((i) => `input ${i.id}: no obligation owns it`));
  const queued = await c.rows(Id, `${OWNED} select p.task_id::text as id from core.pending p where p.workspace_id = $1 and p.revision > p.acked and p.task_id not in (select id from mine) and not exists (select 1 from keyed k where k.agent_id = p.agent_id and k.task_id = p.task_id)`, [c.ws]);
  problems.push(...queued.map((p) => `task ${p.id}: queued with no obligation`));
  // Imported events carry their route; the rest are owner notices, settings revisions, the carried sign-ins' own records (the
  // router reads them after reopen), the Board's own Today refresh (its timer runs in the held kernel) and the import's own self-tasks.
  const events = await c.rows(Pair, `${OWNED} select l.position::text as a, l.kind as b from events.log l where l.workspace_id = $1 and l.source <> 'import' and l.kind not in ('settings.changed', 'module.changed', 'connection.account', 'connection.status', 'wake.set')
    and not exists (select 1 from core.event_routes r where r.workspace_id = l.workspace_id and r.position = l.position)
    and not (l.kind = 'board.today' and l.source = 'core')
    and not (l.kind in ('task.created', 'task.waiting_owner') and l.task_id in (select id from selfs))
    and not (l.kind = 'comment.added' and (l.body->>'comment') in (select e.ref_id from core.effects e where e.workspace_id = $1 and e.effect_key like 'import:%' and e.ref_id is not null))`, [c.ws]);
  problems.push(...events.map((e) => `event ${e.a} (${e.b}): not an imported event, a notice, a held line or a self-task's`));
  return problems;
};

// No write runs on an approval the import could not prove covers it.
const approvals: Check = async (c) =>
  (await c.rows(Id, "select w.effect_key as id from core.writes w join core.decisions d on d.workspace_id = w.workspace_id and d.write_id = w.id where w.workspace_id = $1 and w.origin->>'kind' = 'import' and d.state = 'approved' and coalesce(w.origin->'request'->>'carried', '') <> 'true'", [c.ws])).map((w) => `${w.id}: an approval carried without proof`);

const WRITE_STATE: Record<string, string> = { delivery: "unknown", decision: "awaiting_decision", resume: "intent", review: "intent" };

// Every owed legacy row has its obligation, counted per store and state like the census; each wake and write is where its
// state says; each reconcile reached the owner.
const obligations: Check = async (c) => {
  const problems: string[] = [];
  const held = await c.rows(z.object({ store: z.string(), state: z.string(), n: z.coerce.number() }), "select store, legacy_state as state, count(*) as n from cutover.obligations where workspace_id = $1 group by 1, 2", [c.ws]);
  for (const o of (await census(c.src)).obligations) {
    const n = held.find((h) => h.store === o.store && h.state === o.state)?.n ?? 0;
    // The census reads the lease clock now, the import read it then: a notice in flight at the import may have lapsed since.
    const inFlight = o.state === "owner_notify.unsent" ? (held.find((h) => h.store === o.store && h.state === "owner_notify.in_flight")?.n ?? 0) : 0;
    if (o.count < n || o.count > n + inFlight) problems.push(`${o.store} ${o.state}: legacy has ${o.count}, obligations ${n}`);
  }
  const keys = new Set((await c.rows(Id, "select key as id from cutover.obligations where workspace_id = $1", [c.ws])).map((o) => o.id));
  const wakes = await withSqlite(c.src.root, [KERNEL], async (dbs) => dbs.get(KERNEL)?.rows(z.object({ key: z.string() }), "select key from wakes where state in ('open', 'claimed')") ?? []);
  problems.push(...wakes.filter((w) => !keys.has(`import:wake:${w.key}`)).map((w) => `wake ${w.key}: no obligation`));
  problems.push(
    ...(await c.rows(Id, "select o.key as id from cutover.obligations o where o.workspace_id = $1 and o.disposition = 'imported' and o.key like 'import:wake:%' and not exists (select 1 from core.wakes w where w.workspace_id = o.workspace_id and w.key = o.key)", [c.ws])).map((w) => `${w.id}: its wake is missing`),
  );
  const writes = await c.rows(Pair, "select o.key as a, coalesce(o.payload->>'plan', '') || ':' || coalesce(w.state, '') as b from cutover.obligations o left join core.writes w on w.workspace_id = o.workspace_id and w.effect_key = o.key where o.workspace_id = $1 and o.disposition = 'imported' and o.payload ? 'plan'", [c.ws]);
  for (const w of writes) {
    const [plan = "", state = ""] = w.b.split(":");
    if (WRITE_STATE[plan] !== state) problems.push(`${w.a}: a ${plan} write should be ${WRITE_STATE[plan] ?? "known"}, it is ${state || "missing"}`);
  }
  problems.push(
    ...(await c.rows(Id, "select o.key as id from cutover.obligations o where o.workspace_id = $1 and o.disposition = 'reconcile' and not exists (select 1 from events.log l where l.workspace_id = o.workspace_id and l.source = 'import' and l.source_id = substr(o.key, 8))", [c.ws])).map((o) => `${o.id}: the owner was not told`),
  );
  return problems;
};

// A held original is never routed for delivery and a hand-back copy is released: the router's decision legacy already made.
// An event that shares its position with another was dropped on import and has no route of its own.
async function routeProblems(c: Ctx): Promise<string[]> {
  const events = await withSqlite(c.src.root, [EVENTS], async (dbs) => dbs.get(EVENTS)?.rows(z.object({ seq: z.number(), held: z.number(), release: z.string() }), "select seq, held, release from events where held = 1 or release = 'reoffer'") ?? []);
  const routes = new Map((await c.rows(z.object({ seq: z.coerce.number(), route: z.string() }), "with once as (select position from cutover.seqmap where workspace_id = $1 group by position having count(*) = 1) select m.legacy_seq as seq, r.route from cutover.seqmap m join once o on o.position = m.position join core.event_routes r on r.workspace_id = m.workspace_id and r.position = m.position where m.workspace_id = $1", [c.ws])).map((r) => [r.seq, r.route]));
  return events.flatMap((e) => {
    const route = routes.get(e.seq);
    if (route === undefined) return [];
    return e.release === "reoffer" ? (route === "released" ? [] : [`event ${e.seq}: a hand-back copy routed as ${route}`]) : route === "deliver" ? [`event ${e.seq}: a held original routed for delivery`] : [];
  });
}

/** Each legacy reader against the subscription that carries it: none, or a position other than its checkpoint's. */
async function readerDrift(c: Ctx): Promise<{ behind: string[]; other: string[] }> {
  const out: { behind: string[]; other: string[] } = { behind: [], other: [] };
  const readers = legacyReaders(c.src.root);
  // A reader the import listed as having no consumer in the new core carries no position.
  const unread = new Set((await c.rows(z.object({ ref: z.string() }), "select ref from cutover.report where workspace_id = $1 and kind = 'reader' and why = $2", [c.ws, NO_CONSUMER])).map((r) => r.ref));
  for (const r of readers?.readers ?? []) {
    if (unread.has(r.reader)) continue;
    const [sub] = await c.rows(Pair, "select m.new_id as a, s.position::text as b from cutover.idmap m join core.subscriptions s on s.workspace_id = m.workspace_id and s.id::text = m.new_id where m.workspace_id = $1 and m.kind = 'reader' and m.legacy_id = $2", [c.ws, r.reader]);
    const want = await c.store.tx((tx) => translatedPosition(tx, c.ws, r.acked, readers ?? { pruned: 0, tailSeq: 0 }));
    if (!sub) out.other.push(`reader ${r.reader}: no subscription carries it`);
    else if (BigInt(sub.b) !== want.position) (BigInt(sub.b) < want.position ? out.behind : out.other).push(`reader ${r.reader}: subscription at ${sub.b}, its checkpoint ${r.acked} translates to ${want.position}`);
  }
  return out;
}

// Nothing legacy already handled is handled again: no reader behind its checkpoint, no held original up for delivery, and the
// router past every imported event.
const repeats: Check = async (c) => {
  const problems = [...(await readerDrift(c)).behind, ...(await routeProblems(c))];
  const [routed] = await c.rows(Num, "select coalesce(max(position), 0) as n from core.event_routes where workspace_id = $1", [c.ws]);
  const [router] = await c.rows(Num, "select coalesce(min(position), -1) as n from core.subscriptions where workspace_id = $1 and owner_kind = 'router'", [c.ws]);
  if ((router?.n ?? -1) < (routed?.n ?? 0)) problems.push(`router: at ${router?.n ?? "no position"}, behind the imported event ${routed?.n ?? 0}`);
  return problems;
};

// No copied row is past its sequence: a source would hand out a number again, and its readers would miss the change.
const sequence: Check = async (c) => {
  const problems: string[] = [];
  const [seq] = await c.rows(Num, "select coalesce((select last_value from pg_sequences where schemaname = 'src_meta' and sequencename = 'seq'), 0) as n");
  // A table copied from legacy keeps legacy's shape (no workspace_id): all its rows are this workspace's.
  const Seq = z.object({ id: z.string(), scoped: z.boolean() });
  const seqTables = `select s.table_schema || '.' || s.table_name as id, exists (select 1 from information_schema.columns w where w.table_schema = s.table_schema and w.table_name = s.table_name and w.column_name = 'workspace_id') as scoped
    from information_schema.columns s join information_schema.tables t on t.table_schema = s.table_schema and t.table_name = s.table_name and t.table_type = 'BASE TABLE'
    where s.column_name = 'seq' and s.table_schema ~ '^src_[a-z0-9_]+$' and s.table_schema <> 'src_meta'`;
  for (const t of await c.rows(Seq, seqTables)) {
    const table = t.id.split(".").map((p) => pg.escapeIdentifier(p)).join(".");
    const [max] = await c.rows(Num, `select coalesce(max(seq), 0) as n from ${table}${t.scoped ? " where workspace_id = $1" : ""}`, t.scoped ? [c.ws] : []);
    if ((max?.n ?? 0) > (seq?.n ?? 0)) problems.push(`${t.id}: seq ${max?.n} is past src_meta.seq ${seq?.n}`);
  }
  return problems;
};

// Positions never pass the head, each imported event has its route, and a live account has its scopes.
const offsets: Check = async (c) => {
  const problems: string[] = (await readerDrift(c)).other;
  const [head] = await c.rows(Num, "select coalesce((select position from events.heads where workspace_id = $1), 0) as n", [c.ws]);
  problems.push(...(await c.rows(Id, "select id::text as id from core.subscriptions where workspace_id = $1 and position > $2", [c.ws, head?.n ?? 0])).map((s) => `subscription ${s.id}: position is past the head ${head?.n ?? 0}`));
  problems.push(...(await c.rows(Id, "select distinct m.position::text as id from cutover.seqmap m where m.workspace_id = $1 and m.position > 0 and not exists (select 1 from core.event_routes r where r.workspace_id = m.workspace_id and r.position = m.position)", [c.ws])).map((e) => `event ${e.id}: imported without a route`));
  problems.push(...(await c.rows(Pair, "select a.source as a, a.account as b from core.source_accounts a where a.workspace_id = $1 and a.live and not exists (select 1 from core.source_scopes s where s.workspace_id = a.workspace_id and s.source = a.source and s.account = a.account)", [c.ws])).map((a) => `account ${a.a}/${a.b}: live with no scopes`));
  return problems;
};

// Every carried table equals legacy, read from the quiesced warehouse.
const warehouse: Check = async (c) => (await warehouseDiff(c.store, c.ws, c.src.warehouseUrl)).map((d) => (d.missing < 0 ? `${d.table}: no such table in the new core` : `${d.table}: ${d.missing} missing, ${d.changed} changed, ${d.extra} extra rows`));

// Every account the new core holds has a token in the vault that parses and is live or can be refreshed (the runtime's own rule).
const credentials: Check = async (c) => {
  const vault = c.deps.vault;
  if (!vault) return ["credentials: no vault to read"];
  const now = (c.deps.now ?? (() => new Date()))().getTime();
  const problems: string[] = [];
  for (const a of await c.rows(Pair, "select connection as a, account as b from core.connection_accounts where workspace_id = $1", [c.ws])) {
    const raw = vault.get(`${connectionDir(c.ws, a.a)}/${a.b}.json`);
    const token = (() => {
      try {
        return raw ? StoredToken.safeParse(JSON.parse(raw)) : undefined;
      } catch {
        return undefined;
      }
    })();
    if (!token?.success) problems.push(`${a.a}/${a.b}: ${raw ? "its credential does not parse" : "no credential in the vault"}`);
    else if (token.data.expires_at !== undefined && token.data.expires_at <= now && !canRefresh(token.data)) problems.push(`${a.a}/${a.b}: its credential expired and cannot be refreshed`);
  }
  // Every sign-in the import carried: its account and bound token are there, and its health read answers where it was probed.
  // One legacy itself had signed out is named to connect again in the report instead.
  const carried = await c.rows(Id, "select new_id as id from cutover.idmap where workspace_id = $1 and kind = $2", [c.ws, KIND.credential]);
  if (carried.length) {
    if (!c.deps.carried) problems.push("credentials: no kernel to check the carried sign-ins");
    else {
      const named = new Set((await c.rows(Id, "select ref as id from cutover.report where workspace_id = $1 and kind in ('connection', 'primer_carried')", [c.ws])).map((r) => r.id));
      const states = await c.deps.carried();
      for (const want of carried) if (!states.some((s) => `${s.connection}/${s.account}` === want.id)) problems.push(`${want.id}: carried, and the kernel does not hold it`);
      for (const s of states) {
        const ref = `${s.connection}/${s.account}`;
        if (s.problem) problems.push(`${ref}: ${s.problem}`);
        else if (s.probe !== "ok" && s.probe !== "skipped" && !named.has(ref)) problems.push(`${ref}: ${s.probe}`);
      }
    }
  }
  // Every carried phone subscribed with legacy's VAPID key pair: the vault holds that same pair, or every push is refused.
  const legacyVapid = join(c.src.root, LEGACY_VAPID);
  if (existsSync(legacyVapid)) {
    const want = z.object({ publicKey: z.string(), privateKey: z.string() }).parse(JSON.parse(readFileSync(legacyVapid, "utf8")));
    const raw = vault.get("vapid.json");
    const have = (() => {
      try {
        return raw ? Vapid.safeParse(JSON.parse(raw)) : undefined;
      } catch {
        return undefined;
      }
    })();
    if (!have?.success) problems.push(`web push: ${raw ? "the vault's vapid.json does not parse" : "no vapid.json in the vault"}`);
    else if (have.data.publicKey !== want.publicKey || have.data.privateKey !== want.privateKey) problems.push("web push: the vault's VAPID key pair is not legacy's, so every carried phone's pushes would be refused");
  }
  return problems;
};

// Every app secret the import carried is in the new vault, and every carried shared host is the app's on the gate's row.
const apps: Check = async (c) => {
  const problems: string[] = [];
  const secrets = await c.rows(Id, "select new_id as id from cutover.idmap where workspace_id = $1 and kind = $2", [c.ws, KIND.app_secret]);
  if (secrets.length && !c.deps.vault) problems.push("apps: no vault to read");
  for (const s of secrets) if (c.deps.vault && c.deps.vault.get(s.id) === undefined) problems.push(`${s.id}: carried, and the new vault does not hold it`);
  const shares = await c.rows(Pair, "select i.legacy_id as a, i.new_id as b from cutover.idmap i where i.workspace_id = $1 and i.kind = $2", [c.ws, KIND.app_share]);
  for (const s of shares) {
    const [row] = await c.rows(z.object({ host: z.string().nullable() }), "select host from core.app_access where workspace_id = $1 and app = $2", [c.ws, s.a]);
    if (row?.host !== s.b) problems.push(`${s.a}: shared at ${s.b} in legacy, and the gate's row ${row?.host ? `names ${row.host}` : "names no host"}`);
  }
  return problems;
};

// Every finished legacy run in the window is an attempt (or listed as not carried), and none of them is still running.
const runs: Check = async (c) => runProblems(c.store, c.ws, c.src.root, c.src.pcSchema);

// The owner's profile and standing decisions the staged instance holds are in the core's `owner_profile`, whole.
// A staged copy with no profile is a legacy instance that had none.
const profile: Check = async (c) => {
  const dir = instanceDir(c.src.root);
  const file = dir ? join(dir, "owner/profile.md") : undefined;
  if (!file || !existsSync(file)) return [];
  const [row] = await c.rows(z.object({ value: z.unknown() }), "select value from core.settings where workspace_id = $1 and key = 'owner_profile'", [c.ws]);
  const held = z.string().catch("").parse(row?.value);
  return held === readFileSync(file, "utf8") ? [] : ["owner_profile: the core does not hold the instance's profile (its owner decisions and text) as staged"];
};

// Every legacy store and value is one the import's map names: one it doesn't was carried by nobody.
const stores: Check = async (c) => (await census(c.src)).unclassified.map((u) => `${u.store} ${u.table}: ${u.why ?? "not in the import's map"}`);

// What stops the move first, then what is only recorded.
const CHECKS: { name: string; check: Check; stop: boolean }[] = [
  ...Object.entries({ permissions, approvals, repeats, sequence }).map(([name, check]) => ({ name, check, stop: true })),
  ...Object.entries({ counts, references, devices, history, obligations, offsets, warehouse, credentials, apps, runs, profile, census: stores }).map(([name, check]) => ({ name, check, stop: false })),
];

/**
 * Runs every check against the imported core and the frozen legacy stores. `store` is the owner store: the checks read
 * the cutover and auth schemas and the warehouse tables.
 */
export async function verifyImport(store: Store, src: LegacySources, deps: VerifyDeps = {}): Promise<VerifyReport> {
  const ws = await store.pool.query("select id from core.workspaces").then((r) => (r.rows.length === 1 ? WorkspaceId.parse(r.rows[0]?.id) : undefined));
  if (!ws) return { ok: false, checks: [{ name: "workspace", ok: false, stop: true, detail: "the verification needs exactly one workspace" }] };
  const ctx: Ctx = {
    store, ws, src, deps,
    rows: async (schema, sql, params = []) => (await store.pool.query(sql, params)).rows.map((r) => schema.parse(r)),
  };
  const checks: VerifyCheck[] = [];
  for (const { name, check, stop } of CHECKS) {
    const problems = await check(ctx).catch((e: unknown) => [`${e instanceof Error ? e.message : String(e)}`]);
    const listed = problems.slice(0, MAX_LISTED).join("; ") + (problems.length > MAX_LISTED ? `; and ${problems.length - MAX_LISTED} more` : "");
    checks.push({ name, ok: problems.length === 0, stop, detail: listed || "ok" });
  }
  return { ok: checks.every((k) => k.ok || !k.stop), checks };
}

/** Writes the report as `verify` rows of `cutover.report`, replacing the last verification's. */
export async function writeVerifyReport(store: Store, report: VerifyReport): Promise<void> {
  await store.tx(async (tx) => {
    const ws = z.string().parse((await tx.query("select id from core.workspaces")).rows[0]?.id);
    await tx.query("delete from cutover.report where workspace_id = $1 and kind = 'verify'", [ws]);
    for (const k of report.checks) await tx.query("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'verify', $2, $3, 'tail')", [ws, k.name, `${k.ok ? "ok" : "failed"}: ${k.detail}`]);
  });
}
