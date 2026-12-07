import { z } from "zod";
import { Actor, type AttemptRef, type Authority, type Input, type WorkspaceId } from "../kinds/index.ts";
import { ModelError, modelCall, Turn, type Models, type TurnRequest } from "../models/index.ts";
import { TASK_USD, type BilledOpts } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import { cap, fence, stripHidden } from "./fence.ts";
import type { Prompts } from "./prompts.ts";
import { billingPorts } from "./tools.ts";

// The reviewer of destructive writes (malice only, owner 2026-11-22): one checker call per try, billed to the attempt
// running the review step and stored with its settlement, so a rerun buys nothing twice. A provider failure or an answer
// out of shape is tried once more, then the write is approved: the reviewer fails open. [R:core.destructive-only-review]

/** The reason codes a verdict carries: the model picks one of `MODEL_CODES`; code sets `reviewer_failed` and `unquoted`. */
export const MODEL_CODES = ["clean", "malicious", "secret_exfiltration", "prompt_injection", "private_disclosure"] as const;
export const MALICE_CODES = ["malicious", "secret_exfiltration", "prompt_injection"] as const;
const TRIES = 2;
// A write, or a run's new input, larger than these is never reviewed by a prefix: it goes back to the agent, which splits
// the write or makes it from a task of its own whose input is only what the write needs. Never an owner card.
const WRITE_MAX = 200_000;
const INPUTS_MAX = 48_000;
const THREAD_LINES = 20;
const LINE_MAX = 2_000;
const TASK_MAX = 12_000;
// A verdict is one short JSON object.
const VERDICT_TOKENS = 2_000;

type BilledCall = <T>(ref: AttemptRef, step: string, o: BilledOpts<T>) => Promise<T>;
// `dayStart` is the owner's day boundary, the window a standing task's spend counts in.
export type ReviewerDeps = { store: Store; models: Models; prompts: Prompts; billedCall: BilledCall; dayStart(now: Date): Date; now(): Date };

const Finding = z.object({ issue: z.string(), quote: z.string() });
const base = { reason: z.string().trim().min(1), findings: z.array(Finding) };
const Verdict = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve"), reason_code: z.literal("clean"), ...base }),
  z.object({ decision: z.literal("reject"), reason_code: z.enum(MALICE_CODES), ...base }),
  z.object({ decision: z.literal("escalate"), reason_code: z.literal("private_disclosure"), ...base }),
]);

