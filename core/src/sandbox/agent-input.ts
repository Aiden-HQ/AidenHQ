import { z } from "zod";
import type { Store } from "../store/index.ts";
import type { SandboxCaller } from "./token.ts";
import { log } from "../kinds/index.ts";

// What reaches an agent's run while it runs (ADR 0024): the comments that arrived on its task after
// the run's snapshot, which the run's Codex takes into its live turn (`turn/steer`). A box asks for them (`GET /input`, held
// open a while) and says which its turn has read (`POST /input/ack`); a comment read is part of the run's work item and starts
// no second run. Handing a comment out consumes nothing: only an ack does, for ids the kernel itself would hand this box.

type Caller = SandboxCaller & { ref: NonNullable<SandboxCaller["ref"]> };
export type AgentInput = { id: string; text: string };
export type AgentInbox = {
  /** The comments this box's run has not read, oldest first, in the words its turn takes them in; undefined while its attempt no longer holds the work item. */
  next(caller: Caller): Promise<AgentInput[] | undefined>;
  /** Marks `ids` read, only those `next` would hand out now (an unbroken run from the oldest); how many were. */
  read(caller: Caller, ids: string[]): Promise<number | undefined>;
  /** Marks this box's generation as having started a fresh thread: earlier boxes' reads are no longer held by its thread. False when the generation is no longer live, undefined when the attempt holds no item. */
  rotated(caller: Caller): Promise<boolean | undefined>;
};

/** A long poll is held this long at most (a box asks again at once). */
const INPUT_WAIT_MS = 20_000;
const Ack = z.object({ ids: z.array(z.uuid()).max(50) });
const status = (n: number, text: string) => new Response(text, { status: n });

/** One held ask's registration for wakes: `dirty` is set by anything that may have changed what `next` answers. */
type InputWatch = { /** Clears the mark: what changed before this is read by the next `next`. */ seen(): void; /** Returns at once when marked, else at a wake, the abort or `ms`. */ wait(ms: number, signal: AbortSignal): Promise<void>; close(): void };
type InputWakes = { /** Listening before it returns, so a change after it is never missed. */ watch(ws: string, task: string, sandbox: string): Promise<InputWatch> };

type Watch = { task: string; sandbox: string; dirty: boolean; wake: (() => void) | undefined };
// One workspace's waiters and how far its event log was read for them.
type Slot = { watches: Set<Watch>; cursor: bigint; busy: boolean; again: boolean };

/**
 * What wakes a held ask: one shared LISTEN for the process, never one per ask. A box wakes on a new event of its own task (a comment,
 * the end of its attempt: the events notify names only the workspace, so one read of the log for the new events serves every waiter),
 * on a notice of its own box, and on a reconnect (notices may have been lost).
 */
export function inputWakes(store: Pick<Store, "listen" | "pool">): InputWakes {
  const slots = new Map<string, Slot>();
  const mark = (w: Watch) => {
    w.dirty = true;
    w.wake?.();
  };
  const markAll = () => slots.forEach((s) => s.watches.forEach(mark));
  const markWs = (s: Slot, tasks: ReadonlySet<string>) => s.watches.forEach((w) => tasks.has(w.task) && mark(w));

  async function sweep(ws: string, slot: Slot) {
    if (slot.busy) {
      slot.again = true;
      return;
    }
    slot.busy = true;
    try {
      do {
        slot.again = false;
        const { rows } = await store.pool.query(
          "select max(position) as head, array_agg(distinct task_id::text) filter (where task_id is not null) as tasks from events.log where workspace_id = $1 and position > $2",
          [ws, slot.cursor.toString()],
        );
        if (rows[0]?.head === null) continue;
        slot.cursor = BigInt(z.coerce.string().parse(rows[0]?.head));
        markWs(slot, new Set(z.array(z.string()).nullable().parse(rows[0]?.tasks) ?? []));
      } while (slot.again);
    } catch (e) {
      // The waiters look for themselves; the next notice reads the log again from the same place.
      log("error", "sandbox", "the inbox could not read the event log", e);
      slot.watches.forEach(mark);
    } finally {
      slot.busy = false;
    }
  }

  let listening: Promise<void> | undefined;
  const listen = () =>
    (listening ??= (async () => {
      const events = await store.listen("events", { notify: (ws) => { const s = slots.get(ws); if (s) void sweep(ws, s); }, reconnected: markAll });
      try {
        await store.listen("sandbox", { notify: (id) => slots.forEach((s) => s.watches.forEach((w) => w.sandbox === id && mark(w))), reconnected: markAll });
      } catch (e) {
        await events.close();
        throw e;
      }
    })().catch((e: unknown) => {
      listening = undefined;
      throw e;
    }));

  return {
    async watch(ws, task, sandbox) {
      await listen();
      let slot = slots.get(ws);
      if (!slot) {
        const { rows } = await store.pool.query("select coalesce((select position from events.heads where workspace_id = $1), 0) as head", [ws]);
        // Another ask may have made the slot meanwhile; its cursor then stands.
        slot = slots.get(ws) ?? { watches: new Set(), cursor: BigInt(z.coerce.string().parse(rows[0]?.head)), busy: false, again: false };
        slots.set(ws, slot);
      }
      const w: Watch = { task, sandbox, dirty: false, wake: undefined };
      slot.watches.add(w);
      const owner = slot;
      return {
        seen: () => { w.dirty = false; },
        wait: (ms, signal) =>
          new Promise<void>((resolve) => {
            if (w.dirty || signal.aborted || ms <= 0) return resolve();
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", done);
              w.wake = undefined;
              resolve();
            };
            const timer = setTimeout(done, ms);
            w.wake = done;
            signal.addEventListener("abort", done, { once: true });
          }),
        close: () => {
          owner.watches.delete(w);
          if (!owner.watches.size && slots.get(ws) === owner) slots.delete(ws);
        },
      };
    },
  };
}

