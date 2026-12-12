import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import pg from "pg";
import { z } from "zod";
import { CAPTURE_DIR, EvalCase, type Who } from "./cases.ts";
import { MODULE_EVALS } from "./modules.ts";
import type { Q } from "./tape.ts";
import { STORE_DIR } from "./run.ts";

// `bun run eval:capture --agent <key> --from YYYY-MM-DD --to YYYY-MM-DD [--attempts id,…]`: an install's finished agent runs, as
// the core recorded them, into the private fixture store (`<store>/core/<day>.ndjson.gz`, mode 0600), read from its database
// (`CAPTURE_DATABASE_URL`, read-only use). Only the store holds case text; a folder inside a Git worktree is refused.

const DAY = 86_400_000;
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const RUN_COMMENTS = 50;
const SEEN_COMMENTS = 20;
const str = (v: unknown) => z.string().parse(v);
const num = (v: unknown) => z.coerce.number().parse(v);
const ms = (v: unknown) => z.date().parse(v).getTime();

/** An actor as the case names it: the owner, an agent by key, or the core's own actor kind as it was. */
function whoOf(actor: unknown, keys: ReadonlyMap<string, string>): Who {
  const a = z.looseObject({ kind: z.string(), agent: z.string().optional() }).parse(actor);
  if (a.kind === "user") return { kind: "owner" };
  if (a.kind === "agent") return { kind: "agent", key: keys.get(a.agent ?? "") ?? "unknown" };
  return a;
}

