import { canonicalJson } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { Actor, Input, isBound, isMap, type RequestPolicy, modelToolName, ownerDecisionsBlock, PromptApplies, selectPrompts, TOOL_NAME, toolUnavailable, withoutGoalArg, type AttemptRef, type UserId } from "../kinds/index.ts";
import { view as memoryView } from "../memory/index.ts";
import { grantCounts, isOwnerPrincipal, policyFor, scopeOf } from "../policy/index.ts";
import { grantOnly } from "../sandbox/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { listChats, type AttemptCtx } from "../work/index.ts";
import type { Prompts } from "./prompts.ts";
import type { CoreToolView } from "./core-kit.ts";
import { render, ToolView, type Context, type Down, type Envelope, type Facts, type Line, type ModulePrompt } from "./render.ts";
import type { SkillIndex } from "../modhost/index.ts";
import { THREAD_BUDGET, THREAD_EACH } from "./fence.ts";
import { namedIn, tailOf, toolUse } from "./tail.ts";
import { WEB, WEB_TOOLS } from "../tool-rows/index.ts";
import { loadOutsiderContext, outsiderToolNames, renderOutsider } from "./outsider-context.ts";

// The context shell: one read transaction loads what a work item's first attempt renders, and the rendered text is
// persisted once per work item, so every attempt of the item (engine retries, P5, a contract successor) sends the same
// bytes while the tools it is offered are unchanged. [R:core.context-per-item]

const CHAT_HISTORY = 20;
const CHAT_WINDOW_MS = 86_400_000;
const RECENT_CHATS = 5;

export type ContextDeps = {
  prompts: Prompts;
  skills(): SkillIndex;
  // Each connection's guide (when to use it), by connection name.
  guides(): ReadonlyMap<string, string>;
  facts(): Facts;
  // The names of the loaded modules, for prompts' `modules` selector: the module host's `loaded()`.
  modules(): string[];
  // The core tools (connection `core`), always offered unless a recipe scope leaves them out.
  coreTools(): CoreToolView[];
  // The tools each agent's manifest names one by one (`<connection>.<tool>`, by agent key): the ranking's last word before names.
  declared?(): ReadonlyMap<string, ReadonlySet<string>>;
  attests(connection: string): boolean;
  now(): Date;
  log(msg: string, fields?: Record<string, unknown>): void;
};
type Ref = Pick<AttemptRef, "ws" | "agent" | "task" | "attempt">;

const AgentRow = z.object({
  key: z.string(),
  name: z.string(),
  model: z.string(),
  effort: z.string().nullable(),
  enabled: z.boolean(),
  settler: z.boolean(),
  read_only: z.boolean(),
  max_parallel: z.number(),
  module: z.string().nullable(),
  handbook: z.string(),
  // The agent's own saved rules (self_change, a module agent's instance rules), read after its handbook.
  rules: z.string().nullable(),
  skills: z.array(z.string()),
});
const ToolRow = z.object({
  needs_owner: z.boolean().optional(),
  connection: z.string(),
  tool: z.string(),
  description: z.string(),
  input_schema: z.record(z.string(), z.unknown()),
  access: z.enum(["read", "write", "destructive"]),
  fenced: z.boolean(),
  egress: z.boolean().default(false),
});
const PromptRow = z.object({ module: z.string(), id: z.string(), text: z.string(), applies: z.unknown(), first: z.boolean() });
const TaskRow = z.object({ title: z.string(), body: z.string(), ptitle: z.string().nullable(), pbody: z.string().nullable(), chat: z.boolean(), chat_agent: z.string().nullable(), conversation: z.string().nullable(), aside_of: z.string().nullable(), proof: z.boolean(), read_only: z.boolean() });
const ItemRow = z.object({ authority: z.enum(["owner", "external"]), work_item: z.string(), from_rev: z.coerce.bigint(), to_rev: z.coerce.bigint() });
const CommentRow = z.object({ author: Actor, body: z.string(), kind: z.enum(["comment", "notice"]), from_task: z.string().nullable(), operator: z.boolean() });
const AttachmentRow = z.object({ id: z.string(), name: z.string(), mime: z.string(), size: z.coerce.number() });
const Named = z.object({ id: z.string(), name: z.string() });
const UserRow = Named.extend({ role: z.enum(["owner", "member"]) });
const Persisted = z.object({ instructions: z.string(), tools: z.array(ToolView), at: z.date(), prefix_rev: z.string() });
const Said = z.object({ kind: z.literal("comment"), body: z.string(), operator: z.literal(true).optional() });

