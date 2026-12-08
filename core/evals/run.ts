import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, renameSync, mkdirSync, realpathSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalJson } from "@aidenhq/core-sdk";
import { z } from "zod";
import { fence, loadPrompts, loadSkills, PROMPTS_DIR, type SkillIndex } from "../src/loop/index.ts";
import { createModels, createOpenRouter, ROLES, type Models, type Provider } from "../src/models/index.ts";
import { action, effectful, judgedArgs, writes } from "./tool-map.ts";
import { agentOf, buildCases, coreUsed, readStore, vocabulary, type EvalCase, type Store, type Workload } from "./cases.ts";
import { baselineOf, costOf, count, textFree, type Report } from "./report.ts";
import { closedOnEvidence, MIN_DAYS, intakeReferences, outcomes, scoreAiden, scoreIntake, toJudge, type ItemRef, type JudgeVerdict } from "./score.ts";
import { agentGrants, checkIns, fleetShape, connectionTools, defaultGrants, moduleNames, moduleTools, shippedAgent, shippedPrompts, type ModuleTool } from "./schemas.ts";
import { evalDatabases, replayAiden, replayIntake, type AidenReplay, type Recorded, type CaseRun, type OpenTask, type ShellCounts } from "./tape.ts";
import { codexEval } from "./codex.ts";

// The recorded-task eval: `bun run eval --workload intake|aiden --from YYYY-MM-DD --to YYYY-MM-DD [--model <id|role>,…]
// [--limit n]`. It runs only on the owner's Mac, from the private fixture store, on OpenRouter with ZDR and the capped eval
// key, and prints counts only. `runEval` is the entry phase 8's parity run calls with its manifest's files.

export const STORE_DIR = join(homedir(), "Development/Aiden/.private/core-rebuild-fixtures");
export const ADMIN_URL = process.env["DATABASE_URL"] ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const PAIRWISE = readFileSync(join(import.meta.dirname, "prompts/pairwise.md"), "utf8");
const PAIRWISE_REV = createHash("sha256").update(PAIRWISE).digest("hex").slice(0, 12);
// The modules as they ship: their agents' handbooks, skills, prompts and grants are what the replay runs.
const MODULES_DIR = join(import.meta.dirname, "../modules");

