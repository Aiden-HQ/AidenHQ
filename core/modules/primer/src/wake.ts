import { isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";

// Who a Primer comment or a people's live-edit checkpoint wakes: the agent that published the document, on the task that
// published it, or on a "Revisions: <document>" task when that task is closed (found again by its marker, so a burst on a
// closed document files one task). The source only reports what happened ([R:design.event-log]); this subscriber maps a
// document to its publisher from the module's own delivered writes, and the kernel's pending-input batching is the burst
// rule: comments that arrive while the agent runs wait for its next round, and a round answers every open thread.
//
// Two passes: the Primer events themselves are vendor events, so their delivery (database only) only emits `primer.due` for
// each qualifying one; the module's own `primer.due` is the work pass, where the classification may wait for a write's receipt.
//
// What the agent is told names only ids, never a name or a body (it reads those through the fenced Primer tools), and no
// author: a comment is feedback to weigh, and a decision is the owner's words on the task or in chat.

const ID = /^[\w:.-]{1,200}$/;
const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : undefined);
// What makes a document: the publish writes. What the connection's own writes answer with an id of a comment or version: its echo.
const PUBLISH = ["primer_create_document", "primer_fork_document", "primer_promote_conversation"];
const OWN = ["primer_create_document", "primer_add_version", "primer_reply_to_thread", "primer_create_thread", "primer_apply_ops", "primer_fork_document", "primer_promote_conversation"];

type Hit = { task: string; agent: string; open: boolean } | null;
type Effect =
  | { kind: "enqueue"; position: string; agent: string; task: string; body: unknown; of: string[] }
  | { kind: "create_task"; position: string; agent: string; title: string; body: string; markers: string[]; of: string[] }
  | { kind: "emit"; position: string; event: "primer.due"; body: Due };
// What a Primer event says, kept on `primer.due` for the work pass.
type Due = { position: string; kind: string; doc: string; comment?: string; thread?: string; version?: string; automatic?: boolean };

const comment = (doc: string, thread: string | undefined, c: string) =>
  `New comment on Primer document ${doc} (thread ${thread ?? "unknown"}, comment ${c}). Read the open threads with the Primer tools and handle them as the primer-docs skill says.`;
const edit = (doc: string, v: string) =>
  `Primer document ${doc} was edited directly (checkpoint version ${v}). Read it and handle it as the primer-docs skill says.`;

// An event can beat the receipt of the write that made it (the connection's own reply comes back as a comment while its answer is still
// being recorded): classification waits, a few seconds at most, while a write on that document is still in flight. Work pass only.
const WAIT_MS = 10_000;
async function settled(ctx: HostApi, doc: string): Promise<void> {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 1_000))) {
    if ((await ctx.host("writes.pending", { tools: OWN, contains: doc })) !== true) return;
  }
}

const found = async (ctx: HostApi, tools: string[], contains: string): Promise<Hit> => {
  const r = await ctx.host("writes.found", { tools, contains });
  return isMap(r) && typeof r.task === "string" && typeof r.agent === "string" ? { task: r.task, agent: r.agent, open: r.open === true } : null;
};
// The newest agent task carrying the marker.
const byMarker = async (ctx: HostApi, marker: string): Promise<Hit> => {
  const r = await ctx.host("tasks.find", { markers: [marker] });
  const t = isMap(r) && Array.isArray(r.tasks) ? r.tasks.find((x) => isMap(x) && typeof x.assignee === "string" && x.assignee !== "owner") : undefined;
  return isMap(t) && typeof t.task === "string" && typeof t.assignee === "string" ? { task: t.task, agent: t.assignee, open: t.status === "open" || t.status === "waiting_owner" } : null;
};

export async function docActivity(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  const out: Effect[] = [];
  const waited = new Set<string>();
  // One Revisions task per document in a batch: a second event for it adds its words to the first one's.
  const filed = new Map<string, Extract<Effect, { kind: "create_task" }>>();
  for (const e of events) {
    if (!isMap(e) || typeof e.position !== "string") continue;
    if (e.kind === "primer.due") {
      if (e.source === "primer" && isMap(e.actor) && e.actor.kind === "system" && isMap(e.body)) await classify(ctx, e.position, e.body, out, filed, waited);
      continue;
    }
    if (!isMap(e.body) || !isMap(e.body.data)) continue;
    const d = e.body.data;
    const doc = id(d.document_id);
    if (!doc || (e.kind !== "primer.comment.created" && e.kind !== "primer.version.published")) continue;
    const due: Due = { position: e.position, kind: e.kind, doc };
    const c = id(d.comment_id);
    const thread = id(d.thread_id);
    const v = id(d.version_id);
    if (c) due.comment = c;
    if (thread) due.thread = thread;
    if (v) due.version = v;
    if (d.automatic === true) due.automatic = true;
    out.push({ kind: "emit", position: e.position, event: "primer.due", body: due });
  }
  return out;
}

async function classify(ctx: HostApi, at: string, due: Record<string, unknown>, out: Effect[], filed: Map<string, Extract<Effect, { kind: "create_task" }>>, waited: Set<string>): Promise<void> {
  const doc = id(due.doc);
  const from = typeof due.position === "string" ? due.position : at;
  if (!doc) return;
  let text: string;
  if (!waited.has(doc)) {
    await settled(ctx, doc);
    waited.add(doc);
  }
  if (due.kind === "primer.comment.created") {
    const c = id(due.comment);
    if (!c) return;
    // The connection's own replies arrive as comments too: a comment id one of its writes answered with is its echo.
    if (await found(ctx, OWN, c)) return;
    text = comment(doc, id(due.thread), c);
  } else if (due.kind === "primer.version.published") {
    const v = id(due.version);
    // Only people's live edits (automatic checkpoints); a version an agent published is its own.
    if (!v || due.automatic !== true || (await found(ctx, OWN, v))) return;
    text = edit(doc, v);
  } else return;
  const marker = `primer:doc:${doc}`;
  const held = await byMarker(ctx, marker);
  const owner = held?.open ? held : await found(ctx, PUBLISH, doc);
  if (!owner) return;
  if (owner.open) out.push({ kind: "enqueue", position: at, agent: owner.agent, task: owner.task, body: { text }, of: [from] });
  else {
    const made = filed.get(doc);
    if (made) {
      made.body = `${made.body}\n\n${text}`;
      made.of.push(from);
    } else {
      const effect: Extract<Effect, { kind: "create_task" }> = { kind: "create_task", position: at, agent: owner.agent, title: `Revisions: ${doc}`.slice(0, 200), body: text, markers: [marker], of: [from] };
      filed.set(doc, effect);
      out.push(effect);
    }
  }
}
