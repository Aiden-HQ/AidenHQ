// A job's reply goes back where the owner wrote: an agent's answer on a task is its job's final message (outcomes.ts, kind
// `reply`), posted there once as the agent. When the owner's newest words on that task came from a channel (the kernel labels
// them with the channel's id, `[telegram]`, `[whatsapp]`, when it posts them, channels.ts ownerMessageAs), the same reply is queued once for the owner's
// one notify path (notify.ts → the owner-channel module), which sends it to that channel only, headed by the agent and task
// so the owner's answer there comes back to the task. Words typed on the board keep the reply on the board, and the phone app
// (channel-push) alone gets it as its notification. The origin is read from the task's own comments, never from the reply or the dispatcher.
import type { Api } from "./channels.ts";
import type { Notice } from "./notify.ts";

/** Where the owner's words came from: a channel's id (its module name minus `channel-`), or the board. */
export type Via = "telegram" | "slack" | "whatsapp" | "push" | "board";
/** The source marker modtasks.ts writes on a task summon.ts filed. */
const SUMMONED = /<!--\s*source:summon:\S+\s*-->/;
/** An operator heads-up: its metadata marker, or that line alone in an unlabelled body (channel words carry a `[telegram]` label). */
const operatorPost = (body: string) => /<!--\s*aidenhq-from:operator\b/.test(body) || (!/^\[(telegram|slack|whatsapp|push)\b/.test(body) && /^\s*aidenhq-from:operator\b/m.test(body));
type C = { body?: unknown; authorUserId?: unknown; authorAgentId?: unknown; deletedAt?: unknown };

/** Where the owner's newest words on a task came from: a channel's label, "board" for words typed there (none, or a summoned task: undefined). Newest comment first. */
function ownerOrigin(issue: { description?: unknown; createdByUserId?: unknown; createdByAgentId?: unknown }, newestFirst: C[], stopAtOperator = false): Via | undefined {
  // A summoned task (summon.ts files it under a `summon:` source) answers in the conversation it was summoned in, through
  // conversation_reply only: nothing of it reaches the owner's own channel, whatever label the owner's words there carry.
  if (SUMMONED.test(String(issue.description ?? ""))) return undefined;
  const from = (t: string) => /^\[(telegram|slack|whatsapp|push)\b/.exec(t)?.[1] as Exclude<Via, "board"> | undefined;
  for (const c of newestFirst) {
    const body = String(c.body ?? "").trim();
    // The owner's words: a user's comment, not one of the kernel's or a module's marked posts.
    if (c.deletedAt || c.authorAgentId || !c.authorUserId || !body) continue;
    // An operator heads-up ends the search: it is not the owner's words, and nothing older is newer than it.
    if (stopAtOperator && operatorPost(body)) return undefined;
    if (body.includes("<!-- aidenhq")) continue;
    return from(body) ?? "board";
  }
  // A chat a channel opened for the owner (a Telegram `@agent …`): its description carries the label. An agent's task never
  // borrows it, whatever its description quotes.
  return issue.createdByUserId && !issue.createdByAgentId ? from(String(issue.description ?? "").trim()) : undefined;
}

/** The channel the owner wrote from (a label), else undefined. */
export const ownerVia = (issue: Parameters<typeof ownerOrigin>[0], newestFirst: C[]): Exclude<Via, "board"> | undefined => {
  const o = ownerOrigin(issue, newestFirst);
  return o === "board" ? undefined : o;
};

export function createReplyRelay({ owner, queue, log = () => {} }: {
  owner: Api;
  queue: (n: Notice) => void;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  /** Queues `body`, the reply `agent` just posted on `task`, for the channel the owner wrote from (if any). A turn of many names the
   * owner's comments it read (`reads`) and when it began (`start`): its reply is routed by those words, never by one that arrived
   * after it ended (a steer it read mid-turn counts). Without them, the task's newest words decide, as before. */
  return async (job: { agent: string; task: string }, body: string, turn?: { start?: number; reads?: string[] }): Promise<void> => {
    const t = encodeURIComponent(job.task);
    const [issue, comments, agent] = await Promise.all([owner("GET", `/api/issues/${t}`), owner("GET", `/api/issues/${t}/comments?order=desc&limit=500`), owner("GET", `/api/agents/${encodeURIComponent(job.agent)}`)]);
    // A task that is gone has no one to relay to; any other failed read throws with its status (outcomes.ts retries a 5xx).
    if (issue.status === 404) return;
    for (const [what, r] of [["task", issue], ["comments", comments]] as const) if (r.status !== 200) throw Object.assign(new Error(`reading task ${job.task}'s ${what}: ${r.status}`), { status: r.status });
    const listed = Array.isArray(comments.json) ? comments.json : [];
    const reads = new Set(turn?.reads ?? []);
    // Written before the turn began: its prompt's own words, for a turn that names no comment id.
    const before = (c: { createdAt?: unknown }) => turn?.start === undefined || !Number.isFinite(Date.parse(String(c.createdAt ?? ""))) || Date.parse(String(c.createdAt)) <= turn.start;
    // The turn's own words: the comments it read, where it names them; else those written before it began. A long-lived task can
    // push a read comment past any listing's window, so a turn whose ids are all absent falls back to the time filter instead of
    // relaying nothing. Newest-first, as ownerOrigin reads them; a comment with no time is kept (no word it could be dated by).
    const read = turn ? listed.filter((c) => reads.has(String((c as { id?: unknown }).id ?? ""))) : [];
    const spoken = turn ? (read.length ? read : listed.filter(before)) : listed;
    const origin = ownerOrigin(issue.json ?? {}, spoken, true);
    // Words typed on the board: the reply is already on the task, so only the phone app is told.
    const via = origin === "board" ? "push" : origin;
    if (!via) return;
    const name = String(agent.json?.name ?? "") || "Your agent";
    queue({ kind: "done", text: body, task: String(issue.json.identifier), reply: { via, agent: name, issue: String(issue.json.id) } });
    log("reply relayed", { task: job.task, via });
  };
}
