import { z } from "zod";
import { ComputerYaml, declaredEvidence, SessionResult, CodeSessionSpec } from "../../launcher/protocol.ts";
import { append } from "../events/index.ts";
import { effectKey } from "../engine/index.ts";
import { CODE, SandboxId, inputSchema, refuse, type Actor, type AttemptRef, type Refusal, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import { AgentModels, CLAUDE_PICKS, OPENROUTER_PICKS } from "../models/index.ts";
import { authorize, closeEnvelope, envelopeUsd, holds, reserveEnvelope, type LimitsOf, type TrueUp } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { attachOnce, type AttemptCtx } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { repoParts, scopeRefusal, type CodeHost } from "./codehost.ts";
import { CODE_STATUSES, codeStatus, type Completion, type Synthesized, whyText } from "./decide.ts";
import { SHA, type GitCache } from "./git.ts";

// The coding tool: one call, three journal steps. Launch authorizes, reserves the spend envelope and records the
// launch intent in one transaction (the reconciler starts the box); the wait costs nothing while the box works and
// survives every restart; collect reads the result and evidence once, attaches them and returns a CodeResult.

export { CODE };
const EXITED_MEANWHILE = Symbol("exited meanwhile");
// Stable across retries, contract successors and every restart: it comes from the work item and the step, never the run.
export const sandboxIdOf = (workItem: string, step: string): SandboxId => SandboxId.parse(`sbx_${effectKey(workItem, step).slice(0, 24)}`);
const CodeSessionArgs = z
  .object({
    repo: z.string().min(1).max(200),
    branch: z.string().min(1).max(200),
    base: z.string().regex(SHA, "a full commit sha").optional(),
    prompt: z.string().min(1).max(200_000),
    continue: SandboxId.optional(),
    also: z.array(z.string().min(1).max(200)).max(3).optional(),
    timeoutMin: z.number().int().min(1).max(120).optional(),
  })
  .strict();
type CodeSessionArgs = z.infer<typeof CodeSessionArgs>;
const DESCRIPTION =
  "Run a coding harness in a full dev environment on a repo branch: it edits, commits and runs the repo's declared checks, and returns the commits, a summary and the evidence. It never pushes (code.push does). `continue` resumes an earlier session of this task with its context.";

const Evidence = z.object({ name: z.string(), ok: z.boolean(), ms: z.number(), attachment: z.string() });
export const CodeResult = z.object({
  session: SandboxId,
  status: z.enum(CODE_STATUSES),
  repo: z.string(),
  branch: z.string(),
  base: z.string(),
  head: z.string().nullable(),
  commits: z.number(),
  diffstat: z.object({ files: z.number(), added: z.number(), removed: z.number() }),
  summary: z.string(),
  evidence: z.array(Evidence),
  screenshots: z.array(z.string()),
  costUsd: z.number(),
  relaunches: z.number(),
  steered: z.array(z.string()),
  provider: z.string(),
});
export type CodeResult = z.infer<typeof CodeResult>;

// What the session runs: the harness, its model and effort, and the models it may call. `provider` is where its calls go:
// OpenRouter through the box gateway, or `claude`, the owner's Claude plan, which the unmodified CLI calls itself.
export type SessionHarness = { harness: "codex" | "claude"; model: string; effort: string; models: string[]; provider: "openrouter" | "claude" };
type SessionDeps = {
  store: Store;
  codeHost: CodeHost;
  git: GitCache;
  // Legacy's repo scope (listener.ts) and the agents orgs, where a reviewed default-branch push is allowed.
  listed(repo: string): boolean;
  agentsOrgs(): string[];
  limits: LimitsOf;
  launcher: LauncherClient;
  // What a box dials for the kernel: the launcher's box listener.
  boxUrl: string;
  // The computer image, every repo image's base.
  baseImage(): string;
  // The harness a session runs, given whether the owner chose the Claude plan (read in the launch transaction); absent,
  // `planHarness` on the plan, else `openRouterHarness`.
  harness?(agent: { models: unknown }, plan: boolean): SessionHarness;
  trueUp?: TrueUp;
  now(): Date;
};

// Codex stays the default until a valid coding-eval run decides (`core/evals/coding/README.md`, ADR 0022), on the agent's own
// OpenRouter pick, else OpenRouter's default (DeepSeek Flash at high effort).
function openRouterHarness(agent: { models: unknown }): SessionHarness {
  const pick = AgentModels.safeParse(agent.models).data?.openrouter ?? OPENROUTER_PICKS.default;
  return { harness: "codex", model: pick.model, effort: pick.effort || "high", models: [pick.model], provider: "openrouter" };
}

// On the owner's Claude plan (the install's model provider is Claude, as legacy engine-claude chose it): Claude Code on the
// agent's own Claude pick, else the plan's default.
function planHarness(agent: { models: unknown }): SessionHarness {
  const pick = AgentModels.safeParse(agent.models).data?.claude ?? CLAUDE_PICKS.default;
  return { harness: "claude", model: pick.model, effort: pick.effort || CLAUDE_PICKS.default.effort, models: [pick.model], provider: "claude" };
}

const SUMMARY_MAX = 4 * 1024;
const LATE_MS = 15 * 60_000;
const STOP_WAIT_MS = 5 * 60_000;
const ATTACH_MAX = 25 * 1024 * 1024;
const COLLECT_MAX = 100 * 1024 * 1024;
const Row = z.object({
  id: SandboxId,
  state: z.string(),
  task_id: z.string().nullable(),
  agent_id: z.string().nullable(),
  spec: z.unknown(),
  untrusted: z.boolean(),
  result: z.unknown().nullable(),
  code_result: z.unknown().nullable(),
  envelope: z.string().nullable(),
  relaunches: z.number(),
  deadline_at: z.date().nullable(),
  provider: z.string(),
  stop_reason: z.string().nullable(),
  purged_at: z.date().nullable(),
});
const Exited = z.object({ exited: z.literal(true) });
const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Late = z.object({ late: z.boolean() });
const Collected = z.union([CodeResult, z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);

const lower = (s: string) => s.toLowerCase();
const inAgentsOrg = (repo: string, orgs: string[]) => orgs.some((o) => lower(o) === lower(repoParts(repo)[0]));
// A branch name git accepts and that no option or ref trick can hide in.
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))[A-Za-z0-9._/-]+(?<![/.])$/;
/** A branch name a session or a publish may name: one git accepts, no longer than 200, and no option or ref trick. */
export const branchName = (b: string) => b.length <= 200 && BRANCH.test(b) && b !== "HEAD" && Bun.spawnSync(["git", "check-ref-format", "--branch", b]).exitCode === 0;

