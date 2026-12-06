// Every kernel call the dispatch module makes, with its own module token (roles kernel.jobs and kernel.cp-read): it holds no
// other credential, reads Paperclip only through the kernel's read routes and writes to tasks only through the kernel.
import type { Step } from "./progress.ts";
import { KernelError, kernelClient } from "@aidenhq/sdk/kernel-client";
import type { Agent, Comment, Directory, Issue } from "./thread.ts";
import { requesterOfListed } from "@aidenhq/sdk/requested-parent";

/** An inbox row the module claimed (kernel wakes.ts); `live_job`: a comment for that running job. */
export interface Wake { key: string; task: string; agent: string; cause: string; at: number; live_job?: string }
/** A startable row a pass did not take: another starter holds its task, no joined dispatcher runs its agent, or the batch filled. */
export interface Left { key: string; task: string; agent: string; cause: string; reason: "undispatched" | "task-started" | "batch-full" }
/** A job as the kernel shows it (jobs.ts JobView, the fields dispatch reads). */
/** `refused`, and a coded refusal's rule code with the kind asked for and that kind's module (kernel/src/jobs.ts JobView. `refusedKind` is the kind, not the module: another of the module's kinds could return the same code). */
export interface JobView { id: string; task: string; agent: string; state: string; exit: number | null; final: string; session: string | null; /** Its profile, frozen at admission (a `session` lives on). */ profile?: string | null; timedOut: boolean; cancelled: boolean; /** The account that stopped it (the owner's Stop); null when the machinery stopped it (or it wasn't stopped). */ stoppedBy: string | null; /** Its own `task_finish` closed its task `done` (jobs.ts): the run is left to end, not stopped. */ selfFinished?: boolean; at: number; ended: number | null; acked: boolean; refused?: string; refusedCode?: string; refusedKind?: string; refusedSource?: string; /** This start ended an armed agent wait, so the run must re-arm before it ends (kernel jobs.ts). Only the start's answer carries it. */ wait_ended?: boolean; progress?: { steps?: Step[]; stepCount?: number; replies?: { id: string; text: string; start?: number; reads?: string[] }[]; finalTurn?: { start?: number; reads?: string[] } } }

/** A connection the owner has to fix (kernel connection-state.ts): `connection` is the agent-facing key, `module` the one the owner connects. */
export interface Down { connection: string; module: string; cause: string; account?: string; since: string }

