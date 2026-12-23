import { randomUUID } from "node:crypto";
import { z } from "zod";
import { lockHead, NOTICE_EVENT, pagedSince, recordNotice } from "../events/index.ts";
import { refuse, OPEN_TASK, PARKED, STANDING, type AgentId, type AttemptId, type Refusal, type TaskId, type WorkspaceId, log } from "../kinds/index.ts";
import { hasSpendRoom, SPEND_DEFAULTS, taskSpentUsd, TASK_USD, type LimitsOf } from "../policy/index.ts";
import { lockSigninPage, lockSpendPage, type Store, type Tx } from "../store/index.ts";

// What reaches the owner from the fleet is only what the owner alone can do, named by type and checked against live state
// here, never a model's judgement that a call "is theirs" (owner, 2026-12-09: "why do I need to be bothered vs fleet
// steward?"). Everything else is the Fleet Steward's to decide.
//   access: a sign-in, credential, single sign-on or permission on a connection. It holds when the connection is not
//     connected (and no page about it reached the owner since it last worked), reports the named `need`, or the named
//     failing `write` on it is still the latest word on that write.
//     An optional connection holds only for an in-use secret map that worked and is `needs_connect`, or for its module's
//     live `reconnect`/`reinstall` owner action; never for a `problem`, an unused extra, or a failed write.
//   limit: `task_usd` raised for a named task, which must really be at its cap (the day and month limits page the owner from the core).
//   grant: "no agent can do this", checked against the grants and always answered with the way that is not the owner's
//     hands: the agents that hold the tool, a grant proposed through core.change_authority, or a product gap to file.
//   product_bug: a product-bug link the fleet cannot file itself, checked live: the caller holds `github_issue_link` and
//     not `github_product_issue`, and GitHub is not connected or no enabled agent holds `github_product_issue`.
//   security: a secret exposed or an agent outside its grants: an alert only, never a question. Lost data is the fleet's to
//     restore, and disk, host, merge and restore work belongs to the agents that hold those tools.
export const OwnerCall = z.discriminatedUnion("class", [
  z.strictObject({ class: z.literal("access"), connection: z.string().min(1).max(100), need: z.string().min(1).max(200).optional(), write: z.uuid().optional() }),
  z.strictObject({ class: z.literal("limit"), setting: z.enum(["spend_day_usd", "spend_month_usd", "task_usd"]), task: z.number().int().positive().optional() }),
  z.strictObject({ class: z.literal("grant"), connection: z.string().min(1).max(100), tool: z.string().min(1).max(200) }),
  z.strictObject({ class: z.literal("product_bug") }),
  z.strictObject({ class: z.literal("security"), signal: z.enum(["secret_exposed", "outside_grants"]) }),
]);
export type OwnerCall = z.infer<typeof OwnerCall>;

/**
 * What a notice from an owner call is about: the connection and its need, so the digest leaves out what an alert already said.
 * A write-permission page names its write, not the sign-in: it asks for a different fix, so it must not stand in for a lost
 * sign-in's reconnect page.
 */
export const subjectOf = (call: OwnerCall | undefined): string | undefined => {
  if (call?.class !== "access") return undefined;
  return call.write ? `connection:${call.connection}:write:${call.write}` : needSubject(call.connection, call.need);
};
/** The subject of a connection's need notice (or of the connection as a whole). */
export const needSubject = (connection: string, need?: string): string => `connection:${connection}${need ? `:${need}` : ""}`;

const SPEND_LIMIT_REFUSAL = "run was refused: the install's spend limit is reached (raise it in Settings to go on)";
/** What a run refused at the install's spend limit tells the owner: the install's own cap is theirs to raise. */
export const spendLimitNotice = (number: number, agent: string): string =>
  `Task #${number}: ${agent.slice(0, 80)}'s ${SPEND_LIMIT_REFUSAL}`;

