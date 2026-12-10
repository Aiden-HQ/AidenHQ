import { z } from "zod";
import { SandboxKind } from "../../launcher/protocol.ts";
import type { Identity } from "../identity/index.ts";
import { SandboxId, WorkspaceId, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { itemOwner } from "../work/index.ts";

// Who a box speaks for, resolved on every call: `ref` is the attempt that holds the session's work item now (null while
// a successor has not yet claimed it), never the attempt that launched the box.
export type SandboxCaller = {
  ws: WorkspaceId;
  sandbox: SandboxId;
  gen: number;
  kind: SandboxKind;
  ref: AttemptRef | null;
  // The work item a session box serves (null for a check or a build).
  item: string | null;
  untrusted: boolean;
  envelope: string | null;
};

const Row = z.object({
  ws: WorkspaceId,
  gen: z.number().int(),
  kind: SandboxKind,
  work_item: z.string().nullable(),
  envelope: z.string().nullable(),
  untrusted: z.boolean(),
});

// [R:core.box-token]. Provenance is read from the work item's own task, so a session row can never name a cleaner one.
export async function verifySandboxToken(tx: Tx, token: string, read: Identity["readSandboxToken"]): Promise<SandboxCaller | undefined> {
  const claim = read(token);
  return claim ? sandboxCaller(tx, claim) : undefined;
}

/** The box `claim` names, as its token would resolve now: a box app session (code/app-sessions.ts) re-reads it per request. */
export async function sandboxCaller(tx: Tx, claim: { id: SandboxId; gen: number }): Promise<SandboxCaller | undefined> {
  const { rows } = await tx.query(
    `select s.workspace_id as ws, s.gen, s.kind, s.work_item, s.envelope::text as envelope,
            (s.untrusted or exists (select 1 from core.code_untrusted u where u.workspace_id = s.workspace_id and u.task_id = coalesce(wi.task_id, s.task_id))) as untrusted
     from core.sandboxes s left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
     where s.id = $1 and s.state in ('launching', 'running') and s.stop_reason is distinct from 'superseded'`,
    [claim.id],
  );
  if (rows.length !== 1) return undefined;
  const row = Row.parse(rows[0]);
  if (row.gen !== claim.gen) return undefined;
  let ref: AttemptRef | null = null;
  if (row.kind === "session") {
    if (row.work_item === null) return undefined;
    const owner = await itemOwner(tx, row.ws, row.work_item);
    if (!owner.live) return undefined;
    ref = owner.ref;
  }
  return { ws: row.ws, sandbox: claim.id, gen: row.gen, kind: row.kind, ref, item: row.work_item, untrusted: row.untrusted, envelope: row.envelope };
}
