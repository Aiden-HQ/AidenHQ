// A task a module files for an agent (POST /v1/tasks, role kernel.tasks): a background workflow's fixed text (a Dependabot PR to
// handle, a UI head to review, a decision for the agent that asked), never an agent's or a person's words. The kernel creates it
// with the owner's client, assigned to the agent holding the role the module names (grants `roles`: never an agent's key) or
// to an agent by id (the asker of a task, which the module read from the task),
// marked as the module's (`<!-- aidenhq-module:<module> -->`, which the dispatch module reads as a module's request, not the
// owner's; `quiet`: filed in the backlog, a holder for records that wakes nobody) and keyed by the module's `source` (`<!-- source:<source> -->`, Paperclip idempotency key pw-<sha256>): filing the
// same source twice is one task. Its assignment wakes the agent (wakes.ts): no comment is needed to start it. The module
// closes its own tasks (POST /v1/tasks/:task/close) when their work is moot, notes on them (POST /v1/tasks/:task/comment, once per
// effect `key`) and lists them by source (GET /v1/tasks?source=) so a sweep with no id in hand finds the ones it filed. A task is
// this module's when it carries this module's marker and no other module's and no agent made it, or when one of the module's own
// agents made it (the control plane's `createdByAgentId`, whose grants row names the module): a module's code works the tasks
// its agents filed (Intake's service notes on and closes its agent's owner tasks). `owner: true` files the task for the owner.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { neutral, type Api } from "./channels.ts";
import type { PluginPost } from "./outcomes.ts";
import { agentPaused } from "../sdk/src/agent-paused.ts";

