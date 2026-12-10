import { isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";

// Who a Primer comment or a people's live-edit checkpoint wakes: the agent that published the document, on the task that
// published it, or on a "Revisions: <document>" task when that task is closed (found again by its marker, so a burst on a
// closed document files one task). The source only reports what happened ([R:design.event-log]); this subscriber maps a
// document to its publisher from the module's own delivered writes, and the kernel's pending-input batching is the burst
// rule: comments that arrive while the agent runs wait for its next round, and a round answers every open thread.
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
  | { kind: "enqueue"; position: string; agent: string; task: string; body: unknown }
  | { kind: "create_task"; position: string; agent: string; title: string; body: string; markers: string[] };

const comment = (doc: string, thread: string | undefined, c: string) =>
  `New comment on Primer document ${doc} (thread ${thread ?? "unknown"}, comment ${c}). Read the open threads with the Primer tools and handle them as the primer-docs skill says.`;
const edit = (doc: string, v: string) =>
  `Primer document ${doc} was edited directly (checkpoint version ${v}). Read it and handle it as the primer-docs skill says.`;

// An event can beat the receipt of the write that made it (the connection's own reply comes back as a comment while its answer is still
// being recorded): classification waits, a few seconds at most, while a write on that document is still in flight.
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
  // One Revisions task per document in a batch: a second event for it adds its words to the first one's.
  const filed = new Map<string, Extract<Effect, { kind: "create_task" }>>();
  for (const e of events) {
    if (!isMap(e) || typeof e.position !== "string" || !isMap(e.body) || !isMap(e.body.data)) continue;
    const d = e.body.data;
    const doc = id(d.document_id);
    if (!doc) continue;
    let text: string;
    await settled(ctx, doc);
    if (e.kind === "primer.comment.created") {
      const c = id(d.comment_id);
      if (!c) continue;
      // The connection's own replies arrive as comments too: a comment id one of its writes answered with is its echo.
      if (await found(ctx, OWN, c)) continue;
      text = comment(doc, id(d.thread_id), c);
    } else if (e.kind === "primer.version.published") {
      const v = id(d.version_id);
      // Only people's live edits (automatic checkpoints); a version an agent published is its own.
      if (!v || d.automatic !== true || (await found(ctx, OWN, v))) continue;
      text = edit(doc, v);
    } else continue;
    const marker = `primer:doc:${doc}`;
    const held = await byMarker(ctx, marker);
    const owner = held?.open ? held : await found(ctx, PUBLISH, doc);
    if (!owner) continue;
    if (owner.open) out.push({ kind: "enqueue", position: e.position, agent: owner.agent, task: owner.task, body: { text } });
    else {
      const made = filed.get(doc);
      if (made) made.body = `${made.body}\n\n${text}`;
      else {
        const effect: Extract<Effect, { kind: "create_task" }> = { kind: "create_task", position: e.position, agent: owner.agent, title: `Revisions: ${doc}`.slice(0, 200), body: text, markers: [marker] };
        filed.set(doc, effect);
        out.push(effect);
      }
    }
  }
  return out;
}
