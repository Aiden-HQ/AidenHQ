import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, renameSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalJson } from "@aidenhq/core-sdk";
import { z } from "zod";
import { fence, loadPrompts, PROMPTS_DIR } from "../src/loop/index.ts";
import { loadSkills, type SkillIndex } from "../src/modhost/index.ts";
import { createModels, createOpenRouter, ROLES, type Models, type Provider } from "../src/models/index.ts";
import { action, CAPTURE_DIR, changes, judgedArgs, ownComment, readCases, recordedActions, toolName, type EvalCase } from "./cases.ts";
import { baselineOf, costOf, textFree, type Report } from "./report.ts";
import { MIN_DAYS, scoreRuns, type JudgeVerdict } from "./score.ts";
import { moduleNames, shippedAgent, shippedPrompts } from "./schemas.ts";
import { evalDatabases, liveRoot, replayCase, replayWindow, type Recorded, type Replay } from "./tape.ts";
import { codexEval } from "./codex.ts";
import { MODULE_EVALS } from "./modules.ts";

// The recorded-task eval: `bun run eval --agent <key> --from YYYY-MM-DD --to YYYY-MM-DD [--model <id|role>,…] [--limit n]`. It
// replays the runs `capture.ts` took from an install into the private fixture store, only on the owner's Mac, on OpenRouter with
// ZDR and the capped eval key, and prints counts only.

export const STORE_DIR = join(homedir(), "Development/Aiden/.private/core-rebuild-fixtures");
const ADMIN_URL = process.env["DATABASE_URL"] ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const PAIRWISE = readFileSync(join(import.meta.dirname, "prompts/pairwise.md"), "utf8");
const PAIRWISE_REV = createHash("sha256").update(PAIRWISE).digest("hex").slice(0, 12);
// The modules as they ship: their agents' handbooks, skills and prompts are what the replay runs.
const MODULES_DIR = join(import.meta.dirname, "../modules");

