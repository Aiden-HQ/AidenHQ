import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AgentId, TaskId, UserId, type WorkspaceId } from "../kinds/index.ts";
import { importMemory } from "../memory/index.ts";
import type { Tx } from "../store/index.ts";
import { BUCKETS } from "../work/index.ts";
import { KIND, listed, mapped } from "./idmap.ts";
import { legacyTime, withSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// Projects, Intake's conversation markers, agent memory and the owner's Board state. Board fields are history on the
// imported task rows ("as rows", plan store map): `work.plan` would append `task.planned`, and history appends nothing.

const KERNEL = "data/kernel/kernel.db";
const INTAKE = "data/modules/intake/intake/intake.db";
const BOARD = "data/board/board.sqlite";
/** The legacy Fleet Steward's state: its `followup_snoozes` (task identifier → until) were the owner's snoozes of brief lines. */
const STEWARD = "data/modules/fleet-steward/steward/state.json";
const StewardSnoozes = z.object({ followup_snoozes: z.string().optional() }).catch({});

const none = (): Counts => ({ legacy: 0, imported: 0, dropped: {} });
const drop = (c: Counts, why: string) => (c.dropped[why] = (c.dropped[why] ?? 0) + 1);
const taskOf = async (tx: Tx, ws: WorkspaceId, legacy: string) => TaskId.optional().parse(await mapped(tx, ws, KIND.task, legacy));

/** Projects by name, from Paperclip's projects and the kernel's repo map; runs before the tasks that name them. */
export async function importProjects(ctx: StepCtx): Promise<Counts> {
  const c = none();
  const repos = new Map<string, Set<string>>();
  const add = (name: string, repo?: string) => {
    const set = repos.get(name) ?? new Set<string>();
    if (repo) set.add(repo);
    repos.set(name, set);
  };
  for (const p of await pcRows(ctx, z.object({ name: z.string() }), `select name from ${pcTable(ctx, "projects")}`)) add(p.name);
  await withSqlite(ctx.src.root, [KERNEL], async (dbs) => {
    for (const r of dbs.get(KERNEL)?.rows(z.object({ repo: z.string(), project: z.string() }), "select repo, project from project_repos order by project, repo") ?? []) add(r.project, r.repo);
  });
  await ctx.owner.tx(async (tx) => {
    for (const [name, set] of repos) {
      c.legacy++;
      await tx.query(
        `insert into core.projects (workspace_id, name, repos) values ($1, $2, $3)
         on conflict (workspace_id, name) do update set repos = (select array(select distinct unnest(core.projects.repos || excluded.repos) order by 1))`,
        [ctx.ws, name, [...set].sort()],
      );
      c.imported++;
    }
  });
  return c;
}

const pcTable = (ctx: StepCtx, t: string) => `"${ctx.src.pcSchema.replaceAll('"', '""')}"."${t}"`;
// The Paperclip snapshot is a scratch schema of the new Postgres (Decision 5), read like any legacy row.
async function pcRows<T>(ctx: StepCtx, schema: z.ZodType<T>, sql: string): Promise<T[]> {
  const { rows } = await ctx.owner.pool.query(sql);
  return rows.map((r) => schema.parse(r));
}

const Marker = z.object({ conv: z.string(), task: z.string(), open: z.number(), key: z.string().nullable(), author: z.string().nullable(), account: z.string().nullable(), name: z.string().nullable() });
/**
 * Intake's open conversation markers on imported tasks, so Intake never files the same conversation again: the conversation
 * marker, and Intake's filing (its key for the conversation, with the sender, account and name its rules read).
 */
export async function importMarkers(ctx: StepCtx): Promise<Counts> {
  const c = none();
  await withSqlite(ctx.src.root, [INTAKE], async (dbs) => {
    const rows = dbs.get(INTAKE)?.rows(Marker, "select conv, task, open, key, author, account, name from markers order by conv") ?? [];
    await ctx.owner.tx(async (tx) => {
      for (const m of rows) {
        c.legacy++;
        if (m.open !== 1) {
          drop(c, "closed");
          continue;
        }
        const task = await taskOf(tx, ctx.ws, m.task);
        if (!task) {
          drop(c, "task not imported");
          continue;
        }
        await tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ctx.ws, `source:${m.conv}`, task]);
        const evidence = Object.fromEntries(Object.entries({ conv: m.conv, key: m.key, author: m.author, account: m.account, name: m.name }).filter(([, v]) => v !== null));
        await tx.query("insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence) values ($1, $2, $3, 'intake', 'owner', $4) on conflict do nothing", [ctx.ws, `intake:conv:${createHash("sha256").update(m.conv).digest("hex").slice(0, 32)}`, task, JSON.stringify(evidence)]);
        c.imported++;
      }
    });
  });
  return c;
}

