// The kernel writes Intake owes, drained from its outbox in order, each under the stable effect key it was queued with: a write
// already done (effects) is never sent again, and a write whose answer was lost is retried with the same key, which the kernel
// makes a no-op (a task's `source`, a comment's `key`, a close of a closed task). A refusal the kernel means for good (400, 403,
// 404, 422) drops that write and is logged; anything else stays for the next pass.
import { sendEvents, type SourceEventLike } from "./aidenhq-sdk/event-send.ts";
import { queueJudgment, type Ev } from "./rules.ts";
import type { Store } from "./store.ts";

export type Kernel = { call: (method: string, path: string, body?: unknown) => Promise<any> };
type Log = (msg: string, f?: Record<string, unknown>) => void;
const FINAL = new Set([400, 403, 404, 422]);
/** The Gmail label the owner puts on a thread to make it a task. */
const AIDEN = "Aiden";
const TOOL_TRIES = 6;

export async function drain(kernel: Kernel, store: Store, o: { now: () => number; log: Log; logged?: (id: string, seq: number) => void; agentId?: (key: string) => string | undefined; tool?: (connection: string, tool: string, args: Record<string, unknown>) => Promise<unknown> }): Promise<{ done: number; left: number }> {
  let done = 0;
  const ops = store.outbox();
  // The wake events go as one batch through the shared sender (the kernel answers each with its seq).
  const events = ops.filter((x) => x.op === "event");
  if (events.length) {
    const byId = new Map(events.map((x) => [(JSON.parse(x.body) as SourceEventLike).id, x.key]));
    const r = await sendEvents(async (body) => {
      const res = await kernel.call("POST", "/v1/events", body).then((json) => ({ status: 200, json }), (e) => ({ status: Number(e?.status) || 0, json: undefined }));
      for (const x of ((res.json as { results?: { id?: string; seq?: number }[] } | undefined)?.results ?? [])) if (x.id && typeof x.seq === "number") o.logged?.(x.id, x.seq);
      return res;
    }, events.map((x) => JSON.parse(x.body)));
    for (const id of r.sent) { store.done(byId.get(id)!, o.now()); done++; }
    for (const x of r.refused) { o.log("wake event refused", { id: x.id, why: x.why }); store.discard(byId.get(x.id)!); }
  }
  for (const x of ops.filter((y) => y.op !== "event")) {
    const b = JSON.parse(x.body);
    try {
      if (x.op === "file") {
        // A route names the agent by key; the kernel files by its id (the directory's).
        const agent = b.task.agent ? o.agentId?.(b.task.agent) : undefined;
        if (b.task.agent && !agent) { o.log("routed task waits: its agent isn't in the directory yet", { agent: b.task.agent }); continue; }
        const t = await kernel.call("POST", "/v1/tasks", agent ? { ...b.task, agent } : b.task);
        // Only the owner's tasks track their conversation (later messages noted on them): a task routed to another module's
        // teammate is that teammate's, and Intake never posts on it (a follow-up there is judged instead).
        store.tx(() => { if (b.task.owner) for (const conv of b.convs as string[]) store.putMarker({ conv, task: String(t.id), key: b.key, name: b.name ?? null, author: b.author, account: b.account ?? null }, o.now()); store.done(x.key, o.now()); });
      } else {
        if (x.op === "comment") {
          const r = await kernel.call("POST", `/v1/tasks/${encodeURIComponent(b.task)}/comment`, { body: b.body, key: b.key });
          // The task closed before the note: its conversation has no open task now, and the item is judged instead.
          if (r?.already) { store.tx(() => { store.closeTask(b.task); if (b.item) queueJudgment(store, b.item as Ev, o.now()); store.done(x.key, o.now()); }); done++; continue; }
        }
        if (x.op === "close") await kernel.call("POST", `/v1/tasks/${encodeURIComponent(b.task)}/close`, { status: b.status, body: b.body });
        if (x.op === "notify") await kernel.call("POST", "/v1/notify", b);
        // A closed email task's thread loses the `Aiden` label, so the label marks open work only (module.yaml calls: gmail_label).
        if (x.op === "unlabel") {
          if (!o.tool) throw new Error("no tool client");
          await o.tool("google_workspace", "gmail_label", { thread_id: b.thread, remove: [AIDEN], ...(b.account ? { account: b.account } : {}) });
        }
        store.done(x.key, o.now());
      }
      done++;
    } catch (e) {
      const status = Number((e as { status?: number }).status);
      if (FINAL.has(status)) { o.log("kernel refused a write; dropped", { key: x.key, status, err: String((e as Error).message).slice(0, 200) }); store.discard(x.key); continue; }
      // A tool call (the Gmail label) that keeps failing is dropped after a few passes, logged: it can't block the outbox.
      if (x.op === "unlabel" && x.tries + 1 >= TOOL_TRIES) { o.log("tool call failed repeatedly; dropped", { key: x.key, err: String((e as Error).message).slice(0, 200) }); store.discard(x.key); continue; }
      store.failed(x.key);
      o.log("kernel write not done yet; retried", { key: x.key, err: String((e as Error).message).slice(0, 200) });
    }
  }
  return { done, left: store.outbox(1).length };
}
