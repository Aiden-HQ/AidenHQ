import { createHash } from "node:crypto";
import { z } from "zod";
import { AGENT_REPO, AGENT_REPOS_MAX, AgentSessionSpec, MemoryMb, SessionResult, ToolCatalog } from "../../launcher/protocol.ts";
import { append } from "../events/index.ts";
import { MASK, maskLog, maskValues, refuse, SandboxId, secretValues, TaskId, type AttemptRef, type Refusal, type WorkspaceId, log } from "../kinds/index.ts";
import type { ProviderId } from "../models/index.ts";
import { closeEnvelope, holds, reserveEnvelope, roomUsd, type LimitsOf, type TrueUp } from "../policy/index.ts";
import { lockVolume, type Store, type Tx } from "../store/index.ts";
import { sleptMs, type AttemptCtx } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { whyText } from "./decide.ts";
import { catalogDigest } from "./catalog.ts";
import { repoScope, type CodeHost } from "./codehost.ts";
import { isProductRepo, securityPrsNote, securityPrsOff, securityPrsWords, type PushScope } from "./scope.ts";
import { sandboxIdOf } from "./session.ts";

// An agent's run as one turn of its harness in its computer (ADR 0024): Codex, or Claude Code on the owner's Claude plan. Launch records the intent (the reconciler starts the box), the attempt waits on the box durably, and collect
// reads how it ended. The task keeps one thread across its runs, on a workspace volume of its own; the kernel decides when a
// thread starts fresh and freezes the handbook it started under.

/** Jobs one Codex thread serves on a task before the next starts fresh. */
const THREAD_RUNS = 20;
// The run timeout on the owner's server (runner `timeout_minutes`).
const RUN_MIN = 120;
const LATE_MS = 15 * 60_000;
const STOP_WAIT_MS = 5 * 60_000;

/** What a run asks of its box: the turn, the handbook its thread runs under, the model, the skills, the repos it names. */
export type AgentRunAsk = {
  prompt: string;
  fullPrompt: string;
  handbook: string;
  model: string;
  effort: string;
  skills: string[];
  repos: string[];
  // What the kernel says before the turn.
  notes: string[];
  // The tools the run's attempt is offered (its grants within its scope; `core`: the core's own): a thread resumes only under the set it began with.
  tools: { name: string; core: boolean }[];
  // The MCP tool names the harness lists, as the catalog: `all` for a trusted task and `core` for an untrusted one.
  catalog: { all: string[]; core: string[] };
  // Codex's own web search: the run is offered the `web` tools (its agent's `web_search`, its recipe's scope).
  web: boolean;
  agentName: string;
  // The provider its model calls go to: OpenRouter or the ChatGPT plan through the box gateway (a Codex turn), or the owner's
  // Claude plan, which Claude Code calls itself on the mounted login (codex-body's AGENT_PROVIDERS).
  provider: ProviderId;
  // A standing task's (owner chat, subscription) spend window: the owner-day start. The run's envelope and its model calls
  // count toward the task's cap from then, as the loop's own calls do; absent, the cap is the task's whole life.
  since?: Date;
  // Starts a new thread whatever the task's last run left (a release proof's every turn).
  fresh?: true;
  // The persisted context prefix the handbook was read from: a fresh box consumes its pending fresh-thread need.
  prefixRev: string;
};
export type AgentRunEnd = {
  exit: "done" | "timeout" | "stopped" | "harness_failed" | "lost";
  final: string;
  why: string | null;
  stopReason: string | null;
  runState: unknown;
  // The work the turn did in its computer (commands, file changes, searches); its MCP calls are in `runState`.
  steps: number;
  // The launcher saw the box killed for memory: the machinery ended the run, not the agent.
  oom?: true | undefined;
  // The turn ended interrupted with no error: the saved thread resumes, so the machinery resumes the item.
  interrupted?: true | undefined;
  // `final` came before the turn's last call, with no message after it.
  interim?: true | undefined;
  // The box never connected to the launcher's listener (its result says so): a host firewall, not the agent.
  unreachable?: true | undefined;
};

