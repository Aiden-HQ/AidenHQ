import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { AgentId, TaskId, UserId, type Actor, type WorkspaceId, errText } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { createAgent, filingKey, importHistory, routeTo, type HistoricalAttachment, type HistoricalComment, type HistoricalTask } from "../work/index.ts";
import { agentKey, commentAuthor, IMPORTED_ATTEMPT, legacyAgentKey, openOwnerWait, parentsFirst, taskStatus, type LegacyFact } from "./decide.ts";
import { KIND, listed, mapped, upsertMapped } from "./idmap.ts";
import type { Counts, ImportStep, StepCtx } from "./step.ts";
import { legacyTime, withSqlite } from "./legacy.ts";

// Paperclip's agents, issues, comments and attachments (plan "Legacy store mapping", Decisions 9 and 10), read from the
// `cutover_pc` snapshot and written as history through `work.importHistory`. Only the instance's own company is
// carried: the one the legacy compiled config names. Paperclip keeps archived companies (old bake-offs) whose issue
// numbers collide with it; their issues are listed as dropped, with counts.

const MAX_ATTACHMENT = 25 * 1024 * 1024;
const CHUNK = 250;
const CHIEF = "chief-of-staff";
// Paperclip's `local_disk` storage under its home (compose mounts `data/paperclip` as PAPERCLIP_HOME).
export const STORAGE = "data/paperclip/instances/default/data/storage";

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;
/** Rows of the Paperclip snapshot, each through its Zod schema; `{pc}` in `sql` is the snapshot's schema. */
async function pcRows<T>(ctx: Pick<StepCtx, "owner" | "src">, schema: z.ZodType<T>, sql: string, params: unknown[] = []): Promise<T[]> {
  if (!SCHEMA_NAME.test(ctx.src.pcSchema)) throw new Error(`not a schema name: ${ctx.src.pcSchema}`);
  const { rows } = await ctx.owner.pool.query(sql.replaceAll("{pc}", `"${ctx.src.pcSchema}"`), params);
  return rows.map((r, i) => {
    const parsed = schema.safeParse(r);
    if (!parsed.success) throw new Error(`Paperclip row ${i} of "${sql.slice(0, 80)}" does not match the legacy shape: ${parsed.error.message}`);
    return parsed.data;
  });
}

const Config = z.object({ company: z.object({ name: z.string() }) });
const Grants = z.object({ agents: z.record(z.string(), z.object({ key: z.string() })) });
const Company = z.object({ id: z.string(), name: z.string(), issue_prefix: z.string(), status: z.string(), issues: z.coerce.number() });

/** The instance's company (the compiled config's `company.name`, not archived, as legacy setup finds it) and the rest. */
export async function companies(ctx: Pick<StepCtx, "owner" | "src">): Promise<{ active: z.infer<typeof Company>; others: z.infer<typeof Company>[] }> {
  const name = Config.parse(Bun.YAML.parse(readFileSync(join(ctx.src.root, "config/paperclip.yaml"), "utf8"))).company.name;
  const all = await pcRows(ctx, Company, "select c.id, c.name, c.issue_prefix, c.status, (select count(*) from {pc}.issues i where i.company_id = c.id) issues from {pc}.companies c order by c.issue_prefix");
  const active = all.filter((c) => c.name === name && c.status !== "archived");
  if (active.length !== 1 || !active[0]) throw new Error(`the legacy config names company "${name}": Paperclip has ${active.length} such companies not archived, the import needs exactly one`);
  return { active: active[0], others: all.filter((c) => c.id !== active[0]?.id) };
}

const PcAgent = z.object({ id: z.string(), name: z.string(), metadata: z.object({ setupKey: z.string().optional() }).nullable(), adapter_config: z.object({ model: z.string().optional() }).nullable() });