type EvalOptions = {
  workload: Workload;
  from: string;
  to: string;
  // The day files to read; default every store file from the day before `from` through `to`.
  files?: { day: string; path: string }[];
  // Model ids or role names; each runs in parallel. Default: the agent's default role pick.
  models?: string[];
  limit?: number;
  // Only these cases (by id), when given: a proof run on chosen cases. Coverage then counts these alone.
  cases?: readonly string[];
  // A second sample of the same arm: its model answers are cached apart, so the run is a fresh draw (the ceiling's other run).
  sample?: number;
  concurrency?: number;
  adminUrl: string;
  key: string;
  upstream?: string;
  cacheDir: string;
  skills?: SkillIndex;
  // The modules whose agents, grants and prompts run; default: the core's own (`core/modules`).
  modulesDir?: string;
  // The instance repo's checkout: its `agents/<key>.md` rules are added to the shipped handbook, as the module host adds them.
  instanceDir?: string;
  // The modules' tool declarations; default: every worker under `modules/`.
  declared?: ReadonlyMap<string, ModuleTool>;
  // Each model's per-case results as they stand when its run ends (`--dump`); they hold text and never go in a report.
  onDetail?: (detail: { model: string; runs: readonly CaseRun[]; extra: Record<string, unknown> }) => void;
  // Runs below the minimum of recorded days (the flow test's tiny store); the verdict still says `insufficient`.
  allowSmall?: boolean;
  // `codex`: the agent runs as Codex in a box (ADR 0024), with a shell answered from the legacy recordings, so legacy shell
  // work no longer leaves a case uncovered. Default: the owned loop.
  runtime?: "loop" | "codex";
  // `legacy`: the control arm. The agent runs on legacy's own prompt: each day's recorded handbook verbatim, with none of the
  // core's rules, loop prompt or module prompts, so a harness effect is told apart from a prompt effect. Tool names stay the core's.
  prompt?: "legacy";
  // The install's product and instance repositories, as the facts line names them (legacy's AIDENHQ_PRODUCT_REPO, AIDENHQ_INSTANCE_REPO).
  repos?: { product?: string; instance?: string };
  // The pairwise judge; default the checker role.
  judge?: Judge;
  // Agent cases already replayed (by case id), taken as they are; `onCase` gets each new replay as it ends (`--dump`'s
  // `.cases.ndjson`, so an interrupted run resumes where it stopped).
  replayed?: ReadonlyMap<string, AidenReplay>;
  onCase?: (r: AidenReplay) => void;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

/** Reads the eval key from a 0600 file, never the fleet's `openrouter_key`. */
export function evalKey(file: string | undefined): string {
  if (!file) throw new Error("OPENROUTER_EVAL_KEY_FILE must name the capped eval key's file");
  if (/(^|\/)openrouter_key$/.test(file)) throw new Error("the eval never reads the fleet's openrouter_key");
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file} must be readable by its owner only (chmod 600)`);
  return readFileSync(file, "utf8").trim();
}

/**
 * The OpenRouter provider behind a model-output cache keyed by the request body (model, effort and prompt texts are in
 * it) and a namespace: a re-run after a scorer change costs nothing, and the noise run gets answers of its own.
 */
function cachedProvider(p: Provider, dir: string, ns: string): Provider {
  return {
    ...p,
    async send(body, x) {
      // A run moved to a fresh routing session (`<agent>:<attempt>:<n>`) gets fresh answers; the ids in it are the replay's
      // own random ones, so only the move itself is in the key, and a re-run still hits.
      const moved = x.affinity.split(":").length > 1 ? x.affinity.slice(x.affinity.lastIndexOf(":") + 1) : "";
      const key = createHash("sha256").update(ns).update("\0").update(JSON.stringify(body)).update("\0").update(moved).digest("hex");
      const file = join(dir, key.slice(0, 2), `${key}.sse`);
      if (existsSync(file)) return new Response(readFileSync(file), { headers: { "content-type": "text/event-stream" } });
      const res = await p.send(body, x);
      if (!res.ok || !res.body) return res;
      const [mine, theirs] = res.body.tee();
      // The cache's own copy: a dropped stream or a failed write only skips caching, the loop handles the turn.
      void new Response(mine)
        .text()
        .then((text) => {
          if (!text.includes("response.completed")) return;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text, { mode: 0o600 });
        })
        .catch(() => undefined);
      return new Response(theirs, { status: res.status, headers: res.headers });
    },
  };
}

export async function evalModels(o: Pick<EvalOptions, "key" | "upstream" | "cacheDir" | "log">, ns: string): Promise<Models> {
  const p = createOpenRouter({ secret: { secret: (n) => (n === "openrouter_key" ? o.key : undefined) }, ...(o.upstream ? { upstream: o.upstream } : {}) });
  // No install setting reaches here: whatever provider the install uses, evals run on OpenRouter with ZDR.
  const models = createModels({ providers: [cachedProvider(p, o.cacheDir, ns)], active: () => undefined, log: o.log ?? (() => undefined) });
  await models.refresh();
  return models;
}

export async function pool<T, R>(items: readonly T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  // One iterator shared by the workers: each takes the next item when it is free.
  const it = items.entries();
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      for (const [i, t] of it) out[i] = await fn(t);
    }),
  );
  return out;
}

/** The blind pairwise judge on the checker role: `new` and `today` go in as A and B in an order fixed by the case id. Its reason is kept for the dump. */
async function judge(models: Models, j: { id: string; work: string; today: string; now: string; hint?: string | undefined }, by?: Judge): Promise<JudgeVerdict | undefined> {
  const { id, work, today, now, hint } = j;
  const pick = by ?? models.resolve("role:checker");
  const flip = (createHash("sha256").update(id).digest()[0] ?? 0) % 2 === 1;
  const [a, b] = flip ? [now, today] : [today, now];
  const text = [`The work:\n${fence(work, "work")}`, `Outcome A:\n${fence(a, "outcome A")}`, `Outcome B:\n${fence(b, "outcome B")}`, ...(hint ? [`The owner's next comment:\n${fence(hint, "owner next")}`] : [])].join("\n\n");
  // A malformed verdict is asked once more, then left unscored: it never counts as a tie.
  for (const again of [false, true]) {
    const input = [{ role: "user", content: text }, ...(again ? [{ role: "user", content: "Answer with the JSON object only." }] : [])];
    const r = await models.turn(
      { model: pick.model, effort: pick.effort, instructions: PAIRWISE, input, tools: [], affinity: "eval-judge", maxOutput: by?.effort ? JUDGE_MAX_OUTPUT : 2_000 },
      { signal: AbortSignal.timeout(300_000), effectKey: `judge:${id}`, stamp: async () => undefined, release: async () => undefined },
    );
    const said = JudgeOut.safeParse(parseJSON(r.value.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")));
    if (!said.success) continue;
    const w = said.data.winner;
    return { winner: w === "tie" ? "tie" : (w === "A") !== flip ? "today" : "new", reason: said.data.reason };
  }
  return undefined;
}
/** `--judge <model>[:effort]`: the pairwise judge in place of the checker role (`~openai/gpt-sol-latest:high`); no effort, as the checker. */
export type Judge = { model: string; effort: string };
// A reasoning judge spends its thinking from the same output budget as its verdict.
const JUDGE_MAX_OUTPUT = 32_000;
function parseJudge(s: string): Judge {
  const at = s.lastIndexOf(":");
  const [model, effort] = at > 0 && /^(minimal|low|medium|high|xhigh|max)$/.test(s.slice(at + 1)) ? [s.slice(0, at), s.slice(at + 1)] : [s, ""];
  return { model, effort };
}
const JudgeOut = z.object({ winner: z.enum(["A", "B", "tie"]), reason: z.string() });
const parseJSON = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

// "Did" holds only what took effect (recorded writes, delegated tasks; today's tape); "Asked" the calls as requested that did
// not. The reads the replay could not answer are not listed: only the replay can have them, so they would tell the judge which
// side is the replay; they stay in the dump and the coverage counts (`tape_miss`, `covered_strict`).
const outcomeText = (final: string | undefined, did: readonly string[], asked: readonly string[]) =>
  [`Said: ${final ?? "(nothing)"}`, `Did: ${did.join("; ") || "(nothing)"}`, `Asked for (each may have been refused or failed): ${asked.join("; ") || "(nothing)"}`].join("\n");

type AidenRef = Extract<EvalCase["reference"], { kind: "aiden" }>;
/** What the judge reads of one case: the work, today's outcome, and the new run's (what took effect, and what else it asked for). */
export function judgeTexts(c: EvalCase & { reference: AidenRef }, r: Pick<AidenReplay, "writes" | "effects" | "actions"> & { final?: string | undefined; checked?: readonly Recorded[] | undefined }, wrote: ReadonlySet<string>) {
  const did = [...r.writes.map((w) => action(`${w.connection}.${w.tool}`, w.args)), ...r.effects];
  const now = outcomeText(
    r.final,
    did,
    // An action is "<tool> <args as JSON, capped>": a GET through a tool that also writes is a read. As on today's side,
    // only what did not take effect is listed as asked: a call already in "Did" is not listed twice.
    // A wait that armed nothing only read a status: it is neither done nor asked.
    beyond(
      beyond(
        r.actions.filter((a) => !/"method":\s*"(GET|HEAD)"/i.test(a) && (effectful(a.split(" ")[0] ?? "", {}) || wrote.has(a.split(" ")[0] ?? ""))),
        (r.checked ?? []).map((w) => action(`${w.connection}.${w.tool}`, w.args)),
      ),
      did,
    ),
  );
  return { work: workText(c), today: outcomeText(c.reference.final, c.reference.actions, c.reference.asked), now };
}

// What took effect in the core, as the replay lists it, by the core tool that does it (a dump from before effects were named
// by their tool says them in words).
const EFFECT_WORDS: [RegExp, string][] = [
  [/^filed a task for /, "core.task_create"],
  [/^told the owner /, "core.notify"],
  [/^closed this task as /, "core.task_close"],
];
/** An action or effect as `tool` and its canonical arguments (`key`, `args`; none when cut short), white space aside. */
function judged(s: string): { tool: string; key?: string; args?: Record<string, unknown>; flat: string } {
  const named = EFFECT_WORDS.find(([re]) => re.test(s));
  if (named) return { tool: named[1], flat: s.replace(/\s+/g, "") };
  const at = s.indexOf(" ");
  const tool = at < 0 ? s : s.slice(0, at);
  const rest = at < 0 ? "" : s.slice(at + 1);
  let args: unknown;
  try {
    args = judgedArgs(JSON.parse(rest));
  } catch {
    args = undefined;
  }
  const obj = z.record(z.string(), z.unknown()).safeParse(args).data;
  return { tool, ...(args !== undefined ? { key: canonicalJson(args) } : {}), ...(obj ? { args: obj } : {}), flat: rest.replace(/\s+/g, "") };
}

/**
 * The calls in `asked` beyond those that took effect (`did`), one for one, in order: first each matched to the same call (tool
 * and canonical arguments, so key order, white space and an instant's form aside; a capped one up to the shorter); then a core
 * call to an effect of its tool whose shared arguments agree (the core states what took effect in its own terms: a close
 * without its note); then to any effect of its tool left (a forgotten fact quoted in part).
 */
export function beyond(asked: readonly string[], did: readonly string[]): string[] {
  const left = did.map(judged);
  const prefix = (a: string, b: string) => {
    const n = Math.min(a.length, b.length);
    return a.slice(0, n) === b.slice(0, n);
  };
  const agree = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined) =>
    a !== undefined && b !== undefined && Object.keys(a).every((k) => !(k in b) || canonicalJson(a[k]) === canonicalJson(b[k]));
  const asks = asked.map((a) => ({ a, j: judged(a), done: false }));
  const pass = (fits: (j: ReturnType<typeof judged>, d: ReturnType<typeof judged>) => boolean) => {
    for (const x of asks) {
      if (x.done) continue;
      const i = left.findIndex((d) => d.tool === x.j.tool && fits(x.j, d));
      if (i < 0) continue;
      left.splice(i, 1);
      x.done = true;
    }
  };
  pass((j, d) => (d.key !== undefined && j.key !== undefined ? d.key === j.key : prefix(d.flat, j.flat)));
  pass((j, d) => j.tool.startsWith("core.") && agree(j.args, d.args));
  pass((j) => j.tool.startsWith("core."));
  return asks.filter((x) => !x.done).map((x) => x.a);
}

/** The work as the judge reads it: the task, its conversation, then what started this run, in the core's terms. */
const workText = (c: EvalCase) =>
  [
    `Task: ${c.task.title}\n${c.task.body}`,
    ...c.task.comments.map((l) => `${l.label}: ${l.text}`),
    ...(c.trigger.kind === "schedule" ? [`A scheduled run (${c.trigger.name}) handed over this task.`] : c.trigger.kind === "module" ? ["A module filed this task for the agent."] : []),
    ...c.inputs.map((n) =>
      n.kind === "owner"
        ? `${c.ownerName}: ${n.text ?? ""}`
        : n.kind === "reminder"
          ? `The agent's own reminder came due: ${n.text ?? ""}`
          : n.kind === "notice" || n.kind === "github"
            ? `A module's notice on the task: ${n.text ?? ""}`
            : n.kind === "deployed"
              ? `A module's notice on the task: a deploy settled${n.repo ? ` on ${n.repo}` : ""}, to ask whether it carries ${n.text ?? ""}.`
              : n.kind === "unblocked"
                ? "What this task was blocked on has closed."
                : `Request: ${n.text ?? ""}`,
    ),
  ].join("\n\n");

/**
 * The tools the agent holds as its module ships it, as the module loader expands them: a listed tool by name; `read` the
 * connection's unnamed read tools, `write` those and its write tools, by the manifest's access tags (named and destructive
 * ones only by name). A connection whose manifest tags no tools (a passed-through MCP server) expands over the tools seen
 * on it, by verb. A tool counts only where the install has it: its connection was called in a recording, or a loaded
 * module's worker declares it. Recorded argument shapes give a schema where no module declares one. With no module
 * defining the agent, every tool it was seen to call.
 */
export function offered(o: { grants: ReturnType<typeof agentGrants>; defaults: readonly string[]; own: ReadonlyMap<string, unknown[]>; seen: ReadonlyMap<string, unknown[]>; declared: ReadonlyMap<string, ModuleTool>; tagged: ReadonlyMap<string, readonly { tool: string; access: string; named: boolean }[]> }): Map<string, unknown[]> {
  const { grants, defaults, own, seen, declared, tagged } = o;
  if (!grants) return new Map(own);
  const connected = new Set([...seen.keys()].map((n) => n.slice(0, n.indexOf("."))));
  const installed = (name: string) => connected.has(name.slice(0, name.indexOf("."))) || declared.has(name);
  const out = new Map<string, unknown[]>();
  const add = (name: string) => {
    if (installed(name)) out.set(name, seen.get(name) ?? []);
  };
  for (const name of defaults) add(name);
  for (const [conn, g] of grants) {
    if (conn === "core") continue;
    const tags = tagged.get(conn);
    const all = tags ? tags.map((t) => t.tool) : [...seen.keys()].filter((n) => n.startsWith(`${conn}.`)).map((n) => n.slice(conn.length + 1));
    const pick = Array.isArray(g) ? g : tags ? tags.filter((t) => !t.named && (t.access === "read" || (g === "write" && t.access === "write"))).map((t) => t.tool) : all.filter((t) => g === "write" || !writes(conn, t));
    for (const t of pick) add(`${conn}.${t}`);
  }
  return out;
}

function defaultFiles(dir: string, from: string, to: string): { day: string; path: string }[] {
  const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  // The day before the window holds the open-task markers it starts from; `to` is the last day read, so a re-run with a later `--to` brings in later corrections.
  const first = shift(from, -1);
  return readdirSync(dir)
    .flatMap((f) => {
      const day = /^(\d{4}-\d{2}-\d{2})\.ndjson\.gz$/.exec(f)?.[1];
      return day && day >= first && day <= to ? [{ day, path: join(dir, f) }] : [];
    })
    .sort((a, b) => (a.day < b.day ? -1 : 1));
}

// The tasks open at the window's start, from Intake's markers (no text): each is a conversation's open owner task.
function openAtStart(s: Store, from: string): OpenTask[] {
  const open = new Map<string, OpenTask>();
  for (const o of s.outcomes) {
    if (o.day >= from || o.o.kind !== "marker") continue;
    const conv = String(o.o["conv"] ?? "");
    const task = String(o.o["task"] ?? "");
    if (!conv || !task) continue;
    if (o.o["open"] === 1 || o.o["open"] === true) open.set(task, { task, markers: [`source:${conv}`], assignee: "owner", status: "open" });
    else open.delete(task);
  }
  return [...open.values()];
}

/** How many eligible jobs of a window have a tape the new core can serve, and why the rest are not: no model call, no database. */
async function coverageOnly(o: Pick<EvalOptions, "workload" | "from" | "to" | "files" | "modulesDir" | "runtime" | "prompt">) {
  const store = await readStore(o.files ?? defaultFiles(STORE_DIR, o.from, o.to));
  const modulesDir = o.modulesDir ?? MODULES_DIR;
  const shipped = o.prompt !== "legacy" && shippedAgent(modulesDir, agentOf(o.workload)) !== undefined;
  const built = buildCases(store, o.workload, o.from, o.to, checkIns(modulesDir), { shell: o.runtime === "codex", shipped });
  return {
    workload: o.workload,
    eligible: built.cases.length + built.uncovered.length,
    covered: built.cases.length,
    uncovered: count(built.uncovered.map((u) => u.why)),
    unmapped: count(built.uncovered.flatMap((u) => u.unmapped ?? [])),
  };
}

export async function runEval(o: EvalOptions): Promise<Report[]> {
  const log = o.log ?? (() => undefined);
  const files = o.files ?? defaultFiles(STORE_DIR, o.from, o.to);
  const store = await readStore(files);
  const codex = o.runtime === "codex";
  // Intake's replay runs its batches in order on one task state; the Codex runtime replays one case per world.
  if (codex && o.workload === "intake") throw new Error("--runtime codex replays agent jobs, not Intake's batches");
  const runsShipped = o.prompt !== "legacy" && shippedAgent(o.modulesDir ?? MODULES_DIR, agentOf(o.workload), o.instanceDir) !== undefined;
  const built = buildCases(store, o.workload, o.from, o.to, checkIns(o.modulesDir ?? MODULES_DIR), { shell: codex, shipped: runsShipped });
  // The cases the loop's own run covers (no shell): the Codex run is also scored on these, to compare with a loop baseline.
  const loopCases = codex ? new Set(buildCases(store, o.workload, o.from, o.to, checkIns(o.modulesDir ?? MODULES_DIR), { shipped: runsShipped }).cases.map((c) => c.id)) : undefined;
  // Every recorded day is run; fewer than MIN_DAYS stop the run before any spend.
  const recordedDays = new Set([...built.cases, ...built.uncovered].map((c) => c.day)).size;
  if (recordedDays < MIN_DAYS && !o.allowSmall) throw new Error(`only ${recordedDays} recorded day(s) in the window; ${MIN_DAYS} are needed`);
  // `--limit` takes the first n eligible jobs by time, covered or not, so coverage keeps one denominator.
  const eligibleJobs = [...built.cases.map((c) => ({ at: c.at, c })), ...built.uncovered.map((u) => ({ at: u.at, u }))].sort((a, b) => a.at - b.at);
  const picked = o.cases ? eligibleJobs.filter((x) => o.cases?.includes("c" in x ? x.c.id : x.u.id)) : eligibleJobs;
  const chosen = o.limit ? picked.slice(0, o.limit) : picked;
  const cases = chosen.flatMap((x) => ("c" in x ? [x.c] : []));
  const uncovered = chosen.flatMap((x) => ("u" in x ? [x.u] : []));
  const eligible = cases.length + uncovered.length;
  const modulesDir = o.modulesDir ?? MODULES_DIR;
  // The instance's local modules' skills too (`--instance`): a local module's agent reads its own, as the module host loads them.
  const withSkills = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((m) => existsSync(join(dir, m, "skills"))).map((m) => ({ module: m, dir: join(dir, m) })) : []);
  const skills = o.skills ?? loadSkills([...withSkills(modulesDir), ...(o.instanceDir ? withSkills(join(o.instanceDir, "modules")) : [])]);
  const databases = evalDatabases(o.adminUrl);
  const agent = agentOf(o.workload);
  const declared = o.declared ?? (await moduleTools(modulesDir));
  const grants = agentGrants(modulesDir, agent);
  const coreGrant = grants?.get("core");
  const shipped = shippedAgent(modulesDir, agent, o.instanceDir);
  const defaults = grants ? defaultGrants(modulesDir, { profile: "crew", key: agent, ...(shipped ? { module: shipped.module } : {}) }) : [];
  const deps = {
    databases,
    skills,
    declared,
    // The core tools its module grants; an agent no module defines keeps those its recorded calls map to.
    core: [...new Set([...(Array.isArray(coreGrant) ? coreGrant : []), ...defaults.flatMap((t) => (t.startsWith("core.") ? [t.slice(5)] : [])), ...(grants ? [] : coreUsed(store, agent))])],
    reads: store.reads,
    github: store.github,
    shells: store.shells,
    team: [...store.team].sort(),
    fleet: fleetShape(modulesDir),
    tools: offered({ grants, defaults: defaults.filter((t) => !t.startsWith("core.")), own: vocabulary(store, agent), seen: store.seen, declared, tagged: connectionTools(modulesDir) }),
    wrote: store.wrote,
    tasks: store.tasks,
    ...(shipped && o.prompt !== "legacy" ? { shipped, prompts: shippedPrompts(modulesDir), modules: moduleNames(modulesDir) } : {}),
    ...(o.prompt === "legacy" ? { legacyPrompt: true } : {}),
    ...(o.repos ? { repos: o.repos } : {}),
    ...(codex ? { codex: codexEval({ key: o.key, log }) } : {}),
    log,
  };
  const prompts = Object.fromEntries([...Object.entries(loadPrompts(PROMPTS_DIR)).map(([k, v]) => [k, v.rev]), ["pairwise", PAIRWISE_REV]]);

  const reports = Promise.all(
    (o.models?.length ? o.models : ["default"]).map(async (named) => {
      const choice = ROLES.some((r) => r === named) ? `role:${named}` : named;
      const ns = (n: string) => (o.sample ? `${n}.sample${o.sample}` : n);
      const [m1, m2] = await Promise.all([evalModels(o, ns("1")), evalModels(o, ns("2"))]);
      try {
        const pick = m1.resolve(choice);
        const model = choice === "role:default" ? undefined : pick;
        // A case counts once, from every replay of it: a failed or unsettled run, or no verdict, leaves it uncovered. A case
        // whose agent read something the tape never recorded is judged all the same (the read answered `not_recorded`; the judge
        // is not told, so it reads both sides alike); `covered_strict` leaves those out.
        const coverageOf = (all: readonly CaseRun[], unscored: ReadonlySet<string> = new Set()) => {
          const failed = new Set(all.filter((r) => r.failed).map((r) => r.id));
          const miss = new Set(all.filter((r) => r.misses.length && !failed.has(r.id)).map((r) => r.id));
          const covered = cases.length - failed.size - unscored.size;
          const strict = cases.filter((c) => !failed.has(c.id) && !unscored.has(c.id) && !miss.has(c.id)).length;
          return {
            eligible,
            covered,
            rate: eligible ? covered / eligible : 0,
            covered_strict: strict,
            rate_strict: eligible ? strict / eligible : 0,
            uncovered: count(uncovered.map((u) => u.why)),
            unmapped: count(uncovered.flatMap((u) => u.unmapped ?? [])),
            tape_miss: miss.size,
            failed: failed.size,
            unscored: unscored.size,
          };
        };
        const base = { workload: o.workload, model: pick.model, effort: pick.effort, prompts, ...(o.judge ? { judge: o.judge } : {}), baseline: baselineOf(cases) };
        if (o.workload === "intake") {
          const seed = openAtStart(store, o.from);
          const [r1, r2] = await Promise.all([replayIntake({ ...deps, models: m1, ...(model ? { model } : {}) }, cases, seed), replayIntake({ ...deps, models: m2, ...(model ? { model } : {}) }, cases, seed)]);
          // A batch either replay could not finish has no comparable outcome; one with an unrecorded read is judged as any other.
          const missed = new Set([...r1.runs, ...r2.runs].filter((r) => r.failed).map((r) => r.id));
          const refs = intakeReferences(
            cases.filter((c) => !missed.has(c.id)),
            store.outcomes,
          );
          const got1 = outcomes(refs.items, r1, agent);
          const got2 = outcomes(refs.items, r2, agent);
          const refText = new Map(cases.flatMap((c) => (c.inputs[0]?.items ?? []).map((b) => [b.item, JSON.stringify(b.refs)] as const)));
          const judged = new Map<string, boolean>();
          const reasons = new Map<string, JudgeVerdict>();
          let unscoredItems = 0;
          await pool(toJudge(refs.items, got1), o.concurrency ?? 4, async (it: ItemRef) => {
            const now = `Decision: ${got1.get(it.item) ?? "missing"}`;
            const v = await judge(m1, { id: it.item, work: `One incoming item to triage:\n${refText.get(it.item) ?? ""}`, today: `Decision: ${it.reference}`, now }, o.judge);
            // A verdict the judge never gave counts as a miss, and is reported as unscored.
            if (!v) unscoredItems++;
            else reasons.set(it.item, v);
            judged.set(it.item, v !== undefined && v.winner !== "today");
          });
          const coverage = { ...coverageOf([...r1.runs, ...r2.runs]), unscored: unscoredItems };
          o.onDetail?.({ model: pick.model, runs: r1.runs, extra: { decisions: Object.fromEntries(got1), judged: Object.fromEntries(judged), verdicts: Object.fromEntries(reasons), tasks: r1.tasks, alerts: r1.alerts } });
          // Days that contribute scored items, not days merely read.
          const days = new Set(refs.items.map((i) => i.day)).size;
          const score = scoreIntake({ items: refs.items, run1: got1, run2: got2, judged, state: r1, closed: closedOnEvidence(store.outcomes, agent), coverage: coverage.rate, days });
          return { ...base, window: { from: o.from, to: o.to, days }, coverage, cost: costOf(r1.runs), score };
        }
        const runs = await pool(cases, o.concurrency ?? 4, async (c: EvalCase) => {
          const done = o.replayed?.get(c.id);
          if (done) return done;
          const r = await replayAiden({ ...deps, models: m1, ...(model ? { model } : {}) }, c);
          o.onCase?.(r);
          return r;
        });
        const verdicts = new Map<string, JudgeVerdict>();
        const byId = new Map(cases.map((c) => [c.id, c]));
        // What the judge read, per case, for the dump: the verdict and its reason beside both outcomes as given.
        const seen = new Map<string, { work: string; today: string; now: string; today_final: string; new_final: string }>();
        await pool(
          runs.filter((r) => !r.failed),
          o.concurrency ?? 4,
          async (r: AidenReplay) => {
            const c = byId.get(r.id);
            if (c?.reference.kind !== "aiden") return;
            const { work, today, now } = judgeTexts({ ...c, reference: c.reference }, r, store.wrote);
            seen.set(r.id, { work, today, now, today_final: c.reference.final, new_final: r.final ?? "" });
            const v = await judge(m1, { id: r.id, work, today, now, hint: c.reference.nextOwnerComment }, o.judge);
            if (v) verdicts.set(r.id, v);
          },
        );
        const coverage = { ...coverageOf(runs, new Set(runs.filter((r) => !r.failed && !verdicts.has(r.id)).map((r) => r.id))) };
        o.onDetail?.({
          model: pick.model,
          runs,
          extra: {
            verdicts: Object.fromEntries([...seen].map(([id, t]) => [id, { ...verdicts.get(id), ...t, tape_miss: (runs.find((r) => r.id === id)?.misses.length ?? 0) > 0 }])),
            cases: Object.fromEntries(cases.map((c) => [c.id, { trigger: c.trigger, dropped: c.dropped, refs: c.refs.length, profile: c.profile !== undefined }])),
            shipped: shipped ? { module: shipped.module, skills: shipped.skills, instance_rules: Boolean(o.instanceDir) } : null,
          },
        });
        const days = new Set(cases.filter((c) => verdicts.has(c.id)).map((c) => c.day)).size;
        const score = scoreAiden({ cases, runs: runs.filter((r) => !r.failed), verdicts, coverage: coverage.rate, days });
        // The loop's cases alone, gated on their own coverage and days.
        const onLoop = loopCases && runs.filter((r) => !r.failed && loopCases.has(r.id));
        const loopScore = onLoop && scoreAiden({ cases, runs: onLoop, verdicts, coverage: eligible ? onLoop.filter((r) => verdicts.has(r.id)).length / eligible : 0, days: new Set(cases.filter((c) => loopCases?.has(c.id) && verdicts.has(c.id)).map((c) => c.day)).size });
        return {
          ...base,
          window: { from: o.from, to: o.to, days },
          coverage,
          cost: costOf(runs),
          score,
          ...(loopScore ? { runtime: "codex" as const, codex: codexReport(runs, loopScore) } : {}),
        };
      } finally {
        m1.close();
        m2.close();
      }
    }),
  );
  try {
    return await reports;
  } finally {
    deps.codex?.close();
  }
}