type EvalOptions = {
  agent: string;
  from: string;
  to: string;
  // The captures' folder; default the store's.
  dir?: string;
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
  modulesDir?: string;
  // The instance repo's checkout: its `agents/<key>.md` rules are added to the shipped handbook, as the module host adds them.
  instanceDir?: string;
  // Each model's per-case results as they stand when its run ends (`--dump`); they hold text and never go in a report.
  onDetail?: (detail: { model: string; runs: readonly Replay[]; extra: Record<string, unknown> }) => void;
  // The install's product and instance repositories, as the facts line names them.
  repos?: { product?: string; instance?: string };
  // The pairwise judge; default the checker role.
  judge?: Judge;
  // Cases already replayed (by case id), taken as they are; `onCase` gets each new replay as it ends (`--dump`'s
  // `.cases.ndjson`, so an interrupted run resumes where it stopped).
  replayed?: ReadonlyMap<string, Replay>;
  onCase?: (r: Replay) => void;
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
      // The cache's own copy: a dropped stream or a failed write only skips caching, the run goes on.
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

/** The pairwise judge's one turn: its instructions, what it reads, and a call for its JSON. */
type JudgeTurn = (x: { instructions: string; input: { role: string; content: string }[]; id: string }) => Promise<string>;

/** The blind pairwise judge: `new` and `today` go in as A and B in an order fixed by the case id. Its reason is kept for the dump. */
export async function judge(turn: JudgeTurn, j: { id: string; work: string; today: string; now: string; hint?: string | undefined }): Promise<JudgeVerdict | undefined> {
  const { id, work, today, now, hint } = j;
  const flip = (createHash("sha256").update(id).digest()[0] ?? 0) % 2 === 1;
  const [a, b] = flip ? [now, today] : [today, now];
  const text = [`The work:\n${fence(work, "work")}`, `Outcome A:\n${fence(a, "outcome A")}`, `Outcome B:\n${fence(b, "outcome B")}`, ...(hint ? [`The owner's next comment:\n${fence(hint, "owner next")}`] : [])].join("\n\n");
  // A malformed verdict is asked once more, then left unscored: it never counts as a tie.
  for (const again of [false, true]) {
    const input = [{ role: "user", content: text }, ...(again ? [{ role: "user", content: "Answer with the JSON object only." }] : [])];
    const said = JudgeOut.safeParse(parseJSON((await turn({ instructions: PAIRWISE, input, id })).trim().replace(/^```(?:json)?\s*|\s*```$/g, "")));
    if (!said.success) continue;
    const w = said.data.winner;
    return { winner: w === "tie" ? "tie" : (w === "A") !== flip ? "today" : "new", reason: said.data.reason };
  }
  return undefined;
}
/** The judge as a model turn: the checker role, or `--judge`'s pick. */
function judgeTurn(models: Models, by?: Judge): JudgeTurn {
  const pick = by ?? models.resolve("role:checker");
  return async ({ instructions, input, id }) =>
    (
      await models.turn(
        { model: pick.model, effort: pick.effort, instructions, input, tools: [], affinity: "eval-judge", maxOutput: by?.effort ? JUDGE_MAX_OUTPUT : 2_000 },
        { signal: AbortSignal.timeout(300_000), effectKey: `judge:${id}`, stamp: async () => undefined, release: async () => undefined },
      )
    ).value.text;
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

// "Did" holds only what took effect; "Asked" the calls as requested that did not. The calls the replay could not answer are not
// listed: only the replay can have them, so they would tell the judge which side is the replay; they stay in the dump and the
// coverage counts (`misses`, `covered_strict`).
const outcomeText = (final: string | undefined, did: readonly string[], asked: readonly string[]) =>
  [`Said: ${final ?? "(nothing)"}`, `Did: ${did.join("; ") || "(nothing)"}`, `Asked for (each may have been refused or failed): ${asked.join("; ") || "(nothing)"}`].join("\n");

/** What the judge reads of one case: the work, the recorded run's outcome, and the replay's (what took effect, and what else it asked for). */
export function judgeTexts(c: EvalCase, r: Pick<Replay, "writes" | "effects" | "actions"> & { final?: string | undefined }) {
  const tools = new Map(c.tools.map((t) => [toolName(t), t]));
  const today = recordedActions(c);
  const did = [...r.writes.map((w: Recorded) => action(`${w.connection}.${w.tool}`, w.args)), ...r.effects];
  // An action is "<tool> <args as JSON, capped>": only one that changes something is asked for, and one already in "Did" is not
  // listed twice.
  const asked = r.actions.filter((a) => {
    const at = a.indexOf(" ");
    const args = parseJSON(a.slice(at + 1)) ?? {};
    const name = at < 0 ? a : a.slice(0, at);
    return changes(tools, name, args) && !ownComment(c, name, args);
  });
  return { work: workText(c), today: outcomeText(c.reference.final, today.did, today.asked), now: outcomeText(r.final, did, beyond(asked, did)) };
}

/** An action or effect as `tool` and its canonical arguments (`key`, `args`; none when cut short), white space aside. */
function judged(s: string): { tool: string; key?: string; args?: Record<string, unknown>; flat: string } {
  const at = s.indexOf(" ");
  const tool = at < 0 ? s : s.slice(0, at);
  const rest = at < 0 ? "" : s.slice(at + 1);
  const args = rest ? judgedArgs(parseJSON(rest)) : undefined;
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

/** Who said something, as the judge reads it. */
const label = (c: EvalCase, by: EvalCase["inputs"][number]["by"]) => (by.kind === "owner" ? c.ownerName : by.kind === "agent" && "key" in by ? String(by.key) : by.kind);
/** The work as the judge reads it: the task, its conversation, then what started this run. */
const workText = (c: EvalCase) =>
  [
    `Task: ${c.task.title}\n${c.task.body}`,
    ...c.task.comments.map((l) => `${label(c, l.by)}: ${l.text}`),
    ...c.inputs.map((n) => `${label(c, n.by)}: ${n.comment ?? JSON.stringify(n.body)}`),
  ].join("\n\n");

async function runEval(o: EvalOptions): Promise<Report[]> {
  const log = o.log ?? (() => undefined);
  const all = await readCases(o.dir ?? join(STORE_DIR, CAPTURE_DIR), o.agent, o.from, o.to);
  // Every recorded day is run; fewer than MIN_DAYS stop the run before any spend.
  const recordedDays = new Set(all.map((c) => c.day)).size;
  if (recordedDays < MIN_DAYS) throw new Error(`only ${recordedDays} recorded day(s) in the window; ${MIN_DAYS} are needed`);
  // `--limit` takes the first n captured runs by time, whole or not, so coverage keeps one denominator.
  const picked = o.cases ? all.filter((c) => o.cases?.includes(c.id)) : all;
  const chosen = o.limit ? picked.slice(0, o.limit) : picked;
  const modulesDir = o.modulesDir ?? MODULES_DIR;
  const shipped = shippedAgent(modulesDir, o.agent, o.instanceDir);
  // An agent whose module has an eval of its own (`ModuleEval`) is replayed as a window in one world, twice (the second run for
  // noise), with its module running for real, and scored on that module's terms. A case captured without the module's own
  // rows (before it kept them) is not whole for it: capture it again.
  const own = MODULE_EVALS.get(shipped?.module ?? chosen[0]?.self.module ?? "");
  const cases = chosen.filter((c) => c.complete && (!own || c.own !== undefined));
  const incomplete = chosen.length - cases.length;
  // The instance's local modules' skills too (`--instance`): a local module's agent reads its own, as the module host loads them.
  const withSkills = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((m) => existsSync(join(dir, m, "skills"))).map((m) => ({ module: m, dir: join(dir, m) })) : []);
  const skills = o.skills ?? loadSkills([...withSkills(modulesDir), ...(o.instanceDir ? withSkills(join(o.instanceDir, "modules")) : [])]);
  const deps = {
    databases: evalDatabases(o.adminUrl),
    skills,
    ...(shipped ? { shipped, prompts: shippedPrompts(modulesDir), modules: moduleNames(modulesDir) } : {}),
    ...(o.repos ? { repos: o.repos } : {}),
    codex: codexEval({ key: o.key, log }),
    log,
  };
  const prompts = Object.fromEntries([...Object.entries(loadPrompts(PROMPTS_DIR)).map(([k, v]) => [k, v.rev]), ["pairwise", PAIRWISE_REV]]);
  const live = own ? { ...own, root: liveRoot(modulesDir, own.module), bundleDir: mkdtempSync(join(tmpdir(), "eval-bundles-")) } : undefined;

  const reports = Promise.all(
    (o.models?.length ? o.models : ["default"]).map(async (named) => {
      const choice = ROLES.some((r) => r === named) ? `role:${named}` : named;
      const models = await evalModels(o, o.sample ? `1.sample${o.sample}` : "1");
      try {
        const pick = models.resolve(choice);
        const model = choice === "role:default" ? undefined : pick;
        if (own && live) {
          const second = await evalModels(o, o.sample ? `2.sample${o.sample}` : "2");
          try {
            const [w1, w2] = await Promise.all([replayWindow({ ...deps, models, live, ...(model ? { model } : {}) }, cases), replayWindow({ ...deps, models: second, live, ...(model ? { model } : {}) }, cases)]);
            // A case either replay could not finish is uncovered; one whose agent made a call no recording answered is scored all
            // the same, and `covered_strict` leaves it out.
            const failed = new Set([...w1.runs, ...w2.runs].filter((r) => r.failed).map((r) => r.id));
            const missed = new Set([...w1.runs, ...w2.runs].filter((r) => r.misses.length && !failed.has(r.id)).map((r) => r.id));
            const eligible = chosen.length;
            const covered = cases.length - failed.size;
            const turn = judgeTurn(models, o.judge);
            const scored = await own.score({ cases, windows: [w1, w2], judge: (j) => judge(turn, j), concurrency: o.concurrency ?? 4, coverage: eligible ? covered / eligible : 0 });
            const coverage = { eligible, incomplete, covered, rate: eligible ? covered / eligible : 0, covered_strict: covered - missed.size, rate_strict: eligible ? (covered - missed.size) / eligible : 0, misses: missed.size, failed: failed.size, unscored: scored.unscored };
            o.onDetail?.({ model: pick.model, runs: w1.runs, extra: { ...scored.detail, shipped: shipped ? { module: shipped.module, skills: shipped.skills, instance_rules: Boolean(o.instanceDir) } : null } });
            return { agent: o.agent, model: pick.model, effort: pick.effort, prompts, ...(o.judge ? { judge: o.judge } : {}), baseline: baselineOf(cases), window: { from: o.from, to: o.to, days: scored.days }, coverage, cost: costOf(w1.runs), score: scored.score, codex: { tool_ms: toolMs(w1.runs), web_search: "disabled" as const } };
          } finally {
            second.close();
          }
        }
        const runs = await pool(cases, o.concurrency ?? 4, async (c: EvalCase) => {
          const done = o.replayed?.get(c.id);
          if (done) return done;
          const r = await replayCase({ ...deps, models, ...(model ? { model } : {}) }, c);
          o.onCase?.(r);
          return r;
        });
        const verdicts = new Map<string, JudgeVerdict>();
        const byId = new Map(cases.map((c) => [c.id, c]));
        // What the judge read, per case, for the dump: the verdict and its reason beside both outcomes as given.
        const seen = new Map<string, { work: string; today: string; now: string }>();
        const turn = judgeTurn(models, o.judge);
        await pool(
          runs.filter((r) => !r.failed),
          o.concurrency ?? 4,
          async (r: Replay) => {
            const c = byId.get(r.id);
            if (!c) return;
            const t = judgeTexts(c, r);
            seen.set(r.id, t);
            const v = await judge(turn, { id: r.id, ...t, hint: c.reference.nextOwnerComment });
            if (v) verdicts.set(r.id, v);
          },
        );
        // A case counts once: a failed or unsettled replay, or no verdict, leaves it uncovered. A case whose agent made a call no
        // recording answered is judged all the same; `covered_strict` leaves those out.
        const failed = new Set(runs.filter((r) => r.failed).map((r) => r.id));
        const unscored = runs.filter((r) => !r.failed && !verdicts.has(r.id)).length;
        const missed = new Set(runs.filter((r) => r.misses.length && !failed.has(r.id)).map((r) => r.id));
        const covered = cases.length - failed.size - unscored;
        const strict = cases.filter((c) => !failed.has(c.id) && verdicts.has(c.id) && !missed.has(c.id)).length;
        const eligible = chosen.length;
        const coverage = { eligible, incomplete, covered, rate: eligible ? covered / eligible : 0, covered_strict: strict, rate_strict: eligible ? strict / eligible : 0, misses: missed.size, failed: failed.size, unscored };
        o.onDetail?.({
          model: pick.model,
          runs,
          extra: {
            verdicts: Object.fromEntries([...seen].map(([id, t]) => [id, { ...verdicts.get(id), ...t, missed: missed.has(id) }])),
            shipped: shipped ? { module: shipped.module, skills: shipped.skills, instance_rules: Boolean(o.instanceDir) } : null,
          },
        });
        const days = new Set(cases.filter((c) => verdicts.has(c.id)).map((c) => c.day)).size;
        return {
          agent: o.agent,
          model: pick.model,
          effort: pick.effort,
          prompts,
          ...(o.judge ? { judge: o.judge } : {}),
          baseline: baselineOf(cases),
          window: { from: o.from, to: o.to, days },
          coverage,
          cost: costOf(runs),
          score: scoreRuns({ cases, runs: runs.filter((r) => !r.failed), verdicts, coverage: coverage.rate, days }),
          codex: { tool_ms: toolMs(runs), web_search: "disabled" as const },
        };
      } finally {
        models.close();
      }
    }),
  );
  try {
    return await reports;
  } finally {
    deps.codex.close();
    if (live) for (const d of [live.root, live.bundleDir]) rmSync(d, { recursive: true, force: true });
  }
}

/** Codex's time per tool call across the runs: how many, the median and the 90th percentile. */
function toolMs(runs: readonly Replay[]) {
  const ms = runs.flatMap((r) => r.toolMs ?? []).sort((a, b) => a - b);
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.ceil((p / 100) * ms.length) - 1)] ?? 0;
  return { n: ms.length, p50: pct(50), p90: pct(90) };
}

