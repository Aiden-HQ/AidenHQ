import { canonicalJson } from "@aidenhq/core-sdk";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { z } from "zod";
import { loadConfig } from "../src/config/index.ts";
import { AgentId, AttemptId, TaskId, UserId, WorkspaceId, type Actor } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR, type Deploy, type Prompts } from "../src/loop/index.ts";
import type { SkillIndex } from "../src/modhost/index.ts";
import { EMBEDDING_MODEL, type Models } from "../src/models/index.ts";
import { startCore } from "../src/runtime/index.ts";
import { appsPart } from "../src/apps/index.ts";
import { boardPart, indexTask, search } from "../src/board/index.ts";
import { cutoverPart } from "../src/cutover/index.ts";
import { codePart } from "../src/code/index.ts";
import { migrate, openStore } from "../src/store/index.ts";
import { assign, comment, createAgent, createTask, enqueue, type W } from "../src/work/index.ts";
import type { Executor, ToolPorts, ToolResult } from "../src/writes/index.ts";
import type { AgentCalls } from "../src/sandbox/index.ts";
import { createdBy, legacyNumber, sized, tapeTasks, taskAt, type EvalCase, type Store, type StoreRead, type TapeCall, type TaskSeen, type Use } from "./cases.ts";
import type { ModuleTool, ShippedAgent } from "./schemas.ts";
import { answers, callSubjects, GITHUB_CONNECTIONS, latestObject, latestSearch, recordedRead, sameObject, type StoredGithub, type Subject } from "./github.ts";
import { action, canonical, readsOnly, sideEffect, toolMap, writes } from "./tool-map.ts";
import type { CodexEval } from "./codex.ts";
import { tapeShell, type StoredShell } from "./shell-tape.ts";

// Tape replay: the real loop on a disposable Postgres through `startCore`, with connection reads served from the
// recorded tape and connection writes recorded as outcomes, never sent. Core tools run for real on the replay's tasks.

const migrations = new URL("../migrations/", import.meta.url);
// A run boots a box and Codex before its first model call.
const QUIET_MS = 30 * 60_000;
// The tool the eval's box shell sends Codex's commands to (codex/tape-shell.ts): answered here, never listed to Codex.
const EVAL_SHELL = "eval_shell";
// A whole line (`cmd`), or one outside read inside a line the box runs (`argv`, with the line's id, `GH_REPO`, and whether `git` is in a checkout).
const ShellCall = z.object({ cmd: z.string().optional(), argv: z.array(z.string()).optional(), line: z.string().optional(), gh_repo: z.string().optional(), in_repo: z.boolean().optional() });

/** One disposable database per replay, copied from a template migrated once per process. */
export function evalDatabases(adminUrl: string) {
  const urlFor = (name: string) => {
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const admin = async <T>(fn: (c: pg.Client) => Promise<T>) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query("select pg_advisory_lock(7204118003)");
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  let template: Promise<string> | undefined;
  const build = () =>
    admin(async (c) => {
      const hash = createHash("sha256");
      for (const f of readdirSync(migrations).sort()) hash.update(f).update(readFileSync(new URL(f, migrations)));
      const name = `core_eval_tpl_${hash.digest("hex").slice(0, 12)}`;
      if ((await c.query("select 1 from pg_database where datname = $1", [name])).rowCount) return name;
      const building = `core_eval_bld_${randomBytes(4).toString("hex")}`;
      await c.query(`create database ${building}`);
      const store = openStore(loadConfig({ DATABASE_URL: urlFor(building) }), { role: "owner" });
      try {
        await migrate(store, migrations);
      } finally {
        await store.close();
      }
      await c.query(`alter database ${building} rename to ${name}`);
      return name;
    });
  return {
    async create(): Promise<{ url: string; drop(): Promise<void> }> {
      template ??= build();
      const tpl = await template;
      const name = `core_eval_${randomBytes(6).toString("hex")}`;
      await admin((c) => c.query(`create database ${name} template ${tpl}`));
      return { url: urlFor(name), drop: () => admin((c) => c.query(`drop database if exists ${name} with (force)`)).then(() => undefined) };
    },
  };
}

/**
 * A JSON Schema for a tool the tape names but no module declares, from the argument shapes the agent was seen to send: a
 * key rarely sent (under a fifth of five or more calls, such as a misnamed one) is left out, so the shape most calls used is offered.
 */
function inferSchema(examples: readonly unknown[]): Record<string, unknown> {
  const objects = examples.filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e));
  const seen = new Map<string, { n: number; type: string }>();
  for (const e of objects)
    for (const [k, v] of Object.entries(e)) {
      const type = Array.isArray(v) ? "array" : v === null ? "string" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
      seen.set(k, { n: (seen.get(k)?.n ?? 0) + 1, type: seen.get(k)?.type ?? type });
    }
  const props = Object.fromEntries([...seen].filter(([, s]) => objects.length < 5 || s.n * 5 >= objects.length).map(([k, s]) => [k, { type: s.type }]));
  // A read the legacy run made as shell has no recorded arguments to infer from: any are accepted.
  return { type: "object", properties: props, additionalProperties: true };
}

export type Recorded = { connection: string; tool: string; args: unknown };
/** A connection read the replay could not answer as recorded: the tape lacked it (`not_recorded`), or the recorded call failed. */
export type Unanswered = { at: number; tool: string; why: string };
/** A side effect (an external write, an owner ask) the agent made in a turn after a read came back unanswered: maybe only because of it, so it is for review. */
export type Marked = { action: string; after: string[] };
/** A Codex run's shell: its command lines (a recording of the same line, a skill read, run in the box; `missed`: lines with an
 * outside read no recording answered), and its outside reads (`gh`, `curl`, `wget`, `git`) by how each was answered. */
export type ShellCounts = { lines: number; recorded: number; skill: number; box: number; missed: number; reads_served: number; reads_missed: number; reads_box: number };
const TailVia = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() });
type TailCounts = { calls: number; finds: number; schemas: number };
const noTail = (): TailCounts => ({ calls: 0, finds: 0, schemas: 0 });
const noShell = (): ShellCounts => ({ lines: 0, recorded: 0, skill: 0, box: 0, missed: 0, reads_served: 0, reads_missed: 0, reads_box: 0 });

export type CaseRun = {
  id: string;
  final?: string;
  writes: Recorded[];
  // Waits that armed nothing (what they waited for had already happened): a status read, neither done nor asked.
  checked?: Recorded[];
  misses: string[];
  attempts: string[];
  // Each attempt's end.
  ended: { state: string; why: string | null }[];
  actions: string[];
  calls: number;
  usd: number;
  input: number;
  cached: number;
  fixed: boolean;
  failed?: string;
  // On the Codex runtime: its shell commands by how the replay answered them, and Codex's own time per tool call.
  shell?: ShellCounts;
  // Its calls of the tail tools (the tools past its direct cap, by name: core__tool_call, _find, _schema).
  tail?: TailCounts;
  toolMs?: number[];
  // Reads the replay could not answer, in order, and the side effects made after one.
  unanswered: Unanswered[];
  marked: Marked[];
  // Legacy tasks the case names that no recording describes: made as stubs, so they exist.
  stubs: number[];
};

type ReplayDeps = {
  models: Models;
  // Every agent's recorded calls per day (agent keys): a case's world counts those of the 30 days before its own as the core's
  // `core.tool_use`, so its direct tools rank as they would live.
  usage?: readonly Use[];
  // The tools the agent's manifest grants one by one (`<connection>.<tool>`): the ranking's declared fallback.
  named?: ReadonlySet<string>;
  databases: ReturnType<typeof evalDatabases>;
  skills: SkillIndex;
  // Agent keys seeded as the team (`core.team`).
  team: readonly string[];
  // The team's shape as the modules declare it: who reports to whom, and the settler. The core reads it for whose comments start work.
  fleet?: { reportsTo: ReadonlyMap<string, string>; settler?: string };
  // Every read the store recorded, with its time: a read the case's own tape lacks is served the same read as recorded last
  // at or before the case (a chat's info, Intake's rules, a thread another batch read).
  reads?: ReadonlyMap<string, readonly StoreRead[]>;
  // Every GitHub read the store recorded, keyed by its object: a GitHub read the case's tape lacks is answered from a recording of the same object.
  github?: readonly StoredGithub[];
  // Every shell line the store recorded, by the outside objects it read: a Codex read of the same object is answered from it.
  shells?: readonly StoredShell[];
  // The tools offered to the replayed agent: legacy name → argument examples.
  tools: ReadonlyMap<string, readonly unknown[]>;
  // The tools legacy recorded as writes (`<connection>.<tool>`): writes here too, whatever their verb.
  wrote?: ReadonlySet<string>;
  // The modules' real tool declarations by `<connection>.<tool>`: a tool the tape names that is declared here is offered with them; any other with a schema inferred from the tape.
  declared?: ReadonlyMap<string, ModuleTool>;
  // The core tools the agent's module grants it (`fleet_status`, `change_settings`, …): granted in the replay as in the core.
  core?: readonly string[];
  // `{ openrouter: { model, effort } }`: the model under test, or the default role pick when unset.
  model?: { model: string; effort: string };
  // The agent as its module ships it (handbook, instance rules, skills) and every module's prompts: what the replay runs.
  // Unset (an agent no module defines), the recorded handbook and skills run.
  shipped?: ShippedAgent;
  // The control arm: the recorded handbook verbatim, with no core rules or loop prompt before it.
  legacyPrompt?: boolean;
  // The install's product and instance repositories, named in the facts line.
  repos?: { product?: string; instance?: string };
  prompts?: readonly { module: string; id: string; text: string; applies: Record<string, unknown>; first: boolean }[];
  modules?: readonly string[];
  // Every legacy task the store's runs read: the world as of each case.
  tasks?: Store["tasks"];
  // The agent runs as Codex in a box (ADR 0024), its shell answered from the tape.
  codex: CodexEval;
  log(msg: string, fields?: Record<string, unknown>): void;
};