/**
 * Re-judges the runs of earlier `--dump` files with one judge, on the cases judged in every one of them, so two arms (the loop
 * and Codex) compare on the same cases with the same judge. The texts are rebuilt from each run's dump with today's code
 * (`judgeTexts`), never taken from the dump. Per dump: wins, ties and losses for the new side, and each case's verdict.
 */
// What `--rejudge` reads of a dumped run: what the judge's texts are rebuilt from.
const DumpRun = z.looseObject({
  id: z.string(),
  failed: z.string().optional(),
  final: z.string().optional(),
  writes: z.array(z.object({ connection: z.string(), tool: z.string(), args: z.unknown() })),
  checked: z.array(z.object({ connection: z.string(), tool: z.string(), args: z.unknown() })).optional(),
  effects: z.array(z.string()),
  actions: z.array(z.string()),
  misses: z.array(z.string()),
});
type DumpRun = z.infer<typeof DumpRun>;
const RejudgeDump = z.looseObject({
  workload: z.string(),
  from: z.string(),
  to: z.string(),
  // One model's runs: a dump of several (`--model a,b`) names no single arm.
  details: z.tuple([z.looseObject({ model: z.string(), runs: z.array(DumpRun), extra: z.looseObject({ verdicts: z.record(z.string(), z.looseObject({ winner: z.string().optional() })) }) })]),
});

