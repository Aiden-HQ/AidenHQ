import { z } from "zod";
import type { SandboxCaller } from "./token.ts";

// What reaches an agent's run while it runs (ADR 0024, legacy's engine inbox): the comments that arrived on its task after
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
};

/** A long poll is held this long at most (a box asks again at once), and looks every second. */
export const INPUT_WAIT_MS = 20_000;
const LOOK_MS = 1000;
const Ack = z.object({ ids: z.array(z.uuid()).max(50) });
const status = (n: number, text: string) => new Response(text, { status: n });

/** `GET /input`: the comments now, or the first ones to arrive within the wait. `again`: the caller as its token resolves now. */
export async function serveInput(caller: SandboxCaller, req: Request, o: { inbox: AgentInbox; again(): Promise<SandboxCaller | undefined>; waitMs?: number; lookMs?: number }): Promise<Response> {
  const ref = caller.ref;
  if (caller.kind !== "session") return status(403, "forbidden");
  if (!ref) return status(503, "the run is between attempts; retry shortly");
  const asked = Number(new URL(req.url).searchParams.get("wait") ?? "");
  const until = Date.now() + Math.min(Number.isFinite(asked) && asked > 0 ? asked * 1000 : 0, o.waitMs ?? INPUT_WAIT_MS);
  for (;;) {
    const comments = await o.inbox.next({ ...caller, ref });
    if (!comments) return status(503, "the run is between attempts; retry shortly");
    if (comments.length || Date.now() >= until || req.signal.aborted) {
      // The box is read again before the words leave: a generation retired or an attempt superseded meanwhile gets nothing.
      const now = await o.again();
      if (!now || now.kind !== "session" || now.gen !== caller.gen || now.ref?.attempt !== ref.attempt) return status(403, "forbidden");
      return Response.json({ comments }, { headers: { "cache-control": "no-store" } });
    }
    await new Promise((r) => setTimeout(r, Math.min(o.lookMs ?? LOOK_MS, Math.max(0, until - Date.now()))));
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
