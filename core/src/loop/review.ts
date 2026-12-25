import { z } from "zod";
import { Actor, STANDING, type AttemptRef, type Authority, type Input, isMap, type WorkspaceId } from "../kinds/index.ts";
import { ModelError, type Models, type TurnRequest } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import { reviewParts, reviewPayload, type ReviewHook } from "../writes/index.ts";
import { evidenceOf, line, settle, verdictOf, type Block } from "@aidenhq/core-sdk/reviewer";
import { cap } from "./fence.ts";
import type { Prompts } from "./prompts.ts";
import { taskText } from "./render.ts";
import { billedTurn } from "./billing.ts";
import type { BilledCall } from "./core-kit.ts";

// The reviewer of destructive writes (malice only, owner 2026-11-22): one checker call per try, billed to the attempt
// running the review step and stored with its settlement, so a rerun buys nothing twice. A provider failure or an answer
// out of shape is tried once more, then the write is approved: the reviewer fails open. [R:core.destructive-only-review]

const TRIES = 2;
// A run's new input larger than this is never reviewed by a prefix: it goes back to the agent, which makes it from a task of
// its own whose input is only what the write needs. Never an owner card.
const INPUTS_MAX = 48_000;
const THREAD_LINES = 20;
const LINE_MAX = 2_000;
// The host fact a write caused by someone other than the owner carries (its stored request policy, never the run's word).
const ORIGIN_OUTSIDE = "origin: outside (someone other than the owner caused this work; the write is seen beyond the workspace)";
// A string that is an encoded file (base64 and the like): long, with no spaces in it.
const encoded = (v: unknown): boolean => (typeof v === "string" ? v.length >= 1_000 && /^[A-Za-z0-9+/=_-]+$/.test(v.replace(/\s+/g, "")) && !/\s/.test(v.slice(0, 1_000)) : typeof v === "object" && v !== null && Object.values(v).some(encoded));
// A verdict is one short JSON object.
const VERDICT_TOKENS = 2_000;

// `dayStart` is the owner's day boundary, the window a standing task's spend counts in.
type ReviewerDeps = { store: Store; models: Models; prompts: Prompts; billedCall: BilledCall; dayStart(now: Date): Date; now(): Date };

// The newest whole blocks that fit: a block is never cut apart.
function newest(blocks: Block[], max: number): Block[] {
  const kept: Block[] = [];
  let size = 0;
  for (const b of [...blocks].reverse()) {
    if (size + b.shown.length + 2 > max) break;
    kept.unshift(b);
    size += b.shown.length + 2;
  }
  return kept;
}

// Who said it, from the verified sender and the authority code gave it: an owner's words never read like an agent's.
function who(s: Actor, authority: Authority): string {
  switch (s.kind) {
    case "user":
      return authority === "owner" ? "the owner" : "a member";
    case "agent":
      return "an agent";
    case "connector":
      return authority === "owner" ? `the owner, through ${s.connection}` : `someone on ${s.connection}`;
    case "schedule":
      return "a schedule";
    case "system":
      return "the system";
    default: {
      const never: never = s;
      return never;
    }
  }
}
const inputLine = (n: Input): Block => {
  const said = z.object({ kind: z.literal("comment"), body: z.string() }).safeParse(n.body);
  return line(`New input from ${who(n.sender, n.authority)}`, said.success ? said.data.body : JSON.stringify(n.body));
};

// The task's latest comments up to when the write was recorded, oldest first: the request a confirmation in the new
// input refers to. Bounded by the write's own time, so a rerun of the review sees exactly what the first try saw.
async function thread(store: Store, ws: WorkspaceId, task: string, write: string): Promise<Block[]> {
  const { rows } = await store.tx((tx) =>
    tx.query(
      `select author, authority, body from core.comments where workspace_id = $1 and task_id = $2
         and at <= (select created_at from core.writes where workspace_id = $1 and id = $3)
       order by at desc, id desc limit ${THREAD_LINES}`,
      [ws, task, write],
    ),
  );
  return rows
    .map((r) => z.object({ author: Actor, authority: z.enum(["owner", "external"]), body: z.string() }).parse(r))
    .reverse()
    .map((c) => line(`Comment from ${who(c.author, c.authority)}`, cap(c.body, LINE_MAX)));
}

const TaskRow = z.object({ id: z.string(), title: z.string(), body: z.string(), ptitle: z.string().nullable(), pbody: z.string().nullable(), standing: z.boolean(), item: z.string() });

const Listed = z.object({ arg: z.string(), setting: z.string() });
/** The tool's declared `listed` fact: whether the write's argument is in the owner's list setting, read now. */
async function listedFact(store: Store, ws: WorkspaceId, write: { connection: string; tool: string; args: unknown }): Promise<string | undefined> {
  const { rows } = await store.pool.query("select sends->'listed' as listed from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, write.connection, write.tool]);
  const l = Listed.safeParse(rows[0]?.listed);
  if (!l.success) return undefined;
  const value = isMap(write.args) ? write.args[l.data.arg] : undefined;
  const set = (await store.pool.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, l.data.setting])).rows[0]?.value;
  const inside = Array.isArray(set) && set.includes(value);
  // Only the computed fact: the argument's own value stays in the fenced arguments.
  return `listed: the argument ${l.data.arg} is ${inside ? "inside" : "outside"} the owner's ${l.data.setting} setting`;
}