// The control arm's prompts: the core's rules and loop prompt are empty (render leaves an empty one out), the rest as shipped.
const withoutCorePrompts = (p: Prompts): Prompts => ({ ...p, rules: { text: "", rev: "legacy" }, loop: { text: "", rev: "legacy" } });

// A failed call's row may carry no token counts.
const SpendRow = z.object({ step: z.string(), cost: z.number().nullable(), tokens: z.looseObject({ input: z.number().optional(), cached: z.number().optional() }).nullable() });

// Reads the legacy agent made by a batch id the new core never hands out: served from the case's inline batch, never a tape miss.
type Batch = NonNullable<EvalCase["inputs"][number]["items"]>;
type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
// The tool's own answer shape: the item, its conversation and its conversation's open task in the replay (`open_task`),
// then the source's fields.
const INLINE_READS: Record<string, (batch: Batch, q: Query) => Promise<string>> = {
  "intake.intake_items": async (batch, q) => {
    const open = new Map(
      (await q("select m.marker, t.number from core.task_markers m join core.tasks t on t.id = m.task_id where t.status not in ('done', 'cancelled') and m.marker = any($1)", [batch.map((b) => `source:${b.conv}`)])).map(
        (r) => [String(r["marker"]), String(r["number"])] as const,
      ),
    );
    const items = batch.map((b) => {
      const task = open.get(`source:${b.conv}`);
      return { item: b.item, conversation: b.conv, ...z.record(z.string(), z.unknown()).catch({}).parse(b.refs), ...(task ? { open_task: task } : {}) };
    });
    return JSON.stringify({ items, done: true });
  },
};

// A read of who someone is (a person's profile, the owner's account) changes rarely and carries no messages: any recording
// answers it. A chat's info is not one (its unread count and mute state change).
const STATIC_READ = /(_profile|_owner|whoami)$/;
// Any other read is served only from a recording this close to the case: an older state (a deploy generation, a PR's
// checks) would mislead the agent rather than inform it.
const FRESH_MS = 60 * 60_000;
// A read with no arguments at all: a source's state (Intake's rules, who the owner is), not a page of anything.
const noArgs = (args: unknown) => { const c = canonical(args); return c === null || canonicalJson(c) === "{}"; };

/**
 * The same read (same tool, same arguments but sizing) as the store recorded it last in the hour before `at`; a read with
 * no arguments (a source's state, such as Intake's rules) falls back to the first in the hour after it. A read of who
 * someone is takes any recording, nearest first before. Never a later answer otherwise.
 */
function latest(list: readonly StoreRead[] | undefined, at: number, tool: string, args: unknown): string | undefined {
  const want = canonicalJson(sized(args));
  const same = (list ?? []).filter((s) => s.args === want);
  const before = same.filter((s) => s.at <= at && (s.at >= at - FRESH_MS || STATIC_READ.test(tool)));
  if (before.length) return before.reduce((a, b) => (b.at > a.at ? b : a)).result;
  const after = same.filter((s) => s.at > at && (s.at <= at + FRESH_MS || STATIC_READ.test(tool)));
  return after.length && (noArgs(args) || STATIC_READ.test(tool)) ? after.reduce((a, b) => (b.at < a.at ? b : a)).result : undefined;
}


// The issue or PR number a read asks about (`number`, or the last number in its `url`/`ref`), if it names one.
const numberOf = (args: unknown): string | undefined => {
  const a = z.looseObject({ number: z.union([z.number(), z.string()]).optional(), url: z.string().optional(), ref: z.string().optional() }).catch({}).parse(args);
  return a.number !== undefined ? String(a.number) : /(\d+)\D*$/.exec(a.url ?? a.ref ?? "")?.[1];
};
/** A recorded shell read answers a read of a numbered issue or PR only when its command names that number. */
const namesSame = (args: unknown, recorded: unknown) => {
  const n = numberOf(args);
  return n === undefined || new RegExp(`(^|\\D)${n}(\\D|$)`).test(JSON.stringify(recorded ?? ""));
};

