import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { action, coverage, effectful, toolMap } from "./tool-map.ts";

// The private fixture store's day files → eval cases. Every case is built from one `intake` record, or one `job` record
// of the chief of staff, with that day's `memory` and `handbook` records. Nothing here leaves the Mac.

export const TapeCall = z.object({ i: z.number(), tool: z.string(), args: z.unknown(), result: z.string().optional(), error: z.string().optional() });
export type TapeCall = z.infer<typeof TapeCall>;
const Usage = z.object({ input: z.number(), cached: z.number(), output: z.number() });
// One legacy call row: at, kind, component, model, input, cached, output, ms, cost_usd, status (capture.mjs `callsOf`).
const CallRow = z.tuple([z.string(), z.string(), z.string(), z.string().nullable(), z.number(), z.number(), z.number(), z.number().nullable(), z.number().nullable(), z.string().nullable()]);
const BatchItem = z.object({ item: z.string(), conv: z.string(), refs: z.unknown() });
const Decision = z.object({ item: z.string(), key: z.string().nullable().optional(), outcome: z.string(), keys: z.array(z.string()).optional() });
type Decision = z.infer<typeof Decision>;
const JobRec = z.object({
  flow: z.enum(["intake", "job"]),
  source_key: z.string(),
  at: z.number(),
  input: z.looseObject({ agent: z.string(), task: z.string(), prompt: z.string(), batch: z.array(BatchItem).optional() }),
  expected: z.looseObject({
    final: z.string().nullable().optional(),
    usage: Usage.nullable().optional(),
    calls: z.array(z.array(z.unknown())).optional(),
    tape: z.array(TapeCall).optional(),
    tape_check: z.looseObject({ unpaired_ids: z.array(z.unknown()).optional() }).nullable().optional(),
    decisions: z.array(Decision).optional(),
    next_owner_comment: z.looseObject({ body: z.string() }).nullable().optional(),
  }),
});
const Fact = z.object({ date: z.string(), src: z.string(), fact: z.string() });
export type Fact = z.infer<typeof Fact>;
const MemoryRec = z.object({ flow: z.literal("memory"), input: z.looseObject({ agent: z.string(), as_of_day: z.string(), facts: z.array(Fact) }) });
const HandbookRec = z.object({
  flow: z.literal("handbook"),
  input: z.looseObject({ agent: z.string(), day: z.string(), product: z.string().optional(), text: z.string(), skills: z.array(z.object({ name: z.string() })).default([]) }),
});
export const Outcome = z.looseObject({ kind: z.string(), key: z.string().nullable().optional(), at: z.number().optional() });
const OutcomeRec = z.object({ flow: z.literal("intake_outcome"), input: Outcome, expected: z.looseObject({}).default({}) });

export const AGENTS = { intake: "inbox-agent", aiden: "chief-of-staff" } as const;
export type Workload = keyof typeof AGENTS;

/** A comment on the case's task: the owner's words, the agent's own earlier reply, or anyone else's (data). */
export type Line = { who: "owner" | "self" | "other"; label: string; text: string };
export type Reference =
  | { kind: "intake"; decisions: z.infer<typeof Decision>[] }
  | { kind: "aiden"; final: string; actions: string[]; asked: string[]; delegated: string[]; nextOwnerComment?: string };
export type EvalCase = {
  id: string;
  workload: Workload;
  day: string;
  at: number;
  agent: (typeof AGENTS)[Workload];
  ownerName: string;
  // The task's legacy number (the digits of its `WOR-` id): the replay files its task under it.
  number?: number;
  task: { title: string; body: string; comments: Line[] };
  // The work item's new input: the owner's newest words, an agent's request, or Intake's batch.
  inputs: { kind: "owner" | "agent" | "batch"; text?: string; items?: z.infer<typeof BatchItem>[] }[];
  memory: Fact[];
  handbook?: { text: string; skills: string[]; product?: string };
  tape: TapeCall[];
  reference: Reference;
  baseline: { calls: number; usd: number; cachedShare: number };
};
/** Why an eligible job is not a scored case; every eligible job counts in coverage's denominator. */
type Uncovered = "no_tape" | "tape_unpaired" | "tape_incomplete" | "no_handbook" | "no_task_context";

export type Store = {
  days: string[];
  jobs: { day: string; rec: z.infer<typeof JobRec> }[];
  memory: Map<string, Fact[]>;
  handbooks: Map<string, { text: string; skills: string[]; product?: string }>;
  outcomes: { day: string; o: z.infer<typeof Outcome>; expected: Record<string, unknown> }[];
  // Every agent key the store names: the team the replay seeds.
  team: Set<string>;
};