export function createReviewer(d: ReviewerDeps): ReviewHook {
  return async (r) => {
    const { write, ref } = r;
    const t = TaskRow.parse(
      (
        await d.store.tx((tx) =>
          tx.query(
            `select t.id, t.title, t.body, p.title as ptitle, p.body as pbody, a.work_item as item,
                    ${STANDING("t")} as standing
             from core.attempts a join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
             join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
             left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
             where a.workspace_id = $1 and a.id = $2`,
            [ref.ws, ref.attempt],
          ),
        )
      ).rows[0],
    );
    // What it publishes must be read whole: an encoded file (a long run with no spaces) is content the reviewer can't judge.
    if (write.policy !== null && encoded(write.args)) return { decision: "escalate", reason: "unreviewable: the write carries encoded content the reviewer can't read, and someone other than the owner caused it" };
    // A pin's whole change cannot be split by the agent: it is read across bounded parts, all of them, never a prefix.
    const parts = reviewParts(write);
    if (!parts) return { decision: "reject", reason: `too_large: the write is ${reviewPayload(write.args, write.rendered).length} characters, too large to review whole: split it into smaller writes` };
    const action = `${write.connection}.${write.tool}${write.account ? ` on account ${write.account}` : ""}`;
    const listed = await listedFact(d.store, ref.ws, write);
    // Under a request policy (someone other than the owner caused the work), only a clean verdict lets the write out.
    const outside = write.policy !== null;
    const baseFacts = [...(listed ? [listed] : []), ...(outside ? [ORIGIN_OUTSIDE] : [])];
    // The run's own input is reviewed whole, since an injection it followed may sit anywhere in it; earlier comments
    // fill what room is left, newest first.
    const inputs = r.inputs.map(inputLine);
    const inputSize = inputs.reduce((n, b) => n + b.shown.length + 2, 0);
    if (inputSize > INPUTS_MAX) return { decision: "reject", reason: `too_large: this run's input is ${inputSize} characters, too large to review whole: file the write as its own task (task_create) holding only what it needs, and make it there` };
    const chain = [...newest(await thread(d.store, ref.ws, t.id, write.id), INPUTS_MAX - inputSize), ...inputs];
    const task = taskText(t);
    const parent = t.ptitle !== null ? taskText({ title: t.ptitle, body: t.pbody ?? "" }) : undefined;
    const pick = d.models.resolve("role:checker");
    const taskSince = t.standing ? d.dayStart(d.now()) : undefined;
    let escalated: { decision: "escalate"; reason: string } | undefined;
    let failed: string | undefined;
    let last = "";
    for (const part of parts) {
      const facts = [
        ...baseFacts,
        ...(parts.length > 1 ? [`review: the write's arguments are shown in ${parts.length} parts because its whole change is larger than one review call; this is part ${part.index} of ${parts.length}, and the whole write must pass`] : []),
      ];
      const { text, quotable } = evidenceOf({ action, authority: r.authority, ...(facts.length ? { facts } : {}), payload: part.payload, task, ...(parent !== undefined ? { parent } : {}), chain });
      const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions: d.prompts.reviewer.text, input: [{ role: "user", content: text }], tools: [], affinity: ref.agent, maxOutput: VERDICT_TOKENS };
      const step = (k: number) => (parts.length > 1 ? `review:${write.effectKey}:${part.index}:${k}` : `review:${write.effectKey}:${k}`);
      const stored = async (k: number) =>
        (await d.store.tx((tx) => tx.query("select 1 from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ref.ws, t.item, step(k)]))).rowCount === 1;
      // A rerun resumes at the last try that settled, so a verdict already bought is the one that counts.
      let k = (await stored(TRIES)) ? TRIES : 1;
      let failure = "";
      let decided: { decision: "approve" | "escalate" | "reject"; reason: string } | undefined;
      for (; k <= TRIES; k++) {
        // Priced only when a new call is needed: a stored verdict replays whatever the catalog says now.
        const estimate = (await stored(k)) ? { usd: 0, maxOutput: VERDICT_TOKENS } : undefined;
        // Only the provider's failure is the reviewer's own; policy, billing and storage failures end the step as usual.
        const turn = await billedTurn(d, ref, step(k), req, { taskSince, ...(estimate ? { estimate } : {}) });
        if (turn instanceof ModelError) {
          // A provider failure that stays is not made again here: the call's own owner already retried what could be.
          failure = turn.message.slice(0, 300);
          break;
        }
        const v = turn.kind === "final" ? verdictOf(turn.text) : undefined;
        if (!v) {
          failure = "the reviewer's answer was not a verdict";
          continue;
        }
        decided = settle(v, quotable, { failClosed: outside });
        break;
      }
      if (!decided) {
        // Under a request policy an escalation is refused in code (`review_refused`), never a card.
        if (outside) return { decision: "escalate", reason: `reviewer_failed: refused (this write must pass a clean review): ${failure}` };
        failed = failure;
        continue;
      }
      if (decided.decision === "reject") return decided;
      if (decided.decision === "escalate") {
        escalated ??= { decision: "escalate", reason: decided.reason };
        continue;
      }
      last = decided.reason;
    }
    if (escalated) return escalated;
    if (failed !== undefined) return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failed}` };
    return { decision: "approve", reason: parts.length > 1 ? `${last} (all ${parts.length} parts)` : last };
  };
}