// Legacy operator posts (an operator's session writing with the owner's key) are recognised by their visible signature line;
// the core receives such a post through the owner MCP, which labels it as the operator's in code.
const OPERATOR_SIGNED = /\(Sent by [^()\n]+, [^()\n]+'s operator, on (?:his|her|their) behalf\.\)\s*$/;
export const byOperator = (text: string) => OPERATOR_SIGNED.test(text);

// Legacy's read of the live generations (the Fleet Steward's), whose recordings answer the core's `fleet_status` deploy.
const LEGACY_DEPLOY = "fleet_steward.fleet_generation_status";
// Read field by field rather than parsed whole: a long recording was cut before its end. The newest generations come first.
const GENERATION = /\{"n":(\d+),"at":"([^"]+)","product":"([0-9a-f]+)","health":"(\w+)","reason":(null|"(?:[^"\\]|\\.)*")/g;
/** A recorded legacy generation read as the core's deploy: the running release is the newest generation that is live or going
 * live (a refused or failed apply never switched the product), while the newest apply says the phase, health and last error. */
export function deployOf(recorded: string, o: { settled?: boolean } = {}): Deploy | undefined {
  const all = [...recorded.matchAll(GENERATION)];
  // `settled`: only a generation live and healthy, as a deploy wait asks of the last settled deploy (deploys.ts).
  const [top, before] = all.filter((m) => m[4] === "good" || (!o.settled && m[4] === "pending"));
  const last = all[0];
  if (!top || !last) return undefined;
  const pin = /"pin":"([0-9a-f]+)"/.exec(recorded)?.[1] ?? null;
  const product = top[3] ?? "";
  const reason = last[5] && last[5] !== "null" ? z.string().catch("").parse(JSON.parse(last[5])) : null;
  return {
    release: `generation ${top[1]}`,
    product,
    healthy: last[4] === "good",
    phase: last[4] ?? "unknown",
    since: last[2] ?? null,
    previous: before ? `generation ${before[1]}` : null,
    update_waiting: pin && pin !== product ? { release: "pinned", product: pin } : null,
    last_error: reason,
  };
}

const TABLES = /\b(?:from|join)\s+("?[\w]+"?\."?[\w]+"?|"?[\w]+"?)/gi;
/** The tables a SQL reads (what follows FROM or JOIN, lower-cased, unquoted): a regex, not a parser. */
export const tablesOf = (sql: string): string[] => [...new Set([...sql.matchAll(TABLES)].map((m) => (m[1] ?? "").replaceAll('"', "").toLowerCase()))].sort();
const sqlOf = (args: unknown) => z.looseObject({ sql: z.string().optional(), query: z.string().optional(), cursor: z.unknown().optional() }).catch({}).parse(args);
/** A warehouse SQL the tape lacks, answered by the newest recording in the hour before `at` of the same query (white space and
 * letter case aside): another query on the same tables answers a different question. */
export function latestWarehouse(list: readonly StoreRead[] | undefined, at: number, args: unknown): string | undefined {
  const a = sqlOf(args);
  const want = tablesOf(a.sql ?? a.query ?? "");
  if (!want.length || a.cursor !== undefined) return undefined;
  const same = (q: string) => q.replace(/\s+/g, " ").trim().replace(/;$/, "").toLowerCase();
  const key = same(a.sql ?? a.query ?? "");
  return (list ?? [])
    .filter((s) => s.at <= at && s.at >= at - FRESH_MS)
    .filter((s) => {
      const r = sqlOf(JSON.parse(s.args));
      return r.cursor === undefined && same(r.sql ?? r.query ?? "") === key;
    })
    .reduce<StoreRead | undefined>((best, s) => (!best || s.at > best.at ? s : best), undefined)?.result;
}

// Free-form reads the agent words differently from legacy: the nearest recording in the hour before the case answers when what the
// call names matches. Source feeds and Slack reads by what they name (the view and its filters, the channel or thread), searches by
// their words (half of them in common). A tool not listed here is served only by the same call.
const NAMES: Record<string, string[]> = {
  source_new: ["view", "channels", "repos", "projects", "q"],
  slack_read_channel: ["channel", "channel_id"],
  slack_read_thread: ["channel", "channel_id", "thread", "thread_ts", "ts"],
};
const SEARCH = /^(search|slack_search_\w+)$/;
const wordSet = (q: unknown) => new Set(String(q ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
function latestNear(list: readonly StoreRead[] | undefined, at: number, tool: string, args: unknown): string | undefined {
  const keys = NAMES[tool];
  const search = SEARCH.test(tool);
  if (!keys && !search) return undefined;
  const pick = (a: unknown) => {
    const r = z.record(z.string(), z.unknown()).catch({}).parse(a);
    return search ? wordSet(r["query"] ?? r["q"]) : canonicalJson(keys?.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]) ?? []);
  };
  const mine = pick(args);
  // A call that names nothing (no channel, no query) has nothing to match on.
  if (typeof mine === "string" ? mine === "[]" : mine.size === 0) return undefined;
  const near = (list ?? []).filter((s) => {
    if (s.at > at || s.at < at - FRESH_MS) return false;
    const theirs = pick(JSON.parse(s.args));
    if (typeof mine === "string" || typeof theirs === "string") return theirs === mine;
    const inter = [...mine].filter((w) => theirs.has(w)).length;
    return inter / new Set([...mine, ...theirs]).size >= 0.5;
  });
  return near.reduce<StoreRead | undefined>((best, s) => (!best || s.at > best.at ? s : best), undefined)?.result;
}

const WAIT_ARGS = z.looseObject({ repo: z.string().optional(), url: z.string().optional(), ref: z.string().optional(), number: z.union([z.number(), z.string()]).optional(), sha: z.string().optional(), until: z.string().optional() });
/** A wait as the github module answers one that arms (waits.ts, deploys.ts): the task runs again when the thing ends. */
function armed(args: unknown, live?: Deploy): { armed: true; now: string } {
  const a = WAIT_ARGS.catch({}).parse(args);
  const what = a.sha ? `${a.repo ?? ""}@${a.sha.toLowerCase()}` : (a.url ?? a.ref ?? `${a.repo ?? ""}#${a.number ?? ""}`);
  if (a.until === "deployed") return { armed: true, now: `${what} is not in the live deploy${live ? ` (release ${live.release}, product ${(live.product ?? "").slice(0, 7)})` : ""}: this task runs again when a deploy settles after it ${a.sha ? "is on the default branch" : "merges"}, to ask whether that deploy carries it. End your turn.` };
  return { armed: true, now: `${what} ${a.sha ? "is not on the default branch yet" : "is open"}: this task runs again when it ${a.sha ? "lands on the default branch" : "closes or merges"}. End your turn.` };
}

const PrJson = z.looseObject({
  state: z.string().optional(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  mergedAt: z.string().nullish(),
  merge_commit_sha: z.string().nullish(),
  mergeCommit: z.looseObject({ oid: z.string() }).nullish(),
});
/** A pull request's or issue's state as a recorded read of it says: a JSON answer's own top-level fields, or `gh pr view`'s
 * header lines (before its description), never words in a description. A merged pull request carries its merge commit. */
export function seenState(result: string): { state: "merged" | "closed" | "open"; merge?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    parsed = undefined;
  }
  const json = PrJson.safeParse(parsed);
  const header = result.split(/\n\s*\n|\n--\n/)[0] ?? "";
  const state = (json.success ? (json.data.state ?? "") : (/^state:\s*(\w+)\s*$/im.exec(header)?.[1] ?? "")).toLowerCase();
  const j = json.success ? json.data : undefined;
  const merged = j?.merged === true || state === "merged" || Boolean(j?.merged_at || j?.mergedAt);
  const merge = (j?.merge_commit_sha ?? j?.mergeCommit?.oid ?? "").toLowerCase();
  if (merged) return { state: "merged", ...(/^[0-9a-f]{40}$/.test(merge) ? { merge } : {}) };
  return state === "closed" || state === "open" ? { state } : undefined;
}

// A module's answer is an object (the host parses it); a recorded one that is JSON text is given back as that object.
const parsedResult = (result: string): unknown => {
  try {
    return JSON.parse(result) as unknown;
  } catch {
    return result;
  }
};
/** A write the tape did not record, answered as its module answers: `source_ack` its view and cursor; any other the vendor's
 * answer the replay cannot know (a filed issue's number), so only that it was delivered. */
function writeAnswer(tool: string, args: unknown): unknown {
  const a = z.record(z.string(), z.unknown()).catch({}).parse(args);
  return tool === "source_ack" ? { view: a["view"], cursor: a["cursor"] } : { delivered: true };
}

/** The github module's comment when a deploy settles after a deploy wait (deploys.ts `wakeText`), from the live deploy at the case. */
const deployedText = (live: Deploy | undefined, n: { repo?: string; text?: string }, product: string | undefined) =>
  `GitHub: release ${live?.release ?? "(unknown)"}${live?.product ? ` (product ${live.product.slice(0, 7)})` : ""} is live on ${n.repo ?? product ?? "the product repository"}. Ask github_wait again for ${n.text ?? ""} with until "deployed" to learn whether it carries it.`;

/** A running replay world: one database, one core, one replayed agent, its standing or case tasks. */
async function world(d: ReplayDeps, agentKey: string, o: { ownerName: string; clock: { at: number } }) {
  const db = await d.databases.create();
  const ws = WorkspaceId.parse(randomUUID());
  const owner = openStore(loadConfig({ DATABASE_URL: db.url }), { role: "owner" });
  await owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const user = UserId.parse((await owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'owner@eval.test', $2, 'owner') returning id", [ws, o.ownerName])).rows[0].id);
  // A timed wake the agent sets is an outcome, never run: the render clock is the recorded moment while the engine's is
  // now, so a wake "in 30 minutes" would fire at once and the agent would loop on its own reminders.
  await owner.pool.query(`
    create table public.eval_wakes (like core.wakes);
    grant select on public.eval_wakes to aidenhq_app;
    create function public.eval_hold_wake() returns trigger language plpgsql security definer set search_path = pg_catalog as $$
      begin insert into public.eval_wakes select (new).*; return null; end $$;
    create trigger eval_hold_wake before insert on core.wakes for each row execute function public.eval_hold_wake();`);
  await owner.close();
  // The case being replayed: its tape serves reads, and its writes are recorded against it.
  // A recorded call serves once, in tape order: a repeated read gets the next recording, then is a miss.
  // The agent's calls as the box made them (`calls`, with what was unanswered before each) and its shell's answers.
  const current: { tape: TapeCall[]; uses: Map<string, number>; writes: Recorded[]; checked: Recorded[]; carried: Set<string>; misses: string[]; unanswered: Unanswered[]; batch: Batch; calls: string[]; marked: Marked[]; shell: ShellCounts; tail: TailCounts; missedLines: Set<string>; skills: Set<string>; held: number } = { tape: [], uses: new Map(), writes: [], checked: [], carried: new Set(), misses: [], unanswered: [], batch: [], calls: [], marked: [], shell: noShell(), tail: noTail(), missedLines: new Set(), skills: new Set(), held: 0 };
  const unanswered = (tool: string, why: string) => {
    current.unanswered.push({ at: Date.now(), tool, why });
  };
  const served = (connection: string, tool: string, args: unknown, read: boolean) => {
    const want = canonicalJson(sized(args));
    const exactly = canonicalJson(canonical(args));
    const unused = (match: "exact" | "sized" | "shell") =>
      current.tape.findIndex((c, i) => {
        const m = toolMap(c.tool, c.args);
        if (match === "shell") return m.kind === "shell_read" && m.reads.filter((r) => r.connection === connection && r.tool === tool).length > (current.uses.get(`${i}:${connection}.${tool}`) ?? 0) && namesSame(args, c.args);
        const same = match === "exact" ? canonicalJson(canonical(c.args)) === exactly : canonicalJson(sized(c.args)) === want;
        return m.kind === "connection" && m.connection === connection && m.tool === tool && !current.uses.has(`${i}`) && same;
      });
    // A GitHub read of an object the tape recorded under any GitHub tool or `gh` command: the best fitting recording that did
    // not fail (the same tool first, then a shell read), reusable since several tools ask about one object.
    const object = () => {
      const subjects = read && GITHUB_CONNECTIONS.has(connection) && !writes(connection, tool, args) ? callSubjects(tool, args) : [];
      let best = -1;
      let bestRank = 3;
      if (subjects.length) {
        current.tape.forEach((c, i) => {
          const g = c.error || c.result === undefined ? undefined : recordedRead(c);
          const rank = g ? answers(g, connection, tool, subjects) : undefined;
          if (rank !== undefined && rank < bestRank) [best, bestRank] = [i, rank];
        });
      }
      return best;
    };
    // The same call first, then one that differs only in sizing (a read), then the same object; else a shell read of that tool
    // (`gh`), whose output answers it whatever the arguments (once per read it made).
    const exact = (() => {
      const e = unused("exact");
      return e >= 0 || !read ? e : unused("sized");
    })();
    const same = exact >= 0 ? -1 : object();
    if (same >= 0) return current.tape[same];
    const at = exact >= 0 ? exact : unused("shell");
    if (at < 0) return undefined;
    const key = exact >= 0 ? `${at}` : `${at}:${connection}.${tool}`;
    current.uses.set(key, (current.uses.get(key) ?? 0) + 1);
    return current.tape[at];
  };
  // A read as the replay answers it: the case's own tape, an inline batch read, then the store's recording, else not_recorded.
  const serveRead = async (c: { connection: string; tool: string; args: unknown }): Promise<ToolResult> => {
    const hit = served(c.connection, c.tool, c.args, true);
    // The legacy agent read its batch by id; the new core delivers it inline, and these reads return that delivery.
    const inline = await INLINE_READS[`${c.connection}.${c.tool}`]?.(current.batch, q);
    if (inline !== undefined) return { kind: "ok", result: inline };
    const github = GITHUB_CONNECTIONS.has(c.connection);
    const list = d.reads?.get(`${c.connection}.${c.tool}`);
    const stored = hit
      ? undefined
      : (latest(list, o.clock.at, c.tool, c.args) ??
        // Any GitHub read: the store's recording of the same object in the hour before (by any tool on either connection, or a
        // shell `gh` read), then for a search the nearest search of the repo.
        (github ? (latestObject(d.github, o.clock.at, FRESH_MS, c.connection, c.tool, c.args) ?? (c.tool === "github_search_issues" ? latestSearch(d.github, o.clock.at, FRESH_MS, c.args) : undefined)) : undefined) ??
        (c.tool === "warehouse_query" ? latestWarehouse(list, o.clock.at, c.args) : latestNear(list, o.clock.at, c.tool, c.args)));
    if (stored !== undefined) return { kind: "ok", result: stored };
    const name = `${c.connection}.${c.tool}`;
    if (!hit) {
      current.misses.push(name);
      unanswered(name, "not_recorded");
      return { kind: "failed", error: "not_recorded" };
    }
    if (hit.error) unanswered(name, "failed");
    return hit.error ? { kind: "failed", error: hit.error } : { kind: "ok", result: hit.result ?? "" };
  };
  // The generation running at the case: the newest legacy generation read at or before it (its own tape's first), never a later one.
  const running = (): Deploy | undefined => {
    const before = (d.reads?.get(LEGACY_DEPLOY) ?? []).filter((r) => r.at <= o.clock.at).sort((a, b) => a.at - b.at);
    const newest = current.tape.findLast((c) => c.tool === LEGACY_DEPLOY && c.result !== undefined)?.result ?? before.findLast((r) => r.at >= o.clock.at - FRESH_MS)?.result;
    // Legacy's "unchanged since …" confirms its last full answer still holds then: the newest full one before the case.
    return newest === undefined ? undefined : (deployOf(newest) ?? (/"unchanged":\s*true/.test(newest) ? before.map((r) => deployOf(r.result)).findLast((x) => x !== undefined) : undefined));
  };
  // The live deploy a deploy wait is asked against: the module keeps the last settled one however old, so the newest
  // generation recorded at or before the case answers when none was read in the hour.
  // The live deploy a deploy wait is asked against: the last settled one, as the module keeps it however old, so the newest
  // generation recorded at or before the case (its own tape's last), live and healthy.
  const liveForWait = (): Deploy | undefined =>
    [
      ...(d.reads?.get(LEGACY_DEPLOY) ?? [])
        .filter((r) => r.at <= o.clock.at)
        .sort((a, b) => a.at - b.at)
        .map((r) => r.result),
      ...current.tape.flatMap((c) => (c.tool === LEGACY_DEPLOY && c.result !== undefined ? [c.result] : [])),
    ]
      .map((r) => deployOf(r, { settled: true }))
      .findLast((x) => x !== undefined);
  // What the newest recording of one pull request or issue said at or before the case (its own tape first): the module looks
  // before it arms. A recording of several objects at once (a loop) says nothing of one.
  const lastSeen = (repo: string, number: string) => {
    const want: Subject = { kind: "num", repo: repo.toLowerCase(), id: number };
    const one = (subjects: readonly Subject[]) => subjects.length === 1 && subjects.some((x) => sameObject(x, want));
    const own = current.tape.filter((c) => !c.error && c.result !== undefined && one(recordedRead(c)?.subjects ?? [])).map((c) => c.result ?? "");
    const stored = (d.github ?? []).filter((g) => g.at <= o.clock.at && one(g.read.subjects)).sort((a, b) => a.at - b.at).map((g) => g.result);
    for (const r of [...own].reverse().concat([...stored].reverse())) {
      const seen = seenState(r);
      if (seen) return seen;
    }
    return undefined;
  };
  /** A wait as the github module answers it (waits.ts, deploys.ts), from the recordings: armed, or already ended. Undefined:
   * a deploy wait with no deploy ever recorded, which the replay cannot answer. */
  const waited = (args: unknown): { armed: boolean; now: string } | undefined => {
    const w = WAIT_ARGS.catch({}).parse(args);
    const target = /^[0-9a-f]{7,40}$/i.test(w.sha ?? "") ? undefined : z.looseObject({ repo: z.string(), number: z.string() }).safeParse((() => {
      const n = numberOf(args);
      const repo = w.repo ?? /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)/i.exec(w.url ?? w.ref ?? "")?.[1];
      return n && repo ? { repo, number: n } : {};
    })());
    const seen = target?.success ? lastSeen(target.data.repo, target.data.number) : undefined;
    const said = target?.success ? `GitHub: ${target.data.repo}#${target.data.number}` : "";
    if (w.until !== "deployed") {
      if (seen?.state === "merged") return { armed: false, now: `${said} merged.` };
      if (seen?.state === "closed") return { armed: false, now: `${said} closed.` };
      return armed(args);
    }
    const live = liveForWait();
    if (!live) return undefined;
    if (seen?.state === "closed") return { armed: false, now: `${said} closed without merging, so no deploy will carry it.` };
    const sha = /^[0-9a-f]{7,40}$/i.test(w.sha ?? "") ? (w.sha ?? "").toLowerCase() : seen?.merge;
    // Live when the running product is the commit, or a generation applied it earlier (an applied product is in the history of
    // every later one): the replay has no ancestry for a commit no generation was built from, so that one stays armed.
    // Every character the caller gave must match: a recording shorter than the sha asked about proves nothing.
    const applied = (d.reads?.get(LEGACY_DEPLOY) ?? []).filter((r) => r.at <= o.clock.at).flatMap((r) => [...r.result.matchAll(GENERATION)].filter((m) => m[4] === "good").map((m) => (m[3] ?? "").toLowerCase()));
    const carries = (product: string) => sha !== undefined && product.toLowerCase().startsWith(sha);
    // What the case's own wake said the live deploy carries (legacy's "is deployed"): the replay has no commit ancestry of its own.
    // A commit counts only when every character the caller gave matches the one the wake named.
    const told = (sha !== undefined && [...current.carried].some((x) => /^[0-9a-f]{7,40}$/.test(x) && x.startsWith(sha))) || (target?.success === true && current.carried.has(`${target.data.repo}#${target.data.number}`.toLowerCase()));
    return told || (sha && (carries(live.product ?? "") || applied.some(carries))) ? { armed: false, now: `${sha ?? said.replace(/^GitHub: /, "")} is live: release ${live.release} (product ${(live.product ?? "").slice(0, 7)}) carries it.` } : armed(args, live);
  };
  const ports: ToolPorts = {
    prepare: async (_ref, c) => ({ args: c.args }),
    read: (_ref, c) => serveRead(c),
  };
  const executor: Executor = {
    async execute(w) {
      // An HTTP-style tool that also writes (`app_api`) called with GET or HEAD only reads: it is served as a read, never an outcome.
      if (readsOnly(w.args)) {
        const r = await serveRead(w);
        return r.kind === "ok" ? { outcome: "delivered", result: r.result } : { outcome: "failed", error: "error" in r ? r.error : "not_recorded" };
      }
      // A wait is the agent's own arming, answered as the github module answers it (an object: `armed: true` is what tells the
      // loop something is armed), never with legacy's recorded text.
      if (GITHUB_CONNECTIONS.has(w.connection) && w.tool === "github_wait") {
        const answer = waited(w.args);
        if (!answer) {
          current.misses.push(`${w.connection}.${w.tool}`);
          unanswered(`${w.connection}.${w.tool}`, "not_recorded");
          return { outcome: "failed", error: "not_recorded" };
        }
        (answer.armed ? current.writes : current.checked).push({ connection: w.connection, tool: w.tool, args: w.args });
        if (answer.armed) current.held++;
        return { outcome: "delivered", result: answer };
      }
      const hit = served(w.connection, w.tool, w.args, false);
      current.writes.push({ connection: w.connection, tool: w.tool, args: w.args });
      return { outcome: "delivered", result: hit?.result !== undefined ? parsedResult(hit.result) : writeAnswer(w.tool, w.args) };
    },
  };
  // A world that fails to start leaves nothing behind: its database, then its launcher and boxes.
  const box = await d.codex.world(d.models).catch(async (e: unknown) => Promise.reject(await db.drop().then(() => e)));
  const shell = tapeShell({
    tape: () => current.tape,
    skills: () => new Map([...d.skills].filter(([id]) => current.skills.has(id))),
    stored: () => ({ at: o.clock.at, github: d.github ?? [], shells: d.shells ?? [] }),
    miss: async (cmd) => {
      current.misses.push("shell");
      // A credential the agent typed (its box's own token) stays out of what the judge reads.
      unanswered(`shell ${cmd.replace(/(Bearer|token)\s+\S+|ahqs_\S+/gi, "$1 <redacted>").replace(/\s+/g, " ").slice(0, 60)}`, "not_recorded");
    },
  });
  // The box's MCP calls as the loop answers them, each recorded as the agent asked it; the shell's tool is answered here.
  const recording = (inner: AgentCalls): AgentCalls => ({
    tools: (caller) => inner.tools(caller),
    listed: (caller, names) => inner.listed(caller, names),
    released: (caller, name, args) => inner.released(caller, name, args),
    offers: (caller, name) => inner.offers(caller, name),
    async call(caller, name, args) {
      const isShell = name === EVAL_SHELL;
      // A tail call is recorded as the tool it names, as the core counts it.
      const via = TailVia.safeParse(args);
      if (name === "core__tool_call") current.tail.calls++;
      if (name === "core__tool_find") current.tail.finds++;
      if (name === "core__tool_schema") current.tail.schemas++;
      const named = name === "core__tool_call" && via.success ? { tool: `${via.data.connection}.${via.data.tool}`, args: via.data.args ?? {} } : undefined;
      const tool = isShell ? "shell" : (named?.tool ?? name.replace("__", "."));
      const a = action(tool, named?.args ?? args);
      current.calls.push(a);
      if (current.unanswered.length && sideEffect(tool, named?.args ?? args)) current.marked.push({ action: a, after: [...new Set(current.unanswered.map((u) => `${u.tool} (${u.why})`))] });
      if (!isShell) return inner.call(caller, name, args);
      const a2 = ShellCall.parse(args);
      const counts = current.shell;
      if (a2.argv) {
        // One outside read inside a line the box runs (the box's gh, curl, wget or git shim).
        const answer = await shell.read(a2.argv, { ...(a2.gh_repo ? { ghRepo: a2.gh_repo } : {}), ...(a2.in_repo ? { inRepo: true } : {}) });
        if (answer.how === "served") counts.reads_served++;
        else if (answer.how === "missed") {
          counts.reads_missed++;
          if (a2.line && !current.missedLines.has(a2.line)) {
            current.missedLines.add(a2.line);
            counts.missed++;
          }
        } else counts.reads_box++;
        return { text: JSON.stringify(answer), isError: false };
      }
      const answer = shell.exec(a2.cmd ?? "");
      counts.lines++;
      counts[answer.how === "served" ? "recorded" : answer.how]++;
      return { text: JSON.stringify(answer), isError: false };
    },
  });
  const loop = createLoop({
    models: d.models,
    prompts: d.legacyPrompt ? withoutCorePrompts(loadPrompts(PROMPTS_DIR)) : loadPrompts(PROMPTS_DIR),
    skills: () => d.skills,
    guides: () => new Map(),
    facts: () => ({ ownerName: o.ownerName, timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [], ...(d.repos?.product ? { productRepo: d.repos.product } : {}), ...(d.repos?.instance ? { instanceRepo: d.repos.instance } : {}) }),
    modules: () => [...(d.modules ?? [])],
    attests: () => false,
    // The render's clock is the recorded run's, so "now" in the context is the moment the case happened.
    now: () => new Date(o.clock.at),
    log: d.log,
    ackAfterMs: 3_600_000,
    // Task search by words as the kernel wires it (kernel.ts), on the replay's tasks: each search first indexes them as they
    // stand, as the kernel's indexer keeps them.
    searchTasks: async (tx, ws, q, o) => {
      await core.store.tx(async (t) => {
        for (const r of (await t.query("select id from core.tasks where workspace_id = $1", [ws])).rows) await indexTask(t, WorkspaceId.parse(ws), TaskId.parse(r.id), EMBEDDING_MODEL);
      });
      return (await search(tx, WorkspaceId.parse(ws), q, { ...o, vector: null, model: EMBEDDING_MODEL })).rows;
    },
    // No recording holds a web page: a read is the replay's miss, counted as any other.
    fetchPage: async (url) => {
      current.misses.push("web.fetch");
      unanswered(`web.fetch ${url.hostname}`, "not_recorded");
      throw new Error("not_recorded");
    },
  });
  // Only the replayed agent runs the loop, and only inside a case: a teammate handed work, or a wake while the world is
  // set up, ends at once, so nothing outside a case spends or acts.
  const replayed = { id: "", armed: false };
  const core = await startCore(loadConfig({ DATABASE_URL: db.url }), {
    // A replay composes what the kernel does.
    parts: { board: boardPart, apps: appsPart, cutover: cutoverPart, code: codePart },
    loop: (x) => {
      // The live deploy is the legacy generation read nearest the case: its own tape's, else the store's in the hour before.
      // The follow-up check asks for waits a module holds (`host.waits`, as the runtime wires it): the replay's modules are its
      // recorded tools, so what answers is every wait armed so far in this case, by whichever attempt, never one the product re-arms.
      const built = loop.build({
        ...x,
        host: { modules: () => [...(d.modules ?? [])], skills: () => d.skills, guides: () => new Map(), declared: () => new Map([[agentKey, d.named ?? new Set<string>()]]), waits: async () => current.held > 0 },
        deploy: async () => {
          const deploy = running();
          if (deploy) return deploy;
          unanswered("core.fleet_status.deploy", "not_recorded");
          throw new Error("not_recorded");
        },
      });
      return { ...built, body: (a) => (a.agent === replayed.id && replayed.armed ? built.body(a) : Promise.resolve({})), agentCalls: (attempt) => recording(built.agentCalls(attempt)) };
    },
    secret: () => randomBytes(24).toString("hex"),
    limits: () => ({ dayUsd: 1_000, monthUsd: 10_000, taskUsd: 1_000 }),
    executor,
    tools: ports,
    trueUp: (gen) => d.models.trueUp(gen),
    leaseSeconds: 60,
    http: box.http,
    sandbox: box.sandbox(d.skills),
  }).catch(async (e: unknown) => {
    await box.close([]);
    await db.drop();
    throw e;
  });
  const tx = <T>(fn: (w: W) => Promise<T>) => core.store.tx((t) => fn({ tx: t, ws, engine: core.engine, now: () => new Date(), attests: () => false }));
  const q = async (sql: string, params: unknown[] = []) => (await core.store.pool.query(sql, params)).rows;
  const agents = new Map<string, AgentId>();
  for (const key of new Set([...d.team, agentKey])) agents.set(key, await tx((w) => createAgent(w, { key, name: key, model: "eval" })));
  for (const [key, id] of agents) {
    const lead = agents.get(d.fleet?.reportsTo.get(key) ?? "");
    if (lead && lead !== id) await q("update core.agents set reports_to = $2 where id = $1", [id, lead]);
    if (d.fleet?.settler === key) await q("update core.agents set settler = true where id = $1", [id]);
  }
  const agent = agents.get(agentKey);
  if (!agent) throw new Error(`replay: no agent ${agentKey}`);
  replayed.id = agent;
  // The tools' names are `<connection>.<tool>`, as `vocabulary` makes them.
  for (const [name, examples] of d.tools) {
    const dot = name.indexOf(".");
    const connection = name.slice(0, dot);
    const tool = name.slice(dot + 1);
    const real = d.declared?.get(name);
    await q(
      "insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, true) on conflict do nothing",
      [ws, connection, tool, writes(connection, tool) || d.wrote?.has(name) ? "write" : "read", real?.description || `${connection} ${tool}`, real?.schema ?? inferSchema(examples)],
    );
    await q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [ws, agent, connection, tool]);
  }
  // Every module's prompts, as the module host writes them: the shipped agent's run reads them with its handbook.
  for (const p of d.prompts ?? [])
    await q("insert into core.module_prompts (workspace_id, module, id, text, rev, applies, first) values ($1, $2, $3, $4, $5, $6, $7)", [ws, p.module, p.id, p.text, createHash("sha256").update(p.text).digest("hex"), JSON.stringify(p.applies), p.first]);
  if (d.core?.length) await q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'core', tool from core.tools where workspace_id = $1 and connection = 'core' and tool = any($3) on conflict do nothing", [ws, agent, d.core]);
  // `settled`: nothing owed or running. `failed`: the last attempt failed and core parked its input (owed, never retried by
  // itself: the board shows it failed). `unsettled`: still running after QUIET_MS.
  const quiet = async (task: TaskId): Promise<"settled" | "failed" | "unsettled"> => {
    const deadline = Date.now() + QUIET_MS;
    for (;;) {
      const rows = z
        .array(z.object({ live: z.boolean(), owed: z.boolean(), parked: z.boolean() }))
        .parse(await q("select live_run is not null as live, acked < revision as owed, coalesce(failed_rev >= revision, false) as parked from core.pending where task_id = $1", [task]));
      if (!rows.some((r) => r.live || (r.owed && !r.parked))) return rows.some((r) => r.owed) ? "failed" : "settled";
      if (Date.now() > deadline) return "unsettled";
      await Bun.sleep(100);
    }
  };
  // The legacy tasks a case names (its prompt, its tape's arguments and answers) and those its tape read, under their legacy
  // numbers, as the store last saw each at or before the case (its own tape's answers first): the new run sees the world
  // the legacy run saw. A number no recording describes is a stub, so it exists. Assigned to the owner: seeding wakes no one.
  // Legacy numbers already given to a task (or to the case's own task), and those made as stubs, still waiting for a recording.
  const legacy = new Set<number>();
  const stubbed = new Set<number>();
  const seed = async (c: Pick<EvalCase, "tape" | "at" | "refs">): Promise<number[]> => {
    const own = new Map<number, Omit<TaskSeen, "at">>();
    // A task the recorded run created did not exist when it began: the new run starts without it.
    const created = createdBy(c.tape);
    for (const t of tapeTasks(c.tape)) {
      if (created.has(t.number)) continue;
      const old = own.get(t.number);
      const done = t.done ?? old?.done;
      const assignee = t.assignee !== undefined ? t.assignee : old?.assignee;
      own.set(t.number, {
        number: t.number,
        title: t.title || old?.title || "",
        body: t.body || old?.body || "",
        ...(done !== undefined ? { done } : {}),
        ...(assignee !== undefined ? { assignee } : {}),
        markers: [...new Set([...(old?.markers ?? []), ...(t.markers ?? [])])],
        lines: [...(old?.lines ?? []), ...(t.lines ?? [])],
      });
    }
    const stubs: number[] = [];
    const by: Actor = { kind: "user", user };
    const history: Actor = { kind: "connector", connection: "history", externalId: "history", attestedOwner: false };
    for (const number of [...new Set([...own.keys(), ...c.refs])]) {
      const seen = d.tasks ? taskAt({ tasks: d.tasks }, number, c.at) : undefined;
      const mine = own.get(number);
      const f = { title: mine?.title || seen?.title || "", body: mine?.body || seen?.body || "", done: mine?.done ?? seen?.done ?? false, assignee: mine?.assignee !== undefined ? mine.assignee : seen?.assignee, markers: [...new Set([...(seen?.markers ?? []), ...(mine?.markers ?? [])])], lines: mine?.lines?.length ? mine.lines : (seen?.lines ?? []) };
      if (legacy.has(number)) {
        // Seeded by an earlier case: only what it lacked is filled in, never what the replay changed since.
        await q("update core.tasks set title = $3 where workspace_id = $1 and number = $2 and title = 'Task ' || $2 and $3 <> ''", [ws, number, f.title]);
        await q("update core.tasks set body = $3 where workspace_id = $1 and number = $2 and body = '' and $3 <> ''", [ws, number, f.body]);
        // A stub now recorded, in part or whole: its markers, its state and its assignee as each recording shows them, where
        // the replay left the stub's own. Each later recording fills in more.
        if (stubbed.has(number) && (mine || seen)) {
          const id = (await q("select id from core.tasks where workspace_id = $1 and number = $2", [ws, number]))[0]?.id;
          if (!id) continue;
          for (const m of f.markers) await q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ws, m, id]);
          if (f.done) await q("update core.tasks set status = 'done' where id = $1 and status = 'open'", [id]);
          const to = f.assignee ? (await q("select id from core.agents where key = $1", [f.assignee]))[0]?.id : undefined;
          if (to) await q("update core.tasks set assignee_agent_id = $2, assignee_user_id = null where id = $1 and assignee_user_id = $3", [id, to, user]);
        }
        continue;
      }
      // A task the replayed agent made holds the number: it keeps it, and the agent's later reads of it stay true.
      if ((await q("select 1 from core.tasks where workspace_id = $1 and number = $2", [ws, number])).length) continue;
      legacy.add(number);
      if (!mine && !seen) {
        stubs.push(number);
        stubbed.add(number);
      }
      const id = await tx((x) => createTask(x, { title: f.title || `Task ${number}`, body: f.body, assignee: { user }, by, authority: "owner", ...(f.markers.length ? { markers: f.markers } : {}) }));
      await q("update core.tasks set number = $2, status = $3 where id = $1", [id, number, f.done ? "done" : "open"]);
      // The history goes in while the owner holds the task, so it wakes no one; then it is handed to its legacy assignee, again with no event.
      for (const line of f.lines) await tx((x) => comment(x, id, { body: line, by: history }));
      const to = f.assignee ? (await q("select id from core.agents where key = $1", [f.assignee]))[0]?.id : undefined;
      if (to) await q("update core.tasks set assignee_agent_id = $2, assignee_user_id = null where id = $1", [id, to]);
    }
    return stubs;
  };
  // The owner's profile as of the case: the `owner_profile` setting the core reads and `record_decision` changes.
  const profile = async (text: string | undefined) => {
    if (text === undefined) return;
    await q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2) on conflict (workspace_id, key) do update set value = excluded.value", [ws, JSON.stringify(text.slice(0, 20_000))]);
  };
  return {
    ws,
    user,
    agent,
    core,
    tx,
    q,
    quiet,
    seed,
    legacy,
    current,
    profile,
    liveForWait,
    // Settles one case: its tape in force while `fn` delivers its input, then what its attempts spent and said.
    // A replay that breaks (a harness fault, not the agent's) is that case's failure, never the whole run's.
    async run(c: EvalCase, task: TaskId, fn: () => Promise<void>): Promise<CaseRun> {
      try {
        return await runCase(c, task, fn);
      } catch (e) {
        d.log("replay: the case broke", { case: c.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
        replayed.armed = false;
        return { id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "replay_error", unanswered: [], marked: [], stubs: [] };
      }
    },
    async close() {
      const boxes = z.array(z.object({ id: z.string(), volume: z.string().nullable() })).parse(await q("select id, volume from core.sandboxes"));
      await core.close();
      await box.close(boxes);
      await db.drop();
    },
  };
  async function runCase(c: EvalCase, task: TaskId, fn: () => Promise<void>): Promise<CaseRun> {
    current.tape = c.tape;
    current.uses = new Map();
    current.writes = [];
    current.checked = [];
    current.carried = new Set();
    current.misses = [];
    current.unanswered = [];
    current.batch = c.inputs[0]?.items ?? [];
    current.calls = [];
    current.marked = [];
    current.shell = noShell();
    current.tail = noTail();
    current.missedLines = new Set();
    current.held = 0;
    // The skills the agent's box holds: its own, as seeded for this case.
    current.skills = new Set(z.array(z.string()).parse((await q("select skills from core.agents where id = $1", [replayed.id]))[0]?.skills ?? []));
    o.clock.at = c.at;
    const stubs = await seed(c);
    await profile(c.profile);
    replayed.armed = true;
    const before = new Set((await q("select id from core.attempts where task_id = $1", [task])).map((r) => String(r.id)));
    await fn();
    const settled = await quiet(task);
    const attempts = (await q("select id, state, why from core.attempts where task_id = $1 order by started_at", [task])).filter((r) => !before.has(String(r.id)));
    const ids = attempts.map((r) => String(r.id));
    // The run's spend is its model calls under the box's envelope, never the envelope itself.
    const spend = z.array(SpendRow).parse(await q("select step, cost_usd::float8 as cost, tokens from core.spend where attempt_id = any($1) and not (component = 'sandbox' and parent_id is null)", [ids]));
    const reply = (await q("select body from core.comments where task_id = $1 and author->>'attempt' = any($2) and kind = 'comment' order by at desc limit 1", [task, ids]))[0];
    const failed = attempts.find((r) => r.state === "failed");
    // A box that did not finish its turn left a notice, not an answer: the case failed, never judged as having said nothing.
    const boxes = z.array(z.object({ exit: z.string().nullable(), volume: z.string().nullable() })).parse(await q("select result->>'exit' as exit, volume from core.sandboxes where task_id = $1 and work_item in (select work_item from core.attempts where id = any($2)) order by created_at", [task, ids]));
    // A launch refused before any box (no spend envelope, no OpenRouter) says so in a notice and settles: a failure too.
    const refused = !boxes.length && (await q("select 1 from core.comments where task_id = $1 and author->>'attempt' = any($2) and kind <> 'comment' and body like '**Couldn''t start:**%'", [task, ids])).length > 0;
    const boxFailed = refused ? { exit: "refused" } : boxes.find((b) => b.exit !== "done");
    return {
      id: c.id,
      ...(reply ? { final: String(reply.body) } : {}),
      writes: current.writes,
      checked: current.checked,
      misses: current.misses,
      attempts: ids,
      ended: attempts.map((r) => ({ state: String(r.state), why: r.why ? String(r.why) : null })),
      actions: current.calls,
      calls: spend.length,
      usd: spend.reduce((n, s) => n + (s.cost ?? 0), 0),
      input: spend.reduce((n, s) => n + (s.tokens?.input ?? 0), 0),
      cached: spend.reduce((n, s) => n + (s.tokens?.cached ?? 0), 0),
      fixed: spend.some((s) => s.step.startsWith("fix")),
      unanswered: current.unanswered,
      marked: current.marked,
      stubs,
      shell: { ...current.shell },
      tail: { ...current.tail },
      toolMs: [...new Set(boxes.flatMap((b) => (b.volume ? [b.volume] : [])))].flatMap((v) => box.toolTimes(v)),
      ...(failed ? { failed: String(failed.why ?? "failed").slice(0, 60) } : settled !== "settled" ? { failed: "unsettled" } : boxFailed ? { failed: `box_${boxFailed.exit ?? "unended"}` } : {}),
    };
  }
}
type World = Awaited<ReturnType<typeof world>>;

async function seedAgent(w: World, c: Pick<EvalCase, "handbook" | "memory">, d: Pick<ReplayDeps, "skills" | "model" | "shipped">) {
  const { skills, model, shipped } = d;
  // The shipped agent: its module's handbook and skills (the ones the index holds). Else the recorded day's, whose legacy
  // skill names map to the module-qualified ids the index holds (`<module>.<name>`).
  const ids = shipped ? shipped.skills.filter((id) => skills.has(id)) : (c.handbook?.skills ?? []).flatMap((n) => [...skills.keys()].filter((id) => id.endsWith(`.${n}`)).slice(0, 1));
  await w.q("update core.agents set handbook = $2, skills = $3, models = $4, module = $5 where id = $1", [w.agent, shipped ? shipped.handbook : (c.handbook?.text ?? ""), ids, model ? { openrouter: model } : {}, shipped?.module ?? null]);
  await w.q("delete from core.memory where agent_id = $1", [w.agent]);
  for (const f of c.memory) await w.q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [w.ws, w.agent, f.fact.slice(0, 500), f.src.slice(0, 300), f.date.slice(0, 10)]);
}