async function itemOf(tx: Tx, ref: Ref) {
  const { rows } = await tx.query(
    `select a.authority, a.work_item, wi.from_rev, wi.to_rev from core.attempts a join core.work_items wi on wi.workspace_id = a.workspace_id and wi.id = a.work_item
     where a.workspace_id = $1 and a.id = $2`,
    [ref.ws, ref.attempt],
  );
  return ItemRow.parse(rows[0]);
}

const AsideRow = z.object({ number: z.coerce.number(), title: z.string(), body: z.string() });
const AsideLine = z.object({ author: Actor, body: z.string() });
const ASIDE_COMMENTS = 8;
const ASIDE_CHILDREN = 20;

/** The task a side chat is about, as data: its text, its newest comments and its sub-tasks (never the task's own run). */
async function asideText(tx: Tx, ws: string, task: string): Promise<{ title: string; body: string }> {
  const t = AsideRow.parse((await tx.query("select number, title, body from core.tasks where workspace_id = $1 and id = $2", [ws, task])).rows[0]);
  const comments = (await tx.query("select author, body from core.comments where workspace_id = $1 and task_id = $2 and kind = 'comment' order by at desc, id desc limit $3", [ws, task, ASIDE_COMMENTS])).rows
    .map((r) => AsideLine.parse(r))
    .reverse();
  const children = (await tx.query("select number, title, status from core.tasks where workspace_id = $1 and parent_id = $2 and status <> 'cancelled' order by number limit $3", [ws, task, ASIDE_CHILDREN])).rows;
  const said = comments.map((c) => `- ${c.author.kind === "user" ? "the owner" : c.author.kind}: ${c.body}`);
  const subs = children.map((k) => `- T-${z.coerce.number().parse(k.number)} ${z.string().parse(k.title)} (${z.string().parse(k.status)})`);
  return { title: `T-${t.number} ${t.title}`, body: [t.body, said.length ? `Newest comments:\n${said.join("\n")}` : "", subs.length ? `Sub-tasks:\n${subs.join("\n")}` : ""].filter(Boolean).join("\n\n") };
}

/** The policy the attempt runs under (null: the owner's own work) and the ask it answers. */
export async function attemptPolicy(tx: Tx, ref: Pick<Ref, "ws" | "attempt">) {
  const { rows } = await tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [ref.ws, ref.attempt]);
  const ask = z.uuid().nullable().parse(rows[0]?.ask_id ?? null);
  return { policy: await policyFor(tx, { ws: ref.ws, policy: z.uuid().nullable().parse(rows[0]?.policy_id ?? null) }), ask };
}

/**
 * A bound run's context (it answers someone other than the owner): the outsider context's instructions and only the tools it
 * names, from the agent's grants and the core's own. Nothing of the owner's is read.
 */
async function boundRender(tx: Tx, ref: Ref, d: ContextDeps, run: { policy: RequestPolicy; ask: string | null; at: Date }): Promise<{ instructions: string; tools: ToolView[] }> {
  const oc = await loadOutsiderContext(tx, ref.ws, run.policy, { now: run.at, ask: run.ask });
  const name = z.string().parse((await tx.query("select name from core.agents where workspace_id = $1 and id = $2", [ref.ws, ref.agent])).rows[0]?.name);
  return { instructions: renderOutsider(oc, { agentName: name }), tools: await boundTools(tx, ref, d, new Set(oc.tools)) };
}

