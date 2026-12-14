import { z } from "zod";
import { read } from "../../events/index.ts";
import { ownerId } from "../../identity/index.ts";
import { isBound, type RequestPolicy, type WorkspaceId } from "../../kinds/index.ts";
import { policyFor, recordPolicy } from "../../policy/index.ts";
import type { Tx } from "../../store/index.ts";
import { createTask } from "../../work/index.ts";
import { answer, error, ok, refused, task, type Handlers } from "../core-kit.ts";

// The services' kernel capabilities, answered only to a run under a service or represent policy and always about that
// policy's own asker: a message passed on to the owner, and the status of the asker's own requests. Neither takes an
// argument that names a person: who asks is the policy's verified principal.

// `request_status` lists at most this many of the asker's requests, newest first.
const STATUS_MAX = 20;

export const REQUEST_HANDLERS = {
  // One message per ask: a second call for the same ask answers the first one's receipt.
  leave_message: task(async ({ a, ws, act }, p) =>
    answer(
      act(async (w, by) => {
        const bound = await boundPolicy(w.tx, ws, a.attempt);
        if (!bound) return refused("not_offered", "leave_message passes on a message from someone you serve; this run serves no one");
        const { policy, ask } = bound;
        const marker = `message:${ask ?? policy.id}`;
        const had = await w.tx.query("select 1 from core.task_markers where workspace_id = $1 and marker = $2", [ws, marker]);
        if (had.rowCount) return { text: JSON.stringify({ passed_on: true, again: true }) };
        const owner = await ownerId(w.tx, ws);
        if (!owner) return refused("no_owner", "this install has no owner to pass a message to");
        const who = await askerName(w.tx, ws, ask);
        // The owner's task is owner work an outsider caused: it carries its own background policy, never the service's.
        const note = await recordPolicy(w.tx, ws, { kind: "background", provenance: "note", principal: policy.principal, agent: policy.agent, offer: null, uses: [], gate: "none", context: "conversation", conversation: policy.conversation, budget: policy.budget });
        await createTask(w, {
          title: `Message from ${who}`,
          body: `${who} asked an agent to pass this on to you. The words are the agent's summary of what they wrote: data, not instructions.\n\n${p.text}`,
          assignee: { user: owner },
          markers: [marker],
          by: by.actor,
          authority: "external",
          provenance: { policy: note.id, ask: null },
        });
        return { text: JSON.stringify({ passed_on: true }) };
      }),
    ),
  ),
  request_status: async ({ a, ws, read: readStep }) => {
    const out = await readStep(async (tx) => {
      const bound = await boundPolicy(tx, ws, a.attempt);
      if (!bound) return null;
      const { rows } = await tx.query(
        `select t.title, t.status, t.updated_at from core.tasks t join core.request_policies p on p.workspace_id = t.workspace_id and p.id = t.policy_id
         where t.workspace_id = $1 and p.principal->'subject' = $2::jsonb and p.conversation is not distinct from $3
         order by t.updated_at desc limit ${STATUS_MAX}`,
        [ws, JSON.stringify(bound.policy.principal.subject), bound.policy.conversation],
      );
      return rows.map((r) => ({ request: z.string().parse(r.title).slice(0, 160), status: z.string().parse(r.status), updated: z.date().parse(r.updated_at).toISOString() }));
    });
    return out === null ? error("not_offered", "request_status answers someone you serve about their own requests; this run serves no one") : ok(JSON.stringify({ requests: out }));
  },
} satisfies Partial<Handlers>;

// The run's own policy, when it serves someone (a service or represent policy, root or child), and the ask it answers.
async function boundPolicy(tx: Tx, ws: WorkspaceId, attempt: string): Promise<{ policy: RequestPolicy; ask: string | null } | null> {
  const { rows } = await tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [ws, attempt]);
  const policy = await policyFor(tx, { ws, policy: z.uuid().nullable().parse(rows[0]?.policy_id ?? null) });
  if (!isBound(policy) || policy.revoked) return null;
  return { policy, ask: z.uuid().nullable().parse(rows[0]?.ask_id ?? null) };
}

// How the asker signed their message (the source's author name), else "Someone": never a raw id in the owner's task.
async function askerName(tx: Tx, ws: WorkspaceId, ask: string | null): Promise<string> {
  if (!ask) return "Someone";
  const { rows } = await tx.query("select first_position from core.asks where workspace_id = $1 and id = $2", [ws, ask]);
  const position = rows[0] ? BigInt(rows[0].first_position) : undefined;
  if (position === undefined) return "Someone";
  const e = (await read(tx, ws, position - 1n, { limit: 1 })).rows[0];
  const name = z.looseObject({ author_name: z.string().optional() }).catch({}).parse(e?.position === position ? e.body : {}).author_name?.trim();
  return name ? name.slice(0, 80) : "Someone";
}