const refOf = (a: AttemptCtx): AttemptRef => ({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });
const loadRow = async (tx: Tx, ws: WorkspaceId, id: string, lock = false) => {
  const { rows } = await tx.query(
    `select id, state, task_id, agent_id, spec, untrusted, result, code_result, envelope::text as envelope, relaunches, deadline_at, provider, stop_reason, purged_at
     from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'session'${lock ? " for update" : ""}`,
    [ws, id],
  );
  return rows[0] ? Row.parse(rows[0]) : undefined;
};

// Task-wide provenance: once a task's code came from outside the repository, every later session on it is untrusted.
// Nothing clears it.
export async function markUntrusted(tx: Tx, ws: WorkspaceId, task: TaskId, why: string): Promise<void> {
  await tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, $3) on conflict do nothing", [ws, task, why.slice(0, 500)]);
  // A box of the task's that holds the Claude plan's login stops now: the login never stays with outside code (ADR 0022).
  const { rows } = await tx.query(
    `update core.sandboxes set stop_reason = coalesce(stop_reason, 'stopped'), updated_at = now()
     where workspace_id = $1 and task_id = $2 and provider = 'claude' and state in ('launching', 'running') and spec ? 'plan' returning id`,
    [ws, task],
  );
  for (const r of rows) await tx.query("select pg_notify('sandbox', $1)", [String(r.id)]);
}