/** The subject every install spend-limit owner page carries, with the effective day and month limits appended. */
const SPEND_LIMIT_SUBJECT = "spend-limit";
const SPEND_LIMIT_PREFIX = `${SPEND_LIMIT_SUBJECT}:`;
const SPEND_LIMIT_COOLDOWN_MS = 15 * 60_000;
// A queued page holds the cooldown until notify's two-hour stale-backlog review (STALE_MS) can consolidate it.
const SPEND_LIMIT_QUEUED_MS = 2 * 3_600_000;
const SPEND_LIMIT_TEXT = new RegExp(`^Task #\\d+: .*'s ${SPEND_LIMIT_REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const SPEND_LIMIT_TEXT_LIKE = `%${SPEND_LIMIT_REFUSAL}`;
const isSpendLimitNotice = (subject: string | null, text: string): boolean =>
  subject !== null ? subject.startsWith(SPEND_LIMIT_PREFIX) : SPEND_LIMIT_TEXT.test(text);

/**
 * Whether a page about `subject` is still on its way: a queued notice, or a `notice.owner` event intake has not queued
 * yet. Only pages newer than `since` count, so a stale row cannot suppress the cooldown forever.
 */
async function outstandingSpendPage(tx: Tx, ws: WorkspaceId, subject: string, since: Date): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 from core.notices
      where workspace_id = $1 and subject = $2 and state = 'queued' and created_at >= $3
        and (kind in ('alert', 'decision') or questions is not null)
     union all
     select 1 from events.log e
      where e.workspace_id = $1 and e.kind = $4 and e.body->>'subject' = $2 and e.at >= $3
        and (e.body->>'kind' in ('alert', 'decision') or e.body ? 'questions')
        and not exists (select 1 from core.notices n where n.workspace_id = e.workspace_id and n.source = e.source || ':' || e.source_id)
     limit 1`,
    [ws, subject, since, NOTICE_EVENT],
  );
  return Boolean(rowCount);
}

/**
 * The owner page a run refused at the install's spend limit records: once per install-limit episode, across every
 * producer (an attempt ending refused, a box's gateway refusal, and a tool's refused call), so a burst of refusals pages
 * once. A later page is told again after a limit change or once 15 minutes have passed since the last page; a queued
 * page does not age out of that cooldown, so an outage never builds a backlog of duplicates. The subject carries the
 * effective limits, and the per-subject lock keeps concurrent producers to one page.
 */
export async function pageSpendLimit(tx: Tx, ws: WorkspaceId, run: { task: TaskId; agent: AgentId; attempt: AttemptId }): Promise<void> {
  // The head first: an attempt's end already holds it and the dispatch path takes it here, so the lock order is the same
  // on every path (the page's own lock follows).
  await lockHead(tx, ws);
  const { rows: episodeRows } = await tx.query(
    `select (select min(coalesce((s.value #>> '{}')::numeric, $1)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_day_usd') as day,
            (select min(coalesce((s.value #>> '{}')::numeric, $2)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_month_usd') as month,
            (select max(r.at) from core.revisions r join core.revision_changes c on c.workspace_id = r.workspace_id and c.revision_id = r.id
              where c.subject_key in ('setting:spend_day_usd', 'setting:spend_month_usd')) as changed_at,
            now() as now_at`,
    [SPEND_DEFAULTS.dayUsd, SPEND_DEFAULTS.monthUsd],
  );
  const episode = z.object({ day: z.coerce.number(), month: z.coerce.number(), changed_at: z.date().nullable(), now_at: z.date() }).parse(episodeRows[0]);
  const limits = `${episode.day}:${episode.month}`.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
  const since = new Date(Math.max(episode.changed_at?.getTime() ?? 0, episode.now_at.getTime() - SPEND_LIMIT_COOLDOWN_MS));
  const queuedSince = new Date(Math.max(episode.changed_at?.getTime() ?? 0, episode.now_at.getTime() - SPEND_LIMIT_QUEUED_MS));
  const subject = `${SPEND_LIMIT_SUBJECT}:${limits}`;
  await lockSpendPage(tx, spendPageKey(ws, subject));
  if (await outstandingSpendPage(tx, ws, subject, queuedSince)) return;
  if (await pagedSince(tx, ws, [subject], since)) return;
  const { rows } = await tx.query(
    "select (select number from core.tasks where workspace_id = $1 and id = $2) as number, (select name from core.agents where workspace_id = $1 and id = $3) as agent",
    [ws, run.task, run.agent],
  );
  // An unknown delivery is not a page: the next refusal tells the owner under a fresh key instead of colliding with it.
  await recordNotice(tx, ws, {
    source: "core",
    key: `spend-limit:${limits}:${randomUUID()}`,
    actor: { kind: "agent", agent: run.agent, attempt: run.attempt },
    task: run.task,
    notice: { kind: "alert", subject, text: spendLimitNotice(Number(rows[0]?.number), String(rows[0]?.agent ?? "its agent")) },
  });
}
/**
 * The advisory-lock key that serialises a page about one sign-in across producers: the check and the record are one
 * transaction, so whichever gets there first is the one page the other sees.
 */