// The task numbers a run's core calls named by their task arguments.
const TASK_KEYS = new Set(["task", "tasks", "parent", "blocked_by", "blocker", "blockers", "number"]);
function namedTasks(args: unknown, out: Set<number>, key = ""): void {
  if (Array.isArray(args)) for (const v of args) namedTasks(v, out, key);
  else if (args && typeof args === "object") for (const [k, v] of Object.entries(args)) namedTasks(v, out, k);
  else if (TASK_KEYS.has(key) && (typeof args === "number" || (typeof args === "string" && /^#?\d{1,9}$/.test(args)))) out.add(Number(String(args).replace("#", "")));
}

/** One finished attempt as a case: its task and inputs as the run met them, its agent and team, and its boxes' recorded calls. */
export async function captureAttempt(q: Q, ws: string, attempt: string): Promise<EvalCase | undefined> {
  const [a] = await q(
    `select a.id, a.task_id, a.work_item, a.started_at, a.ended_at, g.id as agent_id, g.key, g.handbook, g.skills, g.module, t.number, t.title, t.body, t.chat_agent is not null as chat, w.from_rev, w.to_rev
     from core.attempts a join core.agents g on g.id = a.agent_id join core.tasks t on t.id = a.task_id join core.work_items w on w.workspace_id = a.workspace_id and w.id = a.work_item
     where a.workspace_id = $1 and a.id = $2`,
    [ws, attempt],
  );
  if (!a) throw new Error(`no attempt ${attempt}`);
  // An owner chat runs on the chat path, which the replay does not drive.
  if (a.chat === true) return undefined;
  const started = z.date().parse(a.started_at);
  const keys = new Map((await q("select id, key from core.agents where workspace_id = $1", [ws])).map((r) => [str(r.id), str(r.key)]));
  const team = (await q("select g.key, r.key as lead, g.settler from core.agents g left join core.agents r on r.id = g.reports_to where g.workspace_id = $1 order by g.key", [ws])).map((r) => ({ key: str(r.key), reportsTo: r.lead === null ? null : str(r.lead), settler: r.settler === true }));
  const owner = (await q("select name from core.users where workspace_id = $1 and role = 'owner' order by created_at limit 1", [ws]))[0];
  const inputs = await q(
    `select i.sender, i.authority, i.body, i.comment_id, i.tools, c.body as comment from core.inputs i left join core.comments c on c.workspace_id = i.workspace_id and c.id = i.comment_id
     where i.workspace_id = $1 and i.task_id = $2 and i.agent_id = $3 and i.revision > $4 and i.revision <= $5 order by i.revision`,
    [ws, a.task_id, a.agent_id, a.from_rev, a.to_rev],
  );
  const delivered = inputs.flatMap((i) => (i.comment_id ? [str(i.comment_id)] : []));
  const commentsOf = async (task: unknown, n: number) =>
    (
      await q(`select author, body, kind from (select author, body, kind, at from core.comments where workspace_id = $1 and task_id = $2 and at < $3 and not (id::text = any($4)) order by at desc limit $5) x order by at`, [ws, task, started, delivered, n])
    ).map((r) => ({ by: whoOf(r.author, keys), text: str(r.body), notice: r.kind === "notice" }));
  const boxes = await q("select id, run_state, result->>'exit' as exit from core.sandboxes where workspace_id = $1 and work_item = $2 and launched_by = $3 and kind = 'session' order by created_at", [ws, a.work_item, attempt]);
  const calls = (
    await q("select seq, connection, tool, args, text, is_error, images from core.tool_calls where workspace_id = $1 and sandbox = any($2) order by at, seq", [ws, boxes.map((b) => str(b.id))])
  ).map((r) => ({ seq: num(r.seq), connection: r.connection === null ? null : str(r.connection), tool: str(r.tool), args: r.args, text: str(r.text), is_error: r.is_error === true, images: num(r.images) }));
  // Whole: every box ended its turn, holds a row for each call it counted, and was answered nothing outside them; and no answer
  // carried an image, which the replay cannot show.
  const rowsOf = new Map((await q("select sandbox, count(*)::int as n from core.tool_calls where workspace_id = $1 and sandbox = any($2) group by sandbox", [ws, boxes.map((b) => str(b.id))])).map((r) => [str(r.sandbox), num(r.n)]));
  const complete = boxes.length > 0 && calls.every((c) => c.images === 0) && boxes.every((b) => {
    const s = z.looseObject({ calls: z.number().default(0), unrecorded: z.literal(true).optional() }).parse(b.run_state ?? {});
    return b.exit === "done" && !s.unrecorded && (rowsOf.get(str(b.id)) ?? 0) === s.calls;
  });
  // The tasks its core calls named, by their arguments or in their answers (a search's hits): the world it found.
  const named = new Set<number>();
  for (const c of calls) {
    if (c.connection !== "core") continue;
    namedTasks(c.args, named);
    if (!c.is_error) namedTasks(parseJson(c.text), named);
  }
  // The agent's module keeps what its own scoring needs (its rows the run acted on, the owner's corrections since), and names
  // the tasks the run found through its own reads.
  const own = a.module === null ? undefined : MODULE_EVALS.get(str(a.module));
  const kept = own ? await own.capture(q, ws, { attempt, started, ended: a.ended_at === null ? null : z.date().parse(a.ended_at), calls }) : undefined;
  for (const n of kept?.tasks ?? []) named.add(n);
  named.delete(num(a.number));
  const tasks = [];
  for (const n of [...named].sort((x, y) => x - y)) {
    // A task the run itself filed did not exist when it began.
    const [t] = await q(
      `select t.id, t.number, t.title, t.body, t.status, t.created_at, t.updated_at >= $3 as changed, t.closed_at is not null and t.closed_at < $3 as closed_before, g.key as agent, t.assignee_user_id is not null as owner from core.tasks t left join core.agents g on g.id = t.assignee_agent_id
       where t.workspace_id = $1 and t.number = $2 and t.created_at < $3`,
      [ws, n, started],
    );
    // Its state is kept as it stands now when nothing changed it since the run began, or when it was closed before; one changed
    // since (the run may have closed it) starts open, as the run most likely found it.
    const rows = await q("select marker, filer, role, evidence from core.task_markers where workspace_id = $1 and task_id = $2 order by marker", [ws, t?.id]);
    const markers = rows.flatMap((r) => (r.filer === null ? [str(r.marker)] : []));
    const filings = rows.flatMap((r) => (r.filer === null ? [] : [{ marker: str(r.marker), filer: str(r.filer), role: z.enum(["owner", "evidence"]).parse(r.role), evidence: r.evidence }]));
    if (t) tasks.push({ number: num(t.number), title: str(t.title), body: str(t.body), status: t.changed === true && t.closed_before !== true ? "open" : str(t.status), assignee: t.agent ? str(t.agent) : t.owner === true ? "owner" : null, markers, filings, created: ms(t.created_at), comments: await commentsOf(t.id, SEEN_COMMENTS) });
  }
  const day = started.toISOString().slice(0, 10);
  const memory = (
    await q("select fact, src, day::text as day from core.memory where workspace_id = $1 and agent_id = $2 and at <= $3 and (forgotten_at is null or forgotten_at > $3) and (ends_at is null or ends_at > $3) order by at", [ws, a.agent_id, started])
  ).map((r) => ({ fact: str(r.fact), src: str(r.src), day: str(r.day) }));
  const profile = (await q("select value from core.settings where workspace_id = $1 and key = 'owner_profile'", [ws]))[0]?.value;
  const tools = (
    await q(
      `select t.connection, t.tool, t.access, t.description, t.input_schema, t.fenced from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
       where g.workspace_id = $1 and g.agent_id = $2 order by t.connection, t.tool`,
      [ws, a.agent_id],
    )
  ).map((r) => ({ connection: str(r.connection), tool: str(r.tool), access: z.enum(["read", "write", "destructive"]).parse(r.access), description: str(r.description), schema: z.record(z.string(), z.unknown()).parse(r.input_schema), fenced: r.fenced === true }));
  const usage = (
    await q("select connection, tool, day::text as day, calls from core.tool_use where workspace_id = $1 and agent_id = $2 and day >= $3 and day < $4", [ws, a.agent_id, new Date(started.getTime() - 30 * DAY), day])
  ).map((r) => ({ connection: str(r.connection), tool: str(r.tool), day: str(r.day), calls: num(r.calls) }));
  // Whom it handed work to, as its own calls named them (a task may be reassigned since).
  const delegated = calls.flatMap((c) => {
    if (c.connection !== "core" || c.tool !== "task_create" || c.is_error) return [];
    const to = z.looseObject({ assignee: z.union([z.string(), z.looseObject({ agent: z.string() })]).optional(), agent: z.string().optional() }).catch({}).parse(c.args);
    const key = to.agent ?? (typeof to.assignee === "string" ? to.assignee : to.assignee?.agent);
    return key && key !== "owner" ? [key] : [];
  });
  const setting = async (key: string) => (await q("select value from core.settings where workspace_id = $1 and key = $2", [ws, key]))[0]?.value;
  const timezone = z.string().catch("UTC").parse(await setting("timezone"));
  const timeFormat = z.enum(["12h", "24h"]).catch("12h").parse(await setting("time_format"));
  const final = (await q("select body from core.comments where workspace_id = $1 and task_id = $2 and author->>'attempt' = $3 and kind = 'comment' order by at desc limit 1", [ws, a.task_id, attempt]))[0];
  const next = a.ended_at ? (await q("select body from core.comments where workspace_id = $1 and task_id = $2 and author->>'kind' = 'user' and at > $3 order by at limit 1", [ws, a.task_id, a.ended_at]))[0] : undefined;
  const spend = await q("select cost_usd::float8 as cost, tokens from core.spend where workspace_id = $1 and attempt_id = $2 and (component is distinct from 'sandbox' or parent_id is not null)", [ws, attempt]);
  const tok = (r: Record<string, unknown>, k: string) => z.number().catch(0).parse(z.record(z.string(), z.unknown()).catch({}).parse(r.tokens ?? {})[k]);
  const input = spend.reduce((n, r) => n + tok(r, "input"), 0);
  const cached = spend.reduce((n, r) => n + tok(r, "cached"), 0);
  return EvalCase.parse({
    v: 1,
    id: attempt,
    agent: str(a.key),
    at: started.getTime(),
    day,
    ownerName: owner ? str(owner.name) : "the owner",
    timezone,
    timeFormat,
    task: { number: num(a.number), title: str(a.title), body: str(a.body), comments: await commentsOf(a.task_id, RUN_COMMENTS) },
    inputs: inputs.map((i) => ({ by: whoOf(i.sender, keys), authority: i.authority, body: i.body, ...(i.comment_id && typeof i.comment === "string" ? { comment: i.comment } : {}), ...(Array.isArray(i.tools) ? { tools: z.array(z.string()).parse(i.tools) } : {}) })),
    self: { handbook: str(a.handbook), skills: z.array(z.string()).parse(a.skills), module: a.module === null ? null : str(a.module) },
    team,
    memory,
    ...(typeof profile === "string" ? { profile } : {}),
    tools,
    usage,
    tasks,
    calls,
    complete,
    reference: { final: final ? str(final.body) : "", delegated, ...(next ? { nextOwnerComment: str(next.body) } : {}) },
    baseline: { calls: spend.length, usd: spend.reduce((n, r) => n + z.number().catch(0).parse(r.cost), 0), cachedShare: input + cached > 0 ? cached / (input + cached) : 0 },
    captured: Date.now(),
    ...(kept ? { own: kept.own } : {}),
  });
}

/** Writes cases into their day files under `dir`, replacing any case captured before under the same id. */
export function writeCases(dir: string, cases: readonly EvalCase[]): void {
  const byDay = new Map<string, EvalCase[]>();
  for (const c of cases) byDay.set(c.day, [...(byDay.get(c.day) ?? []), c]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [day, list] of byDay) {
    const file = join(dir, `${day}.ndjson.gz`);
    const ids = new Set(list.map((c) => c.id));
    const kept = existsSync(file) ? gunzipSync(readFileSync(file)).toString("utf8").split("\n").filter((l) => l && !ids.has(EvalCase.parse(JSON.parse(l)).id)) : [];
    const text = [...kept, ...list.map((c) => JSON.stringify(c))].join("\n");
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, gzipSync(`${text}\n`), { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  }
}

const inGit = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: "ignore" }).status === 0;

if (import.meta.main) {
  const { values } = parseArgs({ options: { agent: { type: "string" }, from: { type: "string" }, to: { type: "string" }, attempts: { type: "string" }, out: { type: "string" } } });
  const url = process.env["CAPTURE_DATABASE_URL"];
  if (!url) throw new Error("CAPTURE_DATABASE_URL must name the install's database");
  if (!values.attempts && (!values.agent || !values.from || !values.to)) throw new Error("--agent <key> --from YYYY-MM-DD --to YYYY-MM-DD, or --attempts id,…");
  const dir = resolve(values.out ?? join(STORE_DIR, CAPTURE_DIR));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (inGit(dir)) throw new Error(`${dir} is inside a Git worktree: captures hold private text and go only in the fixture store`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("set default_transaction_read_only = on");
    const q: Q = async (sql, params = []) => (await client.query(sql, params)).rows;
    const [ws, more] = await q("select id from core.workspaces");
    if (!ws || more) throw new Error("capture reads an install with one workspace");
    const ids = values.attempts
      ? values.attempts.split(",")
      : (
          await q(
            `select a.id from core.attempts a join core.agents g on g.id = a.agent_id
             where a.workspace_id = $1 and g.key = $2 and a.state in ('done', 'failed') and a.started_at >= $3 and a.started_at < $4 order by a.started_at`,
            [ws.id, values.agent, new Date(`${values.from}T00:00:00Z`), new Date(Date.parse(`${values.to}T00:00:00Z`) + DAY)],
          )
        ).map((r) => str(r.id));
    const cases: EvalCase[] = [];
    for (const id of ids) {
      const c = await captureAttempt(q, str(ws.id), id);
      if (c) cases.push(c);
    }
    writeCases(dir, cases);
    console.log(JSON.stringify({ captured: cases.length, complete: cases.filter((c) => c.complete).length, dir }));
  } finally {
    await client.end();
  }
}