/** Paperclip agents → `core.agents` by key; an agent no new-core module declares is created disabled (Decision 9). */
async function importAgents(ctx: StepCtx): Promise<Counts> {
  const { active } = await companies(ctx);
  const grants = Grants.parse(JSON.parse(readFileSync(join(ctx.src.root, "config/grants/grants.json"), "utf8"))).agents;
  const rows = await pcRows(ctx, PcAgent, "select id, name, metadata, adapter_config from {pc}.agents where company_id = $1 order by created_at, id", [active.id]);
  // Live agents first, so a key a retired duplicate also carries goes to the live one.
  rows.sort((a, b) => Number(!grants[a.id]) - Number(!grants[b.id]));
  for (const a of rows) {
    await ctx.store.tx((tx) =>
      upsertMapped(tx, ctx.ws, KIND.agent, a.id, async () => {
        let key = agentKey(a.id, grants[a.id]?.key, a.metadata?.setupKey ?? undefined);
        let row = await agentByKey(tx, ctx.ws, key);
        // One core agent per legacy agent (the idmap is one-to-one): a retired duplicate of a live key keeps its own history.
        if (row && (await tx.query("select 1 from cutover.idmap where workspace_id = $1 and kind = $2 and new_id = $3", [ctx.ws, KIND.agent, row.id])).rowCount) {
          key = legacyAgentKey(a.id);
          row = await agentByKey(tx, ctx.ws, key);
        }
        if (row) return row.id;
        await listed(tx, ctx.ws, ctx.stage, { kind: "agent", ref: key, why: "retired: no new-core module declares it; imported disabled so its tasks keep their assignee" });
        return createAgent({ tx, ws: ctx.ws }, { key, name: a.name, model: a.adapter_config?.model ?? "", enabled: false });
      }),
    );
  }
  return { legacy: rows.length, imported: rows.length, dropped: {} };
}

const AgentRow = z.object({ id: AgentId, enabled: z.boolean() });
async function agentByKey(tx: Tx, ws: WorkspaceId, key: string) {
  const { rows } = await tx.query("select id, enabled from core.agents where workspace_id = $1 and key = $2", [ws, key]);
  return rows[0] ? AgentRow.parse(rows[0]) : undefined;
}

const Issue = z.object({
  id: z.string(),
  issue_number: z.number(),
  identifier: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  parent_id: z.string().nullable(),
  project: z.string().nullable(),
  assignee_agent_id: z.string().nullable(),
  assignee_user_id: z.string().nullable(),
  created_by_agent_id: z.string().nullable(),
  created_by_user_id: z.string().nullable(),
  origin_kind: z.string().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
});
type Issue = z.infer<typeof Issue>;
const Comment = z.object({ id: z.string(), issue_id: z.string(), author_agent_id: z.string().nullable(), author_user_id: z.string().nullable(), body: z.string(), created_at: z.date(), deleted_at: z.date().nullable() });
const Attachment = z.object({
  id: z.string(),
  issue_id: z.string(),
  comment: z.string().nullable(),
  provider: z.string(),
  object_key: z.string(),
  content_type: z.string(),
  byte_size: z.coerce.number(),
  sha256: z.string(),
  original_filename: z.string().nullable(),
});
const Fact = z.object({ seq: z.number(), type: z.string(), subject: z.string(), task: z.string().nullable(), at: z.string(), actor: z.string(), data: z.string() });
const PcUser = z.object({ id: z.string(), email: z.string() });
const Owner = z.object({ id: UserId, email: z.string() });

// A chat is a Paperclip issue labelled `chat`; its agent is the assignee, else the marker the board wrote at its end.
const CHAT_LABEL = "chat";
const CHAT_AGENT = /\n\n<!-- aidenhq-chat-agent:([A-Za-z0-9_-]+) -->\s*$/;
const BOARD = "data/board/board.sqlite";
const Settled = z.object({ issue_id: z.string(), at: legacyTime });
const Chatted = z.object({ issue_id: z.string() });

/** The newest word on an issue, as the legacy Board's `stillSettled` read it: a settlement older than that no longer holds. */
const lastActivity = (issue: Issue, comments: { at: Date }[]) => new Date(Math.max(issue.updated_at.getTime(), ...comments.map((c) => c.at.getTime())));

