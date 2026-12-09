// The `post` action (worker.js): every agent write on the control plane, run-free (POST /api/plugins/aidenhq.events/actions/post {companyId, params}): job outcomes (kernel/src/outcomes.ts) and module writes via /v1/cp/agent (kernel/src/cp.ts). Plugin writes skip Paperclip's route checks and the host never checks which agent a plugin writes as, so the kernel decides and this action is its signed executor:
// - Only the kernel calls it: requests are HMAC-signed (sign.js, paperclip_post_key) over company, agent and every param, with `ts` within SKEW_MS, each signature taken once.
// - The writer is the authenticated caller only (context.actor): an agent key, never a user or a run token. Params name no writer.
// - The task is in the caller's company (host-forced), and `scope` says why the kernel allowed the write; checked again here: `own`, `child`, `created`, `part` (a new task assigned to the agent, under any task). `admin` and `listed` are the kernel's word alone: a comment only. `settle` (fleet settler): comment, status or patch on a task an agent made, a module's task an agent holds, a routine run with a holder agent, or an agent's part of an owner task the owner closed (handing it to `delegateTo`); never a person's own task or chat, a routine run with no holder agent, or a log task; never a new task. `evidence` closes a task the owner holds: a comment, done/cancelled status, at most its labels.
// - Writes: a comment; a status from STATUSES (`blocked` names its blockers; `done` only with `gated`, the kernel's word its finish gate passed); a `patch` of PATCH_KEYS; a new task (`child`: under `issueId`, or top-level) assigned to the caller, an agent in `delegateTo`, or a user. Projects arrive as ids (kernel/src/projects.ts).
// - Once: every write carries the kernel's tag (`aidenhq:job=` wakes nobody, wakes.ts SELF_TAG; `aidenhq:op=` on someone else's task wakes its assignee); the kernel runs each tag once (once.ts). `again` marks a retry after an unknown outcome; only then is a task or comment the tag already made by this agent returned (`found`) instead of made twice.
// A refusal is returned as {refused}, never thrown: a thrown error reaches the caller as 502, "unknown, retry".
import { HOST_PARAMS, SKEW_MS, verify } from "./sign.js";

export const STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];
const PARAMS = ["sig", "ts", "tag", "again", "scope", "issueId", "body", "status", "blockedBy", "gated", "patch", "child", "delegateTo"];
const SCOPES = ["own", "child", "created", "part", "admin", "listed", "settle", "evidence", "source"];
const PATCH_KEYS = ["title", "description", "priority", "assigneeAgentId", "assigneeUserId", "blockedByIssueIds", "labelIds", "projectId"];
const CHILD_KEYS = ["title", "description", "priority", "status", "assigneeAgentId", "assigneeUserId", "labelIds", "projectId"];
/** Paperclip allows a plugin only its own origin kind (`plugin:<id>`); a retry finds its task by it. */
export const ORIGIN = "plugin:aidenhq.events";
const PRIORITIES = ["critical", "high", "medium", "low"];
const TAG = /^<!-- aidenhq:(?:job=[A-Za-z0-9_-]{1,64} kind=[a-z_]{1,32}|op=[A-Za-z0-9_-]{1,64}) -->$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX = 100_000;
const BLOCKER_REFUSAL = /^(Blocking relations cannot contain cycles|Issue cannot be blocked by itself|Blocked-by issues must belong to the same company|Issue is blocked by unresolved blockers)/;
const text = (s, max) => String(s).replace(/<!--\s*aidenhq:/gi, "<!-- (quoted) aidenhq:").slice(0, max);
/** The task a delegation asked to be filed under when Paperclip placed it elsewhere (`parentAdjusted.requestedParent`, or the write's source task), recorded in the description as `<!-- aidenhq:requested-parent:<id> -->` (read by kernel/sdk/src/requested-parent.ts) because a later read carries only the placed `parentId`. Agent text can't forge one: `text` quotes this namespace. */
const REQUESTED = /^[A-Za-z0-9_-]{1,100}$/;
const askedParent = (issue, issueId) => {
  const id = issue?.parentAdjusted?.applied ? issue.parentAdjusted.requestedParent?.id ?? issueId : undefined;
  return typeof id === "string" && REQUESTED.test(id) ? id : undefined;
};
/** The requester marker a description carries (written first, but an older task may end with it); only this file writes a live one. */
const RECORDED = /<!--\s*aidenhq:requested-parent:([A-Za-z0-9_-]{1,100})\s*-->/;
const RECORDED_G = new RegExp(RECORDED.source, "g");
const marker = (id) => `<!-- aidenhq:requested-parent:${id} -->`;
/** `current`'s requester marker, kept on a rewritten description: an edit replaces the text the marker sits in. */
const keep = (current, body) => {
  const had = RECORDED.exec(String(current ?? ""))?.[1];
  const rest = String(body).replace(RECORDED_G, "").trim();
  return had ? `${marker(had)}\n\n${rest}`.trimEnd() : rest;
};
const ids = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && UUID.test(x));
const obj = (v) => v && typeof v === "object" && !Array.isArray(v);
const user = (v) => v === null || (typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v));

