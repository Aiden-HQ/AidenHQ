import type { LinkedFact, LinkedTask } from "@aidenhq/core-sdk/official";
import type { FilingGate, RunLogPort } from "../sandbox/index.ts";
import { z } from "zod";
import { Actor, AgentId, refuse, TaskId, UserId, type AttemptRef, type ConnectSignins, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Models } from "../models/index.ts";
import { PolicyRefused, type BilledOpts } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { AttemptCtx, ModuleGate, WorkDeps } from "../work/index.ts";
import type { Prompts } from "./prompts.ts";
import type { Writes } from "../writes/index.ts";
import type { Facts, ToolView } from "./render.ts";
import type { SkillIndex } from "../modhost/index.ts";
import type { CORE_DECLS, CoreToolName, Questions } from "../tool-rows/index.ts";

import type { IsolatedRun } from "./pdf.ts";
// What every core tool's handler shares: its environment, its result and the task lookups by number.

// A list a tool returns holds at most this many rows.
export const LIST_MAX = 50;
export type BilledCall = <T>(ref: AttemptRef, step: string, o: BilledOpts<T>) => Promise<T>;
export type Status = "done" | "cancelled";
/** A module's setup steps as a person reads them here (the Board's setup page answer): the address its sign-in returns to, and each way's steps with their text. */
export type SetupGuide = { redirect?: { url: string; via: "callback" | "loopback" } | undefined; flows: { id: string; label: string; steps: { id: string; kind: string; title?: string | undefined; text?: string | undefined; secret?: string | undefined }[] }[] };
type SetupGuidePort = (module: string) => Promise<SetupGuide | undefined>;
/** One GET of a public web page, refused for a private, local or metadata address (the module host's net policy); no redirect is followed. */
type PageFetch = (url: URL, o: { timeoutMs: number; maxBytes: number }) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
/** The live deploy as the updater reports it: the release running, its product commit, whether it is healthy, the updater's
 * `phase`, when its last update run began, the release before it, a newer release waiting, the last update's error and, while the
 * disk is over half full, where it goes by product area (`disk_used_by`). */
export type Deploy = {
  release: string | null;
  product: string | null;
  healthy: boolean;
  phase: string;
  since: string | null;
  previous: string | null;
  update_waiting: { release: string; product: string } | null;
  last_error: string | null;
  disk_used_by?: string | null;
};
export type DeployPort = () => Promise<Deploy>;
/** A keyword search over tasks, best match first (`open`: only tasks not done or cancelled, before the limit applies), within the caller's transaction. */
type TaskSearch = (tx: Tx, ws: string, q: string, o: { limit: number; open: boolean }) => Promise<{ identifier: string; status: string; title: string }[]>;
/** The state of the items tasks link to, as the modules that recognise them say (`linked:state`); absent without a module host. */
type LinkedSaid = { items: Map<number, LinkedFact[]>; unread: Map<number, string[]>; skipped: Map<number, string[]>; unavailable?: string | undefined };
export type LinkedState = (tasks: LinkedTask[]) => Promise<LinkedSaid>;

/** The optional ports a run's tools reach the rest of the install through; each absent where the install has none. */
export type Ports = {
  // Where untrusted attachments are parsed (the module host's sandbox); without it a PDF reads as having no text.
  isolated?: IsolatedRun;
  setupGuide?: SetupGuidePort;
  // The sign-ins a chat may ask the owner to connect (`connect_request`).
  connects?: ConnectSignins;
  // How `web.fetch` reaches the public web (the module host's net policy); without it no page is read.
  fetchPage?: PageFetch;
  // Keyword search over the install's tasks (`task_search` with `query`); absent, a search by words finds nothing to read.
  searchTasks?: TaskSearch;
  // The updater's view of the live deploy; absent where the install has no updater (a development run).
  deploy?: DeployPort;
  linkedState?: LinkedState;
  // The push policy asked when a task is filed (security work only): the repos it names whose security fix PRs are off.
  filing?: FilingGate;
  // A named run's session log, masked and paged; absent where the install reads no run's computer.
  runLog?: RunLogPort;
  // The module host's read gate, for a read that must judge an event as delivery would (fleet_status's feed_lag).
  fleet?: ModuleGate;
  // Whether a loaded module holds a wait for a task (`hook:waits`), so fleet_status's unarmed list agrees with the sweep.
  waits?: WorkDeps["waits"];
  // The write record's agent settle (`write_settle`); absent, no write is settled by an agent.
  settleWrite?: Writes["settleByAgent"];
};
/** The ports `d` holds, and only those (an absent one stays absent). */
export const pickPorts = (d: { [K in keyof Ports]?: Ports[K] | undefined }): Ports => ({
  ...(d.isolated ? { isolated: d.isolated } : {}),
  ...(d.setupGuide ? { setupGuide: d.setupGuide } : {}),
  ...(d.connects ? { connects: d.connects } : {}),
  ...(d.fetchPage ? { fetchPage: d.fetchPage } : {}),
  ...(d.searchTasks ? { searchTasks: d.searchTasks } : {}),
  ...(d.deploy ? { deploy: d.deploy } : {}),
  ...(d.linkedState ? { linkedState: d.linkedState } : {}),
  ...(d.filing ? { filing: d.filing } : {}),
  ...(d.runLog ? { runLog: d.runLog } : {}),
  ...(d.fleet ? { fleet: d.fleet } : {}),
  ...(d.waits ? { waits: d.waits } : {}),
  ...(d.settleWrite ? { settleWrite: d.settleWrite } : {}),
});