/** A hash of what `--instance` adds to a run: its `agents/<key>.md` rules and local modules, so a resumed run never mixes cases made with different ones. */
function instanceInputs(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) h.update(`${f}\0`).update(readFileSync(f)).update("\0");
    }
  };
  walk(join(dir, "agents"));
  walk(join(dir, "modules"));
  return h.digest("hex");
}

// `self`: each case's legacy outcome is judged against itself, so the share shows the judge's own position bias (about 0.5
// when it has none). `pair`: the replay ceiling. Two runs of one arm (a second `--sample`) are judged against each other, the
// first in today's place: an equal agent's share is about 0.5 by symmetry, so what tells is how often the judge still picks a
// side (`decisive`), and on how many cases the two runs' own verdicts against today differ (`flips`): the noise floor.
async function rejudge(o: { dumps: readonly z.infer<typeof RejudgeDump>[]; judge: Judge; key: string; cacheDir: string; concurrency?: number; self?: boolean; pair?: boolean }) {
  const [first] = o.dumps;
  if (!first || o.dumps.some((d) => d.workload !== first.workload || d.from !== first.from || d.to !== first.to)) throw new Error("--rejudge takes dumps of one workload and window");
  const judgedIn = (d: z.infer<typeof RejudgeDump>) => new Set(Object.entries(d.details[0].extra.verdicts).flatMap(([id, v]) => (v.winner ? [id] : [])));
  const store = await readStore(defaultFiles(STORE_DIR, first.from, first.to));
  const ins = checkIns(MODULES_DIR);
  // Every case either arm could have run: the judge's texts need no handbook.
  const all = [...buildCases(store, first.workload, first.from, first.to, ins, { shipped: true }).cases, ...buildCases(store, first.workload, first.from, first.to, ins, { shell: true, shipped: true }).cases];
  const byId = new Map(all.map((c) => [c.id, c]));
  const judged = o.dumps.map(judgedIn);
  const shared = [...(judged[0] ?? [])].filter((id) => judged.every((j) => j.has(id)) && byId.get(id)?.reference.kind === "aiden");
  const models = await evalModels(o, "1");
  try {
    if (o.pair) {
      const [a, b] = o.dumps;
      if (!a || !b || o.dumps.length !== 2) throw new Error("--pair judges two dumps of one arm against each other");
      const runsOf = (d: z.infer<typeof RejudgeDump>) => new Map<string, DumpRun>(d.details[0].runs.filter((r) => !r.failed).map((r) => [r.id, r]));
      const [ra, rb] = [runsOf(a), runsOf(b)];
      // Each case judged three ways with the one judge: the second run against the first, and each against today (the flips).
      const verdicts = new Map<string, JudgeVerdict & { first: string; second: string }>();
      const baselines = new Map<string, { first_vs_today: string; second_vs_today: string }>();
      await pool(shared, o.concurrency ?? 4, async (id) => {
        const c = byId.get(id);
        const [x, y] = [ra.get(id), rb.get(id)];
        if (!c || !x || !y || c.reference.kind !== "aiden") return;
        const ref = { ...c, reference: c.reference };
        const [tx, ty] = [judgeTexts(ref, x, store.wrote), judgeTexts(ref, y, store.wrote)];
        const hint = c.reference.nextOwnerComment;
        const [v, vx, vy] = await Promise.all([
          judge(models, { id, work: tx.work, today: tx.now, now: ty.now, hint }, o.judge),
          judge(models, { id, work: tx.work, today: tx.today, now: tx.now, hint }, o.judge),
          judge(models, { id, work: ty.work, today: ty.today, now: ty.now, hint }, o.judge),
        ]);
        if (v) verdicts.set(id, { ...v, first: tx.now, second: ty.now });
        if (vx && vy) baselines.set(id, { first_vs_today: vx.winner, second_vs_today: vy.winner });
      });
      const scored = [...verdicts.values()];
      const n = (w: JudgeVerdict["winner"]) => scored.filter((v) => v.winner === w).length;
      const [wins, ties, losses] = [n("new"), n("tie"), n("today")];
      const both = [...baselines.values()];
      const flips = both.filter((v) => v.first_vs_today !== v.second_vs_today).length;
      const shareOf = (k: "first_vs_today" | "second_vs_today") => (both.length ? both.reduce((t, v) => t + (v[k] === "new" ? 1 : v[k] === "tie" ? 0.5 : 0), 0) / both.length : 0);
      return [
        {
          model: `${a.details[0].model} (2nd run vs 1st)`,
          shared: shared.length,
          scored: scored.length,
          unscored: shared.length - scored.length,
          wins,
          ties,
          losses,
          share: scored.length ? (wins + ties / 2) / scored.length : 0,
          decisive: scored.length ? (wins + losses) / scored.length : 0,
          flips,
          flipped_of: both.length,
          vs_today: { first: shareOf("first_vs_today"), second: shareOf("second_vs_today") },
          verdicts: Object.fromEntries([...verdicts].map(([id, v]) => [id, { ...v, ...baselines.get(id) }])),
        },
      ];
    }
    const arms = await Promise.all(
      o.dumps.map(async (d) => {
        const runs = new Map<string, DumpRun>(d.details[0].runs.filter((r) => !r.failed).map((r) => [r.id, r]));
        const verdicts = new Map<string, JudgeVerdict & { now: string }>();
        await pool(shared, o.concurrency ?? 4, async (id) => {
          const c = byId.get(id);
          const r = runs.get(id);
          if (!c || !r || c.reference.kind !== "aiden") return;
          const texts = judgeTexts({ ...c, reference: c.reference }, r, store.wrote);
          const t = o.self ? { ...texts, now: texts.today } : texts;
          const v = await judge(models, { id, ...t, hint: c.reference.nextOwnerComment }, o.judge);
          if (v) verdicts.set(id, { ...v, now: t.now });
        });
        return { model: d.details[0].model, verdicts };
      }),
    );
    // Scored on the cases every arm got a verdict for, so the shares compare like with like.
    const scored = shared.filter((id) => arms.every((a) => a.verdicts.has(id)));
    return arms.map((a) => {
      const n = (w: JudgeVerdict["winner"]) => scored.filter((id) => a.verdicts.get(id)?.winner === w).length;
      const [wins, ties, losses] = [n("new"), n("tie"), n("today")];
      return { model: a.model, shared: shared.length, scored: scored.length, unscored: shared.length - a.verdicts.size, wins, ties, losses, share: scored.length ? (wins + ties / 2) / scored.length : 0, verdicts: Object.fromEntries(a.verdicts) };
    });
  } finally {
    models.close();
  }
}