const MEETING_ACTION = /<!-- (?:merged-)?source:meeting:(\S+?):action:([0-9a-f]+) -->/g;
/** The task `ensureLogTasks` filed for an app: the apps platform's import finds it by the marker `app-task:<name>`. */
const APP_TASK = /<!-- source:app-task:(\S+?) -->/g;
/** Every legacy filing key (task_create's `marker`, stored `<!-- source:<key> -->`): core's task_create finds it by `source:<key>`. */
const SOURCE = /<!-- (?:merged-)?source:(\S+?) -->/g;
/** A self-filed log's marker after `filingKey`; the migration `202612121800_self_filed_log_standing.sql` marks the same logs. */
const LOG_MARKERS = new Set(["source:red-team:log", "source:fleet-steward:log"]);

/** Paperclip issues with their threads and attachments → `core.tasks` through `work.importHistory`, numbers kept. */
async function importTasks(ctx: StepCtx): Promise<Counts> {
  const { active, others } = await companies(ctx);
  const ws = ctx.ws;
  const owner = await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select id, email from core.users where workspace_id = $1 and role = 'owner'", [ws]);
    if (rows.length !== 1) throw new Error("the tasks import needs the imported owner (identity runs first)");
    return Owner.parse(rows[0]);
  });
  // Paperclip's users are its own board logins, ids apart from the board's auth.db; the owner is the one with the owner's email.
  const ownerPc = new Set((await pcRows(ctx, PcUser, `select id, email from {pc}."user"`)).filter((u) => u.email.toLowerCase() === owner.email.toLowerCase()).map((u) => u.id));
  const issues = await pcRows(
    ctx,
    Issue,
    `select i.id, i.issue_number, i.identifier, i.title, i.description, i.status, i.parent_id, p.name project, i.assignee_agent_id, i.assignee_user_id,
            i.created_by_agent_id, i.created_by_user_id, i.origin_kind, i.created_at, i.updated_at
     from {pc}.issues i left join {pc}.projects p on p.id = i.project_id where i.company_id = $1 order by i.issue_number`,
    [active.id],
  );
  const waits = await withSqlite(ctx.src.root, ["data/kernel/kernel.db"], async (dbs) => {
    const db = dbs.get("data/kernel/kernel.db");
    if (!db) return [];
    return db.rows(Fact, "select seq, type, subject, task, at, actor, data from facts where type in ('work.waiting', 'work.resumed', 'task.commented', 'task.status_changed')");
  });
  // Which issues are chats, and when the owner settled each (the board's own table).
  const chats = new Set((await pcRows(ctx, Chatted, `select il.issue_id::text from {pc}.issue_labels il join {pc}.labels l on l.id = il.label_id where l.name = $1`, [CHAT_LABEL])).map((r) => r.issue_id));
  const settledAt = await withSqlite(ctx.src.root, [BOARD], async (dbs) => {
    const rows = dbs.get(BOARD)?.rows(Settled, "select issue_id, at from settled where kind = 'chat'") ?? [];
    return new Map(rows.map((r) => [r.issue_id, r.at]));
  });
  const facts: LegacyFact[] = waits.map((f) => ({ ...f, data: safeJson(f.data) }));
  const factsByTask = new Map<string, LegacyFact[]>();
  for (const f of facts) {
    const t = f.subject.startsWith("wait:") ? f.subject.slice(5) : f.subject.startsWith("task:") ? f.subject.slice(5) : f.task;
    if (!t) continue;
    const list = factsByTask.get(t);
    if (list) list.push(f);
    else factsByTask.set(t, [f]);
  }

  // The agents step ran first: its map is read once, not per comment.
  const agents = await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select legacy_id, new_id from cutover.idmap where workspace_id = $1 and kind = $2", [ws, KIND.agent]);
    return new Map(rows.map((r) => [z.string().parse(r.legacy_id), AgentId.parse(r.new_id)]));
  });
  const agentOf = (legacy: string | null) => (legacy ? agents.get(legacy) : undefined);
  const ownerOf = (legacy: string | null) => (legacy && ownerPc.has(legacy) ? owner.id : undefined);
  const projects = await ctx.store.tx(async (tx) => new Set((await tx.query("select name from core.projects where workspace_id = $1", [ws])).rows.map((r) => z.string().parse(r.name))));
  const ref = (i: Issue) => i.identifier ?? `${active.issue_prefix}-${i.issue_number}`;

  // Chunks of issues share one read of their threads and one transaction; parents come first, so a child finds its
  // parent's mapping in an earlier chunk or earlier in its own.
  const ordered = parentsFirst(issues.map((i) => ({ ...i, parent: i.parent_id })));
  for (let at = 0; at < ordered.length; at += CHUNK) {
    const chunk = ordered.slice(at, at + CHUNK);
    const ids = chunk.map((i) => i.id);
    const threads = groupBy(
      await pcRows(ctx, Comment, "select id, issue_id, author_agent_id, author_user_id, body, created_at, deleted_at from {pc}.issue_comments where issue_id = any($1) order by created_at, id", [ids]),
    );
    const files = groupBy(
      await pcRows(
        ctx,
        Attachment,
        `select x.id, x.issue_id, x.issue_comment_id comment, s.provider, s.object_key, s.content_type, s.byte_size, s.sha256, s.original_filename
         from {pc}.issue_attachments x join {pc}.assets s on s.id = x.asset_id where x.issue_id = any($1) order by x.created_at, x.id`,
        [ids],
      ),
    );
    await ctx.store.tx(async (tx) => {
      for (const issue of chunk) {
        try {
          await upsertMapped(tx, ws, KIND.task, issue.id, () => importIssue(tx, issue, threads.get(issue.id) ?? [], files.get(issue.id) ?? []));
        } catch (e) {
          throw new Error(`Paperclip issue ${ref(issue)}: ${errText(e)}`, { cause: e });
        }
      }
    });
  }

  async function importIssue(tx: Tx, issue: Issue, thread: z.infer<typeof Comment>[], files: z.infer<typeof Attachment>[]): Promise<TaskId> {
    const status = taskStatus(issue.status);
    if (typeof status !== "string") throw new Error(status.why);
    const comments: HistoricalComment[] = [];
    for (const c of thread) {
      if (c.deleted_at) {
        await listed(tx, ws, ctx.stage, { kind: "comment", ref: c.id, why: `dropped: deleted on ${ref(issue)}` });
        continue;
      }
      comments.push({ ref: c.id, body: c.body, at: c.created_at, ...commentAuthor({ agent: agentOf(c.author_agent_id), ownerUser: ownerOf(c.author_user_id), body: c.body }) });
    }
    const legacy = comments.map((c) => c.ref);
    const attachments: HistoricalAttachment[] = [];
    for (const a of files) {
      const att = readAttachment(ctx.src.root, a, ref(issue));
      const on = a.comment ? comments.find((c) => c.ref === a.comment) : undefined;
      if (on) on.attachments = [...(on.attachments ?? []), att];
      else attachments.push(att);
    }

    // A task the board user filed is the owner's only when it carries no kernel marker and no routine made it.
    const filer = commentAuthor({
      agent: agentOf(issue.created_by_agent_id),
      ownerUser: issue.origin_kind === "routine_execution" ? undefined : ownerOf(issue.created_by_user_id),
      body: issue.description ?? "",
    });
    const assignedAgent = agentOf(issue.assignee_agent_id);
    let assignee: HistoricalTask["assignee"] = assignedAgent ? { agent: assignedAgent } : { user: owner.id };
    if (assignedAgent && status === "open" && !(await enabled(tx, ws, assignedAgent))) {
      const chief = await agentByKey(tx, ws, CHIEF);
      if (!chief?.enabled) throw new Error(`its assignee is retired and no enabled ${CHIEF} takes its open task`);
      assignee = { agent: chief.id };
      const note = "Imported at the cutover: this task's assignee is retired in the new core, so it moved to the chief of staff.";
      comments.push({ ref: `reassigned:${issue.id}`, body: note, by: { kind: "system" }, authority: "external", at: ctx.now() });
      await listed(tx, ws, ctx.stage, { kind: "task", ref: ref(issue), why: `reassigned: assignee retired, moved to ${CHIEF}` });
    }
    // A chat belongs to an agent: the assignee, else (handed back to the owner) the marker's. An open chat is held by its agent, so the
    // owner's next message reaches it.
    let chat: AgentId | undefined;
    const settled = settledAt.get(issue.id);
    if (chats.has(issue.id)) {
      const marked = CHAT_AGENT.exec(issue.description ?? "")?.[1];
      chat = "agent" in assignee ? assignee.agent : marked ? agentOf(marked) : undefined;
      // Handed back to the owner: the agent holds it again (a message sent in it, even in a finished chat, reaches that agent); an open one
      // whose agent is retired goes to the chief of staff.
      if (!("agent" in assignee)) {
        const held = chat && (status !== "open" || (await enabled(tx, ws, chat))) ? chat : status === "open" ? (await agentByKey(tx, ws, CHIEF))?.id : undefined;
        if (status === "open" && !held) throw new Error(`the open chat has no enabled agent or ${CHIEF} to hold it`);
        chat = held;
        if (held) assignee = { agent: held };
      }
      if (!chat) await listed(tx, ws, ctx.stage, { kind: "chat", ref: ref(issue), why: "imported as a task: its agent is not in the new core" });
    }
    const parent = issue.parent_id ? await mapped(tx, ws, KIND.task, issue.parent_id) : undefined;
    // An open task (not a chat) legacy left on a team's address (never placed) goes to a member now, as new work to it would.
    if ("agent" in assignee && status === "open" && !chat) assignee = { agent: (await routeTo(tx, ws, assignee.agent, { title: issue.title, body: issue.description ?? "", parent: parent ? TaskId.parse(parent) : null })).agent };
    if (issue.project && !projects.has(issue.project))
      await listed(tx, ws, ctx.stage, { kind: "task.project", ref: ref(issue), why: `project "${issue.project}" has no core.projects row; imported without a project` });
    const found = status === "open" ? openOwnerWait(issue.id, factsByTask.get(issue.id) ?? []) : undefined;
    // The frozen thread may hold an owner reply the kernel had not yet recorded as a fact: that reply answers the wait.
    const wait = found && !comments.some((c) => c.authority === "owner" && c.by.kind === "user" && c.at > found.at) ? found : undefined;
    // Every legacy filing key (`<!-- source:<key> -->`), also the markers below: one read of the description.
    const sourceMarkers = [...(issue.description ?? "").matchAll(SOURCE)].map((m) => filingKey(m[1] ?? ""));
    // A legacy self-filed log is its agent's standing task: it stays open between runs. The release's migration ran before
    // this import, so mark it here, and only while its agent still holds it (a reassigned one is no longer the maker's).
    const selfLog = status === "open" && "agent" in assignee && filer.by.kind === "agent" && filer.by.agent === assignee.agent && sourceMarkers.some((m) => LOG_MARKERS.has(m));
    const createdBy = selfLog && filer.by.kind === "agent" ? { ...filer.by, standing: true } : filer.by;
    const base = {
      number: issue.issue_number,
      title: issue.title,
      body: issue.description ?? "",
      ...(parent ? { parent: TaskId.parse(parent) } : {}),
      ...(issue.project ? { project: issue.project } : {}),
      assignee,
      createdBy,
      createdAuthority: filer.authority,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
      comments,
      attachments,
      ...(chat ? { chat, ...(settled && settled >= lastActivity(issue, comments) ? { settledAt: settled } : {}) } : {}),
    } satisfies Omit<HistoricalTask, "status">;
    const h: HistoricalTask = wait ? { ...base, status: "waiting_owner", waitingOn: { kind: "reply", requester: await askerOf(tx, ws, wait.asker), question: wait.question, at: wait.at } } : { ...base, status };
    const { task, refs } = await importHistory(tx, ws, h);
    // A meeting action filed by legacy carries `<!-- source:meeting:<event>:action:<key> -->` (`merged-source:` on a survivor of a merge); Meetings now files it under `meeting:<event>:<key>`: imported as that module's own filing, so a republished meeting never files it again.
    for (const m of (issue.description ?? "").matchAll(MEETING_ACTION))
      await tx.query("insert into core.task_markers (workspace_id, marker, task_id, filer, role) values ($1, $2, $3, 'meetings', 'owner') on conflict do nothing", [ws, `meeting:${m[1]}:${m[2]}`, task]);
    for (const m of (issue.description ?? "").matchAll(APP_TASK))
      await tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ws, `app-task:${m[1]}`, task]);
    for (const marker of sourceMarkers)
      await tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ws, marker, task]);
    // This runs once per task, inside the task's own idmap upsert, so its comments and attachments are new here too.
    await mapAll(tx, ws, KIND.comment, legacy, refs);
    await mapAll(tx, ws, KIND.attachment, files.map((a) => a.id), refs);
    return task;
  }

  const dropped: Record<string, number> = {};
  await ctx.store.tx(async (tx) => {
    for (const c of others) {
      if (c.issues === 0) continue;
      dropped["archived company"] = (dropped["archived company"] ?? 0) + c.issues;
      await listed(tx, ws, ctx.stage, { kind: "company", ref: c.issue_prefix, why: `dropped: archived company (${c.issues} issues)` });
    }
  });
  const imported = await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select count(*)::int n from cutover.idmap where workspace_id = $1 and kind = $2 and legacy_id = any($3)", [ws, KIND.task, issues.map((i) => i.id)]);
    return z.number().parse(rows[0]?.n);
  });
  // Deleted comments are listed one by one; the counts reconcile issues: legacy = imported + dropped.
  return { legacy: issues.length + (dropped["archived company"] ?? 0), imported, dropped };
}