/** The fleet's recorded calls of the 30 days before `day`, on the agents the world holds: the core's ranking input. */
async function seedUsage(w: World, day: string, usage: readonly Use[]) {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const ids = new Map((await w.q("select id, key from core.agents")).map((r) => [String(r.key), String(r.id)]));
  for (const u of usage) {
    const agent = ids.get(u.agent);
    if (!agent || u.day < from || u.day >= day) continue;
    await w.q("insert into core.tool_use (workspace_id, agent_id, connection, tool, day, calls) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [w.ws, agent, u.connection, u.tool, u.day, u.calls]);
  }
}

// ---- Intake: one window, every batch in recorded order, on one shared task state -----------------------------------

export type OpenTask = { task: string; markers: string[]; assignee: "owner" | string; status: "open" };
// `run`: the case whose attempt filed it (unset for seeded tasks and tasks filed outside a case).
export type TaskState = { number: number; status: string; assignee: string; markers: string[]; comments: number; seeded: boolean; run?: string };
// `after`: the task state right after each run, so a decision is checked against what its own run left.
export type IntakeReplay = { runs: CaseRun[]; tasks: TaskState[]; start: TaskState[]; after: Record<string, TaskState[]>; alerts: { run: string; n: number }[] };

/** Replays an Intake window: batches in recorded order (refused otherwise), core task mutations applied for real. */
export async function replayIntake(d: ReplayDeps, cases: readonly EvalCase[], seed: readonly OpenTask[]): Promise<IntakeReplay> {
  for (let i = 1; i < cases.length; i++) if ((cases[i]?.at ?? 0) < (cases[i - 1]?.at ?? 0)) throw new Error("replay: Intake batches must be delivered in their recorded order");
  const first = cases[0];
  if (!first) return { runs: [], tasks: [], start: [], after: {}, alerts: [] };
  const clock = { at: first.at };
  const w = await world(d, first.agent, { ownerName: first.ownerName, clock });
  try {
    const ownerActor: Actor = { kind: "user", user: w.user };
    // The feed is the agent's from the start; its creation wake runs unarmed and ends at once.
    const standing = await w.tx((x) => createTask(x, { title: "Intake feed", assignee: { agent: w.agent }, by: ownerActor, authority: "owner" }));
    await w.quiet(standing);
    await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds) values ($1, $2, $3, '{intake.*}')", [w.ws, w.agent, standing]);
    for (const t of seed) {
      const to = t.assignee === "owner" ? { user: w.user } : { agent: AgentId.parse((await w.q("select id from core.agents where key = $1", [t.assignee]))[0]?.id) };
      const id = await w.tx((x) => createTask(x, { title: `Open task ${t.task}`, assignee: to, by: ownerActor, authority: "owner", markers: t.markers }));
      // Under its legacy number, so a later tape's reads of it (and the agent's comments on it) name this task.
      const n = legacyNumber(t.task) ?? (/^\d+$/.test(t.task) ? Number(t.task) : undefined);
      if (n !== undefined && !w.legacy.has(n)) {
        await w.q("update core.tasks set number = (select max(number) + 1 from core.tasks where workspace_id = $1) where workspace_id = $1 and number = $2", [w.ws, n]);
        // Titled as a tape-seeded task is, so a tape that reads it later fills in its title.
        await w.q("update core.tasks set number = $2, title = $3 where id = $1", [id, n, `Task ${n}`]);
        w.legacy.add(n);
      }
    }
    const seeded = new Set((await w.q("select id from core.tasks where id <> $1", [standing])).map((r) => String(r.id)));
    const runs: CaseRun[] = [];
    const snapshot = async (): Promise<TaskState[]> => {
      const runOf = new Map(runs.flatMap((r) => r.attempts.map((a) => [a, r.id] as const)));
      return (
      await w.q(
        `select t.id, t.number, t.status, t.created_by->>'attempt' as attempt, coalesce(g.key, case when t.assignee_user_id is not null then 'owner' end) as assignee,
                coalesce((select array_agg(m.marker) from core.task_markers m where m.task_id = t.id), '{}') as markers,
                (select count(*)::int from core.comments c where c.task_id = t.id and c.author->>'kind' = 'agent') as comments
         from core.tasks t left join core.agents g on g.id = t.assignee_agent_id where t.id <> $1`,
        [standing],
      )
    ).map((r) => {
      const run = runOf.get(String(r.attempt ?? ""));
      return { number: Number(r.number), status: String(r.status), assignee: String(r.assignee ?? ""), markers: z.array(z.string()).parse(r.markers), comments: Number(r.comments), seeded: seeded.has(String(r.id)), ...(run ? { run } : {}) };
    });
    };
    const after: Record<string, TaskState[]> = {};
    // The state before the first batch: what the first run's effects are measured against.
    const start = await snapshot();
    const alerts: { run: string; n: number }[] = [];
    // The standing task's boxes share one volume, so each box's timings include the earlier ones': each run keeps its own.
    let timed = 0;
    let stopped = false;
    for (const c of cases) {
      // A batch still running after the quiet limit would read the next batch's tape: the rest of the window is not run.
      stopped ||= runs.at(-1)?.failed === "unsettled";
      if (stopped) {
        runs.push({ id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "not_run", unanswered: [], marked: [], stubs: [] });
        after[c.id] = [];
        alerts.push({ run: c.id, n: 0 });
        continue;
      }
      // Each batch runs on its own day's handbook, skills and memory.
      await seedAgent(w, c, d);
      const alerted = async () => Number((await w.q("select count(*)::int as n from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'"))[0]?.n ?? 0);
      const before = await alerted();
      runs.push(
        await w.run(c, standing, () =>
          w.tx(async (x) => {
            await enqueue(x, {
              agent: w.agent,
              task: standing,
              key: `batch:${c.id}`,
              input: { sender: { kind: "connector", connection: "intake", externalId: "batch", attestedOwner: false }, authority: "external", body: { kind: "intake.batch", items: c.inputs[0]?.items ?? [] } },
            });
          }),
        ),
      );
      const last = runs.at(-1);
      if (last?.toolMs) {
        const all = last.toolMs;
        last.toolMs = all.slice(timed);
        timed = all.length;
      }
      after[c.id] = await snapshot();
      alerts.push({ run: c.id, n: (await alerted()) - before });
    }
    return { runs, tasks: await snapshot(), start, after, alerts };
  } finally {
    await w.close();
  }
}