function fields(f, keys, what) {
  if (!obj(f) || Object.keys(f).some((k) => !keys.includes(k))) return `${what} takes ${keys.join(", ")}`;
  for (const k of ["title", "description"]) if (f[k] !== undefined && typeof f[k] !== "string") return `${what}.${k} is text`;
  if (f.priority !== undefined && !PRIORITIES.includes(f.priority)) return `${what}.priority is one of ${PRIORITIES.join(", ")}`;
  if (f.assigneeAgentId !== undefined && !(f.assigneeAgentId === null || (typeof f.assigneeAgentId === "string" && UUID.test(f.assigneeAgentId)))) return `${what}.assigneeAgentId is an agent id or null`;
  if (f.assigneeUserId !== undefined && !user(f.assigneeUserId)) return `${what}.assigneeUserId is a user id or null`;
  for (const k of ["blockedByIssueIds", "labelIds"]) if (f[k] !== undefined && !ids(f[k])) return `${what}.${k} is a list of ids`;
  if (f.projectId !== undefined && !(typeof f.projectId === "string" && UUID.test(f.projectId))) return `${what}.projectId is a project id`;
  return undefined;
}

function invalid(p) {
  const extra = Object.keys(p).filter((k) => !PARAMS.includes(k) && !HOST_PARAMS.includes(k));
  if (extra.length) return `unknown params: ${extra.join(", ")} (the writer is the caller; params never name one)`;
  if (p.issueId !== undefined && (typeof p.issueId !== "string" || !UUID.test(p.issueId))) return "issueId must be a task id";
  if (p.issueId === undefined && (p.child === undefined || p.body !== undefined || p.status !== undefined || p.patch !== undefined || (p.scope ?? "own") !== "own")) return "without issueId, only a new top-level task (child)";
  if (typeof p.tag !== "string" || !TAG.test(p.tag)) return "tag must be <!-- aidenhq:job=<job> kind=<kind> --> or <!-- aidenhq:op=<op> -->";
  const scope = p.scope ?? "own";
  if (!SCOPES.includes(scope)) return `scope is one of ${SCOPES.join(", ")}`;
  if (p.body === undefined && p.status === undefined && p.child === undefined && p.patch === undefined) return "send a body, a status, a patch or a child";
  if ((scope === "admin" || scope === "listed") && (p.status !== undefined || p.patch !== undefined || p.child !== undefined)) return `scope ${scope} writes a comment only`;
  if (scope === "settle" && p.child !== undefined) return "scope settle changes a task; it makes none";
  if (scope === "evidence" && (p.child !== undefined || p.body === undefined || !["done", "cancelled"].includes(p.status) || Object.keys(p.patch ?? {}).some((k) => k !== "labelIds"))) return "scope evidence closes a task with a comment, and at most a label";
  if (scope === "source" && (p.child !== undefined || p.body !== undefined || p.status !== undefined || !p.patch || Object.keys(p.patch).some((k) => k !== "description"))) return "scope source adds source markers to a task's description only";
  if (scope === "part" && (p.body !== undefined || p.status !== undefined || p.patch !== undefined)) return "scope part makes a task (child) only";
  if (scope === "part" && p.child?.assigneeAgentId === undefined) return "scope part makes a task assigned to the caller";
  if (p.body !== undefined && (typeof p.body !== "string" || !p.body.trim())) return "body must be text";
  if (p.status !== undefined && !STATUSES.includes(p.status)) return `status must be one of ${STATUSES.join(", ")}`;
  if (p.blockedBy !== undefined && p.status !== "blocked") return "blockedBy goes with status blocked";
  if (p.status === "blocked" && !(ids(p.blockedBy) && p.blockedBy.length && !p.blockedBy.includes(p.issueId))) return "blocked needs blockedBy: the ids of the tasks it waits on";
  if (p.status === "blocked" && p.patch?.blockedByIssueIds !== undefined) return "blocked takes its blockers in blockedBy";
  if (p.status === "done" && p.gated !== true) return "done needs the kernel's finish gate (gated)";
  if (p.delegateTo !== undefined && !ids(p.delegateTo)) return "delegateTo is a list of agent ids";
  if (p.patch !== undefined) { const why = fields(p.patch, PATCH_KEYS, "patch"); if (why) return why; }
  if (p.child !== undefined) {
    const why = fields(p.child, CHILD_KEYS, "child");
    if (why) return why;
    if (typeof p.child.title !== "string" || !p.child.title.trim()) return "a child needs a title";
    if (p.child.status !== undefined && !["backlog", "todo"].includes(p.child.status)) return "a new task starts in backlog or todo";
  }
  return undefined;
}