/** The tools a bound run is offered: the outsider context's allowed names, held grants and core tools that are not drifted. */
async function boundTools(tx: Tx, ref: Ref, d: ContextDeps, allowed: ReadonlySet<string>): Promise<ToolView[]> {
  const granted = (
    await tx.query(
      `select t.connection, t.tool, t.description, t.input_schema, t.access, t.fenced, a.read_only from core.grants g
       join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
       join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
       where g.workspace_id = $1 and g.agent_id = $2 and t.drift is null order by t.connection, t.tool`,
      [ref.ws, ref.agent],
    )
  ).rows.flatMap((r) => {
    const t = ToolRow.parse(r);
    if (!grantCounts(r.read_only === true, t.connection, t.access)) return [];
    if (!allowed.has(`${t.connection}.${t.tool}`) || toolUnavailable(t.connection, t.tool, t.input_schema)) return [];
    return [toolView(t.connection, t.tool, { description: t.description, parameters: withoutGoalArg(t.input_schema), access: t.access, fenced: t.fenced })];
  });
  const held = new Set(granted.map((t) => `${t.connection}.${t.tool}`));
  const core = d.coreTools().map((l) => l.view).filter((v) => allowed.has(`core.${v.tool}`) && !held.has(`core.${v.tool}`));
  return [...granted, ...core].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const agentOf = async (tx: Tx, ref: Ref) =>
  AgentRow.parse(
    (
      await tx.query(
        "select key, name, model, effort, enabled, settler, read_only, max_parallel, module, handbook, rules, skills from core.agents where workspace_id = $1 and id = $2",
        [ref.ws, ref.agent],
      )
    ).rows[0],
  );

// An owner chat (one of the agent's many) or a task.
const ownTask = async (tx: Tx, ref: Ref) =>
  TaskRow.parse(
    (
      await tx.query(
        `select t.title, t.body, p.title as ptitle, p.body as pbody, t.chat_agent is not null as chat, t.chat_agent, t.conversation, t.aside_of, coalesce(t.executor ? 'proof', false) as proof, t.read_only from core.tasks t
         left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id where t.workspace_id = $1 and t.id = $2`,
        [ref.ws, ref.task],
      )
    ).rows[0],
  );

/** The tools a work item is offered at render time: grant, scope, read-only, core-tool and drift filters, before the tail ranking. */
async function offeredTools(tx: Tx, ref: Ref, d: ContextDeps, o: { item: z.infer<typeof ItemRow>; agent: z.infer<typeof AgentRow>; own: z.infer<typeof TaskRow> }): Promise<ToolView[]> {
  const { item, agent, own } = o;
  const chat = own.chat;

  // Tools only the owner's own request can use: the chat is where they ask.
  const ownersAsk = new Set<string>();
  const granted = (
    await tx.query(
      `select t.connection, t.tool, t.description, t.input_schema, t.access, t.needs_owner, t.fenced, t.egress from core.grants g
       join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
       where g.workspace_id = $1 and g.agent_id = $2 and t.drift is null order by t.connection, t.tool`,
      [ref.ws, ref.agent],
    )
  ).rows.flatMap((r) => {
    const t = ToolRow.parse(r);
    // The catalog marks such a tool unavailable at its refresh; one loaded before that refresh is left out here.
    if (toolUnavailable(t.connection, t.tool, t.input_schema)) return [];
    if (!grantCounts(agent.read_only, t.connection, t.access)) return [];
    if (own.read_only && (t.access !== "read" || t.egress)) return [];
    if (t.needs_owner) ownersAsk.add(`${t.connection}.${t.tool}`);
    return [toolView(t.connection, t.tool, { description: t.description, parameters: withoutGoalArg(t.input_schema), access: t.access, fenced: t.fenced })];
  });
  const scope = await scopeOf(tx, ref.ws, item.work_item);
  // A recipe run is offered what its scope names plus its outcome tools; owner chat is never offered a destructive tool (that
  // work goes to a self-task, so the chat never waits on a decision), but for one that takes the owner's own request (its escalation is
  // detached, as a send's is), nor holds the computer grant. [R:core.no-chat-suspension]
  const waits = (t: ToolView) => (t.access === "destructive" && !ownersAsk.has(`${t.connection}.${t.tool}`)) || grantOnly(t);
  const inScope = (t: ToolView) => scope === null || scope.includes(`${t.connection}.${t.tool}`);
  // A granted local core tool comes with the grants above; the settler's own tools also come to the settler.
  const held = new Set(granted.map((t) => `${t.connection}.${t.tool}`));
  const local = d.coreTools().filter((l) => (!l.granted || (agent.settler && l.settler && !held.has(`core.${l.view.tool}`))) && !(chat && l.noChat));
  // A release proof (loop/proof.ts) is offered exactly its scope: its verdict is the kernel's, so it gets no outcome tool. Nor does
  // a task that can only read: it answers in its last message.
  const tools = [...granted.filter(inScope), ...local.filter((l) => (l.outcome && !own.proof && !own.read_only) || (inScope(l.view) && !(own.read_only && l.view.access !== "read"))).map((l) => l.view)].filter((t) => !(chat && waits(t)));
  const names = new Set<string>();
  for (const t of tools) {
    if (names.has(t.name)) throw new Error(`two tools are offered as ${t.name}`);
    names.add(t.name);
  }
  return tools;
}

/** Everything a work item's context renders, read in the caller's transaction. */
export async function loadContext(tx: Tx, ref: Ref, d: ContextDeps, at: Date): Promise<{ context: Context; chat: boolean; readOnly: boolean }> {
  const item = await itemOf(tx, ref);
  const agent = await agentOf(tx, ref);
  const own = await ownTask(tx, ref);
  const chat = own.chat;
  const tools = await offeredTools(tx, ref, d, { item, agent, own });

  // Every agent on this loop is a crew agent (Engineers run through the coding harness), so `profile` is `crew`.
  const fields = { profile: "crew", key: agent.key, name: agent.name, model: agent.model, effort: agent.effort, enabled: agent.enabled, settler: agent.settler, max_parallel: agent.max_parallel, module: agent.module };
  const modules = d.modules();
  // Selected once, here: a prompt the agent never receives neither ranks its tools nor is persisted with its context.
  const loaded: ModulePrompt[] = (await tx.query("select module, id, text, applies, first from core.module_prompts where workspace_id = $1", [ref.ws])).rows.flatMap((r) => {
    const p = PromptRow.parse(r);
    const applies = PromptApplies.safeParse(p.applies);
    // The loader refuses such a row first; one that slipped through drops only its own prompt, loudly.
    if (!applies.success) {
      d.log("context: module prompt skipped, its when/unless selectors are invalid", { prompt: `${p.module}.${p.id}`, error: applies.error });
      return [];
    }
    return [{ module: p.module, id: p.id, text: p.text, first: p.first, applies: applies.data }];
  });
  const modulePrompts = selectPrompts(loaded, { tools: new Set(tools.map((t) => `${t.connection}.${t.tool}`)), modules, fields });

  // Past the direct cap, the least used go to the run's tail (tail.ts): ranked once, persisted with the item's context.
  const words = [d.prompts.rules.text, chat ? d.prompts.chat.text : d.prompts.loop.text, agent.handbook, agent.rules ?? "", ...modulePrompts.map((p) => p.text)].join("\n");
  const tail = await tailOf(tools, () => toolUse(tx, ref.ws, ref.agent, at), new Set([...(d.declared?.().get(agent.key) ?? []), ...namedIn(words, tools), ...Object.keys(WEB_TOOLS).map((t) => `${WEB}.${t}`)]), await offlineNow(tx, ref.ws));
  const offered = tools.map((t) => (tail.has(`${t.connection}.${t.tool}`) ? { ...t, tail: true as const } : t));

  const t = own;

  // Who wrote what, from the verified author: only the owner principal is a user turn, never an agent that inherits
  // owner authority (a comment's `authority` column says what it may do, not who it is).
  const users = new Map((await tx.query("select id, name, role from core.users where workspace_id = $1 and disabled_at is null", [ref.ws])).rows.map((r) => {
    const u = UserRow.parse(r);
    return [u.id, u];
  }));
  const agents = new Map((await tx.query("select id, name from core.agents where workspace_id = $1", [ref.ws])).rows.map((r) => {
    const a = Named.parse(r);
    return [a.id, a.name];
  }));
  const owned = (a: Actor) => isOwnerPrincipal(a, { userRole: (u: UserId) => users.get(u)?.role, attests: d.attests });
  // Who sent it: a fixed kind outside the fence, and the sender's own name or id (sender-controlled) inside it.
  const sender = (a: Actor): Pick<Line, "label" | "sender"> => {
    switch (a.kind) {
      case "user":
        return { label: "a person", sender: users.get(a.user)?.name ?? "a former user" };
      case "agent":
        return { label: "an agent", sender: agents.get(a.agent) ?? a.agent };
      case "connector":
        return { label: a.connection, sender: a.externalId };
      case "schedule":
        return { label: "a schedule", sender: a.schedule };
      case "system":
        return { label: "the system", sender: "" };
      default: {
        const never: never = a;
        return never;
      }
    }
  };

  // The thread by revision: a comment that is input to this agent past the item's start is never thread. The item's own
  // ones render once, last, as its inputs; later ones are the next item's. A reply committed before this item spawned
  // is in it, however late it committed.
  // A task's thread is the newest comments within the shared character budget (fence.ts), each counted as cut; a chat's
  // is its last day, at most CHAT_HISTORY. `shown` is how many comments there are in all, so those left out are counted.
  const rows = (
    await tx.query(
      `select * from (
         select c.author, c.body, c.kind, c.operator, a.task_id as from_task, c.at, c.id, count(*) over () as shown,
                sum(least(length(btrim(regexp_replace(c.body, '<!--.*?-->', '', 'g'))), $7)) over (order by c.at desc, c.id desc rows unbounded preceding) as used
         from core.comments c
         left join core.attempts a on a.workspace_id = c.workspace_id and a.id = c.author->>'attempt'
         where c.workspace_id = $1 and c.task_id = $2
           and not exists (select 1 from core.inputs n where n.workspace_id = c.workspace_id and n.agent_id = $3 and n.task_id = c.task_id
                           and n.comment_id = c.id and n.revision > $4)
           and ($5::timestamptz is null or c.at >= $5)
       ) t where ($8::int is null or t.used <= $8)
       order by t.at desc, t.id desc limit $6`,
      [ref.ws, ref.task, ref.agent, item.from_rev.toString(), chat ? new Date(at.getTime() - CHAT_WINDOW_MS) : null, chat ? CHAT_HISTORY : null, THREAD_EACH, chat ? null : THREAD_BUDGET],
    )
  ).rows;
  const threadLeftOut = chat ? 0 : Math.max(0, Number(rows[0]?.shown ?? 0) - rows.length);
  const thread = rows
    .map((r): Line => {
      const c = CommentRow.parse(r);
      // Its own reply on this task is the agent's history; its words from another task, or from an attempt retention
      // pruned (so no longer provably this task's), are data like anyone's.
      const self = c.kind === "comment" && c.author.kind === "agent" && c.author.agent === ref.agent && c.from_task === ref.task;
      return { from: owned(c.author) ? "owner" : self ? "self" : "other", ...sender(c.author), text: c.body, ...(c.operator ? { operator: true } : {}) };
    })
    .reverse();

  const inputs = (
    await tx.query(
      `select n.sender, n.authority, n.body, n.comment_id from core.inputs n where n.workspace_id = $1 and n.agent_id = $2 and n.task_id = $3
       and n.revision > $4 and n.revision <= $5 order by n.revision`,
      [ref.ws, ref.agent, ref.task, item.from_rev.toString(), item.to_rev.toString()],
    )
  ).rows.map((r): Line => {
    const n = Input.parse(r);
    // Only the owner's own posted comment is a user turn; any other envelope (an event, an assignment, a decision) is data,
    // whoever it is attributed to.
    const said = Said.safeParse(n.body);
    if (said.success) return { from: owned(n.sender) ? "owner" : "other", ...sender(n.sender), text: said.data.body, ...(said.data.operator ? { operator: true } : {}) };
    const body = isMap(n.body) ? n.body : { value: n.body };
    const kind = typeof body.kind === "string" ? body.kind : undefined;
    const by: Envelope["by"] = owned(n.sender) ? "owner" : n.sender.kind === "agent" || n.sender.kind === "schedule" ? n.sender.kind : "other";
    return { from: "other", ...sender(n.sender), text: JSON.stringify(n.body), ...(kind ? { kind } : {}), envelope: { kind: kind ?? "", by, body } };
  });

  const about = t.aside_of ? await asideText(tx, ref.ws, t.aside_of) : undefined;
  // The files that arrived by the item's input snapshot: a file uploaded after that snapshot belongs to the next item,
  // even while this one is still starting.
  const attachments = (
    await tx.query(
      `select a.id, a.name, a.mime, octet_length(a.bytes) as size from core.attachments a
       join (select coalesce(max(n.at), $6::timestamptz) as at from core.inputs n where n.workspace_id = $1 and n.agent_id = $3 and n.task_id = $2
             and n.revision > $4 and n.revision <= $5) snap on a.at <= snap.at
       where a.workspace_id = $1 and a.task_id = $2 order by a.id`,
      [ref.ws, ref.task, ref.agent, item.from_rev.toString(), item.to_rev.toString(), at],
    )
  ).rows.map((r) => AttachmentRow.parse(r));
  // Other chats' titles are the owner's alone. They are listed only in the agent's own chat with no source conversation
  // (others can read the reply in one), on a run whose every input has the owner's authority. A bound run never gets here.
  const ownerChat = t.chat_agent === ref.agent && t.conversation === null && item.authority === "owner";
  const recent = ownerChat ? await listChats(tx, ref.ws, ref.agent, { limit: RECENT_CHATS, except: ref.task, asOf: at }) : [];
  const index = d.skills();
  // The skills every agent gets (the owner's `agent_skills_all`) join its own list.
  const every = z.array(z.string()).catch([]).parse((await tx.query("select value from core.settings where workspace_id = $1 and key = 'agent_skills_all'", [ref.ws])).rows[0]?.value);
  const skills = [...new Set([...agent.skills, ...every])].flatMap((id) => {
    const s = index.get(id);
    return s ? [{ id, summary: s.summary }] : [];
  });
  const profile = z.string().catch("").parse((await tx.query("select value from core.settings where workspace_id = $1 and key = 'owner_profile'", [ref.ws])).rows[0]?.value);
  return {
    chat,
    readOnly: own.read_only,
    context: {
      prompts: d.prompts,
      handbook: agent.handbook.trim(),
      rules: agent.rules?.trim() ?? "",
      moduleAgent: agent.module !== null,
      fields,
      modules,
      modulePrompts,
      skills,
      tools: offered,
      facts: d.facts(),
      now: at,
      memory: await memoryView(tx, ref.ws, ref.agent, at),
      decisions: ownerDecisionsBlock(profile),
      task: {
        title: t.title,
        body: t.body,
        ...(attachments.length ? { attachments } : {}),
        ...(t.ptitle !== null ? { parent: { title: t.ptitle, body: t.pbody ?? "" } } : {}),
        ...(about ? { about } : {}),
      },
      sources: await sourcesOf(tools, d.guides()),
      down: await downOf(tx, ref.ws, tools),
      recent,
      thread,
      ...(threadLeftOut ? { threadLeftOut } : {}),
      inputs,
    },
  };
}

const DownRow = z.object({
  name: z.string(),
  status: z.enum(["connected", "needs_connect", "problem", "disabled"]),
  last_ok_at: z.date().nullable(),
  accounts: z.array(z.object({ id: z.string(), label: z.string(), state: z.enum(["ok", "expired", "unknown"]) })).nullable(),
});

/** The offered tools' connections that say when to use them, by name. */
function sourcesOf(tools: ToolView[], guides: ReadonlyMap<string, string>): { connection: string; guide: string }[] {
  const names = [...new Set(tools.map((t) => t.connection))].filter((n) => guides.has(n));
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((connection) => ({ connection, guide: guides.get(connection) ?? "" }));
}

/** The offered tools' connections that are down now (their status row; an account that expired while others work is named). */
async function downOf(tx: Tx, ws: string, tools: ToolView[]): Promise<Down[]> {
  const names = [...new Set(tools.map((t) => t.connection))];
  if (!names.length) return [];
  const { rows } = await tx.query("select c.name, c.status, c.last_ok_at, l.accounts from core.connections c join core.connection_account_list l on l.workspace_id = c.workspace_id and l.name = c.name where c.workspace_id = $1 and c.name = any($2) and c.status <> 'disabled' order by c.name", [ws, names]);
  return rows.flatMap((r): Down[] => {
    const c = DownRow.parse(r);
    const since = c.last_ok_at?.toISOString() ?? null;
    if (c.status === "needs_connect") return [{ connection: c.name, cause: c.last_ok_at ? "expired" : "not_connected", since }];
    if (c.status === "problem") return [{ connection: c.name, cause: "problem", since }];
    return (c.accounts ?? []).filter((a) => a.state === "expired").map((a) => ({ connection: c.name, cause: "expired" as const, since, account: a.label }));
  });
}

/** A tool as offered under its model-facing name; a name the model cannot carry is refused, naming the tool. */
export function toolView(connection: string, tool: string, o: Pick<ToolView, "description" | "parameters" | "access" | "fenced">): ToolView {
  const name = modelToolName(connection, tool);
  if (!TOOL_NAME.test(name)) throw new Error(`tool ${connection}.${tool}: its model name ${name} is not 1-64 of a-z, A-Z, 0-9, _ and -`);
  return { name, connection, tool, ...o };
}

/** Whether two offered tool lists hold the same tool identities, whatever their order or presentation. */
function sameToolSet(a: readonly ToolView[], b: readonly ToolView[]): boolean {
  const keys = (tools: readonly ToolView[]) => tools.map((t) => `${t.connection}.${t.tool}`).sort();
  const x = keys(a);
  const y = keys(b);
  return x.length === y.length && x.every((k, i) => k === y[i]);
}

/**
 * The item's persisted context: its existing row is returned unchanged while the tools `loadContext` would offer are the same
 * set; when that set changes (a grant, scope, read-only, core-tool or drift filter now keeps or drops a tool), the context is
 * loaded and rendered again at `now`, its prefix stored once per distinct text, and a fresh thread is owed until a box
 * launches with the new prefix (`fresh_thread`).
 */
async function ensureContext(tx: Tx, ref: Ref, d: ContextDeps): Promise<{ prefixRev: string; at: string; refreshed: boolean }> {
  const item = await itemOf(tx, ref);
  const stored = async () => {
    const { rows } = await tx.query(
      `select c.prefix_rev, c.at, c.fresh_thread, p.tools from core.contexts c join core.context_prefixes p on p.workspace_id = c.workspace_id and p.rev = c.prefix_rev
       where c.workspace_id = $1 and c.work_item = $2`,
      [ref.ws, item.work_item],
    );
    const r = rows[0] ? z.object({ prefix_rev: z.string(), at: z.date(), fresh_thread: z.boolean(), tools: z.array(ToolView) }).parse(rows[0]) : undefined;
    return r && { prefixRev: r.prefix_rev, at: r.at.toISOString(), tools: r.tools, freshThread: r.fresh_thread };
  };
  const had = await stored();
  if (had) {
    // An agent box that has not exited keeps the context its thread started with: a contract successor adopts it rather than launching.
    const live = await tx.query(
      `select 1 from core.sandboxes where workspace_id = $1 and work_item = $2 and kind = 'session' and spec->>'mode' = 'agent'
       and state in ('launching', 'running', 'stopping')`,
      [ref.ws, item.work_item],
    );
    if (live.rowCount) return { prefixRev: had.prefixRev, at: had.at, refreshed: false };
  }
  const { policy, ask } = await attemptPolicy(tx, ref);
  if (had) {
    const offered = isBound(policy)
      ? await boundTools(tx, ref, d, new Set(await outsiderToolNames(tx, ref.ws, policy)))
      : await offeredTools(tx, ref, d, { item, agent: await agentOf(tx, ref), own: await ownTask(tx, ref) });
    if (sameToolSet(had.tools, offered)) return { prefixRev: had.prefixRev, at: had.at, refreshed: had.freshThread };
  }
  const at = d.now();
  const r = isBound(policy) ? await boundRender(tx, ref, d, { policy, ask, at }) : await loadContext(tx, ref, d, at).then(({ context, chat }) => render(context, { chat }));
  const tools = canonicalJson(r.tools);
  const rev = createHash("sha256").update(r.instructions).update(tools).digest("hex");
  // Published only while this attempt's agent still holds the item: a hand-over that moved it (and deleted its context) waits
  // on this lock or is seen here, so a context rendered for the old agent never outlives the move.
  const holder = await tx.query(
    `select 1 from core.work_items wi join core.attempts a on a.workspace_id = wi.workspace_id and a.work_item = wi.id
     where wi.workspace_id = $1 and wi.id = $2 and a.id = $3 and wi.agent_id = a.agent_id and a.state = 'running' for share of wi`,
    [ref.ws, item.work_item, ref.attempt],
  );
  if (!holder.rowCount) throw new Error(`context for ${item.work_item}: attempt ${ref.attempt} no longer holds the item`);
  await tx.query("insert into core.context_prefixes (workspace_id, rev, instructions, tools) values ($1, $2, $3, $4) on conflict do nothing", [ref.ws, rev, r.instructions, tools]);
  if (had) {
    await tx.query(
      "update core.contexts set prefix_rev = $3, at = $4, fresh_thread = true where workspace_id = $1 and work_item = $2 and prefix_rev = $5",
      [ref.ws, item.work_item, rev, at, had.prefixRev],
    );
  } else {
    await tx.query("insert into core.contexts (workspace_id, work_item, prefix_rev, at) values ($1, $2, $3, $4) on conflict do nothing", [ref.ws, item.work_item, rev, at]);
  }
  const won = await stored();
  if (!won) throw new Error(`context for ${item.work_item} was not stored`);
  return { prefixRev: won.prefixRev, at: won.at, refreshed: won.freshThread };
}

/** Step `context`: the work item's persisted context, journaled as `{ prefixRev, at, refreshed }`. */
export async function contextStep(a: AttemptCtx, store: Store, d: ContextDeps): Promise<{ prefixRev: string; at: string; refreshed: boolean }> {
  const out = await a.step("context", () => store.tx((tx) => ensureContext(tx, a, d)));
  return z.object({ prefixRev: z.string(), at: z.string(), refreshed: z.boolean().default(false) }).parse(out);
}

/** The connections whose tools can only fail now: one that needs connecting, or is disabled. */
const offlineNow = async (tx: Tx, ws: string): Promise<Set<string>> =>
  new Set((await tx.query("select name from core.connections where workspace_id = $1 and status in ('needs_connect', 'disabled')", [ws])).rows.map((x) => z.string().parse(x.name)));

/**
 * The routed tools (`sends.route`) whose calls can only fail, whatever their own connection is: every leg is on such a connection,
 * or the first leg's is disabled (the owner's off switch refuses it, and a refusal never hands the words to the second).
 */
const routesDown = async (tx: Tx, ws: string, offline: Set<string>): Promise<Set<string>> => {
  const { rows } = await tx.query("select connection, tool, sends->'route' as r from core.tools where workspace_id = $1 and sends ? 'route'", [ws]);
  const disabled = new Set((await tx.query("select name from core.connections where workspace_id = $1 and status = 'disabled'", [ws])).rows.map((x) => z.string().parse(x.name)));
  const leg = (ref: string) => ref.slice(0, ref.indexOf("."));
  return new Set(rows.flatMap((x) => {
    const r = z.object({ first: z.string(), then: z.string() }).parse(x.r);
    return disabled.has(leg(r.first)) || (offline.has(leg(r.first)) && offline.has(leg(r.then))) ? [`${z.string().parse(x.connection)}.${z.string().parse(x.tool)}`] : [];
  }));
};

/**
 * What the item's first attempt persisted, with the tools of a connection that needs connecting or is disabled left out, read
 * per call: their calls can only fail, each is a function in the model request (OpenRouter loses arguments from
 * TOOL_SEARCH_LIMIT), and a reconnect brings them back on the next read. [R:core.context-per-item]
 */
export async function readContext(tx: Tx, ref: Ref): Promise<{ instructions: string; tools: ToolView[]; at: Date; prefixRev: string }> {
  const workItem = (await itemOf(tx, ref)).work_item;
  const { rows } = await tx.query(
    `select p.instructions, p.tools, c.at, c.prefix_rev from core.contexts c join core.context_prefixes p on p.workspace_id = c.workspace_id and p.rev = c.prefix_rev
     where c.workspace_id = $1 and c.work_item = $2`,
    [ref.ws, workItem],
  );
  if (!rows[0]) throw new Error(`no context for ${workItem}`);
  const r = Persisted.parse(rows[0]);
  const offline = await offlineNow(tx, ref.ws);
  const down = await routesDown(tx, ref.ws, offline);
  return { instructions: r.instructions, tools: r.tools.filter((t) => !offline.has(t.connection) && !down.has(`${t.connection}.${t.tool}`)), at: r.at, prefixRev: r.prefix_rev };
}