/**
 * Every owner/name a task's text names (a GitHub URL or bare org/repo token), first mention first.
 * An all-digit name is an issue or board number, not a repo.
 */
function mentionedRepos(text: string): string[] {
  const found = new Map<string, string>();
  const re = /(?:https?:\/\/github\.com\/|git@github\.com:|(?<![\w./@:-]))([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=[\s/#?)\]>,;:'"`]|\.(?:[\s)\]>,;:'"`]|$)|$)/g;
  for (const m of text.matchAll(re)) {
    const [, owner = "", name = ""] = m;
    if (/^\.+$/.test(owner) || /^\.+$/.test(name) || /^\d+$/.test(name)) continue;
    const slug = `${owner}/${name}`;
    if (!found.has(slug.toLowerCase())) found.set(slug.toLowerCase(), slug);
  }
  return [...found.values()];
}

/** What a run brings to its computer: the repos its task names that are in scope (at most 5), and the push policy. */
export type Named = { repos: string[]; notes: string[] };
// The install's repo scope and push rules (the core's `sb.scope` and publish facts), for the repos a run's task names.
type NamedDeps = { codeHost: CodeHost; listed(repo: string): boolean } & Pick<PushScope, "agentsOrgs" | "holderTools" | "securityPrs" | "productRepo">;

/**
 * The repos a task about to be filed names whose security fix PRs are off, when the filing work (`from`, the task filing it) is
 * security-scoped: the push gate's answer, asked when the task is filed so the work is not built to be refused at its push. A read
 * that fails answers none (the push gate still holds).
 */
export type FilingGate = (from: { ws: WorkspaceId; task: TaskId }, text: string) => Promise<{ off: string[]; words: string; productOnly: boolean } | undefined>;
export function filingGate(d: { store: Store; named: NamedDeps }): FilingGate {
  return async (from, text) => {
    try {
      const repos: { repo: string; listed: boolean | undefined }[] = [];
      for (const repo of mentionedRepos(text)) {
        if (repos.length >= AGENT_REPOS_MAX) break;
        if (AGENT_REPO.test(repo) && (await repoScope(repo, d.named))) repos.push({ repo, listed: await d.named.securityPrs(repo) });
      }
      const off = repos.length ? await d.store.tx((tx) => securityPrsOff(tx, from, repos, d.named)) : [];
      const product = d.named.productRepo();
      const [only] = off;
      return off.length ? { off: off.sort(), words: securityPrsWords(off, repos, product), productOnly: off.length === 1 && only !== undefined && isProductRepo(product, only) } : undefined;
    } catch (e) {
      log("error", "tasks", "the push policy for a filing is not read", e);
      return undefined;
    }
  };
}

/**
 * The task's workspace volume: one per agent and task, kept across runs (its Codex thread and clones). A run answering someone
 * other than the owner (a bound policy) gets one of that policy's own, so it never shares files, checkouts or session history
 * with the owner's runs on the task or with another policy's.
 */
const agentVolume = (ws: string, agent: string, task: string, bound: string | null) =>
  `ws-${createHash("sha256").update(`${ws}:${agent}:${task}${bound === null ? "" : `:${bound}`}`).digest("hex").slice(0, 12)}`;
/** The bound policy an attempt runs under, or null (the owner's own work, or work an outsider's message caused). */
const boundPolicyOf = async (tx: Tx, ws: string, attempt: string): Promise<string | null> =>
  z.uuid().nullable().parse(
    (await tx.query("select p.id from core.attempts a join core.request_policies p on p.workspace_id = a.workspace_id and p.id = a.policy_id where a.workspace_id = $1 and a.id = $2 and p.kind <> 'background'", [ws, attempt])).rows[0]?.id ?? null,
  );

const Thread = z.object({ id: z.string(), spec: z.unknown(), provider: z.string(), harness_session: z.string().nullable(), volume: z.string().nullable(), result: z.unknown().nullable() });
const Frozen = z.looseObject({ fresh: z.boolean() });
const ThreadSpec = z.looseObject({ toolSet: z.string().optional(), toolCatalog: ToolCatalog.optional() });

/** What the model is offered, as one digest of the tool names: an untrusted task is offered only the core's. */
const toolSetOf = (tools: AgentRunAsk["tools"], untrusted: boolean): string =>
  createHash("sha256").update(JSON.stringify([...new Set(tools.filter((t) => t.core || !untrusted).map((t) => t.name))].sort())).digest("hex");

/** The catalog a run would serve now (an untrusted task is served only the core's), to compare with the one its thread registered. */
const catalogOf = (catalog: AgentRunAsk["catalog"], untrusted: boolean): z.infer<typeof ToolCatalog> => catalogDigest(untrusted ? catalog.core : catalog.all);
const Billed = z.looseObject({ plan: z.object({ billedUsd: z.number().optional() }).optional() });

/**
 * Whether this run starts a fresh thread, and the handbook it runs under: a thread resumes the task's last agent run's,
 * under the handbook frozen when it began, until it has served THREAD_RUNS runs or the provider changed. A run whose
 * last box left no thread starts fresh. Read in the launch transaction. `billedUsd`: on the Claude plan, what Claude Code already
 * reported for the thread this run resumes (its running total), which this run's cost is counted above.
 */
async function threadOf(tx: Tx, a: Pick<AttemptCtx, "ws" | "agent" | "task">, run: { provider: string; handbook: string; toolSet: string; catalog: z.infer<typeof ToolCatalog>; volume: string }): Promise<{ fresh: boolean; handbook: string; billedUsd: number }> {
  const { provider, handbook, toolSet, catalog } = run;
  const { rows } = await tx.query(
    `select id, spec, provider, volume, result, result->>'harnessSession' as harness_session from core.sandboxes
     where workspace_id = $1 and agent_id = $2 and task_id = $3 and kind = 'session' and spec->>'mode' = 'agent'
     order by created_at desc limit $4`,
    [a.ws, a.agent, a.task, THREAD_RUNS],
  );
  const runs = rows.map((r) => Thread.parse(r));
  const last = runs[0];
  const fresh = { fresh: true, handbook, billedUsd: 0 };
  // A reclaimed volume (reclaimVolumes) took the thread's files with it: the next run starts afresh.
  // So did a run on another volume (the owner's, or another policy's): its thread is not on this one.
  if (!last || last.provider !== provider || !last.harness_session || last.volume === null || last.volume !== run.volume) return fresh;
  // A thread remembers the tools it was offered, and its model keeps calling them. One resumed under a different set (a narrower
  // recipe scope, a grant added or withdrawn) starts afresh, so what it sees is what the run can do. A run from before this
  // record has no set and starts afresh once.
  if (ThreadSpec.safeParse(last.spec).data?.toolSet !== toolSet) return fresh;
  // The runs since the thread began, the one that began it included.
  const began = runs.findIndex((r) => Frozen.safeParse(r.spec).data?.fresh === true);
  if (began < 0 || began + 1 >= THREAD_RUNS) return fresh;
  const { rows: frozenRows } = await tx.query("select coalesce(texts->>'handbook', spec->>'handbook') as handbook from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, runs[began]?.id]);
  const frozen = typeof frozenRows[0]?.handbook === "string" ? frozenRows[0].handbook : undefined;
  if (frozen === undefined) return fresh;
  // A thread keeps the MCP catalog its harness registered at its first turn, whatever a later run would list: a different catalog
  // (a grant added or withdrawn, a connection back from the down, a different split) is a fresh thread. A replacement thread in
  // the same box lists and records its own catalog, so read the record of the run that carries the session being resumed, never
  // the launch's `fresh` flag. A thread from before this record has none and starts afresh once, as one from before `toolSet` does.
  // The earliest record wins: the run that began the session registered its catalog first, and a later run of the same session
  // listing again (a connection disabled for a moment) does not change what the thread already holds.
  const recorded = runs
    .filter((r) => r.harness_session === last.harness_session)
    .map((r) => ThreadSpec.safeParse(r.spec).data?.toolCatalog)
    .filter((c) => c !== undefined)
    .at(-1);
  if (!recorded || recorded.hash !== catalog.hash || recorded.count !== catalog.count) return fresh;
  const billedUsd = SessionResult.partial().safeParse(last.result).data?.costUsd ?? Billed.safeParse(last.spec).data?.plan?.billedUsd ?? 0;
  return { fresh: false, handbook: frozen, billedUsd };
}

export type AgentRuns = {
  /** The repos a run's task names (its title and description) that `scope` admits (`clone` for an Engineer, else `listed`), and the push policy. */
  named(a: Pick<AttemptCtx, "ws" | "task">, scope: "clone" | "listed"): Promise<Named>;
  /** Records the launch intent in one transaction: a retry or successor of the item finds the box its predecessor launched. */
  launch(a: AttemptCtx, ask: AgentRunAsk, step: string): Promise<{ id: SandboxId; deadline: string } | Refusal>;
  /** `graceMs` past the run's deadline as it stands now: a host sleep since the launch moves it on. */
  deadlineOf(a: Pick<AttemptCtx, "ws">, id: SandboxId, graceMs: number): Promise<Date>;
  /** Asks a box still running past its deadline to stop; whether there is anything left to wait for. */
  late(a: AttemptCtx, id: SandboxId): Promise<boolean>;
  /** How the run ended, read once; a box that went unobserved past both waits is lost. */
  collect(a: AttemptCtx, id: SandboxId): Promise<AgentRunEnd | Refusal>;
  /** One page of a named run's session log, masked and bounded: a task in the caller's own workspace, and the harness only
   *  when the caller holds every read grant the run's agent held. */
  log(a: Pick<AttemptCtx, "ws" | "agent">, run: string, file?: RunLogFile, from?: number, max?: number): Promise<RunLogView | Refusal>;
  // How long past its deadline a box is waited on before it is asked to stop, and then before it is given up as lost.
  lateMs: number;
  stopWaitMs: number;
};

type RunLogFile = "events" | "harness";
export type RunLogPage = { name: string; size: number; text: string; from: number; more: boolean };
export type RunLogView = { run: string; task: number; files: Partial<Record<RunLogFile, RunLogPage>>; withheld?: string };
export type RunLogPort = (a: Pick<AttemptCtx, "ws" | "agent">, run: string, file?: RunLogFile, from?: number, max?: number) => Promise<RunLogView | Refusal>;

// A page inside one fenced tool reply, and the bytes on either side of it read only to mask a credential split at its edge.
const RUN_LOG_PAGE = 8_000;
const RUN_LOG_EDGE = 4_096;

const Row = z.object({ state: z.string(), result: z.unknown().nullable(), stop_reason: z.string().nullable(), run_state: z.unknown().nullable(), envelope: z.string().nullable() });
const Times = z.object({ created_at: z.date(), deadline_at: z.date() });
const refOf = (a: AttemptCtx): AttemptRef => ({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });

export function agentRuns(d: { store: Store; limits: LimitsOf; launcher: LauncherClient; boxUrl: string; now(): Date; secrets?(): Iterable<string>; trueUp?: TrueUp; named?: { clone: NamedDeps; listed: NamedDeps }; reviewModels?(): Promise<string[]>; log?(msg: string, f?: Record<string, unknown>): void }): AgentRuns {
  const { store } = d;
  const load = async (tx: Tx, ws: WorkspaceId, id: string, lock = false) => {
    const { rows } = await tx.query(`select state, result, stop_reason, run_state, envelope::text as envelope from core.sandboxes where workspace_id = $1 and id = $2${lock ? " for update" : ""}`, [ws, id]);
    return rows[0] ? Row.parse(rows[0]) : undefined;
  };
  return {
    lateMs: LATE_MS,
    stopWaitMs: STOP_WAIT_MS,
    async log(a, run, file, from = 0, max = RUN_LOG_PAGE) {
      const { rows } = await store.pool.query(
        `select t.number, x.agent_id as agent, s.id as sandbox, s.purged_done_at is not null as purged
         from core.attempts x
         join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
         join core.agents g on g.workspace_id = x.workspace_id and g.id = x.agent_id
         left join lateral (
           select s.id, s.purged_done_at from core.sandboxes s
           where s.workspace_id = x.workspace_id and s.launched_by = x.id and s.kind = 'session' and s.spec->>'mode' = 'agent'
           order by s.gen desc limit 1
         ) s on true
         where x.id = $1 and x.workspace_id = $2`,
        [run, a.ws],
      );
      if (!rows[0]) return refuse("unknown_run", `no run ${run}`);
      const found = z.object({ number: z.coerce.number(), agent: z.string(), sandbox: z.string().nullable(), purged: z.boolean() }).parse(rows[0]);
      if (!found.sandbox) return refuse("unknown_run", `run ${run} has no agent session`);
      // The harness holds the run's tool output: another agent reads it only where it holds every read grant the run's own
      // agent held. The run's events and progress are redacted as they are written, so they carry no connection's output.
      const missing = await store.pool.query(
        `select g.connection from core.grants g
         join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
         left join core.connections c on c.workspace_id = g.workspace_id and c.name = g.connection
         where g.workspace_id = $1 and g.agent_id = $2 and t.access = 'read' and t.drift is null
           and not (g.connection = any($3)) and coalesce(c.status, '') <> 'disabled'
           and not exists (
             select 1 from core.grants cg
             left join core.connections cc on cc.workspace_id = cg.workspace_id and cc.name = cg.connection
             where cg.workspace_id = $1 and cg.agent_id = $4 and cg.connection = g.connection and cg.tool = g.tool
               and coalesce(cc.status, '') <> 'disabled')
         order by g.connection`,
        [a.ws, found.agent, ["core", "code", "web"], a.agent],
      );
      const held = [...new Set(missing.rows.map((r) => z.object({ connection: z.string() }).parse(r).connection))];
      const withheld = held.length ? `you have no grant on ${held.join(", ")}, which the run could read` : undefined;
      const sandbox = found.sandbox;
      const values = [...(d.secrets?.() ?? [])].flatMap(secretValues);
      const mask = (text: string) => maskValues(maskLog(text), values);
      const readPage = async (name: string): Promise<RunLogPage | undefined> => {
        const start = Math.max(0, from - RUN_LOG_EDGE);
        const got = await d.launcher.read(sandbox, name, start, RUN_LOG_EDGE + max + RUN_LOG_EDGE);
        if (!got) return undefined;
        const buf = Buffer.from(got.data);
        let bodyStart = Math.min(from - start, buf.length);
        // A page starts and ends on a UTF-8 character: a cut inside one moves to its edge, never decodes a replacement letter.
        while (bodyStart > 0 && (buf[bodyStart] ?? 0) >= 0x80 && (buf[bodyStart] ?? 0) <= 0xbf) bodyStart--;
        const before = buf.subarray(0, bodyStart).toString("utf8");
        const maskedBefore = mask(before);
        let bodyEnd = Math.min(buf.length, bodyStart + max);
        for (let tries = 0; ; tries++) {
          while (bodyEnd < buf.length && (buf[bodyEnd] ?? 0) >= 0x80 && (buf[bodyEnd] ?? 0) <= 0xbf) bodyEnd++;
          const page = buf.subarray(bodyStart, bodyEnd).toString("utf8");
          const after = buf.subarray(bodyEnd).toString("utf8");
          // Mask the whole window first: a credential split at either page edge is replaced before anything is cut for the reply.
          const masked = mask(before + page + after), pageMask = mask(before + page);
          let at = 0;
          while (at < masked.length && at < maskedBefore.length && masked[at] === maskedBefore[at]) at++;
          if (at < maskedBefore.length) {
            const end = masked.indexOf(MASK, at);
            at = end < 0 ? at : end + MASK.length;
          }
          // A page ended inside a secret: the full window masks its head too, so leave room for the marker the page-only mask misses.
          const edge = pageMask.length <= masked.length && pageMask.slice(at) !== masked.slice(at, pageMask.length);
          let need = pageMask.length - at;
          if (edge) {
            let atPage = at;
            while (atPage < pageMask.length && atPage < masked.length && pageMask[atPage] === masked[atPage]) atPage++;
            need = atPage - at + MASK.length;
          }
          need = Math.max(0, need);
          const text = masked.slice(at, at + Math.min(max, need));
          // A mask can be longer than the value it hides; if it pushed the page past the cap, read less and move the cursor only
          // over what the reply shows, so no raw text between pages is skipped.
          if (need <= max || tries === 20 || bodyEnd - bodyStart <= 1) return { name, size: got.size, text, from: start + bodyEnd, more: start + bodyEnd < got.size };
          const room = bodyEnd - bodyStart;
          bodyEnd -= tries < 8 ? Math.max(1, Math.min(need - text.length, Math.floor(room / 2))) : Math.floor(room / 2);
        }
      };
      const pick = async (which: RunLogFile) => (which === "harness" ? (withheld ? undefined : readPage("harness.log")) : ((await readPage("events.jsonl")) ?? readPage("progress.jsonl")));
      const files: RunLogView["files"] = {};
      if (file) {
        const page = await pick(file);
        if (page) files[file] = page;
      } else {
        const events = await pick("events");
        if (events) files.events = events;
        const harness = await pick("harness");
        if (harness) files.harness = harness;
      }
      // A finished run's folder is purged an hour after it is removed: say so rather than reporting a log it never wrote.
      if (!Object.keys(files).length && found.purged) return refuse("logs_expired", `run ${run}'s session folder was removed after it finished, so its logs are no longer kept`);
      return { run, task: found.number, ...(withheld ? { withheld } : {}), files };
    },
    // The repos named, filtered by the run's scope (an Engineer's clone grant, else the listing), then the first five.
    async named(a, scope) {
      const deps = d.named?.[scope];
      if (!deps) return { repos: [], notes: [] };
      const { rows } = await store.pool.query("select title, body from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task]);
      const text = `${String(rows[0]?.title ?? "")}\n${String(rows[0]?.body ?? "")}`;
      const repos: string[] = [];
      for (const repo of mentionedRepos(text)) {
        if (repos.length >= AGENT_REPOS_MAX) break;
        if (AGENT_REPO.test(repo) && (await repoScope(repo, deps))) repos.push(repo);
      }
      if (!repos.length) return { repos, notes: [] };
      // The push policy is enforced at publish; said here too, so the run doesn't build what it can't push. A read that fails
      // drops the note, never the run.
      const note = await (async () => {
        const facts = await Promise.all(repos.map(async (repo) => ({ repo, listed: await deps.securityPrs(repo) })));
        return store.tx((tx) => securityPrsNote(tx, { ws: a.ws, task: TaskId.parse(a.task) }, facts, deps));
      })().catch((e: unknown) => (d.log?.("codex: push policy not read", { task: a.task, error: e }), undefined));
      return { repos, notes: note ? [`Before you build: ${note}.`] : [] };
    },
    async launch(a, ask, step) {
      const id = sandboxIdOf(a.item, step);
      // The models the gate's reviews run, beside the run's own: its self-review calls them through this box's gateway, billed to
      // the run. Asked before the transaction; a read that fails leaves the run's own model only.
      const review = ask.repos.length ? await (d.reviewModels?.() ?? Promise.resolve([])).catch((e: unknown) => (d.log?.("codex: review models not read", { task: a.task, error: e }), [])) : [];
      return store.tx(async (tx) => {
        const had = await tx.query("select deadline_at from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, id]);
        if (had.rowCount) return { id, deadline: z.date().parse(had.rows[0]?.deadline_at).toISOString() };
        if (!(await holds(tx, refOf(a)))) return refuse("stale_authority", "this attempt no longer holds the task");
        const limits = await d.limits(tx, a.ws);
        const volume = agentVolume(a.ws, a.agent, a.task, await boundPolicyOf(tx, a.ws, a.attempt));
        // Held until this commits, so a reclaim of the volume (reclaimVolumes) either finished first and the thread starts
        // fresh, or sees this box and leaves the volume.
        await lockVolume(tx, volume);
        // A task already marked untrusted asks for no hosted search (the gateway would refuse its every call): ADR 0022.
        const untrusted = Boolean((await tx.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [a.ws, a.task])).rowCount);
        const plan = ask.provider === "claude";
        const toolless = (await tx.query("select read_only from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task])).rows[0]?.read_only === true;
        // The plan login never goes to a box whose task holds code from outside its repositories (ADR 0022): on the plan, such a
        // task's agent can't run.
        if (plan && untrusted) return refuse("untrusted_plan", "this task holds code from outside its repositories, and the Claude plan's login never goes to such a computer");
        const env = await reserveEnvelope(tx, { workItem: a.item, attempt: refOf(a), ...(ask.since ? { since: ask.since } : {}) }, step, limits);
        if ("kind" in env) return env;
        const toolSet = toolSetOf(ask.tools, untrusted);
        const toolCatalog = catalogOf(ask.catalog, untrusted);
        const thread = ask.fresh ? { fresh: true, handbook: ask.handbook, billedUsd: 0 } : await threadOf(tx, a, { provider: ask.provider, handbook: ask.handbook, toolSet, catalog: toolCatalog, volume });
        // Claude Code calls Anthropic itself, so no call of its is checked here: the run is held to what is left now.
        const left = plan ? await roomUsd(tx, limits, { ws: a.ws, task: a.task, since: ask.since }) : 0;
        const deadline = new Date(d.now().getTime() + RUN_MIN * 60_000);
        // Built through the runner's own schema, so a spec the box would refuse fails here, loudly. On the plan Claude Code calls
        // Anthropic itself; the gateway serves only its box tools' calls (the review models) on the plan.
        const spec = AgentSessionSpec.parse({
          mode: "agent", sandbox: id, agent: ask.agentName, harness: plan ? "claude" : "codex", model: ask.model, effort: ask.effort, models: [...new Set([ask.model, ...(untrusted ? [] : review)])], skills: toolless ? [] : ask.skills,
          // An untrusted task's box brings no repo its text names (ADR 0022: its code reaches nothing beyond what it holds).
          repos: untrusted ? [] : ask.repos, notes: untrusted ? [] : ask.notes, web: ask.web && !untrusted, ...(toolless ? { toolless } : {}), handbook: thread.handbook, fresh: thread.fresh, toolSet, prompt: ask.prompt, fullPrompt: ask.fullPrompt, deadlineAt: deadline.toISOString(), kernelUrl: d.boxUrl,
          ...(plan ? { plan: { budgetUsd: Math.max(0.01, left), ...(!thread.fresh && thread.billedUsd > 0 ? { billedUsd: thread.billedUsd } : {}) } } : {}),
        });
        // The long texts go beside the spec (the box reads both back as one); a first-turn prompt that is the prompt is not stored twice.
        const { handbook, prompt, fullPrompt, ...row } = spec;
        const texts = { handbook, prompt, ...(fullPrompt !== undefined && fullPrompt !== prompt ? { fullPrompt } : {}) };
        await tx.query(
          `insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, wait, spec, texts, envelope, untrusted, deadline_at, provider, volume)
           values ($1, $2, 'session', $3, $4, $5, $6, $7, $8, $14, $9,
                   $13, $10, $11, $12)`,
          [a.ws, id, a.item, a.attempt, a.agent, a.task, `${a.origKey}:sandbox:${id}`, JSON.stringify(row), env.id, deadline, ask.provider, volume, untrusted, JSON.stringify(texts)],
        );
        if (thread.fresh) {
          await tx.query(
            "update core.contexts set fresh_thread = false where workspace_id = $1 and work_item = $2 and prefix_rev = $3 and fresh_thread",
            [a.ws, a.item, ask.prefixRev],
          );
        }
        await append(tx, a.ws, { source: "core", sourceId: `sandbox.requested:${id}`, kind: "sandbox.requested", actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, taskId: a.task, body: { sandbox: id, mode: "agent" } });
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return { id, deadline: deadline.toISOString() };
      });
    },
    async deadlineOf(a, id, graceMs) {
      const { rows } = await store.pool.query("select created_at, deadline_at from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, id]);
      const now = d.now();
      // No row is nothing to wait for: collect says so.
      const run = Times.optional().parse(rows[0]);
      return run ? new Date(run.deadline_at.getTime() + graceMs + (await sleptMs(store.pool, a.ws, run.created_at, now))) : now;
    },
    async late(a, id) {
      return store.tx(async (tx) => {
        const row = await load(tx, a.ws, id, true);
        if (!row || row.state === "exited" || row.state === "collected") return false;
        await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), wait = $3, updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id, `${a.origKey}:sandbox:${id}:late`]);
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return true;
      });
    },
    async collect(a, id) {
      return store.tx(async (tx): Promise<AgentRunEnd | Refusal> => {
        const row = await load(tx, a.ws, id, true);
        if (!row) return refuse("lost", "the run's record is gone");
        let exit: AgentRunEnd["exit"] = "lost";
        let final = "";
        let why: string | null = null;
        let steps = 0;
        let oom = false;
        let interrupted = false;
        let interim = false;
        let unreachable = false;
        if (row.state === "exited" || row.state === "collected") {
          const r = SessionResult.partial().safeParse(row.result);
          const raw = z.looseObject({ exit: z.string(), why: z.string().optional(), top: z.array(z.string()).optional(), oom: z.literal(true).optional(), memoryMb: MemoryMb.optional() }).safeParse(row.result);
          const e = raw.data?.exit;
          exit = e === "done" || e === "timeout" || e === "stopped" || e === "harness_failed" ? e : "lost";
          final = r.data?.final ?? "";
          why = raw.data ? whyText(raw.data) : null;
          steps = r.data?.steps ?? 0;
          oom = raw.data?.oom === true;
          interrupted = r.data?.interrupted === true;
          interim = r.data?.interim === true;
          unreachable = r.data?.unreachable === true;
        } else {
          // Unobserved past both waits: lost, and its spend settles here.
          await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), result = $3, ended_at = now() where workspace_id = $1 and id = $2", [a.ws, id, JSON.stringify({ exit: "lost", why: "unobserved" })]);
          if (row.envelope) await closeEnvelope(tx, { ws: a.ws, id: row.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
          why = "unobserved";
        }
        await tx.query("update core.sandboxes set state = 'collected', updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id]);
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return { exit, final, why, stopReason: row.stop_reason, runState: row.run_state, steps, ...(oom ? { oom: true as const } : {}), ...(interrupted ? { interrupted: true as const } : {}), ...(interim ? { interim: true as const } : {}), ...(unreachable ? { unreachable: true as const } : {}) };
      });
    },
  };
}