const seen = new Map();
/** A write Paperclip failed: its own message reaches the kernel's 502 and this worker's log, as a retryable failure (never a refusal). */
function failed(what, e, ctx) {
  const why = String(e?.message ?? e).slice(0, 200);
  ctx?.logger?.warn(`post: ${what} failed: ${why}`);
  return Object.assign(new Error(`${what} failed: ${why}`, { cause: e }), { code: e?.code });
}

export async function post(ctx, params, context, postKey, now = Date.now()) {
  const actor = context?.actor;
  const p0 = params && typeof params === "object" ? params : {};
  if (!verify(postKey, String(context?.companyId ?? ""), String(actor?.agentId ?? ""), p0)) return { refused: "only the AidenHQ kernel calls this action (a signed request)" };
  if (typeof p0.ts !== "number" || Math.abs(now - p0.ts) > SKEW_MS) return { refused: "the request is stale" };
  for (const [s, at] of seen) if (now - at > 2 * SKEW_MS) seen.delete(s);
  if (seen.has(p0.sig)) return { refused: "the request was already used" };
  seen.set(p0.sig, now);
  if (actor?.type !== "agent" || !actor.agentId) return { refused: "only an agent's own key posts as the agent" };
  if (actor.runId) return { refused: "a Paperclip run writes through Paperclip's routes, not this action" };
  const companyId = context.companyId;
  if (!companyId) return { refused: "no company" };
  const p = p0;
  const why = invalid(p);
  if (why) return { refused: why };
  const agent = actor.agentId;
  const scope = p.scope ?? "own";
  const issue = p.issueId ? await ctx.issues.get(p.issueId, companyId) : undefined;
  if (p.issueId && !issue) return { refused: "no such task" };
  if (issue && scope === "own" && issue.assigneeAgentId !== agent) return { refused: "the task isn't assigned to this agent" };
  if (issue && scope === "created" && issue.createdByAgentId !== agent) return { refused: "this agent didn't create the task" };
  if (issue && scope === "child" && (!issue.parentId || (await ctx.issues.get(issue.parentId, companyId))?.assigneeAgentId !== agent)) return { refused: "the task's parent isn't assigned to this agent" };
  if (issue && scope === "evidence" && (!issue.assigneeUserId || issue.assigneeAgentId)) return { refused: "scope evidence closes only a task the owner holds" };
  if (issue && scope === "source" && (!issue.assigneeUserId || issue.assigneeAgentId || issue.createdByAgentId !== agent || issue.createdByUserId)) return { refused: "scope source adds a source marker to an owner task the caller filed" };
  if (scope === "part" && p.child.assigneeAgentId !== agent) return { refused: "a part is assigned to the agent itself" };
  const may = (to) => !to || to === agent || (p.delegateTo ?? []).includes(to);
  if (!may(p.child?.assigneeAgentId) || !may(p.patch?.assigneeAgentId)) return { refused: "a task goes to the agent itself or one it delegates to" };
  const as = { actorAgentId: agent };
  const out = { comment: null, child: null, found: false, status: issue?.status ?? null };
  const change = { ...(p.patch ?? {}), ...(p.status !== undefined && p.status !== issue?.status ? { status: p.status } : {}), ...(p.blockedBy ? { blockedByIssueIds: p.blockedBy } : {}) };
  // Paperclip's list row cut (1200 chars) hides a trailing marker, so it goes first. The requester is read from the task, never the patch, so an edit keeps the recorded routing.
  if (change.description !== undefined) {
    const had = issue?.id ? (await ctx.issues.get(issue.id, companyId))?.description : undefined;
    change.description = keep(had, text(change.description, MAX));
    if (scope === "source") {
      const before = String(had ?? "").trimEnd();
      const after = String(change.description ?? "");
      if (!after.startsWith(before) || !/^(?:<!-- source:[A-Za-z0-9:._\/-]{3,200} -->\s*)+$/.test(after.slice(before.length).trim())) return { refused: "scope source adds source markers only" };
    }
  }
  if (Object.keys(change).length) {
    try {
      out.status = (await ctx.issues.update(p.issueId, change, companyId, as)).status;
    } catch (e) {
      // Paperclip's refusal of the blockers is the caller's to resolve, never "unknown": only the message crosses; a retry would get the same answer.
      if (BLOCKER_REFUSAL.test(String(e?.message ?? ""))) return { refused: String(e.message) };
      throw failed("updating the task", e, ctx);
    }
  }
  if (p.child !== undefined) {
    const origin = p.tag.slice(5, -4); // aidenhq:job=<job> kind=<kind>, or aidenhq:op=<op>
    const had = p.again ? (await ctx.issues.list({ companyId, originId: origin })).find((i) => i.originKind === ORIGIN && i.originId === origin && i.createdByAgentId === agent) : undefined;
    const c = p.child;
    out.found = Boolean(had);
    let kid = had;
    if (!kid) {
      try {
        kid = await ctx.issues.create({
          companyId, title: text(c.title, 200), originKind: ORIGIN, originId: origin, actor: as,
          ...(p.issueId ? { parentId: p.issueId } : {}),
          ...(c.description !== undefined ? { description: text(c.description, MAX) } : {}),
          ...Object.fromEntries(["priority", "status", "assigneeAgentId", "assigneeUserId", "labelIds", "projectId"].filter((k) => c[k] !== undefined).map((k) => [k, c[k]])),
        });
      } catch (e) { throw failed("creating the task", e, ctx); }
    }
    out.child = kid.id;
    // Paperclip caps agent-created trees at parent -> child: a grandchild lands beside its requester. The requested parent still routes its delegator and notices, so it is recorded first in the description (a list cuts long briefs at 1200 chars).
    // A retry (`again`) has no create answer: a task whose placed parent differs from `p.issueId` was adjusted; the marker is written only when missing.
    const asked = !p.issueId || kid.parentId === p.issueId ? askedParent(kid, p.issueId) : p.issueId;
    const mark = asked && asked !== kid.parentId ? marker(asked) : "";
    if (mark && !String(kid.description ?? "").includes(mark)) {
      // A retry reads the description as it stands, never the original text (an edit may have landed); marker first, text quoted.
      const current = had ? String((await ctx.issues.get(kid.id, companyId))?.description ?? "") : text(c.description ?? "", MAX);
      const base = current.replace(RECORDED_G, "").replace(/<!--\s*aidenhq:/gi, "<!-- (quoted) aidenhq:").trim();
      await ctx.issues.update(kid.id, { description: `${mark}\n\n${base}`.trimEnd() }, companyId, as).catch((e) => { throw failed("recording the parent", e, ctx); });
    }
  }
  if (p.body !== undefined) {
    const had = p.again ? (await ctx.issues.listComments(p.issueId, companyId)).find((c) => c.authorAgentId === agent && String(c.body).endsWith(`\n\n${p.tag}`)) : undefined;
    out.comment = (had ?? await ctx.issues.createComment(p.issueId, `${text(p.body, MAX)}\n\n${p.tag}`, companyId, { authorAgentId: agent }).catch((e) => { throw failed("commenting", e, ctx); })).id;
  }
  return out;
}