export type ToolEnv = Ports & {
  a: AttemptCtx;
  store: Store;
  models: Models;
  prompts: Prompts;
  skills(): SkillIndex;
  billedCall: BilledCall;
  facts(): Facts;
  now(): Date;
  agentSkills: string[];
  chat: boolean;
  standing: boolean;
  scope: string[] | null;
  taskSince?: Date;
  // Rebuilt in the same order on every replay, so they count what the journal holds.
  // Per run: tasks it created, and advisor answers it got (replayed calls count again, so a rerun counts the same).
  counters: { created: number; advice: number };
};
// `error` marks the core's own typed error, which is never fenced; anything else a fenced tool returns is.
// `code` and `why` are the kernel's own typed refusal, which a bound run keeps.
// `images`: data URLs the model sees after this batch of calls (the Responses `input_image` part).
// `reply`: words that are this run's reply when it ends with no final of its own (a `report` on a task with no parent).
export type CoreResult = { text: string; error?: true; code?: string; why?: string; close?: Status; note?: string; images?: string[]; reply?: string; retryLater?: string };

export const error = (code: string, why: string): CoreResult => ({ text: `error: ${code}: ${why}`, error: true, code, why });
/** An error whose words must not reach a bound run (a vendor's or upstream's, or the owner's own settings): no kernel code/why, so only the generic failure is released. */
export const maskedError = (code: string, why: string): CoreResult => ({ text: `error: ${code}: ${why}`, error: true });
export const ok = (text: string): CoreResult => ({ text });

// A task's who and where, for the authority checks.
export const Info = z.object({
  id: TaskId,
  number: z.coerce.number(),
  title: z.string(),
  status: z.string(),
  parent_id: TaskId.nullable(),
  assignee_agent_id: AgentId.nullable(),
  assignee_user_id: UserId.nullable(),
  created_by: Actor,
  bucket: z.string().nullable(),
  schedule_id: z.string().nullable(),
  owner_held: z.boolean(),
});
export type Info = z.infer<typeof Info>;
const INFO = `select t.id, t.number, t.title, t.status, t.parent_id, t.assignee_agent_id, t.assignee_user_id, t.created_by, t.bucket, t.schedule_id,
  exists (select 1 from core.users u where u.workspace_id = t.workspace_id and u.id = t.assignee_user_id and u.role = 'owner') as owner_held
  from core.tasks t where t.workspace_id = $1`;