export const signinPageKey = (ws: WorkspaceId, signin: string): string => `core.signin-page:${ws}:${signin}`;

/** The advisory-lock key that serialises an install spend-limit page across producers for one episode. */
export const spendPageKey = (ws: WorkspaceId, subject: string): string => `core.spend-page:${ws}:${subject}`;

const SpendAlert = z.object({
  id: z.string(),
  created_at: z.date(),
  state: z.string(),
  subject: z.string().nullable(),
  text: z.string(),
  at: z.number(),
  channel: z.string().nullable(),
  task_id: z.string().nullable(),
});
type SpendAlert = z.infer<typeof SpendAlert>;
const later = (a: SpendAlert, b: SpendAlert): boolean =>
  a.created_at.getTime() > b.created_at.getTime() || (a.created_at.getTime() === b.created_at.getTime() && a.id > b.id);
type SpendReview = (notice: { subject: string | null; source: string; text: string }, context: { id: string; stale: boolean }) => Promise<{ text: string } | { drop: true } | undefined>;

/**
 * The tasks the install-limit retry sweep still holds: open, unmerged, parked on a failed item, and whose latest attempt
 * ended at `spend_limit`. The same rule `installLimitTasks` applies, so a task that has since run, finished, failed
 * another way or closed no longer counts.
 */
async function retryBlockedTasks(tx: Tx, ws: WorkspaceId, tasks: readonly string[]): Promise<Set<string>> {
  if (!tasks.length) return new Set();
  const { rows } = await tx.query(
    `select distinct t.id
       from core.tasks t
       join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
       join lateral (
         select a.outcome from core.attempts a
          where a.workspace_id = t.workspace_id and a.task_id = t.id
          order by a.started_at desc, a.id desc limit 1
       ) l on l.outcome->>'code' = 'spend_limit'
      where t.workspace_id = $1 and t.id = any($2::uuid[])
        and ${OPEN_TASK("t")} and t.merged_into is null and ${PARKED("p")} and p.item is not null`,
    [ws, tasks],
  );
  return new Set(rows.map((r) => z.string().parse(r.id)));
}

/**
 * Re-checks an install spend-limit alert against live spend. When the day or month limit is still reached, one newest
 * queued alert stands for the series and older unstarted queued copies, current-subject or legacy, settle as duplicates.
 * When the install has room again, an alert stands only while its task is still parked at the install limit (its latest
 * attempt refused there): with less than a call's cost left, calls are still refused even though a minimum call would
 * fit. Other alerts return undefined.
 */
