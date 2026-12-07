// A job's outcome posted on its task as the job's agent, once. Paperclip refuses an
// agent key's comment or status without a heartbeat run, so the kernel calls the paperclip-events plugin's `post` action
// (services/paperclip-events/post.js) with the agent's own key (secrets paperclip-agents/<agentId>, minted by setup): the plugin
// writes as the authenticated agent, which Paperclip shows as the agent's own words, and an agent-attributed plugin comment
// wakes nobody. Each call is signed with the kernel's paperclip_post_key (services/paperclip-events/sign.js: an HMAC over the
// company, the agent and every param, with a timestamp; the key never travels), so no agent key alone can call it; it takes a `done` only with `gated` (this kernel's finish gate passed), and a child's assignee only from the caller
// or its `delegate_to`. Every comment carries the job's tag (wakes.ts SELF_TAG), so the wake inbox never wakes on it either.
// Once: through `once` (once.ts), keyed by the job's tag: a call whose answer was lost (a crash after Paperclip's 201, a 502, a
// timeout) stays pending, and the retry asks the plugin to look for the tagged write first, so it never posts twice.
import type { Latency } from "./latency.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { factWriter, iso } from "./factlog.ts";
import type { Facts } from "./facts.ts";
import { createOnce, type Once } from "./once.ts";
import { wrote } from "./cplimit.ts";
import { signature } from "../../services/paperclip-events/sign.js";
import { heldRoles } from "./identity.ts";
import { sanitizeReply, silentReply } from "../sdk/src/model-text.ts";

const PLUGIN = "aidenhq.events";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The kinds a dispatcher posts (POST /v1/jobs/:job/post); the kernel's own (`coalesced` and `stale` routine runs, wakes.ts; `lane`, lane.ts) go through `post` too. */
export const JOB_KINDS = ["reply", "status", "notice"];
export const tag = (job: string, kind: string) => `<!-- aidenhq:job=${job} kind=${kind} -->`;
/** A turn's 16-hex hash: the board's `answersOf` reads it after the job id (`..._<n>_<hash>`, app.ts), so a run's turns fold as parts of it. */
const turnHash = (turn: string) => createHash("sha1").update(turn).digest("hex").slice(0, 16);
const CLOSED = new Set(["done", "cancelled"]);

