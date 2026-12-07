import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { KIND, listed, mapped } from "./idmap.ts";
import { legacyTime, withSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// Run history (owner, 2026-12-07): the last 30 days of agents' runs, with their transcripts and tool calls, so run views,
// debugging and evals keep working across the cutover. Each legacy run (a kernel job, or a Paperclip heartbeat run) becomes
// a finished attempt on its task, with one work item that is already ended (retention prunes it like any other) and its
// transcript as stored model outputs of kind `imported` (never `final`, so search and the loop's replay ignore them). Its
// cost stays in the imported spend totals; the run's own ledger is an output step, never a `core.spend` row. Older runs are
// dropped, as retention would. Nothing here queues, enqueues or appends an event.

const KERNEL = "data/kernel/kernel.db";
export const RUN_DAYS = 30;
const DAY = 86_400_000;
/** At most this many transcript items per run (the first and the last ones), each string cut to `TEXT_MAX`. */
const ITEMS_MAX = 400;
const HEAD = 100;
const TEXT_MAX = 4_000;

/** Legacy job states: the finished ones become attempts; the running ones are owed work (`import:job:`), not history. */
export const JOB_STATES: Record<string, "done" | "failed" | "owed"> = {
  done: "done",
  failed: "failed",
  cancelled: "failed",
  lost: "failed",
  timeout: "failed",
  stopped: "failed",
  stalled: "failed",
  admitted: "owed",
  running: "owed",
};
const PC_OWED = new Set(["queued", "running", "scheduled_retry"]);

const Job = z.object({
  id: z.string(),
  agent: z.string(),
  task: z.string(),
  engine: z.string(),
  log: z.string(),
  at: legacyTime,
  ended: legacyTime.nullable(),
  state: z.string(),
  exit: z.number().nullable(),
  final: z.string(),
  why: z.string(),
  usage: z.string().nullable(),
  authority: z.string().nullable(),
});
const Call = z.object({ run_id: z.string(), model: z.string(), calls: z.number(), input: z.number(), cached: z.number(), output: z.number(), usd: z.number().nullable() });
const PcRun = z.object({
  id: z.string(),
  agent_id: z.string(),
  issue_id: z.string().nullable(),
  status: z.string(),
  started_at: z.date().nullable(),
  finished_at: z.date().nullable(),
  created_at: z.date(),
  error: z.string().nullable(),
  stdout_excerpt: z.string().nullable(),
  stderr_excerpt: z.string().nullable(),
  usage_json: z.unknown(),
  // An issue-recovery run names its task only in its context.
  context_snapshot: z.object({ issueId: z.string().optional() }).loose().nullable(),
});

/** The first day the import carries: 30 days before the first `final` stage began, so every stage and verification agree. */
export async function runCutoff(store: Store, ws: WorkspaceId): Promise<Date | undefined> {
  const { rows } = await store.pool.query("select min(started_at) as at from cutover.runs where workspace_id = $1 and stage = 'final'", [ws]);
  const at = z.date().nullable().parse(rows[0]?.at ?? null);
  return at ? new Date(at.getTime() - RUN_DAYS * DAY) : undefined;
}

// Postgres JSON holds no NUL and no lone surrogate (a cut can split a pair): both are taken out before a value is stored.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const clean = (s: string) => s.replaceAll("\u0000", "").replace(LONE, "\uFFFD");
/** A JSON replacer that cleans every string value the same way, wherever it sits. */
const storable = (_key: string, v: unknown) => (typeof v === "string" ? clean(v) : v);
const cut = (s: string) => clean(s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}… (${s.length - TEXT_MAX} more characters)` : s);
const texts = (v: unknown): string =>
  Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : typeof x === "object" && x && "text" in x && typeof x.text === "string" ? x.text : "")).filter(Boolean).join("\n") : "";

type Item = { at: number | null; output: Record<string, unknown> };
const Completed = z.object({ method: z.literal("item/completed"), params: z.object({ item: z.looseObject({ type: z.string() }) }) });

/** One finished transcript item (Codex's app-server `item/completed`) as a stored output: what was said, run or called. */
function transcriptItem(item: z.infer<typeof Completed>["params"]["item"]): Item {
  const at = typeof item["completedAtMs"] === "number" ? item["completedAtMs"] : typeof item["startedAtMs"] === "number" ? item["startedAtMs"] : null;
  const base = { kind: "imported", type: item.type };
  switch (item.type) {
    case "agentMessage":
      return { at, output: { ...base, text: cut(String(item["text"] ?? "")) } };
    case "reasoning":
      return { at, output: { ...base, text: cut(texts(item["content"]) || texts(item["summary"])) } };
    case "userMessage":
      return { at, output: { ...base, text: cut(texts(item["content"])) } };
    case "commandExecution":
      return { at, output: { ...base, command: cut(String(item["command"] ?? "")), exitCode: item["exitCode"] ?? null, text: cut(String(item["aggregatedOutput"] ?? "")) } };
    case "mcpToolCall": {
      const result = z.object({ content: z.unknown() }).nullish().catch(null).parse(item["result"]);
      return { at, output: { ...base, tool: `${String(item["server"] ?? "")}.${String(item["tool"] ?? "")}`, arguments: cut(JSON.stringify(item["arguments"] ?? null)), text: cut(result ? texts(result.content) : String(item["error"] ?? "")) } };
    }
    default: {
      const { id: _id, ...rest } = item;
      return { at, output: { ...base, text: cut(JSON.stringify(rest)) } };
    }
  }
}

// Claude Code's stream (`--output-format stream-json`): an assistant message's text and tool calls, a user message's tool results.
const ClaudeLine = z.object({ type: z.enum(["assistant", "user"]), message: z.object({ content: z.array(z.looseObject({ type: z.string() })) }) });
function claudeItems(line: z.infer<typeof ClaudeLine>): Item[] {
  return line.message.content.flatMap((c): Item[] => {
    if (c.type === "text") return [{ at: null, output: { kind: "imported", type: "agentMessage", text: cut(String(c["text"] ?? "")) } }];
    if (c.type === "thinking") return [{ at: null, output: { kind: "imported", type: "reasoning", text: cut(String(c["thinking"] ?? "")) } }];
    if (c.type === "tool_use") return [{ at: null, output: { kind: "imported", type: "toolCall", tool: String(c["name"] ?? ""), arguments: cut(JSON.stringify(c["input"] ?? null)) } }];
    if (c.type === "tool_result") return [{ at: null, output: { kind: "imported", type: "toolResult", text: cut(typeof c["content"] === "string" ? c["content"] : texts(c["content"])) } }];
    return [];
  });
}

/** A runner log's transcript: every finished item (Codex's app-server or Claude Code's stream), or, for a log in another format, its last lines as one item. */
export function transcript(text: string): Item[] {
  const items: Item[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A line cut short (a run killed mid-write) is not an item.
      continue;
    }
    const codex = Completed.safeParse(parsed);
    if (codex.success) items.push(transcriptItem(codex.data.params.item));
    const claude = ClaudeLine.safeParse(parsed);
    if (claude.success) items.push(...claudeItems(claude.data));
  }
  if (items.length || !text.trim()) return items;
  return [{ at: null, output: { kind: "imported", type: "log", text: cut(text.length > TEXT_MAX ? `…${text.slice(-TEXT_MAX)}` : text) } }];
}

/** The first and last items when a run said more than the cap, with how many were left out between them. */
function capped(items: Item[]): { items: Item[]; omitted: number } {
  if (items.length <= ITEMS_MAX) return { items, omitted: 0 };
  return { items: [...items.slice(0, HEAD), ...items.slice(items.length - (ITEMS_MAX - HEAD))], omitted: items.length - ITEMS_MAX };
}

type Run = { id: string; agent: string; task: string; state: "done" | "failed"; why: string | null; started: Date; ended: Date; authority: "owner" | "external"; outcome: Record<string, unknown>; items: Item[]; ledger: z.infer<typeof Call>[] };

/** One run, written once: its ended work item, its finished attempt and its outputs, in one transaction. */
async function writeRun(tx: Tx, ws: WorkspaceId, r: Run): Promise<void> {
  await tx.query(
    `insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, $2, $3, $4, 0, 1, $2, 'done', $5) on conflict do nothing`,
    [ws, r.id, r.agent, r.task, r.ended],
  );
  await tx.query(
    `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, outcome, started_at, ended_at, why)
     values ($1, $2, $3, $4, $2, $2, $5, $6, $7, $8, $9, $10) on conflict (workspace_id, id) do update set outcome = excluded.outcome`,
    [ws, r.id, r.agent, r.task, r.authority, r.state, JSON.stringify(r.outcome, storable), r.started, r.ended, r.why === null ? null : clean(r.why)],
  );
  const { items, omitted } = capped(r.items);
  const step = (n: number) => `import:${String(n).padStart(4, "0")}`;
  // Items keep their own times; one without stays in order after the one before it. One statement per run: a month of
  // runs is written while legacy is frozen.
  const rows: { step: string; output: Record<string, unknown>; at: string }[] = [];
  let last = r.started.getTime();
  for (const [i, it] of items.entries()) {
    last = Math.max(last, it.at ?? last);
    rows.push({ step: step(i), output: it.output, at: new Date(last).toISOString() });
    if (i === HEAD - 1 && omitted) rows.push({ step: `${step(i)}:omitted`, output: { kind: "imported", type: "omitted", text: `${omitted} items left out` }, at: new Date(last).toISOString() });
  }
  if (r.ledger.length) rows.push({ step: "import:ledger", output: { kind: "imported", type: "ledger", calls: r.ledger.map(({ run_id: _r, ...c }) => c) }, at: r.ended.toISOString() });
  // A run carried before its log was staged gets its whole transcript now, not merged with the outputs it had.
  await tx.query("delete from core.model_outputs where workspace_id = $1 and work_item = $2", [ws, r.id]);
  await tx.query(
    `insert into core.model_outputs (workspace_id, work_item, step, output, at)
     select $1, $2, x.step, x.output, x.at from jsonb_to_recordset($3::jsonb) as x(step text, output jsonb, at timestamptz) on conflict do nothing`,
    [ws, r.id, JSON.stringify(rows, storable)],
  );
}

/** The runs an earlier stage already carried, read once: a re-run skips them without reading their logs again. */
// A run imported while its log was missing is not done: a later stage with the log carries its transcript.
const carried = async (store: Store, ws: WorkspaceId) => new Set((await store.pool.query("select id from core.attempts where workspace_id = $1 and id like 'import-%' and coalesce(outcome->>'transcript', '') <> 'missing'", [ws])).rows.map((r) => String(r.id)));
const json = (s: string | null): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return s;
  }
};

/** The kernel's jobs in the window: each finished one an attempt (once), with its runner log's transcript and its ledger. */
async function kernelRuns(ctx: StepCtx, cutoff: Date, counts: Counts, done: Set<string>): Promise<void> {
  const { jobs, calls } = await withSqlite(ctx.src.root, [KERNEL], async (dbs) => {
    const db = dbs.get(KERNEL);
    if (!db) return { jobs: [], calls: [] };
    return {
      jobs: db.rows(Job, "select id, agent, task, engine, log, at, ended, state, exit, final, why, usage, authority from jobs where at >= ? order by at", cutoff.getTime()),
      calls: db.rows(Call, "select run_id, model, count(*) calls, sum(input) input, sum(cached) cached, sum(output) output, sum(cost_usd) usd from calls where run_id is not null and at >= ? group by run_id, model", cutoff.toISOString()),
    };
  });
  const ledger = new Map<string, z.infer<typeof Call>[]>();
  for (const c of calls) ledger.set(c.run_id, [...(ledger.get(c.run_id) ?? []), c]);
  for (const j of jobs) {
    const state = JOB_STATES[j.state];
    if (!state) throw new Error(`runs: job ${j.id} is in state ${j.state}, which the import has no mapping for`);
    if (state === "owed") continue;
    counts.legacy++;
    const id = `import-run-${j.id}`;
    if (done.has(id)) {
      counts.imported++;
      continue;
    }
    const [agent, task] = await ctx.owner.tx(async (tx) => [await mapped(tx, ctx.ws, KIND.agent, j.agent), await mapped(tx, ctx.ws, KIND.task, j.task)]);
    if (!agent || !task) {
      counts.dropped["not carried"] = (counts.dropped["not carried"] ?? 0) + 1;
      await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "run", ref: j.id, why: "not carried: its task or agent was not imported" }));
      continue;
    }
    // A job cancelled before it started never had a log.
    const log = ctx.runnerLogs && j.log ? join(ctx.runnerLogs, basename(j.log)) : undefined;
    const items = log && existsSync(log) ? transcript(readFileSync(log, "utf8")) : [];
    if (j.final) items.push({ at: j.ended?.getTime() ?? null, output: { kind: "imported", type: "final", text: cut(j.final) } });
    await ctx.owner.tx((tx) =>
      writeRun(tx, ctx.ws, {
        id, agent, task, state, why: state === "done" ? null : j.state, started: j.at, ended: j.ended ?? j.at,
        authority: j.authority === "owner" ? "owner" : "external",
        outcome: { imported: "job", job: j.id, engine: j.engine, exit: j.exit, why: json(j.why), usage: json(j.usage), transcript: log && existsSync(log) ? "carried" : "missing" },
        items, ledger: ledger.get(j.id) ?? [],
      }),
    );
    // A run that had a log the copy did not hold is named in the report (verification checks each is).
    if (j.log && !(log && existsSync(log))) await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "run-transcript", ref: j.id, why: "its runner log was not found: the run imports without its transcript" }));
    counts.imported++;
  }
}

/** Paperclip's heartbeat runs in the window, from its snapshot: the excerpts it kept are the transcript. */
async function paperclipRuns(ctx: StepCtx, cutoff: Date, counts: Counts, done: Set<string>): Promise<void> {
  const has = await ctx.owner.pool.query("select 1 from information_schema.tables where table_schema = $1 and table_name = 'heartbeat_runs'", [ctx.src.pcSchema]);
  if (!has.rowCount) return;
  const { rows } = await ctx.owner.pool.query(
    `select id::text, agent_id::text, issue_id::text, status, started_at, finished_at, created_at, error, stdout_excerpt, stderr_excerpt, usage_json, context_snapshot from "${ctx.src.pcSchema}".heartbeat_runs where created_at >= $1 order by created_at`,
    [cutoff],
  );
  for (const raw of rows) {
    const r = PcRun.parse(raw);
    if (PC_OWED.has(r.status)) continue;
    counts.legacy++;
    const id = `import-pc-${r.id}`;
    if (done.has(id)) {
      counts.imported++;
      continue;
    }
    const [agent, task] = await ctx.owner.tx(async (tx) => [await mapped(tx, ctx.ws, KIND.agent, r.agent_id), (r.issue_id ?? r.context_snapshot?.issueId) ? await mapped(tx, ctx.ws, KIND.task, r.issue_id ?? r.context_snapshot?.issueId ?? "") : undefined]);
    if (!agent || !task) {
      counts.dropped["not carried"] = (counts.dropped["not carried"] ?? 0) + 1;
      await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "run", ref: `paperclip:${r.id}`, why: "not carried: its task or agent was not imported" }));
      continue;
    }
    const started = r.started_at ?? r.created_at;
    const ended = r.finished_at ?? started;
    const items: Item[] = [
      ...(r.stdout_excerpt ? [{ at: null, output: { kind: "imported", type: "stdout", text: cut(r.stdout_excerpt) } }] : []),
      ...(r.stderr_excerpt ? [{ at: null, output: { kind: "imported", type: "stderr", text: cut(r.stderr_excerpt) } }] : []),
    ];
    const ok = r.status === "succeeded" || r.status === "completed";
    await ctx.owner.tx((tx) =>
      writeRun(tx, ctx.ws, { id, agent, task, state: ok ? "done" : "failed", why: ok ? null : (r.error ?? r.status), started, ended, authority: "external", outcome: { imported: "paperclip", run: r.id, status: r.status, usage: r.usage_json ?? null }, items, ledger: [] }),
    );
    counts.imported++;
  }
}

/** `final` carries the bulk; `tail` the runs that finished since. Each run is written once by its id. */
export async function importRuns(ctx: StepCtx): Promise<Counts> {
  const cutoff = await runCutoff(ctx.owner, ctx.ws);
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  // The window starts at the first final stage; without one nothing was carried yet (verification names it).
  if (!cutoff) return counts;
  const done = await carried(ctx.owner, ctx.ws);
  await kernelRuns(ctx, cutoff, counts, done);
  await paperclipRuns(ctx, cutoff, counts, done);
  return counts;
}

/** Every finished legacy job in the window has its attempt, or was listed as not carried (verification's `runs` check). */
export async function runProblems(store: Store, ws: WorkspaceId, root: string, pcSchema: string): Promise<string[]> {
  const cutoff = await runCutoff(store, ws);
  if (!cutoff) return ["runs: no final stage ran"];
  const jobs = await withSqlite(root, [KERNEL], async (dbs) => dbs.get(KERNEL)?.rows(z.object({ id: z.string(), state: z.string(), log: z.string() }), "select id, state, log from jobs where at >= ?", cutoff.getTime()) ?? []);
  const have = new Set((await store.pool.query("select id from core.attempts where workspace_id = $1 and id like 'import-run-%'", [ws])).rows.map((r) => String(r.id)));
  const dropped = new Set((await store.pool.query("select ref from cutover.report where workspace_id = $1 and kind = 'run'", [ws])).rows.map((r) => String(r.ref)));
  const problems = jobs.filter((j) => JOB_STATES[j.state] !== "owed" && !have.has(`import-run-${j.id}`) && !dropped.has(j.id)).map((j) => `run ${j.id}: not imported`);
  const pc = await store.pool.query("select 1 from information_schema.tables where table_schema = $1 and table_name = 'heartbeat_runs'", [pcSchema]);
  if (pc.rowCount) {
    const { rows } = await store.pool.query(`select id::text as id, status from "${pcSchema}".heartbeat_runs where created_at >= $1`, [cutoff]);
    const carried = new Set((await store.pool.query("select id from core.attempts where workspace_id = $1 and id like 'import-pc-%'", [ws])).rows.map((r) => String(r.id)));
    for (const r of rows.map((x) => z.object({ id: z.string(), status: z.string() }).parse(x)))
      if (!PC_OWED.has(r.status) && !carried.has(`import-pc-${r.id}`) && !dropped.has(`paperclip:${r.id}`)) problems.push(`paperclip run ${r.id}: not imported`);
  }
  // A run that had a log but imported without its transcript is named in the report, never lost unseen.
  const listedTranscripts = new Set((await store.pool.query("select ref from cutover.report where workspace_id = $1 and kind = 'run-transcript'", [ws])).rows.map((r) => String(r.ref)));
  const missing = await store.pool.query("select outcome->>'job' as job from core.attempts where workspace_id = $1 and id like 'import-run-%' and outcome->>'transcript' = 'missing'", [ws]);
  const logged = new Set(jobs.filter((j) => j.log).map((j) => j.id));
  for (const m of missing.rows.map((r) => String(r.job))) if (logged.has(m) && !listedTranscripts.has(m)) problems.push(`run ${m}: imported without its transcript and not reported`);
  const live = await store.pool.query("select a.id from core.attempts a join core.work_items w on w.workspace_id = a.workspace_id and w.id = a.work_item where a.workspace_id = $1 and a.id like 'import-%' and (a.state = 'running' or w.ended_at is null)", [ws]);
  problems.push(...live.rows.map((r) => `run ${String(r.id)}: imported as still running`));
  return problems;
}