export function spendLimitReview(store: Store, ws: WorkspaceId, limits: LimitsOf): SpendReview {
  return async (n, context) => {
    if (!isSpendLimitNotice(n.subject, n.text)) return undefined;
    return store.tx(async (tx) => {
      const live = await limits(tx, ws);
      const room = await hasSpendRoom(tx, live);
      if (!context.stale) {
        if (!room) return { text: n.text };
        const { rows } = await tx.query("select task_id from core.notices where workspace_id = $1 and id = $2", [ws, context.id]);
        const task = z.string().nullable().parse(rows[0]?.task_id ?? null);
        return task !== null && (await retryBlockedTasks(tx, ws, [task])).has(task) ? { text: n.text } : { drop: true };
      }
      const rows = SpendAlert.array()
        .parse(
          (
            await tx.query(
              `select id, created_at, state, subject, text, at, channel, task_id from core.notices
                where workspace_id = $1 and kind = 'alert' and state in ('queued', 'delivered')
                  and (subject like $2 or (subject is null and text like $3))`,
              [ws, `${SPEND_LIMIT_PREFIX}%`, SPEND_LIMIT_TEXT_LIKE],
            )
          ).rows,
        )
        .filter((r) => isSpendLimitNotice(r.subject, r.text));
      const current = rows.find((r) => r.id === context.id);
      if (!current) return { drop: true };
      const blocked = room ? await retryBlockedTasks(tx, ws, rows.flatMap((r) => (r.task_id ? [r.task_id] : []))) : undefined;
      const stands = (r: SpendAlert): boolean => !blocked || (r.task_id !== null && blocked.has(r.task_id));
      if (!stands(current)) return { drop: true };
      const others = rows.filter((r) => r.id !== current.id && stands(r));
      // A newer queued alert will stand for the series; only a newer delivery supersedes a stale row, since an older
      // delivery may belong to an earlier episode.
      if (others.some((r) => r.state === "queued" && later(r, current)) || others.some((r) => r.state === "delivered" && later(r, current))) return { drop: true };
      // A peer already mid-send may still deliver, so leave it as the series' one and drop this row.
      if (others.some((r) => r.state === "queued" && (r.at > 0 || r.channel !== null))) return { drop: true };
      const duplicates = others.filter((r) => r.state === "queued" && r.at === 0 && r.channel === null).map((r) => r.id);
      if (duplicates.length) {
        await tx.query("update core.notices set state = 'duplicate' where workspace_id = $1 and state = 'queued' and id = any($2::uuid[])", [ws, duplicates]);
      }
      return { text: n.text };
    });
  };
}

/** One line for a tool's text: the field and its classes. */
export const OWNER_CALL_DOC =
  "`owner`: only when the owner alone can act, checked against live state: `{class: access, connection, need?, write?}` (a sign-in, credential, single sign-on or permission: the connection is not connected, reports `need`, the `need` is a module-declared owner-only action, or the failing `write` id is still its latest word), `{class: limit, setting: task_usd, task}` (a task at its cap; the day and month limits page the owner from the core), `{class: grant, connection, tool}` (\"no agent can\": answered with who holds the tool, how to get it, or the owner when the module declares an owner-only action on it), or on an alert with no answers `{class: product_bug}` (a product-bug link the fleet cannot file: the sender holds `github_issue_link` and not `github_product_issue`, and GitHub is not connected or no enabled agent holds `github_product_issue`) or `{class: security, signal: secret_exposed|outside_grants}`. Without it the Fleet Steward decides. An optional connection is accepted only when its module reports a live `reconnect`/`reinstall` owner action; an outage, an unused extra, or a failed write stays with the fleet.";

const HEADROOM_USD = 1;
const DAY_MS = 86_400_000;
export const OwnerAction = z.enum(["reconnect", "reinstall"]);
export type OwnerAction = z.infer<typeof OwnerAction>;
const Conn = z.object({
  status: z.string(),
  last_ok_at: z.date().nullable(),
  optional: z.boolean(),
  module: z.string(),
  module_live: z.boolean(),
  auth_kind: z.string().nullable(),
  in_use: z.boolean(),
  signin: z.string(),
  scope_groups: z.record(z.string(), z.unknown()).default({}),
  lines: z.array(z.object({ key: z.string().optional(), state: z.string().optional() }).loose()).nullable(),
});
const Failed = z.object({ tool: z.string(), repo: z.string().nullable(), at: z.date() });