export async function infoByNumber(tx: Tx, ws: string, n: number): Promise<Info | undefined> {
  const { rows } = await tx.query(`${INFO} and t.number = $2`, [ws, n]);
  return rows[0] ? Info.parse(rows[0]) : undefined;
}
export async function infoById(tx: Tx, ws: string, id: string): Promise<Info | undefined> {
  const { rows } = await tx.query(`${INFO} and t.id = $2`, [ws, id]);
  return rows[0] ? Info.parse(rows[0]) : undefined;
}
export const refOf = (a: AttemptCtx): AttemptRef => ({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority, ...(a.box ? { box: a.box } : {}) });
// Thrown inside a local step when the attempt lost its task: the run ends as superseded, and nothing acts.
export const stale = () => new PolicyRefused("stale_authority", "this attempt no longer holds the task");
/** One call of a core tool: its environment, the attempt, and `name`, the step the call is journaled under. */
export type CoreCall = {
  e: ToolEnv;
  a: AttemptCtx;
  store: Store;
  ws: WorkspaceId;
  name: string;
  tool: string;
  granted: boolean;
  settler: boolean;
  /** A read journaled as the call's step, so a replay sees the same answer. */
  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
};
/** A core tool's arguments, parsed by its declared schema. */
export type Args<K extends CoreToolName> = z.infer<(typeof CORE_DECLS)[K]["schema"]>;
export type Handler<K extends CoreToolName> = (c: CoreCall, p: Args<K>) => Promise<CoreResult>;
/** A handler for every declared core tool: the compiler checks none is missing. */
export type Handlers = { [K in CoreToolName]: Handler<K> };
/** A core tool as the context offers it: its view, and who is offered it beyond a recipe's scope. */
export type CoreToolView = { view: ToolView; granted: boolean; settler: boolean; outcome: boolean; noChat: boolean };

/** Choices as plain text, wherever the reader answers in words (every notice channel, an owner's task handed back to them):
 *  numbered, each option lettered, the first marked recommended. */
export const choicesText = (q: z.infer<typeof Questions> | undefined): string =>
  (q ?? []).map((x, n) => [`\n\n**${n + 1}. ${x.question}**${x.multi ? " (pick any)" : ""}`, ...x.options.map((o, i) => `- ${String.fromCharCode(97 + i)}) ${o}${i === 0 ? " (recommended)" : ""}`)].join("\n")).join("");
/** The choices as the Board's form marker on the question's comment: one line, unable to close the comment early. */
export const formMarker = (q: z.infer<typeof Questions> | undefined): string => (q ? `\n<!-- aidenhq-questions:${JSON.stringify(q).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->` : "");

// A task tool's call: the acting ops, checked again under the transaction that acts, and its one journaled answer.
const fail = (r: Refusal): CoreResult => error(r.code, r.why);
export const isRefusal = (v: unknown): v is Refusal => z.object({ kind: z.literal("refused") }).safeParse(v).success;
const Done = z.object({ text: z.string() });
const Out = z.union([z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }), Done]);
// A step's answer, journaled whole: a refusal or the reply text, so a replay answers the same.
export const answer = async (p: Promise<unknown>): Promise<CoreResult> => {
  const r = Out.parse(await p);
  return "code" in r ? fail({ kind: "refused", code: r.code, why: r.why }) : ok(r.text);
};
export const refused = refuse;

/** A task tool's call: the core call plus its acting ops. */
type TaskCall = CoreCall & {
  /** This run's task (`n` undefined) or task number `n`, with its who and where. */
  target(tx: Tx, n: number | undefined): Promise<Info | undefined>;
  act: CoreAct;
  /** Owner-only writes: the run's authority, not just the task's owner, must be the owner's own. A granted agent acting on outside input (a mail, a comment someone else wrote) can hold one of these tools and still not move the owner's work. */
  ownerAct: CoreAct;
};
type CoreAct = (fn: Parameters<AttemptCtx["act"]>[1]) => ReturnType<AttemptCtx["act"]>;

function taskCall(c: CoreCall): TaskCall {
  const { a, ws, name, tool } = c;
  // A granted tool's grant is checked again, and held, in the transaction that acts: a revocation either commits first and
  // refuses the call, or waits for it.
  const act: CoreAct = (fn) =>
    a.act(name, async (w, by) => {
      if (!c.granted) return fn(w, by);
      const g = await w.tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = $3 for share", [ws, a.agent, tool]);
      const s = g.rowCount || !c.settler ? g : await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled for share", [ws, a.agent]);
      return s.rowCount ? fn(w, by) : refused("not_granted", `${tool} is not one of your tools`);
    });
  return {
    ...c,
    target: async (tx, n) => (n === undefined ? infoById(tx, ws, a.task) : infoByNumber(tx, ws, n)),
    act,
    ownerAct: (fn) => act(async (w, by) => (by.authority === "owner" ? fn(w, by) : refused("needs_owner_authority", "only the owner's own request can move the owner's work"))),
  };
}
/** A task tool's handler: it acts through its task call. */
export const task = <P>(run: (c: TaskCall, p: P) => Promise<CoreResult>) => (c: CoreCall, p: P) => run(taskCall(c), p);
