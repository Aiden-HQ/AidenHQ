import { Routine } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append } from "../events/index.ts";
import { effectKey } from "../engine/index.ts";
import { CODE, SandboxId, refuse, type Actor, type Refusal, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { isOwner } from "../identity/index.ts";
import { AGENT_NEW_SCHEMA } from "./simple-agent.ts";

// The `code` connection's tool table, an agent box's provenance and stop, and the names a box's id and branch may take.

export { CODE };
// Stable across retries, contract successors and every restart: it comes from the work item and the step, never the run.
export const sandboxIdOf = (workItem: string, step: string): SandboxId => SandboxId.parse(`sbx_${effectKey(workItem, step).slice(0, 24)}`);
// A branch name git accepts and that no option or ref trick can hide in.
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))[A-Za-z0-9._/-]+(?<![/.])$/;
/** A branch name a publish may name: one git accepts, no longer than 200, and no option or ref trick. */
export const branchName = (b: string) => b.length <= 200 && BRANCH.test(b) && b !== "HEAD" && Bun.spawnSync(["git", "check-ref-format", "--branch", b]).exitCode === 0;

// Task-wide provenance: once a task's code came from outside the repository, every later run on it is untrusted.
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
// A routine_def's routine, from the manifest's own routine schema, so a strict client keeps every field it may send; its agent is the caller.
const { $schema: _routineDraft, ...ROUTINE_SCHEMA } = z.toJSONSchema(Routine.omit({ agent: true }), { io: "input", unrepresentable: "any" });
const LIBRARY_SCHEMA = {
  type: "object",
  required: ["changes", "why"],
  properties: {
    changes: {
      type: "array",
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
          key: { type: "string", description: "routine_def: the routine's key; an existing bare library routine, or an existing routine named by its full <your key>-<key>, is edited in place, while a new routine is saved as <your key>-<key>" },
          routine: { ...ROUTINE_SCHEMA, description: "routine_def: the routine's manifest entry; its agent is you" },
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
// `code_session` is an authority grant with no executor.
const CODE_TOOLS = [
  {
    tool: "code_session",
    access: "read",
    fenced: true,
    description: "Not a callable tool: a grant. It lets the agent's computer run modules' box ops (a design pass's sign-in) and open app sessions in its browser.",
    schema: { type: "object", properties: {}, additionalProperties: false },
  },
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
      "Change your own skills and routines: `changes` is a list of skill / skills / routine_def changes, `why` the evidence. An empty list migrates a legacy-only library (`module.yaml` to `manifest.yaml`) and is refused when there is nothing to migrate. An existing bare library routine you own is edited in place; a new routine is saved as `<your key>-<key>`; a routine your own module already declares is edited in that module. It becomes a commit on the instance's local module that the AI reviewer reads first (with everything else the module would run that its running pin lacks), and the module is pinned at it once it lands (a change that did not take effect says so).",
    schema: LIBRARY_SCHEMA,
  },
  {
    tool: "agent_new",
    access: "destructive",
    // Only on the owner's own request; it answers in the kernel's words, so it is not fenced.
    needsOwner: true,
    fenced: false,
    description:
      "Make the owner a new agent from the sentence they just wrote: one that reads and reports, on a schedule or when asked, and changes nothing. It joins the team in under a minute, runs once at once and reports in its own chat. The answer is what to tell them. One message makes one agent. For an agent that writes somewhere, or needs code, an app or a page, use the Agent Architect.",
    schema: AGENT_NEW_SCHEMA,
  },
  // An agent's own run (ADR 0024) publishes a branch its computer uploaded: `aidenhq publish` in the computer uploads it and calls these.
  {
    tool: "publish",
    access: "write",
    fenced: true,
    description: "Push a branch of your computer's clone onto the repository under the publish rules: run `aidenhq publish <org/repo> <branch>` in your computer, which uploads the branch and calls this. A push that needs review says so: it calls code.publish_reviewed then.",
    schema: BOX_PUBLISH_SCHEMA,
  },
  // `aidenhq apply` for the instance repository's module files: `aidenhq apply <instance repo> <branch>` uploads the branch and calls this.
  {
    tool: "apply",
    access: "destructive",
    fenced: true,
    description:
      "Land a branch of the instance repository on its main: one local module (`modules/<name>/`), which is pinned at that commit; the deletions-only removal of one complete local module folder (`modules/<name>/`, every file including `PLAN.md`, only while the module is off in core and not the library or a non-local module), which lands one commit with no pin; or the deletions-only retirement of dead top-level `agents/<key>.md` rules for keys not claimed by an enabled, module-owned or team-member agent row (a plain disabled legacy row with no module or template does not claim its key) and not declared by a local module manifest, which lands one commit with no pin. Run `aidenhq apply <org/repo> <branch>` in your computer, which uploads the branch and calls this. The AI reviewer reads the module's files and whole change from its running pin, or the removals, first; the branch must sit on the instance's current main.",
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

/** `code.code_session`: an authority grant with no executor, so no run is ever offered it as a tool. */
export const grantOnly = (t: { connection: string; tool: string }): boolean => t.connection === CODE && t.tool === "code_session";
const COMPUTER_TOOLS = ["publish", "publish_reviewed", "apply"];
/** `code.publish`: pushes a branch an agent's own run uploaded from its computer (ADR 0024), so only a Codex run is offered it. */
export const fromComputer = (t: { connection: string; tool: string }): boolean => t.connection === CODE && COMPUTER_TOOLS.includes(t.tool);
/** The code tools that work in a workspace or on branches: an agent granted one is a coding agent (an Engineer). */
export const CODING_TOOLS: readonly string[] = ["code_session", ...COMPUTER_TOOLS];

/** Writes the `code` connection's tool rows for a workspace (idempotent); a tool no longer declared loses its row and grants. */
export async function installCodeTools(tx: Tx, ws: WorkspaceId): Promise<void> {
  const tools = CODE_TOOLS.map((t) => t.tool);
  await tx.query("delete from core.grants where workspace_id = $1 and connection = $2 and not (tool = any($3))", [ws, CODE, tools]);
  await tx.query("delete from core.tools where workspace_id = $1 and connection = $2 and not (tool = any($3))", [ws, CODE, tools]);
  const sends = JSON.stringify({ none: "a git push or commit; no message" });
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends)
     select $1, $2, t.tool, t.access, t.needs_owner, t.description, t.input_schema::jsonb, t.fenced, 'ai', case when t.access = 'read' then null else $8::jsonb end
       from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $9::boolean[]) as t(tool, access, description, input_schema, fenced, needs_owner)
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = excluded.needs_owner, description = excluded.description, input_schema = excluded.input_schema,
       fenced = excluded.fenced, review = 'ai', sends = excluded.sends`,
    [ws, CODE, CODE_TOOLS.map((t) => t.tool), CODE_TOOLS.map((t) => t.access), CODE_TOOLS.map((t) => t.description), CODE_TOOLS.map((t) => JSON.stringify(t.schema)), CODE_TOOLS.map((t) => t.fenced), sends, CODE_TOOLS.map((t) => "needsOwner" in t)],
  );
}

// The owner (from the Board) or the agent that holds the box's task stops it.
export async function stopSandbox(tx: Tx, ws: WorkspaceId, id: SandboxId, by: Actor): Promise<void | Refusal> {
  const { rows } = await tx.query(
    `select s.state, s.task_id, t.assignee_agent_id from core.sandboxes s left join core.tasks t on t.workspace_id = s.workspace_id and t.id = s.task_id
     where s.workspace_id = $1 and s.id = $2 for update of s`,
    [ws, id],
  );
  const r = rows[0];
  if (!r) return refuse("not_found", "no such computer");
  const owner = by.kind === "user" && (await isOwner(tx, ws, by.user));
  if (!owner && !(by.kind === "agent" && r.assignee_agent_id === by.agent)) return refuse("not_allowed", "only the owner or the agent that holds the task stops its computer");
  if (r.state === "exited" || r.state === "collected") return;
  await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'stopped'), updated_at = now() where workspace_id = $1 and id = $2", [ws, id]);
  await append(tx, ws, { source: "core", sourceId: `sandbox.stop_requested:${id}`, kind: "sandbox.stop_requested", actor: by, taskId: r.task_id, body: { sandbox: id } });
  await tx.query("select pg_notify('sandbox', $1)", [id]);
}