/**
 * The owner-only action an optional secret-map connection's module reports now and since when, or undefined when the failure is not theirs. Only the
 * module knows a credential worked and was lost: the row's own status and times can't tell that from one never entered.
 */
async function optionalOwnerAction(tx: Tx, ws: WorkspaceId, c: z.infer<typeof Conn>, connection: string): Promise<{ action: OwnerAction; since: Date } | undefined> {
  if (!c.optional || c.status === "disabled" || !c.module_live || c.auth_kind !== "secret_map" || !c.in_use) return undefined;
  const { rows } = await tx.query(
    `select fx.result->'facts'->>'owner_action' as action, t.created_at as since
       from core.module_health h
       join core.task_markers m on m.workspace_id = h.workspace_id and m.marker = 'incident:' || h.module || '|health'
       join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id and ${OPEN_TASK("t")}
       join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
      where h.workspace_id = $1 and h.module = $2
        and fx.result->>'producer' = $2 and fx.result->>'cause' = 'health'
        and fx.result->'facts'->>'connection' = $3
        and fx.result->'facts'->>'owner_action' in ('reconnect', 'reinstall')
      order by t.created_at desc limit 1`,
    [ws, c.module, connection],
  );
  return rows[0] && z.object({ action: OwnerAction, since: z.date() }).parse(rows[0]);
}

/** The refusal for a word to the owner that is not theirs alone: `why` says so, and the rest says what to do instead. */
export const notOwners = (why = "the owner hears from the fleet only what they alone can do (`owner` names it)") => refuse("not_owner_only", `${why}. Decide it yourself from the owner's decisions (owner_profile) and act, or hand it to the agent that can`);

/** Checks an owner call against live state: undefined when it holds, else why not (logged: the notice is never sent). */
export async function checkOwnerCall(tx: Tx, ws: WorkspaceId, call: OwnerCall, agent?: AgentId): Promise<Refusal | undefined> {
  const r = await check(tx, ws, call, agent);
  if (r) log("error", "work", `owner call dropped (${JSON.stringify(call)}): ${r.why}`);
  return r;
}