const PROPOSE_SCHEMA = {
  type: "object",
  required: ["name", "base", "files", "plan"],
  properties: {
    name: { type: "string", description: "The local module's name" },
    base: { type: "string", description: "The instance main commit the proposal was made on" },
    files: { type: "object", additionalProperties: { type: "string" }, description: "Every file of the module, by path inside modules/<name>/" },
    plan: { type: "string", description: "The plan, written as the module's PLAN.md" },
  },
  additionalProperties: false,
};
const LIBRARY_SCHEMA = {
  type: "object",
  required: ["changes", "why"],
  properties: {
    changes: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: { type: "string", enum: ["skill", "skills", "routine_def"], description: "skill: a shared skill library.<name> (any agent may improve one); skills: the library skills you use; routine_def: your own routine" },
          name: { type: "string", description: "skill: its name (a-z, 0-9, -), id library.<name>" },
          text: { type: "string", description: "skill: the whole SKILL.md (frontmatter with a one-line description), at most 20,000 characters" },
          agent: { type: "string", description: "skills: your own key" },
          add: { type: "array", items: { type: "string" }, description: "skills: skill ids (<module>.<name>) to give yourself" },
          remove: { type: "array", items: { type: "string" }, description: "skills: skill ids to take off your list" },
          key: { type: "string", description: "routine_def: the routine's key; it is saved as <your key>-<key>" },
          routine: { type: "object", description: "routine_def: the routine's manifest entry (title, description, schedules, …); its agent is you" },
          delete: { type: "boolean", description: "routine_def: true removes your routine" },
        },
      },
    },
    why: { type: "string", description: "One line on what it fixes and its evidence (task ids)" },
  },
  additionalProperties: false,
};
const PUBLISH_SCHEMA = {
  type: "object",
  required: ["repo", "branch", "title", "body", "files"],
  properties: {
    repo: { type: "string" },
    branch: { type: "string" },
    title: { type: "string" },
    body: { type: "string" },
    files: { type: "array", items: { type: "object", required: ["path", "text"], properties: { path: { type: "string" }, text: { type: "string" } } } },
    delete: { type: "array", items: { type: "string" } },
    base: { type: "string" },
    seed: { type: "string" },
  },
  additionalProperties: false,
};
const PUSH_SCHEMA = { type: "object", required: ["session"], properties: { session: { type: "string", description: "The finished session to push (CodeResult.session)" } }, additionalProperties: false };
const BOX_PUBLISH_SCHEMA = {
  type: "object",
  required: ["repo", "branch", "head"],
  properties: {
    repo: { type: "string", description: "The repository (owner/name)" },
    branch: { type: "string", description: "The branch `aidenhq publish` uploaded" },
    head: { type: "string", description: "The commit it uploaded (full sha): refused if the branch was uploaded again since" },
  },
  additionalProperties: false,
};
// The coding tool is granted, never a write; `push` is the one write; `push_reviewed` is the same push when it holds a
// part the AI reviewer reads (a default-branch push in the agents org, a `.github/` change).
const CODE_TOOLS = [
  { tool: "code_session", access: "read", fenced: true, description: DESCRIPTION, schema: inputSchema(CodeSessionArgs) },
  { tool: "push", access: "write", fenced: true, description: "Push a finished session's head onto its branch: plainly, never forced, under the publish rules. A push that needs review says so: call code.push_reviewed then.", schema: PUSH_SCHEMA },
  {
    tool: "propose_module",
    access: "write",
    fenced: true,
    description: "Commit a module proposal (name, base, files under the module's folder, plan) onto the instance repository: one commit at base, only under modules/<name>/.",
    schema: PROPOSE_SCHEMA,
  },
  {
    tool: "publish_app",
    access: "write",
    fenced: true,
    description: "The owner's own Claude's app code: a change set as one commit on a new build/ branch of the app's own repository in the agents org, and a pull request. The owner's alone: only propose_module's own call is accepted.",
    schema: PUBLISH_SCHEMA,
  },
  {
    tool: "library_change",
    access: "destructive",
    fenced: true,
    description:
      "Change your own skills and routines: `changes` is a list of skill / skills / routine_def changes, `why` the evidence. It becomes a commit on the instance's local `library` module (a routine your own module already declares is edited in that module) that the AI reviewer reads first (with everything else the module would run that its running pin lacks), and the module is pinned at it once it lands (a change that did not take effect says so).",
    schema: LIBRARY_SCHEMA,
  },
  { tool: "push_reviewed", access: "destructive", fenced: true, description: "Push a finished session whose push needs the AI reviewer (a default-branch push in the agents org, a change under .github/).", schema: PUSH_SCHEMA },
  // An agent's own run (ADR 0024) publishes a branch its computer uploaded, as `push` does a session's: `aidenhq publish` in the
  // computer uploads it and calls these.
  {
    tool: "publish",
    access: "write",
    fenced: true,
    description: "Push a branch of your computer's clone onto the repository under the publish rules: run `aidenhq publish <org/repo> <branch>` in your computer, which uploads the branch and calls this. A push that needs review says so: it calls code.publish_reviewed then.",
    schema: BOX_PUBLISH_SCHEMA,
  },
  // Legacy's `aidenhq apply` for the instance repository's module files: `aidenhq apply <instance repo> <branch>` uploads the branch and calls this.
  {
    tool: "apply",
    access: "destructive",
    fenced: true,
    description:
      "Land a branch of the instance repository that changes one local module (`modules/<name>/`) on its main, and pin the module at that commit: run `aidenhq apply <org/repo> <branch>` in your computer, which uploads the branch and calls this. The AI reviewer reads the module's files and the whole change from its running pin first; the branch must sit on the instance's current main.",
    schema: BOX_PUBLISH_SCHEMA,
  },
  {
    tool: "pin_module",
    access: "destructive",
    fenced: true,
    description:
      "Pin a local module at what the instance's main holds for it (a commit made straight to main, or a proposal that landed unpinned), so those files run. Nothing is committed; the AI reviewer reads the whole change from the module's running pin first.",
    schema: { type: "object", required: ["name"], properties: { name: { type: "string", description: "The local module's name (its folder under modules/)" } }, additionalProperties: false },
  },
  { tool: "publish_reviewed", access: "destructive", fenced: true, description: "code.publish for a branch whose push needs the AI reviewer (a default-branch push in the agents org, a change under .github/): `aidenhq publish` calls it.", schema: BOX_PUBLISH_SCHEMA },
] as const;