// ---- Aiden: one case per database --------------------------------------------------------------------------------

// `effects`: what took effect in the core (tasks filed, comments, closes, owner notices), for the judge.
export type AidenReplay = CaseRun & { delegated: string[]; effects: string[] };

/** Replays one chief-of-staff job: its task and conversation as recorded, then its new input, on a fresh database. */
export async function replayAiden(d: ReplayDeps, c: EvalCase): Promise<AidenReplay> {
  const w = await world(d, c.agent, { ownerName: c.ownerName, clock: { at: c.at } });
  try {
    await seedAgent(w, c, d);
    await seedUsage(w, c.day, d.usage ?? []);
    const ownerActor: Actor = { kind: "user", user: w.user };
    // Seeded on the owner, so the history wakes no one; the agent's earlier replies are its own (a finished attempt).
    const task = await w.tx((x) => createTask(x, { title: c.task.title || "Task", body: c.task.body, assignee: { user: w.user }, by: ownerActor, authority: "owner" }));
    // Under the number the legacy run knew it by, so the tape's own references to it resolve.
    if (c.number !== undefined) {
      await w.q("update core.tasks set number = $2 where id = $1", [task, c.number]);
      w.legacy.add(c.number);
    }
    const history = AttemptId.parse(`history:${randomUUID()}`);
    await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, -1, 0, $2, 'done')", [w.ws, history, w.agent, task]);
    await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state) values ($1, $2, $3, $4, $2, $2, 'owner', 'done')", [w.ws, history, w.agent, task]);
    const other: Actor = { kind: "connector", connection: "history", externalId: "history", attestedOwner: false };
    for (const l of c.task.comments) {
      const by: Actor = l.who === "owner" ? ownerActor : l.who === "self" ? { kind: "agent", agent: w.agent, attempt: history } : other;
      await w.tx((x) => comment(x, task, { body: l.text || "(empty)", by }));
    }
    // Handed over as the core hands it: by the owner, a schedule's run, or the system for a module's task. With new input,
    // the agent already held the task before it came: the hand-over runs unarmed and ends at once (as Intake's feed is set
    // up), so the input below is the run's only wake, as live. With none, the hand-over itself is the wake.
    const by: Actor = c.trigger.kind === "schedule" ? { kind: "schedule", schedule: c.trigger.name } : c.trigger.kind === "module" ? { kind: "system" } : ownerActor;
    const handedOver = c.inputs.length === 0;
    if (!handedOver) {
      await w.tx((x) => assign(x, task, { to: { agent: w.agent }, by, authority: "owner" }));
      await w.quiet(task);
    }
    const self: Actor = { kind: "agent", agent: w.agent, attempt: history };
    // A module's words on the task (a notice, a wait it ended) are the system's comment, as the module host posts them.
    const system: Actor = { kind: "system" };
    // The tasks closed before the run (seeded as the store saw them, which happens as the case starts): the rest it closed.
    let wasClosed = new Set<string>();
    const knew = new Set((await w.q("select id from core.memory where agent_id = $1", [w.agent])).map((r) => String(r.id)));
    // What woke it, as the core delivers it: the owner's or another's newest comment, a module's comment, the agent's own
    // reminder coming due, or its blocker closing.
    const run = await w.run(c, task, async () => {
      wasClosed = new Set((await w.q("select id from core.tasks where status in ('done', 'cancelled')")).map((r) => String(r.id)));
      // A deploy the wake reports carries its commit or pull request: asked again, the wait says so, as the module would.
      for (const n of c.inputs) {
        if (n.kind !== "deployed") continue;
        for (const x of [n.text ?? "", n.pr ?? ""]) if (x) w.current.carried.add(x.startsWith("#") ? `${n.repo ?? d.repos?.product ?? ""}${x}`.toLowerCase() : x.toLowerCase());
      }
      await w.tx(async (x) => {
        if (handedOver) await assign(x, task, { to: { agent: w.agent }, by, authority: "owner" });
        for (const [i, n] of c.inputs.entries()) {
          if (n.kind === "owner") await comment(x, task, { body: n.text ?? "", by: ownerActor, ...(byOperator(n.text ?? "") ? { operator: true } : {}) });
          if (n.kind === "agent") await comment(x, task, { body: n.text ?? "", by: other });
          if (n.kind === "notice" || n.kind === "github") await comment(x, task, { body: n.text ?? "", by: system });
          if (n.kind === "deployed") await comment(x, task, { body: deployedText(w.liveForWait(), n, d.repos?.product), by: system });
          if (n.kind === "reminder") await enqueue(x, { agent: w.agent, task, key: `wake:${c.id}:${i}`, input: { sender: self, authority: "owner", body: { kind: "reminder", note: n.text ?? "" } } });
          if (n.kind === "unblocked") await enqueue(x, { agent: w.agent, task, key: `unblocked:${c.id}:${i}`, input: { sender: { kind: "system" }, authority: "owner", body: { kind: "unblocked" } } });
        }
      });
    });
    const delegated = (await w.q("select g.key from core.tasks t join core.agents g on g.id = t.assignee_agent_id where t.parent_id = $1 or (t.id <> $1 and t.created_by->>'agent' = $2)", [task, w.agent])).map((r) =>
      String(r.key),
    );
    const filed = await w.q(
      `select t.title, coalesce(g.key, 'owner') as assignee from core.tasks t left join core.agents g on g.id = t.assignee_agent_id
       where t.id <> $1 and t.created_by->>'agent' = $2 order by t.number`,
      [task, w.agent],
    );
    // Every task the run closed (its own, a teammate's, one it filed), as legacy's closes of any task are listed.
    const closed = (await w.q("select id, number, status from core.tasks where status in ('done', 'cancelled')")).filter((r) => !wasClosed.has(String(r.id)));
    const told = await w.q("select body->>'kind' as kind, body->>'text' as text from events.log where kind = 'notice.owner' and actor->>'agent' = $1 order by position", [w.agent]);
    const blocked = z.array(z.object({ blockers: z.array(z.number()) })).parse(await w.q("select coalesce(body->'blockers', '[]'::jsonb) as blockers from events.log where kind = 'task.blocked' and actor->>'agent' = $1 order by position", [w.agent]));
    const reminders = z.array(z.object({ due_at: z.date(), note: z.string() })).parse(await w.q("select due_at, note from public.eval_wakes order by due_at"));
    // What it noted in its memory, and what it forgot of what it knew.
    const noted = (await w.q("select id, fact, src from core.memory where agent_id = $1 order by at", [w.agent])).filter((r) => !knew.has(String(r.id)));
    const forgot = await w.q("select fact from core.memory where agent_id = $1 and forgotten_at is not null order by at", [w.agent]);
    // What it said on other tasks (a teammate's, the operator chat), as legacy's comments are counted.
    const said = await w.q("select t.number, c.body from core.comments c join core.tasks t on t.id = c.task_id where c.task_id <> $1 and c.kind = 'comment' and c.author->>'attempt' = any($2) order by c.at", [task, run.attempts]);
    // Each named by the core tool that does it, with what took effect as its arguments, as today's side names legacy's calls.
    const effects = [
      ...filed.map((r) => action("core.task_create", { title: String(r.title), assignee: String(r.assignee) === "owner" ? "owner" : { agent: String(r.assignee) } })),
      ...told.map((r) => action("core.notify", { kind: String(r.kind), text: String(r.text ?? "") })),
      ...reminders.map((r) => action("core.remind_at", { at: r.due_at.toISOString(), note: r.note })),
      ...blocked.map((b) => action("core.task_block", { blocked_by: b.blockers })),
      ...said.map((r) => action("core.task_comment", { task: Number(r.number), body: String(r.body) })),
      ...closed.map((r) => action("core.task_close", { task: Number(r.number), status: String(r.status) })),
      ...noted.map((r) => action("core.memory_note", { fact: String(r.fact), src: String(r.src) })),
      ...forgot.map((r) => action("core.memory_forget", { fact: String(r.fact) })),
    ];
    return { ...run, delegated, effects };
  } finally {
    await w.close();
  }
}