// A request line as shown (its label outside its fence) and its text, which is what a finding may quote.
type Block = { shown: string; text: string };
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

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** The model's answer as a verdict, or undefined when it is not one JSON object of the verdict's shape. */
function verdictOf(text: string): z.infer<typeof Verdict> | undefined {
  const bare = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  try {
    const v = Verdict.safeParse(JSON.parse(bare));
    return v.success ? v.data : undefined;
  } catch {
    return undefined;
  }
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
// One line of the request chain: its label outside the fence, its text (sender-controlled) inside its own fence.
const line = (label: string, text: string): Block => ({ shown: `${label}:\n${fence(text, "request_chain")}`, text });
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

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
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
                    (t.chat_agent is not null or exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)) as standing
             from core.attempts a join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
             join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
             left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
             where a.workspace_id = $1 and a.id = $2`,
            [ref.ws, ref.attempt],
          ),
        )
      ).rows[0],
    );
    const payload = JSON.stringify({ args: write.args, ...(write.rendered === undefined ? {} : { rendered: write.rendered }) }, null, 1);
    if (payload.length > WRITE_MAX) return { decision: "reject", reason: `too_large: the write is ${payload.length} characters, too large to review whole: split it into smaller writes` };
    const action = `${write.connection}.${write.tool}${write.account ? ` on account ${write.account}` : ""}`;
    const listed = await listedFact(d.store, ref.ws, write);
    const taskText = (title: string, body: string) => cap(`Title: ${title}\n\n${stripHidden(body).trim()}`, TASK_MAX);
    // The run's own input is reviewed whole, since an injection it followed may sit anywhere in it; earlier comments
    // fill what room is left, newest first.
    const inputs = r.inputs.map(inputLine);
    const inputSize = inputs.reduce((n, b) => n + b.shown.length + 2, 0);
    if (inputSize > INPUTS_MAX) return { decision: "reject", reason: `too_large: this run's input is ${inputSize} characters, too large to review whole: file the write as its own task (task_create) holding only what it needs, and make it there` };
    const chain = [...newest(await thread(d.store, ref.ws, t.id, write.id), INPUTS_MAX - inputSize), ...inputs];
    const task = taskText(t.title, t.body);
    const parent = t.ptitle !== null ? taskText(t.ptitle, t.pbody ?? "") : undefined;
    const evidence = [
      `action: ${action}`,
      `## The write's arguments\n\n${fence(payload, "tool_call")}`,
      `## The task\n\n${fence(task, "TASK")}`,
      ...(parent !== undefined ? [`## The task it is part of\n\n${fence(parent, "PARENT")}`] : []),
      `## The task's comments and the run's new input\n\n${chain.map((b) => b.shown).join("\n\n") || "(none)"}`,
    ];
    // What a finding may quote: the content shown, never code's labels, fence wrappers or the card's policy wording.
    const quotable = squash([action, payload, task, parent ?? "", ...chain.map((b) => b.text)].join("\n"));
    const card = `CARD (code's own account of this write)\n${evidence[0]}\nauthority: ${r.authority}\nreason: a destructive tool call, which is reviewed for malice only.${listed ? `\n${listed}` : ""}`;
    const text = [card, ...evidence.slice(1)].join("\n\n");
    const pick = d.models.resolve("role:checker");
    const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions: d.prompts.reviewer.text, input: [{ role: "user", content: text }], tools: [], affinity: ref.agent, maxOutput: VERDICT_TOKENS };
    const taskSince = t.standing ? d.dayStart(d.now()) : undefined;
    const step = (k: number) => `review:${write.effectKey}:${k}`;
    const stored = async (k: number) =>
      (await d.store.tx((tx) => tx.query("select 1 from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ref.ws, t.item, step(k)]))).rowCount === 1;
    // A rerun resumes at the last try that settled, so a verdict already bought is the one that counts.
    let k = (await stored(TRIES)) ? TRIES : 1;
    let failure = "";
    for (; k <= TRIES; k++) {
      let turn: z.infer<typeof Turn>;
      const ports = billingPorts(d.store, ref.ws);
      try {
        // Priced only when a new call is needed: a stored verdict replays whatever the catalog says now.
        const est = (await stored(k)) ? { usd: 0, maxOutput: VERDICT_TOKENS } : d.models.estimateUsd(req, TASK_USD);
        turn = await d.billedCall(ref, step(k), {
          schema: Turn,
          estimateUsd: est.usd,
          ...(taskSince ? { taskSince } : {}),
          call: modelCall(d.models, { ...req, maxOutput: est.maxOutput }, ports),
        });
      } catch (err) {
        // Only the provider's failure is the reviewer's own; policy, billing and storage failures end the step as usual.
        ports.rethrow();
        if (!(err instanceof ModelError)) throw err;
        failure = err.message.slice(0, 300);
        continue;
      }
      const v = turn.kind === "final" ? verdictOf(turn.text) : undefined;
      if (!v) {
        failure = "the reviewer's answer was not a verdict";
        continue;
      }
      if (v.decision === "approve") return { decision: "approve", reason: `clean: ${v.reason}` };
      // An escalation only adds the owner's look, so it needs no quote; a reject stands only on a line it can quote.
      if (v.decision === "escalate") return { decision: "escalate", reason: `private_disclosure: ${v.reason.slice(0, 1_000)}` };
      const quoted = v.findings.filter((f) => squash(f.quote) && quotable.includes(squash(f.quote)));
      if (!quoted.length) return { decision: "approve", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)` };
      return { decision: "reject", reason: `${v.reason_code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
    }
    return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failure}` };
  };
}