/**
 * The coding tool (`code.code_session`): granted as a read, but its call edits, commits and tests in a box across journal
 * steps and a wait of up to hours. So the watchdog counts it as a write, and owner chat is never offered it. [R:core.no-chat-suspension]
 */
export const suspends = (t: { connection: string; tool: string }): boolean => t.connection === CODE && t.tool === "code_session";
const COMPUTER_TOOLS = ["publish", "publish_reviewed", "apply"];
/** `code.publish`: pushes a branch an agent's own run uploaded from its computer (ADR 0024), so only a Codex run is offered it. */
export const fromComputer = (t: { connection: string; tool: string }): boolean => t.connection === CODE && COMPUTER_TOOLS.includes(t.tool);
/** The code tools that work in a workspace or on branches: an agent granted one is a coding agent (an Engineer). */
export const CODING_TOOLS: readonly string[] = ["code_session", "push", "push_reviewed", ...COMPUTER_TOOLS];

/** Writes the `code` connection's tool rows for a workspace (idempotent). */
export async function installCodeTools(tx: Tx, ws: WorkspaceId): Promise<void> {
  for (const t of CODE_TOOLS) {
    await tx.query(
      `insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced, review, sends) values ($1, $2, $3, $4, $5, $6, $7, 'ai', $8)
       on conflict (workspace_id, connection, tool) do update set access = excluded.access, description = excluded.description, input_schema = excluded.input_schema,
         fenced = excluded.fenced, review = 'ai', sends = excluded.sends`,
      [ws, CODE, t.tool, t.access, t.description, JSON.stringify(t.schema), t.fenced, t.access === "read" ? null : JSON.stringify({ none: "a git push or commit; no message" })],
    );
  }
}

// The owner (from the Board) or the agent that holds the session's task stops it; the checkpoint stays for `continue`.
export async function stopSandbox(tx: Tx, ws: WorkspaceId, id: SandboxId, by: Actor): Promise<void | Refusal> {
  const { rows } = await tx.query(
    `select s.state, s.task_id, t.assignee_agent_id from core.sandboxes s left join core.tasks t on t.workspace_id = s.workspace_id and t.id = s.task_id
     where s.workspace_id = $1 and s.id = $2 for update of s`,
    [ws, id],
  );
  const r = rows[0];
  if (!r) return refuse("not_found", "no such session");
  const owner = by.kind === "user" && (await tx.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner'", [ws, by.user])).rowCount === 1;
  if (!owner && !(by.kind === "agent" && r.assignee_agent_id === by.agent)) return refuse("not_allowed", "only the owner or the agent that holds the task stops its session");
  if (r.state === "exited" || r.state === "collected") return;
  await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'stopped'), updated_at = now() where workspace_id = $1 and id = $2", [ws, id]);
  await append(tx, ws, { source: "core", sourceId: `sandbox.stop_requested:${id}`, kind: "sandbox.stop_requested", actor: by, taskId: r.task_id, body: { sandbox: id } });
  await tx.query("select pg_notify('sandbox', $1)", [id]);
}

export type CodeSession = { run(a: AttemptCtx, name: string, raw: unknown): Promise<CodeResult | Refusal> };