const Doc = z.object({ facts: z.array(z.object({ date: z.string(), src: z.string(), fact: z.string() })), forgotten: z.array(z.string()) });
/** Each agent's memory document, one row per fact, through the memory module's import entry. */
export async function importMemoryFiles(ctx: StepCtx): Promise<Counts> {
  const c = none();
  const dir = join(ctx.src.root, "data/kernel/memory/agents");
  const files = (() => {
    try {
      return readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
  })();
  await ctx.owner.tx(async (tx) => {
    for (const f of files.sort()) {
      const key = f.slice(0, -".json".length);
      const doc = Doc.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
      c.legacy += doc.facts.length;
      const { rows } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ctx.ws, key]);
      const agent = AgentId.optional().parse(rows[0]?.id);
      if (!agent) {
        for (const _ of doc.facts) drop(c, "agent not in the new core");
        await listed(tx, ctx.ws, ctx.stage, { kind: "memory", ref: key, why: "no agent with this key in the new core" });
        continue;
      }
      const { cut } = await importMemory(tx, ctx.ws, agent, doc.facts.map((l) => ({ fact: l.fact, src: l.src, day: l.date })), doc.forgotten);
      for (const [i, head] of cut.entries()) await listed(tx, ctx.ws, ctx.stage, { kind: "memory_cut", ref: `${key}:${i}`, why: `fact over 500 characters cut at a word: ${head}…` });
      c.imported += doc.facts.length;
    }
  });
  return c;
}