/** The marker of a task a module filed (dispatch thread.ts reads it). */
export const MODULE_TASK = (module: string) => `<!-- aidenhq-module:${module} -->`;
const SOURCE = /^[\w.:/@#-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The only source family a module lists, and the one the release train's sweep owns: a release's commit. */
export const RELEASE_SOURCE = "release:instance:";
const RELEASE_MARK = /<!--\s*source:(release:instance:[0-9a-f]{40})\s*-->/;
/** Any source marker, whatever its family (modtasks.ts `file()` writes one; a task may carry text like anyone's). */
const SOURCE_TAG = /<!--\s*source:(\S+)\s*-->/g;
/** Every module marker on a description (`file()` writes one; a task's text may hold more, from anyone). */
const MODULE_MARK = /<!--\s*aidenhq-module:([\w-]+)\s*-->/g;
/** The code host owns the release train's source family; no other module lists or sweeps it. */
const RELEASE_MODULE = "github";

/**
 * Whether the task is this module's, generically: it carries this module's marker and no other module's. A task with a second
 * module's marker is that other module's too, so neither module may close it as its own (a marker anyone can type, so the
 * control plane's `createdByAgentId` is checked beside it).
 */
function ownTask(module: string, description: string) {
  const marks = [...description.matchAll(MODULE_MARK)].map((m) => m[1]);
  return marks.length > 0 && marks.every((m) => m === module);
}

/**
 * The release family's marker is the task's only source marker: a task that also carries another family's (`<!-- source:x -->`)
 * is one the train doesn't own, whatever else its text says, and is neither listed nor closed by it.
 */
function releaseOnly(description: string) {
  const marks = [...description.matchAll(SOURCE_TAG)].map((m) => m[1]);
  return marks.length === 1 && RELEASE_MARK.test(description);
}

export class TaskError extends Error {
  name = "TaskError";
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function createModuleTasks({ db, owner, agents, plugin, rubric, log = () => {} }: {
  db: DatabaseSync;
  owner: Api;
  /** The grants table's agents, by Paperclip id: their roles and the module that declares them. */
  agents: () => Record<string, { roles?: string[]; module?: string } | undefined>;
  /** The kernel's post action, as a card's agent (outcomes.ts): skips the control plane's reopen, so a closed card stays closed. */
  plugin: () => PluginPost;
  /** Files the rubric of a task the module filed (checks.ts rubric), as that module. */
  rubric?: (task: { id: string; identifier?: string }, module: string, b: { rubric: string[]; deliverable: unknown }) => Promise<void>;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  db.exec("DROP TABLE IF EXISTS graded_tasks");
  // Who filed each task (admission.ts reads it): a module's task carries no platform authority, whatever role it went to. A
  // module's row keeps the source it filed under: a module's job tool (jobtools.ts createModuleTool) reads it there, never from
  // the task's text, which its assignee may edit.
  db.exec("CREATE TABLE IF NOT EXISTS task_filers (task TEXT PRIMARY KEY, filer TEXT NOT NULL)");
  if (!(db.prepare("PRAGMA table_info(task_filers)").all() as { name: string }[]).some((c) => c.name === "source")) db.exec("ALTER TABLE task_filers ADD COLUMN source TEXT");
  // A task whose jobs run outside code (ship's task for a fork's PR): its jobs get no GitHub token (jobtools.ts gitToken).
  // Ship must say which: an absent flag is untrusted, so a Ship older than the flag (one still running during an apply) files
  // token-free tasks rather than trusted ones (owner, 2026-11-29; the finding on the apply window).
  if (!(db.prepare("PRAGMA table_info(task_filers)").all() as { name: string }[]).some((c) => c.name === "untrusted")) {
    db.exec("ALTER TABLE task_filers ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0");
    // Ship's tasks filed before the mark can't say which PRs are forks: all of them stay token-free, as every job was before.
    db.exec("UPDATE task_filers SET untrusted = 1 WHERE filer = 'module:ship'");
  }
  /** The module's own agents (grants rows that name it), in the table's order. */
  const ownAgents = (module: string) => Object.entries(agents()).filter(([, g]) => g?.module === module).map(([id]) => id);
  /** Whether the task is this module's: it filed it (its marker, and no agent made it), or one of its own agents made it. */
  const mine = (module: string, i: { createdByAgentId?: unknown; description?: unknown }) =>
    i.createdByAgentId ? agents()[String(i.createdByAgentId)]?.module === module : ownTask(module, String(i.description ?? ""));
  /**
   * Close a task this module filed or one of its agents made: done or cancelled, with one line why. The line carries
   * the kernel's tag (wakes.ts SELF_TAG), so it wakes nobody and is never read as the owner's words.
   */
  async function close(module: string, id: string, b: { status?: unknown; body?: unknown }) {
    const body = typeof b.body === "string" ? neutral(b.body).trim().slice(0, 2000) : "";
    if (!UUID.test(id) || !["done", "cancelled"].includes(String(b.status)) || !body) throw new TaskError(400, "send {status: done|cancelled, body}");
    const r = await owner("GET", `/api/issues/${encodeURIComponent(id)}`);
    if (r.status !== 200) throw new TaskError(404, `no task ${id}`);
    if (!mine(module, r.json)) throw new TaskError(403, `${r.json.identifier ?? id} isn't a task ${module} or its agents filed`);
    if (["done", "cancelled"].includes(r.json.status)) return { status: String(r.json.status), already: true };
    const u = await owner("PATCH", `/api/issues/${encodeURIComponent(id)}`, { status: b.status, comment: `${body}\n\n<!-- aidenhq:job=${module.replace(/[^\w-]/g, "")} kind=status -->` });
    if (u.status >= 300) throw new TaskError(502, `the control plane answered ${u.status}`);
    log("module task closed", { module, task: r.json.identifier, status: b.status });
    return { status: String(b.status), already: false };
  }

  /**
   * A comment on a task this module filed or one of its agents made, through the kernel's post path: it carries the kernel's tag
   * (SELF_TAG: it wakes nobody) and skips the control plane's reopen, so a card its delegator closed stays closed. It posts as
   * the task's agent; on an owner's task, as the agent that made it (else through the owner's client with the kernel's tag). A card keeps its first words
   * and takes each later reason here while it is open, so one card stays the record of one escalation. With `key`, once: a
   * comment already marked `<!-- effect:<key> -->` makes a retry of a lost answer a no-op.
   */
  async function comment(module: string, id: string, b: { body?: unknown; key?: unknown }) {
    const text = typeof b.body === "string" ? neutral(b.body).trim().slice(0, 2000) : "";
    if (!UUID.test(id) || !text || (b.key !== undefined && (typeof b.key !== "string" || !SOURCE.test(b.key)))) throw new TaskError(400, "send {body, key?}");
    const r = await owner("GET", `/api/issues/${encodeURIComponent(id)}`);
    if (r.status !== 200) throw new TaskError(404, `no task ${id}`);
    if (!mine(module, r.json)) throw new TaskError(403, `${r.json.identifier ?? id} isn't a task ${module} or its agents filed`);
    if (["done", "cancelled"].includes(String(r.json.status))) return { comment: "", already: true };
    const effect = b.key ? `<!-- effect:${b.key} -->` : "";
    if (effect) {
      const c = await owner("GET", `/api/issues/${encodeURIComponent(id)}/comments`);
      if (c.status !== 200 || !Array.isArray(c.json)) throw new TaskError(502, `the control plane answered ${c.status} for the task's comments`);
      if ((c.json as { body?: unknown }[]).some((x) => String(x.body ?? "").includes(effect))) return { comment: "", duplicate: true };
    }
    const assignee = String(r.json.assigneeAgentId ?? ""), creator = String(r.json.createdByAgentId ?? "");
    const body = effect ? `${text}\n\n${effect}` : text;
    if (!UUID.test(assignee) && !UUID.test(creator)) {
      // An owner's task the module itself filed: no agent to post as, so it is noted through the owner's client with the kernel's
      // tag, as close() writes its line (it wakes nobody and is never read as the owner's words).
      const u = await owner("PATCH", `/api/issues/${encodeURIComponent(id)}`, { comment: `${body}\n\n<!-- aidenhq:job=${module.replace(/[^\w-]/g, "")} kind=comment -->` });
      if (u.status >= 300) throw new TaskError(502, `the control plane answered ${u.status}`);
      log("module task commented", { module, task: r.json.identifier });
      return { comment: String(u.json?.comment?.id ?? "") };
    }
    const [agent, scope] = UUID.test(assignee) ? [assignee, "own"] : [creator, "created"];
    const posted = await plugin().post(agent, { issueId: id, body, scope, tag: `<!-- aidenhq:job=${id} kind=comment -->` });
    if (posted.status >= 300 || posted.data?.refused || !posted.data?.comment) throw new TaskError(502, `the control plane refused the comment: ${posted.data?.refused ?? posted.status}`);
    log("module task commented", { module, task: r.json.identifier });
    return { comment: String(posted.data.comment) };
  }

  /**
   * The open tasks of a source family, for a sweep that has no id in hand: one of the module's own (`<module>:…`, the design
   * module's `design:pass:`), the release train's `release:instance:` for the code host (its stranded bumps), or any other family
   * limited to the tasks the module's own agents made (Intake's service finds its agent's open owner tasks by their markers). The
   * control plane's listing matches the source text; each row is checked again here (the module's marker and the kernel's record
   * that this module filed it under that family, or the agent that made it), so a task that merely mentions the family, or that
   * another module or agent made, is never returned. No module reads another's tasks this way.
   */
  async function list(module: string, source: string) {
    const release = module === RELEASE_MODULE && source === RELEASE_SOURCE;
    if (!SOURCE.test(source)) throw new TaskError(400, `source: a source family (${module}:…, or one your agents file under)`);
    // Another family: only the tasks the module's own agents made.
    const agentsOnly = !release && !source.startsWith(`${module}:`);
    // A module's own family is the kernel's filing record (task_filers: who filed it, under which source), never the task's
    // editable text; the release train's tasks predate that record, so their markers decide.
    const filed = db.prepare("SELECT source FROM task_filers WHERE task = ? AND filer = ?");
    const own = (id: string, description: string, creator: unknown) => {
      if (agentsOnly) return creator && agents()[String(creator)]?.module === module ? [...description.matchAll(SOURCE_TAG)].map((m) => m[1]!).find((x) => x.startsWith(source)) : undefined;
      if (release) return releaseOnly(description) ? RELEASE_MARK.exec(description)?.[1] : undefined;
      const s = (filed.get(id, `module:${module}`) as { source: string | null } | undefined)?.source;
      return s?.startsWith(source) ? s : undefined;
    };
    const companies = await owner("GET", "/api/companies");
    if (companies.status !== 200 || !Array.isArray(companies.json)) throw new TaskError(502, `the control plane answered ${companies.status} for its companies`);
    const tasks: { id: string; identifier: string; status: string; createdAt: string; source: string }[] = [];
    for (const c of companies.json as { id?: unknown }[]) {
      const q = new URLSearchParams({ q: source, status: "backlog,todo,in_progress,in_review,blocked", limit: "200", excludeRoutineExecutions: "true" });
      const r = await owner("GET", `/api/companies/${encodeURIComponent(String(c.id ?? ""))}/issues?${q}`);
      if (r.status !== 200 || !Array.isArray(r.json)) throw new TaskError(502, `the control plane answered ${r.status} for a company's issues`);
      for (const i of r.json as { id?: unknown; identifier?: unknown; status?: unknown; createdAt?: unknown; description?: unknown; createdByAgentId?: unknown }[]) {
        const description = String(i.description ?? "");
        const found = agentsOnly || ownTask(module, description) ? own(String(i.id ?? ""), description, i.createdByAgentId) : undefined;
        if (!found) continue;
        tasks.push({ id: String(i.id ?? ""), identifier: String(i.identifier ?? ""), status: String(i.status ?? ""), createdAt: String(i.createdAt ?? ""), source: found });
      }
    }
    return { tasks: tasks.filter((t) => t.id) };
  }

  async function file(module: string, b: { title?: unknown; description?: unknown; role?: unknown; agent?: unknown; owner?: unknown; labels?: unknown; source?: unknown; parent?: unknown; deliverable?: unknown; rubric?: unknown; quiet?: unknown; untrusted?: unknown }) {
    const title = typeof b.title === "string" ? neutral(b.title).trim().slice(0, 200) : "";
    const description = typeof b.description === "string" ? neutral(b.description).trim().slice(0, 20_000) : "";
    const by = [b.role !== undefined && "role", b.agent !== undefined && "agent", b.owner !== undefined && "owner"].filter(Boolean);
    if (!title || !description || by.length !== 1 || (b.role !== undefined && typeof b.role !== "string") || (b.agent !== undefined && typeof b.agent !== "string") || (b.owner !== undefined && b.owner !== true) || typeof b.source !== "string" || !SOURCE.test(b.source)) throw new TaskError(400, "send {title, description, role | agent | owner: true, source, labels?, parent?, deliverable?, rubric?, quiet?, untrusted?}");
    if (b.labels !== undefined && !(Array.isArray(b.labels) && b.labels.length <= 10 && b.labels.every((l) => typeof l === "string" && /^[\w-]{1,60}$/.test(l)))) throw new TaskError(400, "labels are at most 10 label names");
    if (b.quiet !== undefined && typeof b.quiet !== "boolean") throw new TaskError(400, "quiet is true or false");
    if (b.untrusted !== undefined && typeof b.untrusted !== "boolean") throw new TaskError(400, "untrusted is true or false");
    // Ship's trust decision is recorded with the task, never defaulted: a Ship that doesn't say (one from before the flag, mid-apply)
    // files an untrusted task, so its jobs get no GitHub token (jobtools.ts gitToken).
    const untrusted = b.untrusted === true || (module === "ship" && b.untrusted !== false);
    // A rubric goes with its deliverable: both or neither (grading checks their contents).
    const graded = b.deliverable !== undefined || b.rubric !== undefined;
    if (graded && (b.owner || !(b.deliverable && typeof b.deliverable === "object" && Array.isArray(b.rubric) && b.rubric.every((c) => typeof c === "string")))) throw new TaskError(400, "deliverable {kind, ref} and rubric [criteria] go together, on an agent's task");
    if (b.parent !== undefined && (typeof b.parent !== "string" || !UUID.test(b.parent))) throw new TaskError(400, "parent is a task id");
    const role = String(b.role ?? "");
    // The first agent holding the role, in the grants table's order (setup writes it in the compiled order): one per role. Or
    // a named agent (by Paperclip id: a task's asker), which must be in the grants table. An owner's task goes in the company of
    // the module's first agent, held by the company's default responsible user (as tasks-mcp's task_create holds an owner's task).
    const agent = by[0] === "role" ? Object.entries(agents()).find(([, g]) => (g?.roles ?? []).includes(role))?.[0] : by[0] === "agent" ? (agents()[String(b.agent)] ? String(b.agent) : undefined) : ownAgents(module)[0];
    if (!agent) throw new TaskError(409, by[0] === "role" ? `no agent holds the role ${role}` : by[0] === "agent" ? `no agent ${String(b.agent).slice(0, 60)}` : `module ${module} has no agent whose company holds the owner's task`);
    const a = await owner("GET", `/api/agents/${encodeURIComponent(agent)}`);
    if (a.status !== 200 || !a.json?.companyId) throw new TaskError(502, `the control plane answered ${a.status} for the agent`);
    if (!b.owner && agentPaused(a.json)) throw new TaskError(409, `${role || "the"} agent ${agent} is paused`);
    const company = String(a.json.companyId);
    let holder: { assigneeAgentId: string | null; assigneeUserId: string | null } = { assigneeAgentId: agent, assigneeUserId: null };
    if (b.owner) {
      const c = await owner("GET", `/api/companies/${encodeURIComponent(company)}`);
      const user = c.status === 200 ? String(c.json?.defaultResponsibleUserId ?? "") : "";
      if (!user) throw new TaskError(502, `the control plane names no owner for the company (${c.status})`);
      holder = { assigneeAgentId: null, assigneeUserId: user };
    }
    let labelIds: string[] = [];
    if (Array.isArray(b.labels) && b.labels.length) {
      const l = await owner("GET", `/api/companies/${encodeURIComponent(company)}/labels`);
      if (l.status !== 200 || !Array.isArray(l.json)) throw new TaskError(502, `the control plane answered ${l.status} for its labels`);
      const ids = new Map((l.json as { id?: unknown; name?: unknown }[]).map((x) => [String(x.name), String(x.id)]));
      const missing = (b.labels as string[]).filter((n) => !ids.has(n));
      if (missing.length) throw new TaskError(400, `unknown labels: ${missing.join(", ")} (setup creates a module's labels)`);
      labelIds = (b.labels as string[]).map((n) => ids.get(n)!);
    }
    const r = await owner("POST", `/api/companies/${encodeURIComponent(company)}/issues`, {
      title, description: `${description}\n\n<!-- source:${b.source} -->\n${MODULE_TASK(module)}`, status: b.quiet ? "backlog" : "todo", priority: "medium",
      ...holder, allowDuplicate: true, ...(b.parent ? { parentId: b.parent } : {}), ...(labelIds.length ? { labelIds } : {}),
      // A task with a rubric is keyed by its module too, so another module's source can never hit it.
      idempotencyKey: `pw-${createHash("sha256").update(graded ? `${module}\0${b.source}` : b.source).digest("hex").slice(0, 32)}`,
    });
    if (r.status >= 300 || !r.json?.id) throw new TaskError(502, `the control plane answered ${r.status}`);
    // A dedup hit records the filing too when this module made the task (its marker, no agent): a filing whose first answer was
    // lost before the row was written is recorded on its retry.
    if (!r.json.deduplicated || (!r.json.createdByAgentId && ownTask(module, String(r.json.description ?? "")))) db.prepare("INSERT OR IGNORE INTO task_filers (task, filer, source, untrusted) VALUES (?, ?, ?, ?)").run(String(r.json.id), `module:${module}`, b.source, untrusted ? 1 : 0);
    // The rubric module records its filer (this module, the kernel's word): a retry files the same rubric again, a no-op.
    if (graded) await rubric!({ id: String(r.json.id), identifier: String(r.json.identifier ?? "") }, module, { rubric: b.rubric as string[], deliverable: b.deliverable }).catch((e: { name?: string; status?: number; message: string }) => { throw new TaskError(e.status ?? 502, `the task is filed but its rubric isn't (${e.message}): file it again`); });
    log("module task filed", { module, task: r.json.identifier, ...(b.owner ? { owner: true } : { agent }), source: b.source, deduplicated: Boolean(r.json.deduplicated) });
    return { id: String(r.json.id), identifier: String(r.json.identifier ?? ""), ...(b.owner ? { owner: true } : { agent }), deduplicated: Boolean(r.json.deduplicated) };
  }
  return { file, close, comment, list };
}
export type ModuleTasks = ReturnType<typeof createModuleTasks>;