export function codeSession(d: SessionDeps): CodeSession {
  const { store } = d;

  // Step 1: reads first (network, nothing written), then one transaction. Nothing calls the launcher: the committed row
  // is the launch intent.
  async function launch(a: AttemptCtx, name: string, args: CodeSessionArgs): Promise<{ id: SandboxId; deadline: string } | Refusal> {
    const ref = refOf(a);
    const id = sandboxIdOf(a.item, `code:${name}`);
    // A retry or successor of the work item finds the box its predecessor launched, running or not.
    const had = await store.tx((tx) => loadRow(tx, a.ws, id));
    if (had) return { id, deadline: (had.deadline_at ?? d.now()).toISOString() };
    if (!branchName(args.branch)) {
      return refuse("bad_branch", `\`${args.branch.slice(0, 100)}\` is not a branch name`);
    }
    // Authority before the first repository read: the code host's credentials serve only a granted call.
    const pre = await store.tx(async (tx) => authorize(tx, ref, { connection: CODE, tool: "code_session" }, await d.limits(tx, a.ws)));
    if (pre.kind === "refused") return refuse(pre.code, pre.why);
    const also = [...new Set(args.also ?? [])].filter((r) => r !== args.repo);
    for (const repo of [args.repo, ...also]) {
      const out = await scopeRefusal(repo, d);
      if (out) return refuse(out.code === "unavailable" ? "unavailable" : "repo_not_reachable", out.why);
    }
    let head: string, defaultBranch: string, computer: ComputerYaml;
    try {
      ({ head, defaultBranch } = await d.git.fetch(args.repo, args.base));
      const file = await d.git.readFile(args.repo, head, ".aidenhq/computer.yaml");
      const parsed = ComputerYaml.safeParse(file ? Bun.YAML.parse(file.toString("utf8")) ?? {} : {});
      if (!parsed.success) return refuse("bad_computer_yaml", `${args.repo}'s .aidenhq/computer.yaml on ${defaultBranch}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 500)}`);
      computer = parsed.data;
    } catch (e) {
      return refuse("repo_unavailable", `${args.repo} could not be read: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
    if (args.base && !(await d.git.has(args.repo, args.base))) return refuse("bad_base", `${args.base} is not a commit of ${args.repo}`);
    const foreign = args.base !== undefined && !(await d.git.reachable(args.repo, args.base));
    const branchTip = (await d.git.has(args.repo, `refs/heads/${args.branch}`)) ? await d.git.resolve(args.repo, `refs/heads/${args.branch}`) : undefined;

    const out = await store.tx(async (tx): Promise<{ id: SandboxId; deadline: string } | Refusal> => {
      const limits = await d.limits(tx, a.ws);
      const az = await authorize(tx, ref, { connection: CODE, tool: "code_session" }, limits);
      // The owner's choice as saved, read in the transaction that records the launch (never a cache that lags a switch).
      const chosen = await tx.query("select value from core.settings where workspace_id = $1 and key = 'model_provider'", [a.ws]);
      const plan = chosen.rows[0]?.value === "claude";
      if (az.kind === "refused") return refuse(az.code, az.why);
      // A base that is not the existing branch's tip would drop its commits: refused, after authority is rechecked.
      if (args.base && branchTip && branchTip !== args.base && !args.continue) return refuse("branch_exists", `\`${args.branch}\` already exists: work on it without a base, or name a new branch`);
      if (args.branch === defaultBranch && !inAgentsOrg(args.repo, d.agentsOrgs())) return refuse("default_branch", `\`${args.branch}\` is ${args.repo}'s default branch: work on a branch of this task's own`);
      let resumeFrom: { sandbox: string; checkpoint: number } | undefined;
      let prevUntrusted = false;
      // A continuation resumes the harness's own saved state, so it stays on the harness that wrote it.
      let continuedOn: SessionHarness["harness"] | undefined;
      let continuedPlan = false;
      let billedUsd = 0;
      let base = args.base ?? branchTip ?? head;
      if (args.continue) {
        // Before anything of that session is read or copied.
        const prev = await loadRow(tx, a.ws, args.continue);
        const spec = CodeSessionSpec.safeParse(prev?.spec);
        if (!prev || !spec.success || prev.task_id !== a.task || prev.agent_id !== a.agent || spec.data.repo !== args.repo || prev.state !== "collected") {
          return refuse("not_your_session", "continue names a finished session of this task, by this agent, on this repo");
        }
        // Its folder went when its task closed (reconcile removeFinished): what it pushed is on the branch.
        if (prev.purged_at) return refuse("nothing_to_continue", "that session's saved work was cleared when its task closed: start a new session on the branch");
        if (spec.data.branch !== args.branch) return refuse("continue_branch", `that session worked on \`${spec.data.branch}\`: continue it there`);
        prevUntrusted = prev.untrusted;
        continuedOn = spec.data.harness;
        continuedPlan = prev.provider === "claude";
        // What Claude Code already reported for the conversation this one resumes (its running total, billed by then).
        billedUsd = SessionResult.partial().safeParse(prev.result).data?.costUsd ?? spec.data.plan?.billedUsd ?? 0;
        base = spec.data.base;
        const n = z.object({ checkpoint: z.number().nullable() }).safeParse(prev.result).data?.checkpoint;
        // Checkpoint 0 is none: a session that saved nothing leaves nothing to resume.
        // A continuation stopped before its box saved anything resumes from the checkpoint it was itself to resume.
        const own = typeof n === "number" && n > 0 ? { sandbox: prev.id, checkpoint: n } : undefined;
        const chained = spec.data.resumeFrom && spec.data.resumeFrom.sandbox !== prev.id ? spec.data.resumeFrom : undefined;
        const from = own ?? chained;
        if (!from) return refuse("nothing_to_continue", "that session saved no work to continue: start a new session on the branch");
        if (from.sandbox !== prev.id && (await tx.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 and purged_at is not null", [a.ws, from.sandbox])).rowCount) {
          return refuse("nothing_to_continue", "that session's saved work was cleared when its task closed: start a new session on the branch");
        }
        resumeFrom = from;
      }
      const marked = (await tx.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [a.ws, a.task])).rowCount === 1;
      const untrusted = marked || prevUntrusted || foreign;
      // The plan login never goes to a box running code from outside the repository: such a session runs on OpenRouter.
      const onPlan = plan && !untrusted;
      // A plan session's saved conversation is in the login's folder, which a box off the plan won't get.
      if (continuedPlan && !onPlan) return refuse("provider_changed", "that session ran on the Claude plan, which this one can't use (the plan is off, or the task holds code from outside the repository): start a new session on the branch");
      const env = await reserveEnvelope(tx, { workItem: a.item, attempt: ref }, `code:${name}`, envelopeUsd, limits);
      if ("kind" in env) return env;
      if (foreign) await markUntrusted(tx, a.ws, a.task, `a session started at ${args.base}, outside ${args.repo}'s own branches`);
      const { rows } = await tx.query("select name, models, skills from core.agents where workspace_id = $1 and id = $2", [a.ws, a.agent]);
      const agent = z.object({ name: z.string(), models: z.unknown(), skills: z.array(z.string()) }).parse(rows[0]);
      const picked = (d.harness ?? ((g, on) => (on ? planHarness(g) : openRouterHarness(g))))({ models: agent.models }, onPlan);
      // A continuation of an OpenRouter session stays on OpenRouter: its saved state is not in the plan login's folder.
      const h = continuedOn && !continuedPlan && picked.provider === "claude" ? openRouterHarness({ models: agent.models }) : picked;
      const deadline = new Date(d.now().getTime() + (args.timeoutMin ?? 120) * 60_000);
      const spec = CodeSessionSpec.parse({
        sandbox: id, repo: args.repo, branch: args.branch, base, also, prompt: args.prompt, preamble: "", agent: agent.name,
        harness: continuedOn ?? h.harness, model: h.model, effort: h.effort, models: h.models, skills: agent.skills,
        computer, computerFrom: head, declared: declaredEvidence(computer), deadlineAt: deadline.toISOString(),
        ...(resumeFrom ? { resumeFrom } : {}), kernelUrl: d.boxUrl, ...(h.provider === "claude" ? { plan: { budgetUsd: envelopeUsd, ...(continuedPlan && billedUsd > 0 ? { billedUsd } : {}) } } : {}),
      });
      await tx.query(
        // The repo's newest ready image built on today's computer image, whatever its key: the runner reruns setup when its
        // cache-key files differ. A repo image of an older base is never chosen (the base may carry a fix), nor one for a repo
        // that no longer declares setup.
        `insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, wait, spec, envelope, untrusted, deadline_at, provider, image)
         values ($1, $2, 'session', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 (select image from core.repo_images where workspace_id = $1 and repo = $13 and state = 'ready' and base_image = $14 order by built_at desc limit 1))
         on conflict do nothing`,
        [a.ws, id, a.item, a.attempt, a.agent, a.task, `${a.origKey}:sandbox:${id}`, JSON.stringify(spec), env.id, untrusted, deadline, h.provider, computer.setup ? args.repo : null, d.baseImage()],
      );
      await append(tx, a.ws, { source: "core", sourceId: `sandbox.requested:${id}`, kind: "sandbox.requested", actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, taskId: a.task, body: { sandbox: id, repo: args.repo, branch: args.branch, untrusted } });
      await tx.query("select pg_notify('sandbox', $1)", [id]);
      return { id, deadline: deadline.toISOString() };
    });
    return out;
  }

  // Step 3: the result, read once. Files come from the launcher before the transaction; a replay reads the stored result.
  async function collect(a: AttemptCtx, name: string, id: SandboxId): Promise<CodeResult | Refusal> {
    const ref = refOf(a);
    // The attempt still holds the task, with the grant and connection as at launch: a revocation while the box ran
    // withholds its result, stored or not.
    const allowed = async (tx: Tx): Promise<Refusal | undefined> => {
      if (!(await holds(tx, ref))) return refuse("stale_authority", "this attempt no longer holds the task");
      // The spend gate is for new calls: a result already paid for is collected at any spend.
      const az = await authorize(tx, ref, { connection: CODE, tool: "code_session" }, { ...(await d.limits(tx, a.ws)), dayUsd: Infinity, monthUsd: Infinity, taskUsd: Infinity });
      return az.kind === "refused" ? refuse(az.code, az.why) : undefined;
    };
    // Evidence is read for the state the row was in; a box that exits while that read runs is read again, once exited.
    for (;;) {
      const out = await collectOnce(a, name, id, allowed);
      if (out !== EXITED_MEANWHILE) return out;
    }
  }

  async function collectOnce(a: AttemptCtx, name: string, id: SandboxId, allowed: (tx: Tx) => Promise<Refusal | undefined>): Promise<CodeResult | Refusal | typeof EXITED_MEANWHILE> {
    const first = await store.tx(async (tx) => (await allowed(tx)) ?? (await loadRow(tx, a.ws, id)) ?? refuse("lost", "the session's record is gone"));
    if ("kind" in first) return first;
    if (first.code_result) return CodeResult.parse(first.code_result);
    const files = first.state === "exited" ? await evidenceFiles(id, first.result) : [];
    // The box went unobserved past both waits: the latest checkpoint the launcher can still show, if it answers.
    const lostCheckpoint = first.state === "exited" ? null : ((await d.launcher.result(id).catch(() => undefined))?.checkpoint?.n ?? null);
    return store.tx(async (tx): Promise<CodeResult | Refusal | typeof EXITED_MEANWHILE> => {
      const no = await allowed(tx);
      if (no) return no;
      const row = await loadRow(tx, a.ws, id, true);
      if (!row) return refuse("lost", "the session's record is gone");
      if (row.code_result) return CodeResult.parse(row.code_result);
      if (row.state === "exited" && first.state !== "exited") return EXITED_MEANWHILE;
      // A record its box refused ended as a fault (reconcile.ts): that is the result, never a second failure to read it.
      const read = CodeSessionSpec.safeParse(row.spec);
      if (!read.success) {
        if (row.envelope) await closeEnvelope(tx, { ws: a.ws, id: row.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
        // Collected like any ended session, so its folder is purged once its task closes.
        await tx.query("update core.sandboxes set state = 'collected', status = 'failed', updated_at = now() where workspace_id = $1 and id = $2 and state = 'exited'", [a.ws, id]);
        return refuse("invalid_spec", `the session's record is one its computer refuses: ${read.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ").slice(0, 300)}`);
      }
      const spec = read.data;
      let result: SessionResult | Synthesized;
      if (row.state === "exited") result = completionOf(row.result);
      else {
        result = { exit: "lost", why: "unobserved", checkpoint: lostCheckpoint };
        await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), result = $3, ended_at = now() where workspace_id = $1 and id = $2", [a.ws, id, JSON.stringify(result)]);
        if (row.envelope) await closeEnvelope(tx, { ws: a.ws, id: row.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
      }
      // A box stopped at its deadline timed out, whoever wrote its result.
      const status = row.stop_reason === "deadline" && result.exit === "stopped" ? "timed_out" : codeStatus(result, spec.declared);
      const ids = files.length ? await attachOnce({ tx, ws: a.ws }, a.task, files.map((f) => f.file), { key: a.effectKey(`code:${name}:collect`), item: a.item, by: { kind: "agent", agent: a.agent, attempt: a.attempt } }) : [];
      const logOf = (name: string) => ids[files.findIndex((f) => f.log === name)] ?? "";
      const done = "commits" in result ? result : undefined;
      const cost = await tx.query(
        "select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::float8 as usd from core.spend where workspace_id = $1 and parent_id = $2",
        [a.ws, row.envelope],
      );
      const code: CodeResult = {
        session: id, status, repo: spec.repo, branch: spec.branch, base: spec.base, head: done?.head ?? null, commits: done?.commits ?? 0,
        diffstat: done?.diffstat ?? { files: 0, added: 0, removed: 0 }, summary: [done?.final, done ? done.why : "why" in result ? whyText(result) : null].filter((t, i, all): t is string => !!t && all.indexOf(t) === i).join("; ").slice(0, SUMMARY_MAX),
        evidence: (done?.evidence ?? []).map((e) => ({ name: e.name, ok: e.exitCode === 0 && e.at === done?.head, ms: e.ms, attachment: logOf(e.name) })),
        screenshots: files.flatMap((f, i) => (f.shot && ids[i] ? [ids[i]] : [])),
        costUsd: Number(cost.rows[0]?.usd ?? 0), relaunches: row.relaunches, steered: done?.steered ?? [], provider: row.provider,
      };
      await tx.query("update core.sandboxes set state = 'collected', status = $3, code_result = $4, updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id, status, JSON.stringify(code)]);
      await append(tx, a.ws, { source: "core", sourceId: `sandbox.collected:${id}`, kind: "sandbox.collected", actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, taskId: a.task, body: { sandbox: id, status } });
      await tx.query("select pg_notify('sandbox', $1)", [id]);
      return code;
    });
  }

  // Each evidence's output as a text file, and the screenshots it names, read from the run's folder.
  // Each entry keeps which evidence it is (`log`) or whether it is a screenshot, so ids map back by position, never by name.
  type EvidenceFile = { file: { name: string; mime: string; bytes: Uint8Array }; shot: boolean; log?: string };
  async function evidenceFiles(id: SandboxId, raw: unknown): Promise<EvidenceFile[]> {
    const r = SessionResult.safeParse(raw);
    if (!r.success) return [];
    const out: EvidenceFile[] = [];
    let total = 0;
    for (const e of r.data.evidence) {
      out.push({ file: { name: `evidence-${e.name}.txt`, mime: "text/plain", bytes: new TextEncoder().encode(`$ ${e.command}\n(exit ${e.exitCode} at ${e.at}, ${e.ms} ms)\n\n${e.output}`) }, shot: false, log: e.name });
      for (const f of e.files) {
        // A launcher that fails throws, so the step retries; only a file that is gone or too large is left out.
        const bytes = total < COLLECT_MAX ? await d.launcher.file(id, f, Math.min(ATTACH_MAX, COLLECT_MAX - total)) : undefined;
        total += bytes?.byteLength ?? 0;
        if (bytes) out.push({ file: { name: f.split("/").at(-1) ?? f, mime: f.endsWith(".png") ? "image/png" : "application/octet-stream", bytes }, shot: e.name === "screenshots" });
      }
    }
    return out;
  }

  return {
    async run(a, name, raw) {
      const args = CodeSessionArgs.safeParse(raw);
      if (!args.success) return refuse("bad_args", args.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 500));
      const launched = Launched.parse(await a.step(`code:${name}:launch`, async () => launch(a, name, args.data)));
      if ("kind" in launched) return launched;
      const { id } = launched;
      const deadline = new Date(launched.deadline);
      const first = await a.waitOn(id, { kind: "sandbox", expiresAt: new Date(deadline.getTime() + LATE_MS), schema: Exited });
      if (first === "expired") {
        // The box outlived its deadline and grace: ask it to stop, and wait once more on a wait of its own (an expiry is
        // the first wait's result for good). A box that already exited needs no second wait.
        const late = Late.parse(
          await a.step(`code:${name}:deadline`, () =>
            store.tx(async (tx) => {
              const row = await loadRow(tx, a.ws, id, true);
              if (!row || row.state === "exited" || row.state === "collected") return { late: false };
              await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), wait = $3, updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id, `${a.origKey}:sandbox:${id}:late`]);
              await tx.query("select pg_notify('sandbox', $1)", [id]);
              return { late: true };
            }),
          ),
        );
        if (late.late) await a.waitOn(`${id}:late`, { kind: "sandbox", expiresAt: new Date(deadline.getTime() + LATE_MS + STOP_WAIT_MS), schema: Exited });
      }
      const got = Collected.parse(await a.step(`code:${name}:collect`, async () => collect(a, name, id)));
      return got;
    },
  };
}

function completionOf(raw: unknown): SessionResult | Synthesized {
  const r = SessionResult.safeParse(raw);
  if (r.success) return r.data;
  const s = z
    .union([
      z.object({ exit: z.literal("lost"), why: z.enum(["missing", "no_result", "no_computer", "unobserved", "claude_signed_out", "untrusted", "invalid_spec"]), checkpoint: z.number().nullable() }),
      z.object({ exit: z.literal("harness_failed"), why: z.literal("oom"), checkpoint: z.number().nullable(), top: z.array(z.string()).optional() }),
      z.object({ exit: z.literal("stopped"), checkpoint: z.number().nullable() }),
    ])
    .safeParse(raw);
  return s.success ? s.data : { exit: "lost", why: "no_result", checkpoint: null };
}

export type { Completion };