export interface Kernel {
  /** Rows to run and the startable ones left, with why; `waitS`: the kernel holds the call up to that many seconds until it has some. */
  claim(limit: number, waitS?: number): Promise<{ wakes: Wake[]; left: Left[] }>;
  drop(key: string, why: string): Promise<void>;
  task(id: string): Promise<Issue>;
  /** A task's comments, oldest first: the newest 200, or with `after` (a comment id; "" for the first) up to 500 from there on. */
  comments(task: string, after?: string): Promise<Comment[]>;
  agent(id: string): Promise<Agent | undefined>;
  directory(): Promise<Directory>;
  /** Admission (F3): one job for the claimed wake (`full_prompt`: what runs when no session is resumed), or busy (429: the wake stays claimed and comes back). */
  start(req: { wake: string; prompt: string; full_prompt?: string; saw?: string }): Promise<{ job: JobView } | { busy: true }>;
  /** This module's jobs the kernel keeps open for it: live, or ended and not yet acknowledged. */
  open(): Promise<JobView[]>;
  /** This module's jobs on a task, newest first. */
  jobsOf(task: string): Promise<JobView[]>;
  /** One of this module's jobs, read fresh (the kernel keeps no stale snapshot here). */
  job(id: string): Promise<JobView>;
  /** An ended job is dealt with (its outcome posted, whoever asked told): it leaves the open list. */
  ack(job: string): Promise<void>;
  /** A comment into a running job; the wake is delivered only when `sent`. */
  input(job: string, b: { text: string; from: string; wake: string; comment?: string }): Promise<{ sent: boolean }>;
  /** A job's outcome on its task, posted by the kernel as the agent, once per (job, kind) (F5). */
  post(job: string, b: { kind: "reply" | "notice" | "status"; body: string; status?: string; blocked_by?: string[]; turn?: string; turn_start?: number; turn_reads?: string[] }): Promise<void>;
  /** Stop a running job (its task was closed under it). */
  stop(job: string): Promise<void>;
  /** A company's tasks by control-plane query (the open ones of a routine, say). */
  issues(company: string, query: string): Promise<Issue[]>;
  /** Whether the kernel holds a wake for the task still waiting to start a job (routines.ts: a run in flight); `retry`: only that run's own restart (`retry.<job>`); `except`: one being dropped now. */
  wakePending(task: string, o?: { retry?: string; except?: string }): Promise<boolean>;
  /** Whether the task holds an agent's armed wait that the next job start ends (kernel task-state.ts's one rule): a run a notice
   *  woke is told to re-arm. A read that fails reads as no armed wait (the kernel's start answer still carries `wait_ended`). */
  armedWait(task: string): Promise<boolean>;
  /** A routine's definition (its concurrency policy). */
  routine(id: string): Promise<{ concurrencyPolicy?: string }>;
  /** Cancel a routine run's task as its agent: folded into an earlier run (`coalesced`), or overtaken by a later one (`stale`). */
  cancelRoutineRun(task: string, why: "coalesced" | "stale", body: string): Promise<void>;
  /** A task's sub-tasks, any status. */
  children(parent: string, company: string): Promise<Issue[]>;
  /** A labelled wake notice on a task (role kernel.wake): it wakes the task's agent, as a module's words. `id`: the producer's own key, so a retry after a lost answer files it once. */
  wake(task: string, text: string, id?: string): Promise<void>;
  /** One fact into the kernel's log (POST /v1/facts): the module declares its types in module.yaml. */
  fact(f: { type: string; subject: string; version: string; at: string; task?: string; data?: Record<string, unknown> }): Promise<void>;
  /** A scheduled wake for `agent` (default: the task's assignee) at `at` (role kernel.wake; once per `id`): a run that stopped is tried again. */
  schedule(b: { task: string; agent?: string; at: number; cause: string; id: string }): Promise<void>;
  /** A task of this module's fixed text for an agent (role kernel.tasks), once per source; 409 when it is paused or gone. */
  fileTask(b: { agent: string; title: string; description: string; source: string }): Promise<{ id: string } | void>;
  /**
   * A comment on a task this module filed, as its agent: a card keeps its first words and takes later reasons here. False when the
   * task is closed (it takes no comment and is not reopened), so the caller can say it where the reader already is.
   */
  commentTask(task: string, body: string): Promise<boolean>;
  /** The kernel's settler routing (escalate.ts route(), role kernel.settle-route): its open, reachable parent as a wake notice, else the Fleet Steward's (the chief of staff's for the Steward's own) task, once per key, and the route taken; "unavailable" when no agent holds the settler's role. */
  settleRoute(b: { task: string; key: string; body: string }): Promise<{ to: "parent" | "steward" | "chief_of_staff" | "gone" | "unavailable"; id?: string }>;
  /** A message for the owner through the one notify (role kernel.owner-notice). */
  notify(b: { kind: "decision"; text: string; task?: string; dedupe_key: string }): Promise<void>;
  /** The connections `agent` is granted that are down now (role kernel.jobs); the prompt lists them. */
  connectionsDown(agent: string): Promise<Down[]>;
  /** A note on a task with no job behind it (a redirect, a missing request), posted as the agent, once per wake. */
  note(wake: string, body: string): Promise<void>;
}

export { KernelError };