// What `--rejudge` reads of a dumped run: what the judge's texts are rebuilt from.
const DumpRun = z.looseObject({
  id: z.string(),
  failed: z.string().optional(),
  final: z.string().optional(),
  writes: z.array(z.object({ connection: z.string(), tool: z.string(), args: z.unknown() })),
  effects: z.array(z.string()),
  actions: z.array(z.string()),
  misses: z.array(z.string()),
});
type DumpRun = z.infer<typeof DumpRun>;
const RejudgeDump = z.looseObject({
  agent: z.string(),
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

/**
 * Re-judges the runs of earlier `--dump` files with one judge, on the cases judged in every one of them, so two runs compare on the
 * same cases with the same judge. The texts are rebuilt from each run's dump with today's code (`judgeTexts`), never taken from it.
 * `self`: each case's recorded outcome is judged against itself, so the share shows the judge's own position bias (about 0.5 when
 * it has none). `pair`: the replay ceiling. Two runs of one arm (a second `--sample`) are judged against each other, the first in
 * the recorded run's place: an equal agent's share is about 0.5 by symmetry, so what tells is how often the judge still picks a
 * side (`decisive`), and on how many cases the two runs' own verdicts against the recorded run differ (`flips`): the noise floor.
 */
async function rejudge(o: { dumps: readonly z.infer<typeof RejudgeDump>[]; judge: Judge; key: string; cacheDir: string; concurrency?: number; self?: boolean; pair?: boolean }) {
  const [first] = o.dumps;
  if (!first || o.dumps.some((d) => d.agent !== first.agent || d.from !== first.from || d.to !== first.to)) throw new Error("--rejudge takes dumps of one agent and window");
  const judgedIn = (d: z.infer<typeof RejudgeDump>) => new Set(Object.entries(d.details[0].extra.verdicts).flatMap(([id, v]) => (v.winner ? [id] : [])));
  const byId = new Map((await readCases(join(STORE_DIR, CAPTURE_DIR), first.agent, first.from, first.to)).map((c) => [c.id, c]));
  const judged = o.dumps.map(judgedIn);
  const shared = [...(judged[0] ?? [])].filter((id) => judged.every((j) => j.has(id)) && byId.has(id));
  const models = await evalModels(o, "1");
  const turn = judgeTurn(models, o.judge);
  try {
    if (o.pair) {
      const [a, b] = o.dumps;
      if (!a || !b || o.dumps.length !== 2) throw new Error("--pair judges two dumps of one arm against each other");
      const runsOf = (d: z.infer<typeof RejudgeDump>) => new Map<string, DumpRun>(d.details[0].runs.filter((r) => !r.failed).map((r) => [r.id, r]));
      const [ra, rb] = [runsOf(a), runsOf(b)];
      // Each case judged three ways with the one judge: the second run against the first, and each against the recorded run (the flips).
      const verdicts = new Map<string, JudgeVerdict & { first: string; second: string }>();
      const baselines = new Map<string, { first_vs_today: string; second_vs_today: string }>();
      await pool(shared, o.concurrency ?? 4, async (id) => {
        const c = byId.get(id);
        const [x, y] = [ra.get(id), rb.get(id)];
        if (!c || !x || !y) return;
        const [tx, ty] = [judgeTexts(c, x), judgeTexts(c, y)];
        const hint = c.reference.nextOwnerComment;
        const [v, vx, vy] = await Promise.all([
          judge(turn, { id, work: tx.work, today: tx.now, now: ty.now, hint }),
          judge(turn, { id, work: tx.work, today: tx.today, now: tx.now, hint }),
          judge(turn, { id, work: ty.work, today: ty.today, now: ty.now, hint }),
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
          if (!c || !r) return;
          const texts = judgeTexts(c, r);
          const t = o.self ? { ...texts, now: texts.today } : texts;
          const v = await judge(turn, { id, ...t, hint: c.reference.nextOwnerComment });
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

// What a resumed case must hold to be taken as replayed.
const Done = z.looseObject({
  id: z.string(),
  failed: z.string().optional(),
  writes: z.array(z.object({ connection: z.string(), tool: z.string(), args: z.unknown() })),
  actions: z.array(z.string()),
  misses: z.array(z.string()),
  effects: z.array(z.string()),
  delegated: z.array(z.string()),
  calls: z.number(),
  usd: z.number(),
  input: z.number(),
  cached: z.number(),
});

if (import.meta.main) {
  const { values } = parseArgs({
    options: { agent: { type: "string" }, from: { type: "string" }, to: { type: "string" }, model: { type: "string" }, limit: { type: "string" }, concurrency: { type: "string" }, dump: { type: "string" }, instance: { type: "string" }, judge: { type: "string" }, rejudge: { type: "string" }, self: { type: "boolean" }, pair: { type: "boolean" }, cases: { type: "string" }, sample: { type: "string" } },
  });
  // `--rejudge a.json,b.json --judge <model>[:effort] --dump <out>`: earlier dumps judged again on their shared cases.
  if (values.rejudge) {
    const at = values.dump ? dirname(resolve(values.dump)) : undefined;
    // Its verdicts hold text: a new private file outside any Git worktree, as `--dump`.
    if (!values.judge || !values.dump || !at || !existsSync(at) || existsSync(values.dump) || spawnSync("git", ["-C", at, "rev-parse", "--show-toplevel"], { stdio: "ignore" }).status === 0) throw new Error("--rejudge needs --judge and a new --dump file in an existing folder outside any Git worktree");
    const dumps = values.rejudge.split(",").map((f) => {
      const raw: unknown = JSON.parse(readFileSync(f, "utf8"));
      if (z.looseObject({ details: z.array(z.looseObject({ extra: z.looseObject({ references: z.array(z.unknown()) }) })).min(1) }).safeParse(raw).success) throw new Error(`--rejudge judges runs: ${f} holds a module's item verdicts`);
      return RejudgeDump.parse(raw);
    });
    const out = await rejudge({ dumps, judge: parseJudge(values.judge), key: evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]), cacheDir: join(STORE_DIR, "eval-cache"), ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}), ...(values.self ? { self: true } : {}), ...(values.pair ? { pair: true } : {}) });
    writeFileSync(values.dump, JSON.stringify({ judge: values.judge, self: values.self === true, pair: values.pair === true, dumps: values.rejudge.split(","), results: out }), { mode: 0o600, flag: "wx" });
    for (const r of out) console.log(JSON.stringify({ model: r.model, judge: values.judge, shared: r.shared, scored: r.scored, unscored: r.unscored, wins: r.wins, ties: r.ties, losses: r.losses, share: r.share, ...("flips" in r ? { decisive: r.decisive, flips: r.flips, flipped_of: r.flipped_of, vs_today: r.vs_today } : {}) }));
    process.exit(0);
  }
  const agent = values.agent;
  if (!agent) throw new Error("--agent <key>");
  if (!values.from || !values.to) throw new Error("--from YYYY-MM-DD --to YYYY-MM-DD");
  const product = process.env["AIDENHQ_PRODUCT_REPO"];
  const instance = process.env["AIDENHQ_INSTANCE_REPO"];
  const repos: { product?: string; instance?: string } = { ...(product ? { product } : {}), ...(instance ? { instance } : {}) };
  const key = evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]);
  // `--dump <path>`: every case's result, text included, written only there and never inside the repository.
  const parent = values.dump ? dirname(resolve(values.dump)) : undefined;
  const dump = values.dump && parent && existsSync(parent) ? join(realpathSync(parent), basename(values.dump)) : undefined;
  // Never inside any Git worktree (the instance checkout holds baselines that get committed).
  const inGit = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: "ignore" }).status === 0;
  if (values.dump && (!dump || existsSync(dump) || inGit(dirname(dump)))) throw new Error("--dump must name a new file in an existing folder outside any Git worktree");
  const details: unknown[] = [];
  // Each case's replay as it ends, beside the dump: a re-run with the same `--dump` takes those and replays the rest.
  const partial = dump && !values.model?.includes(",") ? `${dump}.cases.ndjson` : undefined;
  const replayed = new Map<string, Replay>();
  // Its first line names the run it belongs to: a re-run with other settings never takes its cases.
  const captures = join(STORE_DIR, CAPTURE_DIR);
  const files = existsSync(captures) ? readdirSync(captures).filter((f) => f.endsWith(".ndjson.gz") && f.slice(0, 10) >= values.from! && f.slice(0, 10) <= values.to!).sort() : [];
  const config = JSON.stringify({ agent, from: values.from, to: values.to, code: spawnSync("git", ["-C", import.meta.dirname, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(), files: files.map((f) => `${f}:${statSync(join(captures, f)).size}:${statSync(join(captures, f)).mtimeMs}`), model: values.model ?? "default", repos, instance: values.instance ? { dir: values.instance, inputs: instanceInputs(values.instance) } : null, judge: values.judge ?? null, sample: values.sample ?? null });
  if (partial && existsSync(partial)) {
    if (lstatSync(partial).isSymbolicLink()) throw new Error(`${partial} is a link: refusing it`);
    const [head, ...lines] = readFileSync(partial, "utf8").split("\n");
    if (head !== config) throw new Error(`${partial} is from a run with other settings: remove it, or run with the same ones`);
    for (const line of lines) {
      // A line cut short by a crash is the last one: the cases before it stand. A failed case (a model or Docker outage) is replayed again.
      const r = Done.safeParse(parseJSON(line));
      // as: our own file, each line written below from the replay's own result and checked by `Done`.
      if (r.success && !r.data.failed) replayed.set(r.data.id, r.data as unknown as Replay);
    }
    // Rewritten whole beside it, then moved over it: an interrupted rewrite loses nothing. Created exclusively: a link left at the
    // temporary path is removed, never written through.
    rmSync(`${partial}.tmp`, { force: true });
    writeFileSync(`${partial}.tmp`, `${[config, ...[...replayed.values()].map((r) => JSON.stringify(r))].join("\n")}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${partial}.tmp`, partial);
  } else if (partial) writeFileSync(partial, `${config}\n`, { mode: 0o600, flag: "wx" });
  const reports = await runEval({
    ...(partial ? { replayed, onCase: (r: Replay) => appendFileSync(partial, `${JSON.stringify(r)}\n`, { mode: 0o600 }) } : {}),
    ...(dump ? { onDetail: (d: unknown) => details.push(d) } : {}),
    agent,
    from: values.from,
    to: values.to,
    ...(values.model ? { models: values.model.split(",") } : {}),
    ...(values.limit ? { limit: Number(values.limit) } : {}),
    ...(values.cases ? { cases: values.cases.split(",") } : {}),
    ...(values.sample ? { sample: Number(values.sample) } : {}),
    ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}),
    ...(values.instance ? { instanceDir: values.instance } : {}),
    ...(Object.keys(repos).length ? { repos } : {}),
    ...(values.judge ? { judge: parseJudge(values.judge) } : {}),
    adminUrl: ADMIN_URL,
    key,
    cacheDir: join(STORE_DIR, "eval-cache"),
  });
  if (dump) {
    // A new private file: an existing one is never truncated.
    writeFileSync(dump, JSON.stringify({ agent, from: values.from, to: values.to, details }), { mode: 0o600, flag: "wx" });
    if (partial) rmSync(partial, { force: true });
  }
  for (const r of reports) {
    if (!textFree(r)) throw new Error("the report carries text: refusing to print it");
    const name = [new Date().toISOString().slice(0, 10), r.agent, r.window.from, r.window.to, r.model, r.effort || "none", ...(r.judge ? ["judge", r.judge.model, r.judge.effort] : []), ...(values.sample ? [`sample${values.sample}`] : []), ...(values.limit || values.cases ? ["partial"] : [])].join("-").replace(/[^a-z0-9.-]/gi, "_");
    const out = join(STORE_DIR, "reports", `${name}.json`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify(r));
  }
}