export class OutcomeError extends Error {
  name = "OutcomeError";
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export interface Outcome { comment: string | null; status: string | null; again?: boolean }
/** The plugin's answer data (`refused`, or what it wrote); a 5xx carries `error` beside it. */
interface PluginPostData { comment: string | null; child: string | null; found: boolean; status: string | null; refused?: string; details?: unknown }
interface PostRequest { kind: string; body: string; status?: string; blockedBy?: string[]; /** A run's finished turn (its text's id): one reply per turn, where a job otherwise has one per kind. */ turn?: string; /** When that turn began (epoch ms), and the owner's comments it read: the relay routes its reply where those words came from. */ turnStart?: number; turnReads?: string[]; child?: { title: string; description?: string; assigneeAgentId?: string }; scope?: "listed" }

/**
 * One signed call to the plugin's `post` action as `agent`, with the agent's own Paperclip key (secrets paperclip-agents/<id>,
 * kernel-held, never handed to a module): its answer's status and data. Shared by outcomes (here) and cp.ts.
 */
export function createPluginPost({ controlUrl, agentKey, postKey, timeoutMs = 30_000 }: {
  controlUrl: string;
  /** The agent's own Paperclip key (secrets paperclip-agents/<id>), or "". */
  agentKey: (agent: string) => string;
  /** The key the kernel signs each call with (paperclip_post_key; the plugin holds it too). */
  postKey: () => string;
  timeoutMs?: number;
}) {
  const companies = new Map<string, string>();
  const call = async (key: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(new URL(path, controlUrl), { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) })
      .catch((e: Error) => { throw new OutcomeError(502, "unknown", `the control plane didn't answer: ${e.message}`); });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const keyOf = (agent: string) => {
    const k = UUID.test(agent) ? agentKey(agent) : "";
    if (!k) throw new OutcomeError(503, "no-agent-key", `the kernel holds no key for agent ${agent} (setup mints it)`);
    return k;
  };
  /** The agent's company, checked once: the key the kernel holds for it is that agent's. */
  async function company(agent: string): Promise<string> {
    if (companies.has(agent)) return companies.get(agent)!;
    const r = await call(keyOf(agent), "GET", "/api/agents/me");
    if (r.status !== 200 || r.json?.id !== agent || typeof r.json.companyId !== "string") throw new OutcomeError(503, "no-agent-key", `the kernel's key for agent ${agent} isn't that agent's (setup mints it)`);
    companies.set(agent, r.json.companyId);
    return r.json.companyId as string;
  }
  return {
    company,
    /** The agent's company is read again (its key changed). */
    forget: (agent: string) => void companies.delete(agent),
    /** `params` (no ts, no sig) signed and posted as `agent`: the plugin's status and data (`refused`, or what it wrote). */
    async post(agent: string, params: Record<string, unknown>): Promise<{ status: number; data: PluginPostData | undefined; error?: string }> {
      const companyId = await company(agent);
      const signKey = postKey();
      if (!signKey) throw new OutcomeError(503, "no-post-key", "the kernel has no paperclip_post_key (setup generates it)");
      const p = { ...params, ts: Date.now() };
      // A write outside the shared readers (cplimit.ts): reads after it never share an answer begun before it.
      wrote();
      const r = await call(keyOf(agent), "POST", `/api/plugins/${PLUGIN}/actions/post`, { companyId, params: { ...p, sig: signature(signKey, companyId, agent, p) } }).finally(wrote);
      // A 5xx's body names the plugin's own failure (`error`, or Paperclip's `{code, message}` envelope); keep the text so the
      // caller's 502 can carry it (outcomes/cp). The code alone (`WORKER_ERROR`) says nothing about the cause.
      const error = typeof r.json?.error === "string" ? r.json.error
        : typeof r.json?.message === "string" ? r.json.message
        : r.json?.code ? String(r.json.code) : undefined;
      const data: PluginPostData | undefined = r.json?.data;
      return { status: r.status, data, ...(error ? { error } : {}) };
    },
  };
}
export type PluginPost = ReturnType<typeof createPluginPost>;

export function createOutcomes({ db, latency, plugin, once: shared, delegates, sawn, finish, snapshot, relay, facts, agentKey = (id) => id, listed, task, selfFinished, log = () => {} }: {
  db: DatabaseSync; plugin: PluginPost;
  /** First-reply timing (latency.ts): a job's reply on its task. */
  latency?: Latency;
  /** The kernel's one durable once-only write (once.ts). Its own is used when a caller has none to share. */
  once?: Once;
  /** A task as the control plane has it now (undefined when gone): a reply is not posted or relayed on a closed one. */
  task?: (id: string) => Promise<{ status?: string } | undefined>;
  /** Whether this job's own `task_finish` closed its task `done` (jobs.ts self_finished): that reply is the run's answer. */
  selfFinished?: (job: string) => boolean;
  /** Flow's fact log (facts.ts): task.commented for each comment an agent's outcome posts, and an agent's key for its actor. */
  facts?: Facts; agentKey?: (agent: string) => string;
  /** The ids of the agents an agent may hand a child task to (grants `delegate_to`). */
  delegates: (agent: string) => Promise<string[]>;
  /** The finish gate (checks.ts): a `done` it refuses throws, and nothing is posted. `before` is its pre-read snapshot. */
  finish: (task: string, before?: string[]) => Promise<void>;
  /** The task's open and running write ids now, taken before this post reads the task. */
  snapshot?: (task: string) => string[];
  /** How many comment steps a run has read (jobs.ts sawn): a turn's tag carries it, as a mid-run comment's does, so the board's
   * answersOf reads the turn's reply as the run's own. */
  sawn?: (job: string) => number;
  /** A reply, once posted, also goes to the channel the owner wrote from (relay.ts); `turn` names the comments its turn read and when it began. */
  relay?: (job: { agent: string; task: string }, body: string, turn?: { start?: number; reads?: string[] }) => Promise<void>;
  /** Whether the grants table names this task for the agent: its `chat_task`, or the app task of an app it owns (the lane's posts). */
  listed?: (agent: string, task: string) => boolean;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  const once = shared ?? createOnce(db);
  const fact = factWriter(facts, log);

  /** Post `req` on `job.task` as `job.agent`, once per (job, kind), or per turn of a session. */
  async function post(job: { id: string; agent: string; task: string }, req: PostRequest): Promise<Outcome> {
    if (!UUID.test(job.agent)) throw new OutcomeError(400, "bad-agent", "an agent is its Paperclip id");
    // A reply's body is the agent's prose: the model's own format (a role tag or chat-template header at the front, tool-call
    // markup at the back) never reaches the comment or the owner's channel. The sanitized body is the one `once` keys, posts
    // and relays, so a retry reads the same reply the first call did.
    if (typeof req.body !== "string") throw new OutcomeError(400, "bad-request", "send {kind, body}");
    // A reply ending in a NO_REPLY line is the run's note: posted on the task without the sentinel, never relayed to a channel.
    const { text: body, silent } = req.kind === "reply" ? silentReply(sanitizeReply(req.body)) : { text: req.body, silent: false };
    // Only model-format markup leaves a reply with no words: no comment and no channel copy, as an empty final. A status the
    // caller asked for alongside it (`done`, `blocked`) is still the write, so it is not dropped with the body.
    const wordless = req.kind === "reply" && req.body.trim() !== "" && body.trim() === "";
    if (!wordless && !body.trim()) throw new OutcomeError(400, "bad-request", "send {kind, body}");
    // A post with no body at all is legitimate for a status-only change (`status` is its own write), never a reply: a reply
    // with no words is no reply (the empty final's path), not a refused post.
    if (wordless) {
      log("reply not posted: its body was only model-format markup", { job: job.id, task: job.task, status: req.status ?? null });
      // Nothing else to write and nothing to relay: no reply at all.
      const otherwise = req.status !== undefined || req.child !== undefined || req.scope !== undefined || (req.blockedBy?.length ?? 0) > 0;
      if (!otherwise) return { comment: null, status: null };
    }
    // `listed` is the kernel's word: the grants table naming this task for the agent (its chat task), never the caller's.
    if (req.scope === "listed" && !listed?.(job.agent, job.task)) throw new OutcomeError(403, "not-listed", `a listed post is only for a task the grants table names for agent ${job.agent}`);
    // A closed task takes no reply, and none is relayed: not a new comment on it, and not the channel copy of one posted
    // before it closed. The decision is made here, before the write, because the plugin has no conditional write and no way
    // to delete a comment (`post.js` reads, then writes: a window, not a guard). A close landing inside that window is refused
    // by Paperclip at the write itself, and dispatch acknowledges that refusal without paging the owner. A read that
    // fails is a 502, so the dispatcher's retry decides later; a reply on an open task is never dropped because a read was short.
    // A done close's finish gate judges writes that were open or running before this post reads the task for its reply:
    // take the snapshot now, so one rejected during that read still refuses the close.
    const before = req.status === "done" ? snapshot?.(job.task) : undefined;
    if (req.kind === "reply" && task) {
      let now: { status?: string } | undefined;
      try { now = await task(job.task); } catch (e) { throw new OutcomeError(502, "unknown", `reading task ${job.task} before its reply failed (${(e as Error).message.slice(0, 200)}): try again`); }
      // A `done` this job closed itself (its `task_finish`) takes the run's reply: that reply is the answer the run was finishing
      // toward. Any other close, and any `cancelled`, still drops it: a run cannot cancel its own task through `task_finish`.
      const ownFinish = now?.status === "done" && selfFinished?.(job.id) === true;
      if (!now || (CLOSED.has(String(now.status)) && !ownFinish)) {
        log("reply not posted: its task is closed", { job: job.id, task: job.task, status: now?.status ?? "gone" });
        return { comment: null, status: now?.status ?? null };
      }
    }
    await plugin.company(job.agent);
    // The tag's job field is at most 64 of [A-Za-z0-9_-] (the plugin's post.js). A turn's tag keeps the run's own form (`_<n>_<hash>`,
    // as a mid-run comment has it) so the board's answersOf still reads it as the run's reply, and the hash keeps one post per turn.
    const steps = req.turn ? sawn?.(job.id) : 0;
    const key = tag(req.turn ? `${job.id}_${steps ?? 0}_${turnHash(req.turn)}` : job.id, req.kind);
    const { value, again } = await once(key, async (retry): Promise<Outcome> => {
      const status = req.status;
      if (status === "done") await finish(job.task, before);
      const params = { issueId: job.task, tag: key, ...(wordless ? {} : { body }), ...(req.scope ? { scope: req.scope } : {}), ...(retry ? { again: true } : {}), ...(status ? { status } : {}), ...(status === "blocked" ? { blockedBy: req.blockedBy ?? [] } : {}), ...(status === "done" ? { gated: true } : {}), ...(req.child ? { child: req.child, delegateTo: await delegates(job.agent) } : {}) };
      const r = await plugin.post(job.agent, params);
      // A 5xx (502: the plugin is down, or it threw) leaves the key pending: whether it wrote is unknown, and the retry looks.
      if (r.status >= 500) {
        const detail = r.error ? `: ${r.error.slice(0, 200)}` : "";
        log("post action failed", { job: job.id, kind: req.kind, task: job.task, status: r.status, err: r.error ?? null });
        throw new OutcomeError(502, "unknown", `the post action answered ${r.status}${detail}`);
      }
      const data = r.data;
      // A 4xx is final and keeps its status (dispatch's permanent(): acknowledged, never retried forever). A 401 or 403 is a
      // key Paperclip no longer takes: the agent's company is checked again with the key the vault holds next time.
      if (r.status === 401 || r.status === 403) plugin.forget(job.agent);
      // A 404 is the plugin's route missing while setup reinstalls the plugin during an apply: retried (a 502), never final.
      if (r.status === 404) throw new OutcomeError(502, "unknown", "the post action isn't there (the plugin is being reinstalled): try again");
      // A 2xx whose body didn't read (no action result) may have written: unknown, so the retry looks for the tag first.
      if (r.status < 300 && !data) throw new OutcomeError(502, "unknown", `the post action answered ${r.status} with no result`);
      if (r.status >= 300 || !data || data.refused) throw new OutcomeError(r.status >= 400 && r.status !== 429 ? r.status : r.status >= 300 ? 502 : 422, "refused", data?.refused ?? `the post action answered ${r.status}`);
      log("outcome posted", { job: job.id, kind: req.kind, task: job.task, status: data.status ?? null});
      if (data.comment && req.kind === "reply" && !silent && !wordless) latency?.jobReplied(job.id, job.task);
      if (data.comment) fact({ type: "task.commented", subject: `task:${job.task}`, version: String(data.comment), at: iso(Date.now()), actor: `agent:${agentKey(job.agent)}`, task: job.task, data: { kind: req.kind, job: job.id } });
      return { comment: data.comment ?? null, status: data.status ?? null };
    });
    // A reply also goes to the channel the owner wrote from: its own once, after the post. A read that fails now fails this call
    // (a 502), so the dispatcher's retry, which gets the post back as it was, relays it then; a 4xx is final.
    if (req.kind === "reply" && relay && !wordless && !silent) {
      await once(`${key}:relay`, async () => {
        try {
          await relay(job, body, { start: req.turnStart, reads: req.turnReads });
        } catch (e) {
          const status = (e as { status?: number }).status ?? 502;
          if (status >= 400 && status < 500 && status !== 429) return void log("reply relay given up", { job: job.id, task: job.task, err: (e as Error).message });
          // The comment is written; only the relay is short. `unknown` keeps the write's record, so the retry comes back as `again`
          // and finds the comment it already posted (never a second one) and relays it then, while a reply on an open task is
          // still worth delivering.
          throw new OutcomeError(502, "unknown", `the reply is posted; relaying it to the owner's channel failed (${(e as Error).message.slice(0, 200)}): try again`);
        }
        return true;
      });
    }
    return again ? { ...value, again: true } : value;
  }
  return { post, once };
}
export type Outcomes = ReturnType<typeof createOutcomes>;

/**
 * The fast lane's post (main.ts): a reply on the agent's own chat task as a `lane` outcome. That task is created by the board,
 * unassigned and in backlog, so `own` can never pass for it, and the post says `listed`. That word is not the lane's to claim:
 * `post` refuses it unless the grants table names the task as the agent's `chat_task` or its app's app task. The module names no task and no scope:
 * the kernel resolves both.
 */
export function lanePoster(outcomes: Outcomes) {
  return async (agent: string, task: string, job: string, body: string, kind: "lane" | "viewer" = "lane"): Promise<{ id: string }> => ({
    id: String((await outcomes.post({ id: job, agent, task }, { kind, body, scope: "listed" })).comment),
  });
}

type Delegator = { key?: string; roles?: string[]; profile?: string; reports_to?: string; delegate_to?: unknown; member_of?: string };
/**
 * The ids of the agents `agent` may hand a task to, the one place the rule lives: its `delegate_to` keys when it has them
 * (`key?` optional ones too; `app-owners` adds the keys of the apps' owners), else anyone in the company for the chief of staff
 * (role kernel.fleet-admin), else its direct reports (grants `reports_to`), the Engineers (profile engineer) and the chief of staff
 * (what only it changes, the owner's profile among them, is asked of it). A team's key stands
 * for its record and every member (naming a member is the structured assignment); a member is never reached any other way.
 */
export const delegateIds = async (agents: Record<string, Delegator> | undefined, agent: string, appOwners: () => Promise<string[]> = async () => []) => {
  const me = agents?.[agent];
  const all = Object.entries(agents ?? {}).filter(([, g]) => g.key);
  if (Array.isArray(me?.delegate_to)) {
    const keys = new Set(me.delegate_to.map((k) => String(k).replace(/\?$/, "")));
    if (keys.has("app-owners")) for (const o of await appOwners()) keys.add(o);
    return all.filter(([, g]) => keys.has(g.key!) || (g.member_of !== undefined && keys.has(g.member_of))).map(([id]) => id);
  }
  if (heldRoles(agents, agent).includes("kernel.fleet-admin")) return all.map(([id]) => id);
  return all.filter(([id, g]) => g.profile === "engineer" || (me?.key !== undefined && g.reports_to === me.key) || heldRoles(agents, id).includes("kernel.fleet-admin")).map(([id]) => id);
};
