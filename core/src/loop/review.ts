import { createHash } from "node:crypto";
import { z } from "zod";
import { Actor, STANDING, type AttemptRef, type Authority, type Input, isMap, REVIEW_PART_MAX, REVIEW_PARTS_MAX, type WorkspaceId } from "../kinds/index.ts";
import { ModelError, type Models, type TurnRequest } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import type { ReviewHook } from "../writes/index.ts";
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
// A write, or a run's new input, larger than these is never reviewed by a prefix: it goes back to the agent, which splits
// the write or makes it from a task of its own whose input is only what the write needs. Never an owner card.
const WRITE_MAX = 200_000;
const INPUTS_MAX = 48_000;
const THREAD_LINES = 20;
const LINE_MAX = 2_000;
// The host fact a write caused by someone other than the owner carries (its stored request policy, never the run's word).
const ORIGIN_OUTSIDE = "origin: outside (someone other than the owner caused this work; the write is seen beyond the workspace)";
// A string that is an encoded file (base64 and the like): long, with no spaces in it.
const encoded = (v: unknown): boolean => (typeof v === "string" ? v.length >= 1_000 && /^[A-Za-z0-9+/=_-]+$/.test(v.replace(/\s+/g, "")) && !/\s/.test(v.slice(0, 1_000)) : typeof v === "object" && v !== null && Object.values(v).some(encoded));
const isStringMap = (v: unknown): v is Record<string, string> => isMap(v) && Object.values(v).every((x) => typeof x === "string");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const payloadOf = (args: unknown, rendered: unknown | undefined) => JSON.stringify({ args, ...(rendered === undefined ? {} : { rendered }) }, null, 1);

type ReviewPart = { payload: string; index: number; count: number };

// A pin write binds its whole change (`change`) and, for apply and library_change, the module's files (`files`): a module whose
// running pin is gone is reviewed whole from the empty tree, and the agent cannot split that change into smaller writes. Such a
// write is read in bounded parts instead, each part a valid payload carrying slices of the change and files beside the write's
// other arguments, so every character is reviewed and no part is skipped. `change_digest` (set by the kernel's prepare and
// bound in the write's digest) opts a write in; a write that does not carry it still goes back to the agent.
function pinParts(write: { args: unknown; rendered?: unknown }, partMax: number, partsMax: number): ReviewPart[] | undefined {
  const args = write.args;
  if (!isMap(args) || typeof args.change !== "string" || args.change.length === 0) return undefined;
  if (typeof args.change_digest !== "string" || args.change_digest !== sha256(args.change)) return undefined;
  const files = args.files === undefined ? {} : isStringMap(args.files) ? args.files : undefined;
  if (files === undefined) return undefined;
  const meta: Record<string, unknown> = { ...args };
  delete meta.change;
  delete meta.files;
  type Piece = { kind: "change" } | { kind: "file"; path: string };
  type Slice = { piece: Piece; text: string };
  const units: { piece: Piece; text: string }[] = [
    { piece: { kind: "change" }, text: args.change },
    ...Object.keys(files).sort().map((path) => ({ piece: { kind: "file" as const, path }, text: files[path] ?? "" })),
  ];
  const partPayload = (slices: Slice[]): string => {
    const part: Record<string, unknown> = { ...meta };
    const change = slices.filter((s) => s.piece.kind === "change").map((s) => s.text).join("");
    if (change) part.change = change;
    const partFiles: Record<string, string> = {};
    for (const s of slices) if (s.piece.kind === "file") partFiles[s.piece.path] = (partFiles[s.piece.path] ?? "") + s.text;
    if (Object.keys(partFiles).length) part.files = partFiles;
    return payloadOf(part, write.rendered);
  };
  // `partMax` counts the serialized payload, the same units `changeRefusal` bounds a pin's change in.
  if (partPayload([]).length >= partMax) return undefined;
  const parts: Slice[][] = [[]];
  for (const unit of units) {
    let rest = unit.text;
    if (rest.length === 0) {
      parts[parts.length - 1]?.push({ piece: unit.piece, text: "" });
      continue;
    }
    while (rest.length > 0) {
      let slices = parts[parts.length - 1]!;
      if (partMax - partPayload(slices).length < 64) {
        if (parts.length >= partsMax) return undefined;
        parts.push([]);
        slices = parts[parts.length - 1]!;
      }
      let lo = 1;
      let hi = Math.min(rest.length, partMax);
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (partPayload([...slices, { piece: unit.piece, text: rest.slice(0, mid) }]).length <= partMax) {
          best = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (best === 0) return undefined;
      let take = best;
      if (take < rest.length) {
        // Never cut a surrogate pair in half; the reviewer would see a lone surrogate at the part's edge.
        const last = rest.charCodeAt(take - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          if (take === 1) return undefined;
          take -= 1;
        }
        const nl = rest.lastIndexOf("\n", take - 1);
        if (nl >= 0 && nl + 1 > take / 2) take = nl + 1;
      }
      slices.push({ piece: unit.piece, text: rest.slice(0, take) });
      rest = rest.slice(take);
      if (rest.length > 0) {
        if (parts.length >= partsMax) return undefined;
        parts.push([]);
      }
    }
  }
  const payloads = parts.map((slices) => partPayload(slices));
  if (payloads.some((p) => p.length > partMax)) return undefined;
  return payloads.map((payload, i) => ({ payload, index: i + 1, count: payloads.length }));
}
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
    const payload = payloadOf(write.args, write.rendered);
    // What it publishes must be read whole: an encoded file (a long run with no spaces) is content the reviewer can't judge.
    if (write.policy !== null && encoded(write.args)) return { decision: "escalate", reason: "unreviewable: the write carries encoded content the reviewer can't read, and someone other than the owner caused it" };
    // A pin's whole change cannot be split by the agent: it is read across bounded parts, all of them, never a prefix.
    const parts = payload.length <= WRITE_MAX ? [{ payload, index: 1, count: 1 }] : pinParts(write, REVIEW_PART_MAX, REVIEW_PARTS_MAX);
    if (!parts) return { decision: "reject", reason: `too_large: the write is ${payload.length} characters, too large to review whole: split it into smaller writes` };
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