export function createKernel(url: string, token: string, fetcher: typeof fetch = fetch): Kernel {
  const { call } = kernelClient(url, token, { fetcher });
  const e = encodeURIComponent;
  return {
    claim: async (limit, waitS = 0) => { const r = await call("POST", `/v1/wakes/claim${waitS ? `?wait=${waitS}` : ""}`, { limit }); return { wakes: r.wakes ?? [], left: r.left ?? [] }; },
    drop: async (key, why) => void (await call("POST", `/v1/wakes/${e(key)}/drop`, { why })),
    task: (id) => call("GET", `/v1/cp/read/api/issues/${e(id)}`),
    comments: async (task, after) => (after === undefined
      ? ((await call("GET", `/v1/cp/read/api/issues/${e(task)}/comments?order=desc&limit=200`)) as Comment[]).reverse()
      : call("GET", `/v1/cp/read/api/issues/${e(task)}/comments?order=asc&limit=500${after ? `&after=${e(after)}` : ""}`)),
    agent: (id) => call("GET", `/v1/cp/read/api/agents/${e(id)}`).catch((err: KernelError) => (err.status === 404 ? undefined : Promise.reject(err))),
    directory: async () => (await call("GET", "/v1/agents")).agents ?? {},
    start: (req) => call("POST", "/v1/jobs", req).then((job) => ({ job }), (err: KernelError) => (err.status === 429 ? { busy: true as const } : Promise.reject(err))),
    open: async () => (await call("GET", "/v1/jobs?open=1")).jobs ?? [],
    jobsOf: async (task) => (await call("GET", `/v1/jobs?task=${e(task)}`)).jobs ?? [],
    job: (id) => call("GET", `/v1/jobs/${e(id)}`),
    ack: async (job) => void (await call("POST", `/v1/jobs/${e(job)}/ack`, {})),
    input: (job, b) => call("POST", `/v1/jobs/${e(job)}/input`, b),
    post: async (job, b) => void (await call("POST", `/v1/jobs/${e(job)}/post`, b)),
    stop: async (job) => void (await call("DELETE", `/v1/jobs/${e(job)}`)),
    issues: (company, query) => call("GET", `/v1/cp/read/api/companies/${e(company)}/issues?${query}`),
    wakePending: async (task, o) => Boolean((await call("GET", `/v1/wakes/pending?task=${e(task)}${o?.retry ? `&retry=${e(o.retry)}` : ""}${o?.except ? `&except=${e(o.except)}` : ""}`)).pending),
    armedWait: async (task) => Boolean((await call("GET", `/v1/wakes/armed?task=${e(task)}`)).armed),
    routine: (id) => call("GET", `/v1/cp/read/api/routines/${e(id)}`),
    cancelRoutineRun: async (task, why, body) => void (await call("POST", "/v1/routines/cancel", { task, why, body })),
    // A child parked in backlog still counts: it is a task of this batch, and a summary that left it out would misreport the batch.
    // A delegation the cap placed beside its requester sits under the requester's *parent*, not under the requester, so that
    // place is read too: it finds a placed sibling even when the create's origin (`createdFromIssueId`) doesn't name it, as the
    // grading and task-tool readers already do. A row counts only when it records this task as the one that asked for it.
    children: async (parent, company) => {
      const query = (f: string) => call("GET", `/v1/cp/read/api/companies/${e(company)}/issues?${f}&status=todo,in_progress,in_review,blocked,backlog,done,cancelled&limit=200`) as Promise<Issue[]>;
      // ignore: a failed read reads as none
      const task = await call("GET", `/v1/cp/read/api/issues/${e(parent)}`).catch(() => undefined) as Issue | undefined;
      const places = [...new Set([parent, typeof task?.parentId === "string" ? task.parentId : undefined].filter(Boolean) as string[])];
      const [under, from] = await Promise.all([Promise.all(places.map((p) => query(`parentId=${e(p)}`))), query(`createdFromIssueId=${e(parent)}`)]);
      const found = new Map<string, Issue>([...under.flat(), ...from].map((i) => [i.id, i]));
      const out: Issue[] = [];
      // A cut row without a marker is read whole; a failed read throws rather than resolving to the placed parent it shows.
      for (const i of found.values()) if (i.id !== parent && (await requesterOfListed(i, (id) => call("GET", `/v1/cp/read/api/issues/${e(id)}`))) === parent) out.push(i);
      return out;
    },
    wake: async (task, text, id) => void (await call("POST", "/v1/wakes", { task, text, ...(id ? { id } : {}) })),
    schedule: async (b) => void (await call("POST", "/v1/wakes", b)),
    /** A fact the kernel's log takes from this module (POST /v1/facts: the module declares each type in module.yaml). */
    fact: async (f) => void (await call("POST", "/v1/facts", { facts: [f] })),
    fileTask: async (b) => await call("POST", "/v1/tasks", b),
    commentTask: async (task, body) => Boolean((await call("POST", `/v1/tasks/${e(task)}/comment`, { body }))?.comment),
    settleRoute: async (b) => await call("POST", "/v1/escalate", b),
    notify: async (b) => void (await call("POST", "/v1/notify", b)),
    connectionsDown: async (agent) => (await call("GET", `/v1/connections/down?agent=${e(agent)}`)).down ?? [],
    note: async (wake, body) => void (await call("POST", `/v1/wakes/${e(wake)}/note`, { body })),
  };
}