/** The Codex run's own counts: its shell's answers, Codex's time per tool call, and its score on the loop's cases alone. */
function codexReport(runs: readonly CaseRun[], loopSet: ReturnType<typeof scoreAiden>): NonNullable<Report["codex"]> {
  const shell: ShellCounts = { lines: 0, recorded: 0, skill: 0, box: 0, missed: 0, reads_served: 0, reads_missed: 0, reads_box: 0 };
  const keys = ["lines", "recorded", "skill", "box", "missed", "reads_served", "reads_missed", "reads_box"] satisfies (keyof ShellCounts)[];
  for (const r of runs) for (const k of keys) shell[k] += r.shell?.[k] ?? 0;
  const ms = runs.flatMap((r) => r.toolMs ?? []).sort((a, b) => a - b);
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.ceil((p / 100) * ms.length) - 1)] ?? 0;
  return {
    shell: { ...shell, cases_missed: runs.filter((r) => (r.shell?.missed ?? 0) > 0).length },
    other_miss_cases: runs.filter((r) => r.misses.some((m) => m !== "shell")).length,
    tool_ms: { n: ms.length, p50: pct(50), p90: pct(90) },
    web_search: "disabled",
    loop_cases: loopSet,
  };
}

// What a resumed case must hold to be taken as replayed.
const Done = z.looseObject({
  id: z.string(),
  failed: z.string().optional(),
  writes: z.array(z.object({ connection: z.string(), tool: z.string(), args: z.unknown() })),
  actions: z.array(z.string()),
  misses: z.array(z.string()),
  effects: z.array(z.string()),
  delegated: z.array(z.string()),
  marked: z.array(z.unknown()),
  unanswered: z.array(z.unknown()),
  calls: z.number(),
  usd: z.number(),
  input: z.number(),
  cached: z.number(),
});