async function check(tx: Tx, ws: WorkspaceId, call: OwnerCall, agent?: AgentId): Promise<Refusal | undefined> {
  if (call.class === "security") return undefined;
  if (call.class === "product_bug") {
    if (!agent) return notOwners("a product-bug link needs the caller's grants: send it from the run that holds `github_issue_link`");
    const link = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'github_report_link' and tool = 'github_issue_link'", [ws, agent]);
    if (!link.rowCount) return notOwners("only an agent holding `github_issue_link` sends the owner a product-bug link: hand the report to the Maintainer, or log it on Fleet issues");
    // Nothing can be filed while GitHub is not connected: the owner's link is the only way to file.
    const status = z.object({ status: z.string() }).nullable().parse((await tx.query("select status from core.connections where workspace_id = $1 and name = 'github'", [ws])).rows[0] ?? null)?.status;
    if (status !== "connected") return undefined;
    const files = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'github' and tool = 'github_product_issue'", [ws, agent]);
    if (files.rowCount) return notOwners("you hold `github_product_issue`: file the report yourself");
    // A connected GitHub with an enabled agent holding the filing tool goes to that agent, not the owner's hands.
    const filer = z.object({ key: z.string() }).nullable().parse((await tx.query(
      `select a.key from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
        where g.workspace_id = $1 and g.connection = 'github' and g.tool = 'github_product_issue' and a.enabled and not a.internal
        order by a.key limit 1`,
      [ws],
    )).rows[0] ?? null);
    return filer ? notOwners(`${filer.key} holds github.github_product_issue: hand the report to it with task_create`) : undefined;
  }
  if (call.class === "grant") {
    // Never the owner's to act on by hand: a tool someone holds goes to them, one nobody holds is proposed with
    // core.change_authority (its review brings the owner what is theirs), and a missing one is a product gap.
    const named = `${call.connection}.${call.tool}`;
    const tool = await tx.query("select jsonb_array_length(owner_actions) > 0 as owner_action from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
    if (!tool.rowCount) return refuse("unknown_tool", `no tool ${named} exists: a capability the fleet lacks is a product gap to file as an issue, not work for the owner's hands`);
    // A tool may carry an action only the owner can take (github's `agent-build` label): its holders are refused that
    // action by the module, so the ask reaches the owner rather than being handed back to them.
    if (tool.rows[0]?.owner_action) return undefined;
    const held = (await tx.query("select distinct a.key from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where g.workspace_id = $1 and g.connection = $2 and g.tool = $3 and a.enabled order by a.key", [ws, call.connection, call.tool])).rows.map((r) => String(r.key));
    return notOwners(held.length ? `${held.join(", ")} ${held.length > 1 ? "hold" : "holds"} ${named}: hand it to ${held.length > 1 ? "one of them" : "it"} with task_create` : `no agent holds ${named}: propose the grant with core.change_authority, whose review brings the owner what is theirs`);
  }
  if (call.class === "limit") {
    // The day and month limits are the core's to tell the owner about when reached; task_usd names the capped task, checked below.
    if (call.setting !== "task_usd") return notOwners(`the core tells the owner itself when ${call.setting} is reached; nothing to ask`);
    if (call.task === undefined) return refuse("task_required", "name the capped `task` (its number): raising task_usd matters only to a task that is at the cap");
    const t = (await tx.query(`select id, ${STANDING("t")} as standing from core.tasks t where workspace_id = $1 and number = $2`, [ws, call.task])).rows[0];
    if (!t) return refuse("unknown_task", `no task #${call.task}`);
    // A chat's or a feed's cap is per owner-day, which this whole-life count doesn't read: its call stands.
    if (t.standing === true) return undefined;
    const capRow = (await tx.query("select (value #>> '{}')::float8 as cap from core.settings where workspace_id = $1 and key = 'task_usd'", [ws])).rows[0];
    const cap = capRow ? z.number().parse(capRow.cap) : TASK_USD;
    const spent = await taskSpentUsd(tx, ws, z.string().parse(t.id));
    // Well under the cap (a dollar of room for the next call's reservation), the cap is not what holds the task.
    return spent <= cap - HEADROOM_USD ? notOwners(`task #${call.task} has spent $${spent.toFixed(2)} of its $${cap.toFixed(2)} cap: it is not at the cap, so raising task_usd changes nothing`) : undefined;
  }
  // A connection borrowing a sibling's sign-in is held to the scopes that sign-in granted: read the lender's groups.
  const row = (await tx.query(
    `select c.status, c.last_ok_at, c.optional, c.module,
            exists (select 1 from core.modules m where m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled) as module_live,
            c.transport->'auth'->>'kind' as auth_kind,
            coalesce(c.transport->'auth'->>'credential', c.name) as signin,
            coalesce(l.transport->'auth'->'scopes'->'optional', '{}'::jsonb) as scope_groups,
            c.lines,
            exists (select 1 from core.grants g
                      join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
                      join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
                     where g.workspace_id = c.workspace_id and g.connection = c.name and a.enabled) as in_use
       from core.connections c
       left join core.connections l on l.workspace_id = c.workspace_id and l.name = coalesce(c.transport->'auth'->>'credential', c.name)
      where c.workspace_id = $1 and c.name = $2`,
    [ws, call.connection],
  )).rows[0];
  if (!row) return refuse("unknown_connection", `no connection ${call.connection}`);
  const c = Conn.parse(row);
  // An optional extra is the owner's only when it is an in-use secret map whose module has an open health incident whose
  // structured action names the owner's next step.
  // Outages, never-connected extras, and failed writes remain the fleet's.
  const optional = c.optional ? await optionalOwnerAction(tx, ws, c, call.connection) : undefined;
  const optionalAction = optional?.action;
  if (c.optional && !optionalAction) {
    return notOwners(`${call.connection} is an optional extra with no owner-only action backed by live state; an outage, an unused extra, or a failed write stays with the fleet`);
  }
  if (c.optional && call.write) return notOwners(`${call.connection} is an optional extra: a failed write is not a lost owner-supplied credential`);
  if (c.optional && call.need !== undefined && call.need !== optionalAction) {
    return notOwners(`${call.connection} is an optional extra whose live owner action is ${optionalAction}, not ${call.need}`);
  }
  if (!c.optional && call.write) {
    const w = (await tx.query("select tool, args->>'repo' as repo, updated_at as at from core.writes where workspace_id = $1 and id = $2 and connection = $3 and state in ('failed', 'unknown')", [ws, call.write, call.connection])).rows[0];
    // A refused write never reached the vendor (a review or policy said no): nothing there for the owner to grant.
    if (!w) return refuse("unknown_write", `write ${call.write} is not a write ${call.connection} failed`);
    const f = Failed.parse(w);
    // A later success of the same write on the same target, or a release that settled since, makes the failure old news:
    // the write is tried again before anyone is asked to fix it.
    // Only a write that names its target (a repository) can be matched to a later success on that same target.
    const later = f.repo === null ? { rowCount: 0 } : await tx.query(
      "select 1 from core.writes where workspace_id = $1 and connection = $2 and tool = $3 and args->>'repo' = $4 and state = 'delivered' and created_at > $5 limit 1",
      [ws, call.connection, f.tool, f.repo, f.at],
    );
    if (later.rowCount) return notOwners(`${f.tool} has succeeded${f.repo ? ` on ${f.repo}` : ""} since that failure`);
    const deploy = (await tx.query("select body->>'release' as release from events.log where workspace_id = $1 and kind = 'deploy.settled' and at > $2 order by at desc limit 1", [ws, f.at])).rows[0];
    if (deploy) return notOwners(`release ${String(deploy.release)} settled after that failure, so try ${f.tool} again first; name the new failure if it still fails`);
    return undefined;
  }
  if (!c.optional && call.need) {
    if ((c.lines ?? []).some((l) => l.key === call.need && l.state === "warn")) return undefined;
    // An optional scope group the manifest declares is a grant the owner alone can give (Change access on the connection).
    if (Object.hasOwn(c.scope_groups, call.need)) return undefined;
    const ownerAction = await tx.query("select 1 from core.tools where workspace_id = $1 and connection = $2 and owner_actions ? $3", [ws, call.connection, call.need]);
    return ownerAction.rowCount ? undefined : notOwners(`${call.connection} reports no need ${call.need} now`);
  }
  if (!c.optional && (c.status === "connected" || c.status === "disabled")) return notOwners(`${call.connection} is ${c.status} and reports nothing the owner must fix; name its failing \`write\` or its \`need\``);
  // One page per outage: since it last worked (and within a day), a page from anyone about any connection signing in with the
  // same sign-in already waits on the owner. The lock makes the check and this call's record one step, serialised with the
  // upgrade check (which takes the same key): two producers never both find nothing and then both page.
  await lockSigninPage(tx, signinPageKey(ws, c.signin));
  // A module's new incident is a new outage, whatever was said about an earlier one.
  const since = new Date(Math.max(c.last_ok_at?.getTime() ?? 0, optional?.since.getTime() ?? 0, Date.now() - DAY_MS));
  const paged = await pagedSince(tx, ws, [...(await signinSubjects(tx, ws, c.signin)), needSubject(call.connection, optionalAction)], since);
  return paged ? refuse("already_told", `the owner was paged at ${paged.toISOString()} that ${call.connection} needs them; it waits on them, so send nothing more about it`) : undefined;
}

/** The subjects of every connection signing in with `signin` (the lender and each connection borrowing it): one outage. */
export async function signinSubjects(db: Pick<Tx, "query">, ws: WorkspaceId, signin: string): Promise<string[]> {
  const { rows } = await db.query("select name from core.connections where workspace_id = $1 and coalesce(transport->'auth'->>'credential', name) = $2", [ws, signin]);
  return [...new Set([signin, ...rows.map((r) => String(r.name))])].map((n) => needSubject(n));
}

/**
 * Fleet work: the settler's own run, or a task the settler holds or filed, or one under such a task at any depth (an agent's
 * task under a task the Steward filed is still the Steward's to settle), short of the owner's own task. Without an enabled
 * settler nothing is fleet work.
 */
export async function fleetWork(tx: Tx, ws: WorkspaceId, task: TaskId, agent?: AgentId): Promise<boolean> {
  const { rowCount } = await tx.query(
    // `union` (not `union all`) drops a row already seen, so the walk ends at the top or at a cycle, at any depth. It stops at the
    // owner's own task (filed by them or a connector, or a chat), as requesterOf does: what the owner asked for is theirs.
    `with recursive up(id, parent_id, assignee, filer, owners) as (
       select id, parent_id, assignee_agent_id, created_by->>'agent', created_by->>'kind' in ('user', 'connector') or chat_agent is not null from core.tasks where workspace_id = $1 and id = $2
       union
       select p.id, p.parent_id, p.assignee_agent_id, p.created_by->>'agent', p.created_by->>'kind' in ('user', 'connector') or p.chat_agent is not null
       from core.tasks p join up on p.workspace_id = $1 and p.id = up.parent_id where not up.owners)
     select 1 from core.agents s where s.workspace_id = $1 and s.settler and s.enabled
       and (s.id::text = $3 or exists (select 1 from up where not up.owners and (up.assignee = s.id or up.filer = s.id::text))) limit 1`,
    [ws, task, agent ?? null],
  );
  return rowCount === 1;
}

/** A security signal or a product-bug link is an alert (`notify`), never a question, decision or task: the refusal for a call that says otherwise. */
export const alertOnly = (call: OwnerCall | undefined, how: string): Refusal | undefined =>
  call?.class === "security" ? refuse("alert_only", `a security signal is an alert with no answers: ${how}`)
  : call?.class === "product_bug" ? refuse("alert_only", `a product-bug link is an alert with no answers: ${how}`)
  : undefined;

/**
 * The one gate an agent's word to the owner passes from fleet work (fleetWork): `notify`'s decision or alert, a question
 * (questionRoute) that would reach them, and a task filed on the owner's board. `asks`: the notice wants an answer (a decision,
 * or one-tap answers whatever its kind). `noCall`: the one filing the security policy itself sends to the owner's board, where
 * the policy's words replace an owner call; a supplied call is still checked. Outside fleet work it passes: the owner's own
 * tasks and chats, and agents' work the Steward has no part in. `alert`: the call is a `notify` alert with no answers, the
 * only surface a `product_bug` call is valid on.
 */
export async function ownerGate(tx: Tx, ws: WorkspaceId, o: { task: TaskId; agent?: AgentId; call: OwnerCall | undefined; asks: boolean; noCall?: "security-filing"; alert?: boolean }): Promise<Refusal | undefined> {
  if (!(await fleetWork(tx, ws, o.task, o.agent))) return undefined;
  const alert = o.asks ? alertOnly(o.call, "send it as `kind: alert` with no `questions` or `actions`, never as a decision") : undefined;
  if (alert) return alert;
  if (o.call?.class === "product_bug" && o.alert !== true) return refuse("alert_only", "a product-bug link is an alert with no answers: send it with `notify` (`kind: alert`)");
  if (!o.call && o.noCall === "security-filing") return undefined;
  if (!o.call) return notOwners();
  return checkOwnerCall(tx, ws, o.call, o.agent);
}