async function mapAll(tx: Tx, ws: WorkspaceId, kind: string, legacy: string[], refs: Record<string, string>) {
  const pairs = legacy.flatMap((l) => (refs[l] ? [[l, refs[l]]] : []));
  if (!pairs.length) return;
  await tx.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) select $1, $2, * from unnest($3::text[], $4::text[])", [ws, kind, pairs.map((p) => p[0]), pairs.map((p) => p[1])]);
}

function groupBy<T extends { issue_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(r.issue_id);
    if (list) list.push(r);
    else out.set(r.issue_id, [r]);
  }
  return out;
}

async function enabled(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<boolean> {
  const { rows } = await tx.query("select enabled from core.agents where workspace_id = $1 and id = $2", [ws, agent]);
  return z.boolean().parse(rows[0]?.enabled);
}

// The legacy wait's asker is `agent:<key>`: the agent of that key, or the system when the new core has none.
async function askerOf(tx: Tx, ws: WorkspaceId, actor: string): Promise<Actor> {
  const row = actor.startsWith("agent:") ? await agentByKey(tx, ws, actor.slice("agent:".length)) : undefined;
  return row ? { kind: "agent", agent: row.id, attempt: IMPORTED_ATTEMPT } : { kind: "system" };
}

/** An attachment's bytes from Paperclip's local disk, checked against the asset's size limit and sha256. */
function readAttachment(root: string, a: z.infer<typeof Attachment>, issue: string): HistoricalAttachment {
  const name = a.original_filename ?? a.object_key.split("/").at(-1) ?? a.id;
  const what = `attachment "${name}" (${a.id}) on ${issue}`;
  if (a.provider !== "local_disk") throw new Error(`${what} is stored with provider ${a.provider}; the import reads only local_disk`);
  const base = resolve(root, STORAGE);
  const path = resolve(base, a.object_key);
  if (!path.startsWith(base + sep)) throw new Error(`${what} has an object key outside Paperclip's storage`);
  if (!existsSync(path)) throw new Error(`${what} is missing from Paperclip's storage`);
  const bytes = readFileSync(path);
  if (bytes.length > MAX_ATTACHMENT || a.byte_size > MAX_ATTACHMENT) throw new Error(`${what} is over 25 MiB`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== a.sha256) throw new Error(`${what} does not match its recorded sha256`);
  return { ref: a.id, name, mime: a.content_type, bytes, sha256 };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

const BlockedFact = z.object({ seq: z.number(), subject: z.string(), task: z.string().nullable(), at: z.string(), data: z.string() });
const BlockedList = z.object({ blocked_by: z.array(z.union([z.string(), z.number()])) });
const TaskLine = z.object({ id: TaskId, number: z.coerce.number(), status: z.string(), authority: z.enum(["owner", "external"]) });

/**
 * First-class blockers from the frozen kernel's task facts: a task's last `task.blocked_changed` names the Paperclip issues it
 * waits on. An edge is carried only while both tasks are open (a closed blocker's wait is moot, and the new core keeps a row only
 * while its blocker is open); a self-edge, a cycle or a task the import did not carry is listed. Rows go in directly: nothing
 * wakes at import. The wait's authority is the task's own created authority, the least the new core can say of an old block.
 */
async function importBlockers(ctx: StepCtx): Promise<Counts> {
  const { ws } = ctx;
  const facts = await withSqlite(ctx.src.root, ["data/kernel/kernel.db"], async (dbs) => dbs.get("data/kernel/kernel.db")?.rows(BlockedFact, "select seq, subject, task, at, data from facts where type = 'task.blocked_changed' order by at, seq") ?? []);
  // The newest fact of each task is the list now.
  const latest = new Map<string, string[]>();
  for (const f of facts) {
    const task = f.subject.startsWith("task:") ? f.subject.slice(5) : f.task;
    // A fact whose payload is not a list of ids says nothing: the earlier one stands.
    const list = BlockedList.safeParse(safeJson(f.data));
    if (task && list.success) latest.set(task, list.data.blocked_by.map(String));
  }
  const dropped: Record<string, number> = {};
  const drop = (tx: Tx, what: string, ref: string, why: string) => {
    dropped[what] = (dropped[what] ?? 0) + 1;
    return listed(tx, ws, ctx.stage, { kind: "task.blocker", ref, why });
  };
  let legacy = 0;
  let imported = 0;
  await ctx.store.tx(async (tx) => {
    const line = async (legacyId: string) => {
      const id = await mapped(tx, ws, KIND.task, legacyId);
      if (!id) return undefined;
      const { rows } = await tx.query("select id, number, status, created_authority as authority from core.tasks where workspace_id = $1 and id = $2", [ws, id]);
      return rows[0] ? TaskLine.parse(rows[0]) : undefined;
    };
    const open = (t: z.infer<typeof TaskLine>) => t.status === "open" || t.status === "waiting_owner";
    for (const [taskId, blockers] of latest) {
      if (!blockers.length) continue;
      const task = await line(taskId);
      if (!task || !open(task)) continue;
      for (const blockerId of new Set(blockers)) {
        legacy++;
        const blocker = await line(blockerId);
        const ref = `#${task.number} <- ${blocker ? `#${blocker.number}` : blockerId}`;
        if (!blocker) await drop(tx, "blocker not imported", ref, "dropped: the blocking task was not carried into the new core");
        else if (blocker.id === task.id) await drop(tx, "self-block", ref, "dropped: a task cannot wait on itself");
        else if (!open(blocker)) dropped["blocker already closed"] = (dropped["blocker already closed"] ?? 0) + 1;
        else {
          // A wait that would never end: the blocker already waits on this task, directly or through others.
          const cycle = await tx.query(
            `with recursive up(id) as (select $2::uuid union select b.blocker_id from core.task_blockers b join up on b.workspace_id = $1 and b.task_id = up.id) select 1 from up where id = $3 limit 1`,
            [ws, blocker.id, task.id],
          );
          if (cycle.rowCount) await drop(tx, "cycle", ref, "dropped: the blocking task already waits on this one");
          else {
            const put = await tx.query("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, $4) on conflict do nothing", [ws, task.id, blocker.id, task.authority]);
            imported += put.rowCount ?? 0;
          }
        }
      }
    }
  });
  // Reconciles: every legacy edge is imported, already closed, or dropped with a line (a re-run finds its rows again).
  const settled = Object.values(dropped).reduce((a, b) => a + b, 0);
  return { legacy, imported: legacy - settled, dropped };
}

/** Agents before the tasks that name them (`final`: Paperclip is read from its post-freeze dump). */
export const TASK_STEPS: ImportStep[] = [
  { name: "agents", stage: "final", run: importAgents },
  { name: "tasks", stage: "final", run: importTasks },
  { name: "task blockers", stage: "final", run: importBlockers },
];