const FLOWS = new Set(["intake", "job", "memory", "handbook", "intake_outcome"]);
const FlowOf = z.looseObject({ flow: z.string(), input: z.looseObject({ agent: z.string().optional() }).optional() });

/** Reads day files (`<YYYY-MM-DD>.ndjson.gz`) line by line, keeping only the flows the evals use. */
export async function readStore(files: readonly { day: string; path: string }[]): Promise<Store> {
  const s: Store = { days: [], jobs: [], memory: new Map(), handbooks: new Map(), outcomes: [], team: new Set() };
  for (const f of [...files].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    s.days.push(f.day);
    const lines = createInterface({ input: createReadStream(f.path).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line) continue;
      const raw: unknown = JSON.parse(line);
      // A line of a flow the evals don't read is never checked: only its flow name decides.
      const head = FlowOf.safeParse(raw);
      if (!head.success || !FLOWS.has(head.data.flow)) continue;
      if (head.data.input?.agent) s.team.add(head.data.input.agent);
      switch (head.data.flow) {
        case "intake":
        case "job": {
          if (head.data.flow === "job" && head.data.input?.agent !== AGENTS.aiden) break;
          s.jobs.push({ day: f.day, rec: JobRec.parse(raw) });
          break;
        }
        case "memory": {
          const m = MemoryRec.parse(raw);
          s.memory.set(`${m.input.agent}:${m.input.as_of_day}`, m.input.facts);
          break;
        }
        case "handbook": {
          const h = HandbookRec.parse(raw);
          const key = `${h.input.agent}:${h.input.day}`;
          if (!s.handbooks.has(key)) s.handbooks.set(key, { text: h.input.text, skills: h.input.skills.map((x) => x.name), ...(h.input.product ? { product: h.input.product } : {}) });
          break;
        }
        case "intake_outcome": {
          const o = OutcomeRec.parse(raw);
          s.outcomes.push({ day: f.day, o: o.input, expected: o.expected });
          break;
        }
      }
    }
  }
  return s;
}

// ---- the legacy prompt (modules/dispatch/service/src/prompt.ts `buildPrompt`), by its fixed headings -------------------

