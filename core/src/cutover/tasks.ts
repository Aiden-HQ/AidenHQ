import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { AgentId, TaskId, UserId, type Actor, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { createAgent, importHistory, type HistoricalAttachment, type HistoricalComment, type HistoricalTask } from "../work/index.ts";
import { agentKey, commentAuthor, IMPORTED_ATTEMPT, legacyAgentKey, openOwnerWait, parentsFirst, taskStatus, type LegacyFact } from "./decide.ts";
import { KIND, listed, mapped, upsertMapped } from "./idmap.ts";
import type { Counts, ImportStep, StepCtx } from "./index.ts";
import { withSqlite } from "./legacy.ts";

// Paperclip's agents, issues, comments and attachments (plan "Legacy store mapping", Decisions 9 and 10), read from the
// `cutover_pc` snapshot and written as history through `work.importHistory`. Only the instance's own company is
// carried: the one the legacy compiled config names. Paperclip keeps archived companies (old bake-offs) whose issue
// numbers collide with it; their issues are listed as dropped, with counts.

const MAX_ATTACHMENT = 25 * 1024 * 1024;
const CHIEF = "chief-of-staff";
// Paperclip's `local_disk` storage under its home (compose mounts `data/paperclip` as PAPERCLIP_HOME).
const STORAGE = "data/paperclip/instances/default/data/storage";

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;
/** Rows of the Paperclip snapshot, each through its Zod schema; `{pc}` in `sql` is the snapshot's schema. */
async function pcRows<T>(ctx: StepCtx, schema: z.ZodType<T>, sql: string, params: unknown[] = []): Promise<T[]> {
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
async function companies(ctx: StepCtx): Promise<{ active: z.infer<typeof Company>; others: z.infer<typeof Company>[] }> {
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
  created_at: z.date(),
  updated_at: z.date(),
});
type Issue = z.infer<typeof Issue>;
const Comment = z.object({ id: z.string(), author_agent_id: z.string().nullable(), author_user_id: z.string().nullable(), body: z.string(), created_at: z.date(), deleted_at: z.date().nullable() });
const Attachment = z.object({
  id: z.string(),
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
            i.created_by_agent_id, i.created_by_user_id, i.created_at, i.updated_at
     from {pc}.issues i left join {pc}.projects p on p.id = i.project_id where i.company_id = $1 order by i.issue_number`,
    [active.id],
  );
  const waits = await withSqlite(ctx.src.root, ["data/kernel/kernel.db"], async (dbs) => {
    const db = dbs.get("data/kernel/kernel.db");
    if (!db) return [];
    return db.rows(Fact, "select seq, type, subject, task, at, actor, data from facts where type in ('work.waiting', 'work.resumed', 'task.commented')");
  });
  const facts: LegacyFact[] = waits.map((f) => ({ ...f, data: safeJson(f.data) }));
  const factsByTask = new Map<string, LegacyFact[]>();
  for (const f of facts) {
    const t = f.subject.startsWith("wait:") ? f.subject.slice(5) : f.subject.startsWith("task:") ? f.subject.slice(5) : f.task;
    if (t) factsByTask.set(t, [...(factsByTask.get(t) ?? []), f]);
  }

  const agentOf = (tx: Tx, legacy: string | null) => (legacy ? mapped(tx, ws, KIND.agent, legacy).then((id) => (id ? AgentId.parse(id) : undefined)) : Promise.resolve(undefined));
  const ownerOf = (legacy: string | null) => (legacy && ownerPc.has(legacy) ? owner.id : undefined);
  const ref = (i: Issue) => i.identifier ?? `${active.issue_prefix}-${i.issue_number}`;

  for (const issue of parentsFirst(issues.map((i) => ({ ...i, parent: i.parent_id })))) {
    try {
      await ctx.store.tx((tx) =>
        upsertMapped(tx, ws, KIND.task, issue.id, async () => {
          const status = taskStatus(issue.status);
          if (typeof status !== "string") throw new Error(status.why);
          const comments: HistoricalComment[] = [];
          const keep = new Set<string>();
          for (const c of await pcRows(ctx, Comment, "select id, author_agent_id, author_user_id, body, created_at, deleted_at from {pc}.issue_comments where issue_id = $1 order by created_at, id", [issue.id])) {
            if (c.deleted_at) {
              await listed(tx, ws, ctx.stage, { kind: "comment", ref: c.id, why: `dropped: deleted on ${ref(issue)}` });
              continue;
            }
            keep.add(c.id);
            comments.push({ ref: c.id, body: c.body, at: c.created_at, ...commentAuthor({ agent: await agentOf(tx, c.author_agent_id), ownerUser: ownerOf(c.author_user_id), body: c.body }) });
          }
          const attachments: HistoricalAttachment[] = [];
          for (const a of await pcRows(
            ctx,
            Attachment,
            `select x.id, x.issue_comment_id comment, s.provider, s.object_key, s.content_type, s.byte_size, s.sha256, s.original_filename
             from {pc}.issue_attachments x join {pc}.assets s on s.id = x.asset_id where x.issue_id = $1 order by x.created_at, x.id`,
            [issue.id],
          )) {
            const att = readAttachment(ctx.src.root, a, ref(issue));
            const on = a.comment && keep.has(a.comment) ? comments.find((c) => c.ref === a.comment) : undefined;
            if (on) on.attachments = [...(on.attachments ?? []), att];
            else attachments.push(att);
          }

          const createdAgent = await agentOf(tx, issue.created_by_agent_id);
          const createdOwner = ownerOf(issue.created_by_user_id);
          const createdBy: Actor = createdAgent ? { kind: "agent", agent: createdAgent, attempt: IMPORTED_ATTEMPT } : createdOwner ? { kind: "user", user: createdOwner } : { kind: "system" };
          const createdAuthority: HistoricalTask["createdAuthority"] = createdOwner && !createdAgent ? "owner" : "external";
          const assignedAgent = await agentOf(tx, issue.assignee_agent_id);
          let assignee: HistoricalTask["assignee"] = assignedAgent ? { agent: assignedAgent } : { user: owner.id };
          if (assignedAgent && status === "open" && !(await enabled(tx, ws, assignedAgent))) {
            const chief = await agentByKey(tx, ws, CHIEF);
            if (!chief?.enabled) throw new Error(`its assignee is retired and no enabled ${CHIEF} takes its open task`);
            assignee = { agent: chief.id };
            const note = `Imported at the cutover: this task's assignee is retired in the new core, so it moved to the chief of staff.`;
            comments.push({ ref: `reassigned:${issue.id}`, body: note, by: { kind: "system" }, authority: "external", at: ctx.now() });
            await listed(tx, ws, ctx.stage, { kind: "task", ref: ref(issue), why: `reassigned: assignee retired, moved to ${CHIEF}` });
          }
          const parent = issue.parent_id ? await mapped(tx, ws, KIND.task, issue.parent_id) : undefined;
          if (issue.project && !(await tx.query("select 1 from core.projects where workspace_id = $1 and name = $2", [ws, issue.project])).rowCount)
            await listed(tx, ws, ctx.stage, { kind: "task.project", ref: ref(issue), why: `project "${issue.project}" has no core.projects row; imported without a project` });
          const wait = status === "open" ? openOwnerWait(issue.id, factsByTask.get(issue.id) ?? []) : undefined;
          const base = {
            number: issue.issue_number,
            title: issue.title,
            body: issue.description ?? "",
            ...(parent ? { parent: TaskId.parse(parent) } : {}),
            ...(issue.project ? { project: issue.project } : {}),
            assignee,
            createdBy,
            createdAuthority,
            createdAt: issue.created_at,
            updatedAt: issue.updated_at,
            comments,
            attachments,
          } satisfies Omit<HistoricalTask, "status">;
          const h: HistoricalTask = wait ? { ...base, status: "waiting_owner", waitingOn: { kind: "reply", requester: await askerOf(tx, ws, wait.asker), question: wait.question, at: wait.at } } : { ...base, status };
          const { task, refs } = await importHistory(tx, ws, h);
          for (const c of comments) {
            const id = refs[c.ref];
            if (id && keep.has(c.ref)) await upsertMapped(tx, ws, KIND.comment, c.ref, async () => id);
            for (const a of c.attachments ?? []) await mapRef(tx, ws, KIND.attachment, a.ref, refs);
          }
          for (const a of attachments) await mapRef(tx, ws, KIND.attachment, a.ref, refs);
          return task;
        }),
      );
    } catch (e) {
      throw new Error(`Paperclip issue ${ref(issue)}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }

  const dropped: Record<string, number> = {};
  await ctx.store.tx(async (tx) => {
    for (const c of others) {
      if (c.issues === 0) continue;
      dropped["archived company"] = (dropped["archived company"] ?? 0) + c.issues;
      await listed(tx, ws, ctx.stage, { kind: "company", ref: c.issue_prefix, why: `dropped: archived company (${c.issues} issues)` });
    }
  });
  const [del] = await pcRows(ctx, z.object({ n: z.coerce.number() }), "select count(*) n from {pc}.issue_comments where company_id = $1 and deleted_at is not null", [active.id]);
  if (del?.n) dropped["deleted comment"] = del.n;
  const imported = await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select count(*)::int n from cutover.idmap where workspace_id = $1 and kind = $2 and legacy_id = any($3)", [ws, KIND.task, issues.map((i) => i.id)]);
    return z.number().parse(rows[0]?.n);
  });
  return { legacy: issues.length, imported, dropped };
}

async function mapRef(tx: Tx, ws: WorkspaceId, kind: string, legacy: string, refs: Record<string, string>) {
  const id = refs[legacy];
  if (id) await upsertMapped(tx, ws, kind, legacy, async () => id);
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

/** Agents before the tasks that name them (`final`: Paperclip is read from its post-freeze dump). */
export const TASK_STEPS: ImportStep[] = [
  { name: "agents", stage: "final", run: importAgents },
  { name: "tasks", stage: "final", run: importTasks },
];
