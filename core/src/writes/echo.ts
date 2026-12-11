import { expandField, fieldAt, signedPaths } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { TaskId, WriteId, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

/** A pattern matching `id` as a whole id in a vendor's answer (an id the vendor made, not a part of a longer one). */
export const wholeId = (id: string) => `(^|[^A-Za-z0-9_:.-])${id.replace(/[.\-]/g, "\\$&")}($|[^A-Za-z0-9_:.-])`;

// Text as the vendor keeps it: line endings and the edges may differ from what was sent.
const contentHash = (text: string) => createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim()).digest("hex");

export type Echo = { kind: "own"; write: WriteId; task: TaskId | null } | { kind: "pending" } | { kind: "none" };
const Row = z.object({ id: WriteId, task_id: TaskId.nullable(), state: z.enum(["sending", "delivered"]), args: z.unknown(), field: z.string() });

/**
 * Whether text a source reports at `target` (a comment, a pull request body) is one of `connections`' own signed writes: the
 * write's recorded answer is about `target` (its own `id` or `node_id` is exactly that id: never an id in its text, title or a
 * nested object it carries) and the text it sent has the same content hash. A vendor id unique across objects (GitHub's node
 * id) also fixes the repository and the kind of object. The send claims its
 * row before the vendor call and records the answer after it, so an echo can arrive while the row is still `sending`, with no
 * target yet: that is `pending`, never `own`, and the caller judges it again once the write settles. A write that ended
 * `unknown` never matches.
 */
export async function echoOf(store: Pick<Store, "pool">, ws: WorkspaceId, connections: string[], target: string, text: string): Promise<Echo> {
  const { rows } = await store.pool.query(
    `select id, task_id, state, args, signed->>'field' as field from core.writes
      where workspace_id = $1 and connection = any($2) and signed is not null
        and (state = 'sending' or (state = 'delivered' and $3::text in (outcome->>'id', outcome->>'node_id')))
      order by updated_at`,
    [ws, connections, target],
  );
  const hash = contentHash(text);
  const same = rows.map((r) => Row.parse(r)).filter((r) => {
    const sent = fieldAt(r.args, expandField(r.args, signedPaths(r.field)[0] ?? r.field)[0] ?? r.field);
    return typeof sent === "string" && contentHash(sent) === hash;
  });
  const own = same.find((r) => r.state === "delivered");
  if (own) return { kind: "own", write: own.id, task: own.task_id };
  return same.length ? { kind: "pending" } : { kind: "none" };
}