const Placement = z.object({ issue_id: z.string(), bucket: z.string(), rank: z.number() });
const Seen = z.object({ issue_id: z.string(), seen_at: legacyTime });
const Snooze = z.object({ account_id: z.string(), item_id: z.string(), until: legacyTime });
const Labeled = z.object({ issue_id: z.string(), name: z.string(), color: z.string() });
/** The owner's buckets, ranks, reads, snoozes and labels on imported tasks. */
export async function importBoard(ctx: StepCtx): Promise<Counts> {
  const c = none();
  const labels = await pcRows(ctx, Labeled, `select il.issue_id::text, l.name, l.color from ${pcTable(ctx, "issue_labels")} il join ${pcTable(ctx, "labels")} l on l.id = il.label_id order by 1, 2`);
  await withSqlite(ctx.src.root, [BOARD], async (dbs) => {
    const board = dbs.get(BOARD);
    const placements = board?.rows(Placement, "select issue_id, bucket, rank from placements order by issue_id") ?? [];
    const seen = board?.rows(Seen, "select issue_id, seen_at from seen order by issue_id") ?? [];
    const snoozes = board?.rows(Snooze, "select account_id, item_id, until from home_snoozes order by account_id, item_id") ?? [];
    // An unreadable file or map is listed and leaves only these snoozes out, never the rest of the Board.
    let briefSnoozes: [string, string][] = [];
    let unreadable: string | undefined;
    try {
      const steward = existsSync(join(ctx.src.root, STEWARD)) ? StewardSnoozes.parse(JSON.parse(readFileSync(join(ctx.src.root, STEWARD), "utf8"))).followup_snoozes : undefined;
      briefSnoozes = Object.entries(z.record(z.string(), z.string()).parse(JSON.parse(steward ?? "{}")));
    } catch (e) {
      unreadable = String(e instanceof Error ? e.message : e).slice(0, 300);
    }
    await ctx.owner.tx(async (tx) => {
      const owner = UserId.optional().parse((await tx.query("select id from core.users where workspace_id = $1 and role = 'owner'", [ctx.ws])).rows[0]?.id);
      for (const p of placements) {
        c.legacy++;
        const task = await taskOf(tx, ctx.ws, p.issue_id);
        const bucket = BUCKETS.find((b) => b === p.bucket);
        if (!task || !bucket) {
          drop(c, task ? "unknown bucket" : "task not imported");
          if (task) await listed(tx, ctx.ws, ctx.stage, { kind: "board_bucket", ref: p.issue_id, why: `bucket "${p.bucket}" has no new-core bucket` });
          continue;
        }
        // Only a task assigned to a person has a bucket (tasks_bucket_owner).
        const r = await tx.query("update core.tasks set bucket = $3, bucket_rank = $4 where workspace_id = $1 and id = $2 and assignee_user_id is not null", [ctx.ws, task, bucket, p.rank]);
        if (r.rowCount) c.imported++;
        else drop(c, "not a person's task");
      }
      for (const l of labels) {
        c.legacy++;
        const task = await taskOf(tx, ctx.ws, l.issue_id);
        if (!task) {
          drop(c, "task not imported");
          continue;
        }
        // A chat's label became its kind at the tasks step (`chat_agent`), not a label.
        if (l.name === "chat") {
          c.imported++;
          continue;
        }
        const name = l.name.trim().slice(0, 60);
        await tx.query("insert into core.labels (workspace_id, name, color) values ($1, $2, $3) on conflict do nothing", [ctx.ws, name, l.color]);
        await tx.query("update core.tasks set labels = array(select distinct unnest(labels || array[$3]) order by 1) where workspace_id = $1 and id = $2", [ctx.ws, task, name]);
        c.imported++;
      }
      if (!owner) return;
      for (const s of seen) {
        c.legacy++;
        const task = await taskOf(tx, ctx.ws, s.issue_id);
        if (!task) {
          drop(c, "task not imported");
          continue;
        }
        await tx.query(
          "insert into core.task_reads (workspace_id, user_id, task_id, at) values ($1, $2, $3, $4) on conflict (workspace_id, user_id, task_id) do update set at = greatest(core.task_reads.at, excluded.at)",
          [ctx.ws, owner, task, s.seen_at],
        );
        c.imported++;
      }
      // Only the owner's snoozes carry (the identity step mapped the owner's legacy account, and only it), and only of a
      // task: an answer snooze (`<issue>:<wait since>`) names a legacy wait the new core does not have.
      const legacyOwner = z.string().optional().parse((await tx.query("select legacy_id from cutover.idmap where workspace_id = $1 and kind = $2", [ctx.ws, KIND.user])).rows[0]?.legacy_id);
      for (const s of snoozes) {
        c.legacy++;
        const why = s.account_id !== legacyOwner ? "not the owner's" : s.item_id.includes(":") ? "answer snooze" : s.until <= ctx.now() ? "expired" : undefined;
        const task = why ? undefined : await taskOf(tx, ctx.ws, s.item_id);
        if (!task) {
          drop(c, why ?? "task not imported");
          continue;
        }
        await tx.query(
          "insert into core.snoozes (workspace_id, user_id, ref, until) values ($1, $2, $3, $4) on conflict (workspace_id, user_id, ref) do update set until = excluded.until",
          [ctx.ws, owner, `task:${task}`, s.until],
        );
        c.imported++;
      }
      if (unreadable) await listed(tx, ctx.ws, ctx.stage, { kind: "brief_snoozes", ref: STEWARD, why: `unreadable, so the brief snoozes are not carried: ${unreadable}` });
      // The owner's snoozes of brief lines (by task identifier) are snoozes of that task on Home; the later end wins.
      for (const [identifier, until] of briefSnoozes) {
        c.legacy++;
        const at = new Date(until);
        const issue = z.string().optional().parse((await tx.query(`select id::text from ${pcTable(ctx, "issues")} where identifier = $1`, [identifier])).rows[0]?.id);
        const task = Number.isNaN(at.getTime()) || at <= ctx.now() || !issue ? undefined : await taskOf(tx, ctx.ws, issue);
        if (!task) {
          drop(c, issue ? "brief snooze expired or task not imported" : "brief snooze of an unknown task");
          continue;
        }
        await tx.query(
          "insert into core.snoozes (workspace_id, user_id, ref, until) values ($1, $2, $3, $4) on conflict (workspace_id, user_id, ref) do update set until = greatest(core.snoozes.until, excluded.until)",
          [ctx.ws, owner, `task:${task}`, at],
        );
        c.imported++;
      }
    });
  });
  return c;
}