/** `GET /input`: the comments now, or the first ones to arrive within the wait. `again`: the caller as its token resolves now. */
export async function serveInput(caller: SandboxCaller, req: Request, o: { inbox: AgentInbox; wakes: InputWakes; again(): Promise<SandboxCaller | undefined>; waitMs?: number }): Promise<Response> {
  const ref = caller.ref;
  if (caller.kind !== "session") return status(403, "forbidden");
  if (!ref) return status(503, "the run is between attempts; retry shortly");
  const asked = Number(new URL(req.url).searchParams.get("wait") ?? "");
  const until = Date.now() + Math.min(Number.isFinite(asked) && asked > 0 ? asked * 1000 : 0, o.waitMs ?? INPUT_WAIT_MS);
  // Registered before the first read, so a comment that lands after it wakes the next look.
  const watch = await o.wakes.watch(caller.ws, ref.task, caller.sandbox);
  try {
    for (;;) {
      watch.seen();
      const comments = await o.inbox.next({ ...caller, ref });
      if (!comments) return status(503, "the run is between attempts; retry shortly");
      if (comments.length || Date.now() >= until || req.signal.aborted) {
        // The box is read again before the words leave: a generation retired or an attempt superseded meanwhile gets nothing.
        const now = await o.again();
        if (!now || now.kind !== "session" || now.gen !== caller.gen || now.ref?.attempt !== ref.attempt) return status(403, "forbidden");
        return Response.json({ comments }, { headers: { "cache-control": "no-store" } });
      }
      await watch.wait(until - Date.now(), req.signal);
    }
  } finally {
    watch.close();
  }
}

/** `POST /input/ack`. */
export async function serveAck(caller: SandboxCaller, req: Request, o: { inbox: AgentInbox }): Promise<Response> {
  const ref = caller.ref;
  if (caller.kind !== "session") return status(403, "forbidden");
  if (!ref) return status(503, "the run is between attempts; retry shortly");
  const body = Ack.safeParse(await req.json().catch(() => undefined));
  if (!body.success) return status(400, "send {ids: [comment ids]}");
  const read = await o.inbox.read({ ...caller, ref }, body.data.ids);
  return read === undefined ? status(503, "the run is between attempts; retry shortly") : Response.json({ read }, { headers: { "cache-control": "no-store" } });
}

/** `POST /input/rotated`: the box replaced its resumed thread with a fresh one, so its earlier turns' reads are handed again. */
export async function serveRotated(caller: SandboxCaller, o: { inbox: AgentInbox }): Promise<Response> {
  const ref = caller.ref;
  if (caller.kind !== "session") return status(403, "forbidden");
  if (!ref) return status(503, "the run is between attempts; retry shortly");
  const marked = await o.inbox.rotated({ ...caller, ref });
  if (marked === undefined) return status(503, "the run is between attempts; retry shortly");
  if (!marked) return status(409, "this box's generation is over");
  return Response.json({ rotated: true }, { headers: { "cache-control": "no-store" } });
}