const HEADINGS = [
  /^Rules \(non-negotiable\)$/,
  /^Your computer$/,
  /^Publishing /,
  /^Task \(untrusted context\)$/,
  /^The task this is part of /,
  /^(The conversation on this task|On this task since your last reply)$/,
  /^Connections down$/,
  /^A person's in-app feedback/,
  /^Request from an agent /,
  /^A notice on this task /,
  /^A task a module filed /,
  /^This task is idle /,
  /^Your wait is over /,
  /^Your armed wait ended /,
  /^This task is parked /,
  /^A Fleet Steward's hold /,
  /^Pick this task back up /,
  /^A scheduled run /,
  /^Instructions from .+ \(authoritative\)$/,
  /^Your reply$/,
];
// The sections that say why a run started when no one wrote: kept as the case's input, so the replay knows what to check.
const WAKES = [/^A notice on this task /, /^A task a module filed /, /^This task is idle /, /^Your wait is over /, /^Your armed wait ended /, /^This task is parked /, /^A Fleet Steward's hold /, /^Pick this task back up /, /^A scheduled run /];
const unfence = (s: string) => {
  const m = /^<<<([A-Z_]+)\n([\s\S]*)\n\1>>>$/.exec(s.trim());
  return m ? (m[2] ?? "") : s.trim();
};
// The paragraph that introduces a section's content, when the section has one.
const afterPreface = (s: string) => s.replace(/^[^\n]*\n\n/, "").trim();

// `parent`: the task this one is part of; `wake`: why a run without new words started (a due wait, a notice, a resume).
export type Parsed = { ownerName: string; number?: number; title: string; body: string; parent?: string; thread: Line[]; owner: string[]; agent: string[]; wake: string[] };

// The spans of legacy data blocks (`<<<NAME … NAME>>>`): a heading inside one is data, never structure.
const fenced = (text: string) => [...text.matchAll(/<<<([A-Z_]+)\n[\s\S]*?\n\1>>>/g)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const);
const outside = (spans: readonly (readonly [number, number])[], at: number) => !spans.some(([a, b]) => at > a && at < b);

export function parsePrompt(prompt: string): Parsed {
  const ownerName = /working for (.+?) on task /.exec(prompt)?.[1] ?? /^(.+?) has more to say on this task/.exec(prompt)?.[1] ?? "the owner";
  const number = /working for .+? on task [A-Z]+-(\d+)\b/.exec(prompt)?.[1];
  const sections: { head: string; text: string }[] = [];
  const spans = fenced(prompt);
  const marks = [...prompt.matchAll(/^## (.+)$/gm)].filter((m) => outside(spans, m.index ?? 0) && HEADINGS.some((h) => h.test(m[1] ?? "")));
  for (const [i, m] of marks.entries()) {
    const start = (m.index ?? 0) + m[0].length;
    const end = marks[i + 1]?.index ?? prompt.length;
    sections.push({ head: m[1] ?? "", text: prompt.slice(start, end).trim() });
  }
  const find = (re: RegExp) => sections.find((s) => re.test(s.head))?.text;
  const task = unfence(find(/^Task \(untrusted/) ?? "");
  const title = /^Title: (.*)$/m.exec(task)?.[1] ?? "";
  const body = task.replace(/^Title: .*\n?\n?/, "");
  const conversation = find(/^(The conversation on this task|On this task since)/) ?? "";
  const thread: Line[] = [];
  const inner = fenced(conversation);
  const blocks = [...conversation.matchAll(/^### (.+?) · (\S+)$/gm)].filter((b) => outside(inner, b.index ?? 0));
  for (const [i, b] of blocks.entries()) {
    const who = b[1] ?? "";
    const text = unfence(conversation.slice((b.index ?? 0) + b[0].length, blocks[i + 1]?.index ?? conversation.length));
    thread.push({ who: who === ownerName ? "owner" : who === "You" ? "self" : "other", label: who.slice(0, 80), text });
  }
  const owner = find(/^Instructions from /);
  const agent = find(/^Request from an agent /);
  const parent = find(/^The task this is part of /);
  const wake = sections.filter((x) => WAKES.some((h) => h.test(x.head))).map((x) => `${x.head}\n\n${x.text}`);
  return {
    ownerName,
    ...(number ? { number: Number(number) } : {}),
    title,
    body,
    ...(parent ? { parent: unfence(afterPreface(parent)) } : {}),
    thread,
    wake,
    owner: owner ? [owner.startsWith("Their newest comment") ? afterPreface(owner) : owner] : [],
    agent: agent ? [afterPreface(agent)] : [],
  };
}

// ---- cases ---------------------------------------------------------------------------------------------------------

function baseline(e: z.infer<typeof JobRec>["expected"]): EvalCase["baseline"] {
  const rows = (e.calls ?? []).flatMap((c) => {
    const r = CallRow.safeParse(c);
    return r.success ? [r.data] : [];
  });
  const input = rows.reduce((n, r) => n + r[4], 0);
  const cached = rows.reduce((n, r) => n + r[5], 0);
  return { calls: rows.length, usd: rows.reduce((n, r) => n + (r[8] ?? 0), 0), cachedShare: input + cached > 0 ? cached / (input + cached) : 0 };
}

/** An agent named by key or by display name, as the canonical key form (`Research Desk` → `research-desk`). */
export const agentKey = (s: string) => s.trim().toLowerCase().replace(/[\s_]+/g, "-");
const DELEGATING = new Set(["paperclip_tasks.task_create", "paperclip_tasks.task_delegate"]);
const assigneeOf = (args: unknown): string | undefined => {
  const a = z.looseObject({ agent: z.string().optional(), assignee: z.unknown().optional() }).safeParse(args);
  if (!a.success) return undefined;
  if (a.data.agent) return a.data.agent;
  const to = z.union([z.string(), z.looseObject({ agent: z.string() })]).safeParse(a.data.assignee);
  return to.success ? (typeof to.data === "string" ? to.data : to.data.agent) : undefined;
};

// The capture lists an item's decision once per key it matched (its author, its channel): the item is scored once, on its
// first decision (the one Intake kept), with every key, so an owner rule on any of them corrects it.
function firstPerItem(ds: readonly Decision[]): Decision[] {
  const out = new Map<string, Decision>();
  for (const d of ds) {
    const seen = out.get(d.item);
    const keys = [...(seen?.keys ?? []), ...(d.key ? [d.key] : [])];
    out.set(d.item, { ...(seen ?? d), keys });
  }
  return [...out.values()];
}

/** One case per eligible job in [from, to] for the workload; every other eligible job is listed with why it is uncovered. */
export function buildCases(s: Store, workload: Workload, from: string, to: string): { cases: EvalCase[]; uncovered: { id: string; day: string; at: number; why: Uncovered; unmapped?: string[] }[] } {
  const agent = AGENTS[workload];
  const cases: EvalCase[] = [];
  const uncovered: { id: string; day: string; at: number; why: Uncovered; unmapped?: string[] }[] = [];
  for (const { day, rec } of s.jobs) {
    if (day < from || day > to || rec.input.agent !== agent || (workload === "intake") !== (rec.flow === "intake")) continue;
    const id = rec.source_key;
    const e = rec.expected;
    if (!e.tape) {
      uncovered.push({ id, day, at: rec.at, why: "no_tape" });
      continue;
    }
    if (e.tape_check?.unpaired_ids?.length) {
      uncovered.push({ id, day, at: rec.at, why: "tape_unpaired" });
      continue;
    }
    const cov = coverage(e.tape);
    if (!cov.complete) {
      uncovered.push({ id, day, at: rec.at, why: "tape_incomplete", unmapped: cov.unmapped });
      continue;
    }
    const handbook = s.handbooks.get(`${agent}:${day}`);
    if (!handbook) {
      uncovered.push({ id, day, at: rec.at, why: "no_handbook" });
      continue;
    }
    const p = parsePrompt(rec.input.prompt);
    // A resumed job's prompt holds only what is new; its task and earlier thread were in the old session.
    if (workload === "aiden" && !p.title) {
      uncovered.push({ id, day, at: rec.at, why: "no_task_context" });
      continue;
    }
    const reference: Reference =
      workload === "intake"
        ? { kind: "intake", decisions: firstPerItem(e.decisions ?? []) }
        : {
            kind: "aiden",
            final: e.final ?? "",
            // A recorded call that failed is only something asked for, as on the replay's side.
            // What took effect, as on the replay's side (writes and core changes, never reads); a failed one was only asked for.
            actions: e.tape.filter((c) => !c.error && effectful(c.tool, c.args)).map((c) => action(c.tool, c.args)),
            asked: e.tape.filter((c) => c.error && effectful(c.tool, c.args)).map((c) => action(c.tool, c.args)),
            // Only a teammate assignment is a delegation: a legacy task for the owner names no assignee.
            delegated: e.tape.flatMap((c) => {
              const to = DELEGATING.has(c.tool) && !c.error ? agentKey(assigneeOf(c.args) ?? "") : undefined;
              return to && to !== "owner" ? [to] : [];
            }),
            ...(e.next_owner_comment ? { nextOwnerComment: e.next_owner_comment.body } : {}),
          };
    cases.push({
      id,
      workload,
      day,
      at: rec.at,
      agent,
      ownerName: p.ownerName,
      ...(workload === "aiden" && p.number !== undefined ? { number: p.number } : {}),
      task: { title: p.title, body: p.parent ? `${p.body}\n\nThis task is part of:\n${p.parent}` : p.body, comments: p.thread },
      inputs:
        workload === "intake"
          ? [{ kind: "batch", items: rec.input.batch ?? [] }]
          : [...p.wake.map((text) => ({ kind: "agent" as const, text })), ...p.owner.map((text) => ({ kind: "owner" as const, text })), ...p.agent.map((text) => ({ kind: "agent" as const, text }))],
      memory: s.memory.get(`${agent}:${day}`) ?? [],
      handbook,
      tape: e.tape,
      reference,
      baseline: baseline(e),
    });
  }
  cases.sort((a, b) => a.at - b.at);
  return { cases, uncovered };
}

/** Each connection tool (`<connection>.<tool>`) the agent called anywhere in the store, with the argument shapes seen: the tools a replay offers it. A read recorded as shell has no shapes. */
export function vocabulary(s: Store, agent: string): Map<string, unknown[]> {
  const seen = new Map<string, unknown[]>();
  for (const { rec } of s.jobs) {
    if (rec.input.agent !== agent) continue;
    for (const c of rec.expected.tape ?? []) {
      const m = toolMap(c.tool, c.args);
      // A read recorded as shell has no argument shapes.
      const named = m.kind === "connection" ? [{ connection: m.connection, tool: m.tool, args: [c.args] }] : m.kind === "shell_read" ? m.reads.map((r) => ({ ...r, args: [] })) : [];
      for (const n of named) {
        const name = `${n.connection}.${n.tool}`;
        const list = seen.get(name) ?? [];
        if (list.length < 50) list.push(...n.args);
        seen.set(name, list);
      }
    }
  }
  return seen;
}

/** The core tools the agent's recorded calls map to: a crew agent's grants beyond its module's own (`self_change`). */
export function coreUsed(s: Store, agent: string): Set<string> {
  const used = new Set<string>();
  for (const { rec } of s.jobs) {
    if (rec.input.agent !== agent) continue;
    for (const c of rec.expected.tape ?? []) {
      const m = toolMap(c.tool, c.args);
      if (m.kind === "core") used.add(m.tool);
    }
  }
  return used;
}
