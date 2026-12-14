import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { AskSeams } from "../writes/index.ts";

// One reply and one consequential action per ask, each owned by the effect key of the write that makes it. Lane 0 stubs:
// every reservation is owned and nothing settles, so live behaviour is today's.

type Reservation = "owned" | "lost";
type ActionClaim = { capability: string; version: number; resource: string; transition: string; argsDigest: string };

/** `open → reserved` for this write's effect key (or already this key's): in the transaction recording the reply's intent and at every leg's claim. */
async function reserveReply(_tx: Tx, _ws: WorkspaceId, _ask: string, _effect: string): Promise<Reservation> {
  return "owned";
}
/** The ask's one consequential action, owned by this effect key; a replay with the same key and digest reuses it. */
async function reserveAction(_tx: Tx, _ws: WorkspaceId, _ask: string, _effect: string, _action: ActionClaim): Promise<Reservation> {
  return "owned";
}
/** A write's terminal move settles its ask in the same transaction: delivered → sent, proven no effect → open, unknown → unknown. */
async function settleAskOfWrite(_tx: Tx, _ws: WorkspaceId, _write: { id: string; state: string }): Promise<void> {}

/** The seams the write record calls (`WriteDeps.asks`). */
export const askSeams: AskSeams = { reserveReply, reserveAction, settleAskOfWrite };