if (import.meta.main) {
  const { values } = parseArgs({
    options: { workload: { type: "string" }, from: { type: "string" }, to: { type: "string" }, model: { type: "string" }, limit: { type: "string" }, concurrency: { type: "string" }, coverage: { type: "boolean" }, dump: { type: "string" }, instance: { type: "string" }, runtime: { type: "string" }, judge: { type: "string" }, rejudge: { type: "string" }, prompt: { type: "string" }, self: { type: "boolean" }, pair: { type: "boolean" }, cases: { type: "string" }, sample: { type: "string" } },
  });
  // `--rejudge a.json,b.json --judge <model>[:effort] --dump <out>`: earlier dumps judged again on their shared cases.
  if (values.rejudge) {
    const at = values.dump ? dirname(resolve(values.dump)) : undefined;
    // Its verdicts hold text: a new private file outside any Git worktree, as `--dump`.
    if (!values.judge || !values.dump || !at || !existsSync(at) || existsSync(values.dump) || spawnSync("git", ["-C", at, "rev-parse", "--show-toplevel"], { stdio: "ignore" }).status === 0) throw new Error("--rejudge needs --judge and a new --dump file in an existing folder outside any Git worktree");
    const dumps = values.rejudge.split(",").map((f) => {
      const raw: unknown = JSON.parse(readFileSync(f, "utf8"));
      if (typeof raw === "object" && raw !== null && "workload" in raw && raw.workload === "intake") throw new Error("--rejudge judges agent jobs: an Intake dump holds item verdicts, not runs");
      return RejudgeDump.parse(raw);
    });
    const out = await rejudge({ dumps, judge: parseJudge(values.judge), key: evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]), cacheDir: join(STORE_DIR, "eval-cache"), ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}), ...(values.self ? { self: true } : {}), ...(values.pair ? { pair: true } : {}) });
    writeFileSync(values.dump, JSON.stringify({ judge: values.judge, self: values.self === true, pair: values.pair === true, dumps: values.rejudge.split(","), results: out }), { mode: 0o600, flag: "wx" });
    for (const r of out) console.log(JSON.stringify({ model: r.model, judge: values.judge, shared: r.shared, scored: r.scored, unscored: r.unscored, wins: r.wins, ties: r.ties, losses: r.losses, share: r.share, ...("flips" in r ? { decisive: r.decisive, flips: r.flips, flipped_of: r.flipped_of, vs_today: r.vs_today } : {}) }));
    process.exit(0);
  }
  const workload = values.workload;
  if (!workload) throw new Error("--workload intake|aiden|<agent key>");
  if (!values.from || !values.to) throw new Error("--from YYYY-MM-DD --to YYYY-MM-DD");
  if (values.runtime !== undefined && values.runtime !== "loop" && values.runtime !== "codex") throw new Error("--runtime loop|codex");
  const runtime = values.runtime === "codex" ? "codex" : undefined;
  if (values.prompt !== undefined && values.prompt !== "legacy") throw new Error("--prompt legacy");
  const prompt = values.prompt === "legacy" ? "legacy" : undefined;
  const product = process.env["AIDENHQ_PRODUCT_REPO"];
  const instance = process.env["AIDENHQ_INSTANCE_REPO"];
  const repos: { product?: string; instance?: string } = { ...(product ? { product } : {}), ...(instance ? { instance } : {}) };
  if (process.argv.includes("--coverage")) {
    console.log(JSON.stringify(await coverageOnly({ workload, from: values.from, to: values.to, ...(runtime ? { runtime } : {}), ...(prompt ? { prompt } : {}) })));
    process.exit(0);
  }
  const key = evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]);
  // `--dump <path>`: every case's result, text included, written only there and never inside the repository.
  const parent = values.dump ? dirname(resolve(values.dump)) : undefined;
  const dump = values.dump && parent && existsSync(parent) ? join(realpathSync(parent), basename(values.dump)) : undefined;
  // Never inside any Git worktree (the instance checkout holds baselines that get committed).
  const inGit = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: "ignore" }).status === 0;
  if (values.dump && (!dump || existsSync(dump) || inGit(dirname(dump)))) throw new Error("--dump must name a new file in an existing folder outside any Git worktree");
  const details: unknown[] = [];
  // Each agent case's replay as it ends, beside the dump: a re-run with the same `--dump` takes those and replays the rest.
  const partial = dump && !values.model?.includes(",") ? `${dump}.cases.ndjson` : undefined;
  const replayed = new Map<string, AidenReplay>();
  // Its first line names the run it belongs to: a re-run with other settings never takes its cases.
  const config = JSON.stringify({ workload, from: values.from, to: values.to, code: spawnSync("git", ["-C", import.meta.dirname, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(), files: defaultFiles(STORE_DIR, values.from, values.to).map((f) => `${f.day}:${statSync(f.path).size}:${statSync(f.path).mtimeMs}`), model: values.model ?? "default", runtime: runtime ?? "loop", prompt: prompt ?? "core", repos, instance: values.instance ? { dir: values.instance, inputs: instanceInputs(values.instance) } : null, judge: values.judge ?? null, sample: values.sample ?? null });
  if (partial && existsSync(partial)) {
    if (lstatSync(partial).isSymbolicLink()) throw new Error(`${partial} is a link: refusing it`);
    const [head, ...lines] = readFileSync(partial, "utf8").split("\n");
    if (head !== config) throw new Error(`${partial} is from a run with other settings: remove it, or run with the same ones`);
    for (const line of lines) {
      // A line cut short by a crash is the last one: the cases before it stand.
      const r = Done.safeParse(parseJSON(line));
      // A failed case (a model or Docker outage) is replayed again.
      // as: our own file, each line written below from the replay's own result and checked by `Done`.
      if (r.success && !r.data.failed) replayed.set(r.data.id, r.data as unknown as AidenReplay);
    }
    // Rewritten whole beside it, then moved over it: an interrupted rewrite loses nothing.
    // Created exclusively: a link left at the temporary path is removed, never written through.
    rmSync(`${partial}.tmp`, { force: true });
    writeFileSync(`${partial}.tmp`, `${[config, ...[...replayed.values()].map((r) => JSON.stringify(r))].join("\n")}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${partial}.tmp`, partial);
  } else if (partial) writeFileSync(partial, `${config}\n`, { mode: 0o600, flag: "wx" });
  const reports = await runEval({
    ...(partial ? { replayed, onCase: (r: AidenReplay) => appendFileSync(partial, `${JSON.stringify(r)}\n`, { mode: 0o600 }) } : {}),
    ...(dump ? { onDetail: (d: unknown) => details.push(d) } : {}),
    workload,
    from: values.from,
    to: values.to,
    ...(values.model ? { models: values.model.split(",") } : {}),
    ...(values.limit ? { limit: Number(values.limit) } : {}),
    ...(values.cases ? { cases: values.cases.split(",") } : {}),
    ...(values.sample ? { sample: Number(values.sample) } : {}),
    ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}),
    ...(values.instance ? { instanceDir: values.instance } : {}),
    ...(runtime ? { runtime } : {}),
    ...(prompt ? { prompt } : {}),
    ...(Object.keys(repos).length ? { repos } : {}),
    ...(values.judge ? { judge: parseJudge(values.judge) } : {}),
    adminUrl: ADMIN_URL,
    key,
    cacheDir: join(STORE_DIR, "eval-cache"),
  });
  if (dump) {
    // A new private file: an existing one is never truncated.
    writeFileSync(dump, JSON.stringify({ workload, from: values.from, to: values.to, details }), { mode: 0o600, flag: "wx" });
    if (partial) rmSync(partial, { force: true });
  }
  for (const r of reports) {
    if (!textFree(r)) throw new Error("the report carries text: refusing to print it");
    const name = [new Date().toISOString().slice(0, 10), r.workload, r.window.from, r.window.to, r.model, r.effort || "none", ...(r.runtime ? [r.runtime] : []), ...(prompt ? ["legacy-prompt"] : []), ...(r.judge ? ["judge", r.judge.model, r.judge.effort] : []), ...(values.sample ? [`sample${values.sample}`] : []), ...(values.limit || values.cases ? ["partial"] : [])].join("-").replace(/[^a-z0-9.-]/gi, "_");
    const out = join(STORE_DIR, "reports", `${name}.json`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify(r));
  }
}
