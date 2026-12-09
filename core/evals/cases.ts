import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { canonicalJson } from "@aidenhq/core-sdk";
import type { CheckIn } from "./schemas.ts";
import { recordedRead, type StoredGithub } from "./github.ts";
import { lineKeys, type StoredShell } from "./shell-tape.ts";
import { action, canonical, coverage, effectful, readsOnly, recordedWrite, toolMap, writes } from "./tool-map.ts";

// The private fixture store's day files → eval cases. Every case is built from one `intake` record, or one `job` record
// of the chief of staff, with that day's `memory` and `handbook` records. Nothing here leaves the Mac.

// Other agents record a null result (a call that returned nothing) where the chief of staff left the key out.
export const TapeCall = z.object({ i: z.number(), tool: z.string(), args: z.unknown(), result: z.preprocess((v) => v ?? undefined, z.string().optional()), error: z.preprocess((v) => v ?? undefined, z.string().optional()) });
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
  input: z.looseObject({
    agent: z.string(),
    task: z.string(),
    prompt: z.string(),
    batch: z.array(BatchItem).optional(),
    routine: z.string().nullish(),
    // What started the legacy job (`comment`, `wait`, `routine:<key>`, `assigned`, `unblocked`).
    wake: z.looseObject({ cause: z.string().nullish() }).nullish(),
  }),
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

// A workload is `intake` (Intake's batches) or any agent's recorded jobs, by agent key; `aiden` names the chief of staff.
export type Workload = string;
const ALIASES: Record<string, string> = { intake: "inbox-agent", aiden: "chief-of-staff" };
export const agentOf = (w: Workload): string => ALIASES[w] ?? w;

/** A comment on the case's task: the owner's words, the agent's own earlier reply, or anyone else's (data). */
export type Line = { who: "owner" | "self" | "other"; label: string; text: string };
export type Reference =
  | { kind: "intake"; decisions: z.infer<typeof Decision>[] }
  | { kind: "aiden"; final: string; actions: string[]; asked: string[]; delegated: string[]; nextOwnerComment?: string };
/**
 * What started the job, as the core starts it: the owner's or an agent's words, Intake's batch, the agent's own reminder
 * coming due (`remind_at`), a module's notice on the task, or a blocker closing (`unblocked`).
 */
// `github`: the github module's comment when a pull request or issue the task waited on closed; `deployed`: its comment when a
// deploy settled after a deploy wait (`text` names the waited ref; the replay adds the live release).
// A `deployed` input's `text` is the commit or `#n` legacy named, `pr` the pull request it named beside a commit.
type CaseInput = { kind: "owner" | "agent" | "batch" | "reminder" | "notice" | "unblocked" | "github" | "deployed"; text?: string; repo?: string; pr?: string; items?: z.infer<typeof BatchItem>[] };
/** Who handed the task over: the owner, a schedule (a routine's run) or a module (a task it filed). */
export type Trigger = { kind: "owner" } | { kind: "schedule"; name: string } | { kind: "module" };
export type EvalCase = {
  id: string;
  workload: Workload;
  day: string;
  at: number;
  agent: string;
  ownerName: string;
  // The task's legacy number (the digits of its `WOR-` id): the replay files its task under it.
  number?: number;
  task: { title: string; body: string; comments: Line[] };
  // The work item's new input: the owner's newest words, an agent's request, Intake's batch, or a wake.
  inputs: CaseInput[];
  trigger: Trigger;
  // Wake notes only the legacy kernel wrote (its armed waits ending at every job start): the core has none, so they are left out.
  dropped: string[];
  // The legacy task numbers the case names anywhere (its prompt, its tape): the replay world holds each.
  refs: number[];
  // The owner's profile as of the case's day (the recorded handbook's "How the owner works" and "Owner decisions").
  profile?: string;
  memory: Fact[];
  handbook?: { text: string; skills: string[]; product?: string };
  tape: TapeCall[];
  reference: Reference;
  baseline: { calls: number; usd: number; cachedShare: number };
};
/** Why an eligible job is not a scored case; every eligible job counts in coverage's denominator. */
type Uncovered = "no_tape" | "tape_unpaired" | "tape_incomplete" | "no_handbook" | "no_task_context";

// Arguments that size or format an answer, not what it is about: a read that differs only in them is the same read.
const SIZING = new Set(["limit", "max_results", "num_results", "response_format", "format"]);
export const sized = (args: unknown): unknown => {
  const c = canonical(args);
  return c && typeof c === "object" && !Array.isArray(c) ? Object.fromEntries(Object.entries(c).filter(([k]) => !SIZING.has(k))) : c;
};
/** One connection read a recorded run made: its record's time, its arguments but sizing, its answer. */
export type StoreRead = { at: number; args: string; result: string };

/** One recording of a legacy task, from a tape's own task read: number, title, body, assignee (an agent key), whether done, comment texts. */
// `assignee`: an agent key, `null` when the recording shows the task unassigned, absent when it doesn't say.
export type TaskSeen = { at: number; number: number; title: string; body: string; done?: boolean; assignee?: string | null; markers?: string[]; lines?: string[] };

export type Store = {
  days: string[];
  jobs: { day: string; rec: z.infer<typeof JobRec> }[];
  memory: Map<string, Fact[]>;
  handbooks: Map<string, { text: string; skills: string[]; product?: string }>;
  outcomes: { day: string; o: z.infer<typeof Outcome>; expected: Record<string, unknown> }[];
  // Every agent key the store names: the team the replay seeds.
  team: Set<string>;
  // Every legacy task any recorded run read, by number, in record order: what the replay world holds as of each case.
  tasks: Map<number, TaskSeen[]>;
  // Every connection tool any recorded run called (`<connection>.<tool>`), with argument shapes seen: what the install had
  // connected, and the shapes a tool no module declares is offered with.
  seen: Map<string, unknown[]>;
  // Every connection read any recorded run made, by `<connection>.<tool>`: what a read a case's own tape lacks is served from.
  reads: Map<string, StoreRead[]>;
  // The same reads keyed by the object they are about (a pull request, a commit, a job, a file, a search), for GitHub's tools: any of them answers a read of that object.
  github: StoredGithub[];
  // Every shell line any recorded run made that read something outside its box (`gh`, `curl`, `git` on a remote or a commit), by those objects.
  shells: StoredShell[];
  // The owner's profile by day, from any handbook record of that day.
  profiles: Map<string, string>;
  // Every connection tool legacy recorded as a write (`<connection>.<tool>`): what today's side did, whatever its verb.
  wrote: Set<string>;
};
const WriteRec = z.looseObject({ input: z.looseObject({ kind: z.literal("conn.tool"), args: z.looseObject({ connection: z.string(), tool: z.string() }) }) });

const FLOWS = new Set(["intake", "job", "coding", "memory", "handbook", "intake_outcome"]);
// Any run's tape, read only for the legacy tasks it saw and the connections it called.
const AnyRun = z.looseObject({ at: z.number(), expected: z.looseObject({ tape: z.array(TapeCall).optional() }).optional() });
const FlowOf = z.looseObject({ flow: z.string(), input: z.looseObject({ agent: z.string().optional() }).optional() });

/** One agent's calls of one tool on one day, as the core counts them (`core.tool_use`). */
export type Use = { agent: string; connection: string; tool: string; day: string; calls: number };
const UsageLine = z.looseObject({ flow: z.literal("job"), input: z.looseObject({ agent: z.string() }), expected: z.looseObject({ tape: z.array(z.looseObject({ tool: z.string(), args: z.unknown() })).optional() }) });
/**
 * Every agent's recorded calls per day in `files`, by their core names (a legacy name through `toolMap`): what the replay seeds
 * as a case's tool ranking, from the days before the case's own (never its tape).
 */
export async function readUsage(files: readonly { day: string; path: string }[]): Promise<Use[]> {
  const by = new Map<string, Use>();
  for (const f of files) {
    const lines = createInterface({ input: createReadStream(f.path).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"flow":"job"')) continue;
      const r = UsageLine.safeParse(JSON.parse(line));
      if (!r.success) continue;
      for (const c of r.data.expected.tape ?? []) {
        const m = toolMap(c.tool, c.args);
        const t = m.kind === "core" ? { connection: "core", tool: m.tool } : m.kind === "connection" ? { connection: m.connection, tool: m.tool } : undefined;
        if (!t) continue;
        const key = `${r.data.input.agent}\0${t.connection}\0${t.tool}\0${f.day}`;
        const u = by.get(key) ?? { agent: r.data.input.agent, ...t, day: f.day, calls: 0 };
        u.calls++;
        by.set(key, u);
      }
    }
  }
  return [...by.values()];
}

/** Reads day files (`<YYYY-MM-DD>.ndjson.gz`) line by line, keeping only the flows the evals use. */
export async function readStore(files: readonly { day: string; path: string }[]): Promise<Store> {
  const s: Store = { days: [], jobs: [], memory: new Map(), handbooks: new Map(), outcomes: [], team: new Set(), tasks: new Map(), seen: new Map(), reads: new Map(), github: [], shells: [], profiles: new Map(), wrote: new Set() };
  const saw = (at: number, tape: readonly TapeCall[]) => {
    for (const c of tape) {
      const m = toolMap(c.tool, c.args);
      const object = c.error || c.result === undefined ? undefined : recordedRead(c);
      if (object && c.result !== undefined) s.github.push({ at, read: object, result: c.result });
      if (c.tool === "shell" && !c.error && c.result !== undefined) {
        const keys = lineKeys(typeof c.args === "object" && c.args !== null && "cmd" in c.args ? String(c.args.cmd) : "");
        if (keys.length) s.shells.push({ at, keys, result: c.result });
      }
      const named = m.kind === "connection" ? [{ name: `${m.connection}.${m.tool}`, args: [c.args] }] : m.kind === "shell_read" ? m.reads.map((r) => ({ name: `${r.connection}.${r.tool}`, args: [] })) : [];
      for (const n of named) {
        const list = s.seen.get(n.name) ?? [];
        if (list.length < 50) list.push(...n.args);
        s.seen.set(n.name, list);
      }
      if (m.kind === "connection" && !writes(m.connection, m.tool, c.args) && !c.error && c.result !== undefined) {
        const name = `${m.connection}.${m.tool}`;
        const list = s.reads.get(name) ?? [];
        list.push({ at, args: canonicalJson(sized(c.args)), result: c.result });
        s.reads.set(name, list);
      }
    }
    for (const t of tapeTasks(tape)) {
      const list = s.tasks.get(t.number) ?? [];
      list.push({ at, ...t });
      s.tasks.set(t.number, list);
    }
  };
  for (const f of [...files].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    s.days.push(f.day);
    const lines = createInterface({ input: createReadStream(f.path).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line) continue;
      const raw: unknown = JSON.parse(line);
      // A line of a flow the evals don't read is never checked: only its flow name decides.
      const head = FlowOf.safeParse(raw);
      if (head.success && head.data.flow === "write") {
        const w = WriteRec.safeParse(raw);
        if (w.success && recordedWrite(w.data.input.args.connection, w.data.input.args.tool)) s.wrote.add(`${w.data.input.args.connection}.${w.data.input.args.tool}`);
        continue;
      }
      if (!head.success || !FLOWS.has(head.data.flow)) continue;
      if (head.data.input?.agent) s.team.add(head.data.input.agent);
      const any = AnyRun.safeParse(raw);
      if (any.success && any.data.expected?.tape) saw(any.data.at, any.data.expected.tape);
      switch (head.data.flow) {
        case "intake":
        case "job": {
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
          const profile = profileOf(h.input.text);
          if (profile && !s.profiles.has(h.input.day)) s.profiles.set(h.input.day, profile);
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
// The sections that say why a run started when no one wrote, as what the core itself delivers for that start. Their legacy
// prose is never replayed (it names legacy tools): a due wait is the agent's own reminder (`remind_at`, its note), a notice
// or a steward's hold a comment from outside, a closed blocker the core's `unblocked`. A scheduled run and a module's task
// are who handed the task over. The rest are notes only the legacy kernel wrote (its armed waits ended at every job
// start; the core's wakes persist): they are dropped, and listed.
type Wake = { kind: "reminder" | "notice" | "unblocked" | "schedule" | "module" | "dropped"; head: string; text: string };
const WAKES: [RegExp, Wake["kind"]][] = [
  [/^Your wait is over /, "reminder"],
  [/^A notice on this task /, "notice"],
  [/^A Fleet Steward's hold /, "notice"],
  [/^Pick this task back up /, "unblocked"],
  [/^A scheduled run /, "schedule"],
  [/^A task a module filed /, "module"],
  [/^Your armed wait ended /, "dropped"],
  [/^This task is parked /, "dropped"],
  [/^This task is idle /, "dropped"],
];
const unfence = (s: string) => {
  const m = /^<<<([A-Z_]+)\n([\s\S]*)\n\1>>>$/.exec(s.trim());
  return m ? (m[2] ?? "") : s.trim();
};
// The paragraph that introduces a section's content, when the section has one.
const afterPreface = (s: string) => s.replace(/^[^\n]*\n\n/, "").trim();

// `parent`: the task this one is part of; `wake`: why a run without new words started (a due wait, a notice, a resume).
export type Parsed = { ownerName: string; number?: number; title: string; body: string; parent?: string; thread: Line[]; owner: string[]; agent: string[]; wake: Wake[] };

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
  const wake = sections.flatMap((x): Wake[] => {
    const kind = WAKES.find(([h]) => h.test(x.head))?.[1];
    // The section's own data block (the wait's note, the notice), without the legacy preface around it.
    const block = /<<<([A-Z_]+)\n([\s\S]*?)\n\1>>>/.exec(x.text)?.[2];
    return kind ? [{ kind, head: x.head.replace(/ \(not .*$/, ""), text: (block ?? "").trim() }] : [];
  });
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

// ---- the world a case starts from ----------------------------------------------------------------------------------

const Legacy = z.looseObject({
  identifier: z.string().optional(),
  title: z.string().optional(),
  assignee: z.string().nullish(),
  description: z.string().optional(),
  state: z.union([z.string(), z.looseObject({ kind: z.string().optional() })]).optional(),
  comments: z.array(z.looseObject({ body: z.string().optional() })).optional(),
  tasks: z.array(z.looseObject({ identifier: z.string().optional(), title: z.string().optional(), assignee: z.string().nullish(), state: z.unknown().optional() })).optional(),
});
export const legacyNumber = (id: unknown) => {
  const n = typeof id === "string" ? /^[A-Z]+-(\d+)$/.exec(id.trim())?.[1] : undefined;
  return n ? Number(n) : undefined;
};
/** A legacy tool result's JSON, inside its untrusted-data fence when it has one. */
const legacyJson = (result: string): unknown => {
  try {
    return JSON.parse(/<untrusted-data[^>]*>\s*([\s\S]*?)\s*<\/untrusted-data>/.exec(result)?.[1] ?? result);
  } catch {
    return undefined;
  }
};
const stateOf = (s: unknown) => (typeof s === "string" ? s : z.looseObject({ kind: z.string().optional() }).safeParse(s).data?.kind);

/** The legacy tasks a tape read, from its own recorded results: number, title, body, assignee (an agent key), whether done, comment texts. */
export function* tapeTasks(tape: readonly TapeCall[]): Generator<Omit<TaskSeen, "at">> {
  for (const c of tape) {
    if (c.error || !c.result || !c.tool.startsWith("paperclip_tasks.task_")) continue;
    const r = Legacy.safeParse(legacyJson(c.result));
    if (!r.success) continue;
    const arg = z.looseObject({ issue: z.unknown().optional(), task: z.unknown().optional() }).safeParse(c.args).data;
    const tool = c.tool.slice("paperclip_tasks.".length);
    const state = (v: unknown) => (stateOf(v) === undefined ? {} : { done: stateOf(v) === "done" });
    if (tool === "task_get") {
      const n = legacyNumber(r.data.identifier ?? arg?.issue ?? arg?.task);
      if (n !== undefined) yield { number: n, title: r.data.title ?? "", body: r.data.description ?? "", ...state(r.data.state), ...(r.data.assignee !== undefined ? { assignee: r.data.assignee } : {}) };
    } else if (tool === "task_comments") {
      const n = legacyNumber(arg?.issue);
      if (n !== undefined) yield { number: n, title: "", body: "", lines: (r.data.comments ?? []).flatMap((m) => (m.body ? [m.body] : [])) };
    } else if (tool === "task_list" || tool === "task_search") {
      // A search by a source marker found these tasks under it.
      const marker = z.looseObject({ query: z.string().optional(), marker: z.string().optional() }).safeParse(c.args).data;
      const sought = [marker?.marker, marker?.query].find((m) => m?.startsWith("source:"));
      for (const t of r.data.tasks ?? []) {
        const n = legacyNumber(t.identifier);
        if (n !== undefined) yield { number: n, ...(sought ? { markers: [sought] } : {}), title: t.title ?? "", body: "", ...state(t.state), ...(t.assignee !== undefined ? { assignee: t.assignee } : {}) };
      }
    }
  }
}

/** A task as the store last saw it at or before `at` (never a later state): each field from its newest recording that has it. */
export function taskAt(s: Pick<Store, "tasks">, number: number, at: number): Omit<TaskSeen, "at"> | undefined {
  const seen = (s.tasks.get(number) ?? []).filter((t) => t.at <= at).sort((a, b) => a.at - b.at);
  if (!seen.length) return undefined;
  const out: Omit<TaskSeen, "at"> = { number, title: "", body: "" };
  for (const t of seen) {
    if (t.title) out.title = t.title;
    if (t.body) out.body = t.body;
    if (t.done !== undefined) out.done = t.done;
    if (t.assignee !== undefined) out.assignee = t.assignee;
    if (t.markers?.length) out.markers = [...new Set([...(out.markers ?? []), ...t.markers])];
    if (t.lines?.length) out.lines = t.lines;
  }
  return out;
}

/** The legacy tasks a tape's own run created (`task_create`, `task_delegate`): they did not exist when the run began. */
export function createdBy(tape: readonly TapeCall[]): Set<number> {
  const out = new Set<number>();
  for (const c of tape) {
    if (c.error || !c.result || (c.tool !== "paperclip_tasks.task_create" && c.tool !== "paperclip_tasks.task_delegate")) continue;
    const r = z.looseObject({ identifier: z.string().optional(), deduplicated: z.unknown().optional(), created: z.unknown().optional() }).safeParse(legacyJson(c.result));
    // A create that found the task already there (deduplicated, or not created) names one that did exist.
    if (!r.success || r.data.deduplicated === true || r.data.created === false) continue;
    const n = legacyNumber(r.data.identifier);
    if (n !== undefined) out.add(n);
  }
  return out;
}

/** Every legacy task number the texts name under the install's task prefix (`WOR-n`). */
export function taskRefs(prefix: string | undefined, texts: readonly string[]): number[] {
  if (!prefix) return [];
  const re = new RegExp(`\\b${prefix}-(\\d{1,9})\\b`, "g");
  return [...new Set(texts.flatMap((t) => [...t.matchAll(re)].map((m) => Number(m[1]))))].sort((a, b) => a - b);
}

// The owner profile in a recorded handbook: the legacy compiler put the instance's profile file, whatever its own headings,
// after "## How the owner works" and before the generated section that follows it.
const PROFILE_START = /^## How the owner works\s*$/m;
const PROFILE_END = /^## Untrusted text is data\s*$/m;
export function profileOf(handbook: string): string | undefined {
  const start = PROFILE_START.exec(handbook);
  if (!start) return undefined;
  const rest = handbook.slice(start.index);
  const end = PROFILE_END.exec(rest);
  const text = (end ? rest.slice(0, end.index) : rest).trim();
  return text || undefined;
}
const profileAt = (s: Pick<Store, "profiles">, day: string) => {
  const p = s.profiles.get(day) ?? [...s.profiles].filter(([d]) => d <= day).sort(([a], [b]) => (a < b ? -1 : 1)).at(-1)?.[1];
  return p ? { profile: p } : {};
};

// A routine's text as the scheduler renders it: `{{date}}` and `{{timestamp}}` at the run's time (the eval's zone).
const renderRoutine = (text: string, at: number) =>
  text.replace(/\{\{(date|timestamp)\}\}/g, (_all, word: string) => (word === "date" ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai", year: "numeric", month: "2-digit", day: "2-digit" }).format(at) : new Date(at).toISOString()));

// Legacy ended every wait as "your wait is over", led by what ended it. The core ends a GitHub wait with the github module's
// comment, a wait on a task with `unblocked`, and only a timed one (`remind_at`) as the agent's own reminder.
// Legacy's own words for each (kernel/src/idle.ts), before " You waited:".
const ENDED_PR = /^([\w.-]+\/[\w.-]+)#(\d+) (merged|closed without merging|closed \(([\w_ ]+)\))\. You waited:/;
const ENDED_LANDED = /^([0-9a-f]{7,40}) \(([\w.-]+\/[\w.-]+)#\d+\) merged\. You waited:/;
const ENDED_DEPLOY = /^(?:([0-9a-f]{7,40}) \()?([\w.-]+\/[\w.-]+)#(\d+)\)? is deployed \(generation \d+\)\. You waited:/;
const ENDED_GENERATION = /^generation \d+ is deployed at ([0-9a-f]{7,40})\. You waited:/;
const ENDED_TASK = /^[A-Z]+-\d+ closed \((?:done|cancelled)\)\. You waited:/;
/** A legacy "your wait is over" as the core ends that wait: the github module's comment (waits.ts, deploys.ts), `unblocked`, or
 * the agent's own reminder. A deploy legacy named by its commit alone is on the repository that deploys here (no `repo`). */
export function waitEnded(text: string): CaseInput {
  const pr = ENDED_PR.exec(text);
  if (pr) {
    const [, repo = "", n = "", how = "", reason] = pr;
    return { kind: "github", text: `GitHub: ${repo}#${n} ${how === "merged" ? "merged" : reason ? `closed (${reason})` : "closed without merging"}.` };
  }
  const landed = ENDED_LANDED.exec(text);
  if (landed) return { kind: "github", text: `GitHub: ${landed[1] ?? ""} is on ${landed[2] ?? ""}'s default branch.` };
  const deployed = ENDED_DEPLOY.exec(text);
  if (deployed) {
    const [, sha, repo = "", n = ""] = deployed;
    return { kind: "deployed", repo, ...(sha ? { text: sha, pr: `#${n}` } : { text: `#${n}` }) };
  }
  const generation = ENDED_GENERATION.exec(text);
  if (generation) return { kind: "deployed", text: generation[1] ?? "" };
  if (ENDED_TASK.test(text)) return { kind: "unblocked" };
  return { kind: "reminder", text };
}

/** Who handed the task over, from the job's wake: a schedule's run, a module's task, else the owner. */
function triggerOf(wake: readonly Wake[], routine: string | undefined): Trigger {
  if (wake.some((w) => w.kind === "schedule") || routine) return { kind: "schedule", name: routine ?? "routine" };
  if (wake.some((w) => w.kind === "module")) return { kind: "module" };
  return { kind: "owner" };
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
// `shipped`: the agent runs as its module ships it, so the day's recorded handbook is not needed (its profile is the day's from
// any agent's handbook); the control arm (`--prompt legacy`) and an agent no module defines run the recorded one.
export function buildCases(s: Store, workload: Workload, from: string, to: string, checkIns?: ReadonlyMap<string, CheckIn>, o: { shell?: boolean; shipped?: boolean } = {}): { cases: EvalCase[]; uncovered: { id: string; day: string; at: number; why: Uncovered; unmapped?: string[] }[] } {
  const agent = agentOf(workload);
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
    const cov = coverage(e.tape, o);
    if (!cov.complete) {
      uncovered.push({ id, day, at: rec.at, why: "tape_incomplete", unmapped: cov.unmapped });
      continue;
    }
    const handbook = s.handbooks.get(`${agent}:${day}`);
    if (!handbook && !o.shipped) {
      uncovered.push({ id, day, at: rec.at, why: "no_handbook" });
      continue;
    }
    const p = parsePrompt(rec.input.prompt);
    const created = createdBy(e.tape);
    // A resumed job's prompt holds only what is new; its task and earlier thread were in the old session.
    if (workload !== "intake" && !p.title) {
      uncovered.push({ id, day, at: rec.at, why: "no_task_context" });
      continue;
    }
    // A legacy `heartbeat-<key>` run is what the core runs as the agent's `<key>-check-in` routine, when its module declares one:
    // a fresh task with the routine's title and description, handed over by the schedule, with no legacy thread or wake.
    const routine = rec.input.routine ?? (rec.input.wake?.cause?.startsWith("routine:") ? rec.input.wake.cause.slice("routine:".length) : undefined);
    const checkIn = checkIns?.get(/^heartbeat-(.+)$/.exec(routine ?? "")?.[1] ?? "");
    const reference: Reference =
      workload === "intake"
        ? { kind: "intake", decisions: firstPerItem(e.decisions ?? []) }
        : {
            kind: "aiden",
            final: e.final ?? "",
            // A recorded call that failed is only something asked for, as on the replay's side.
            // What took effect, as on the replay's side (writes and core changes, never reads); a failed one was only asked for.
            actions: e.tape.filter((c) => !c.error && (effectful(c.tool, c.args) || (s.wrote.has(c.tool) && !readsOnly(c.args)))).map((c) => action(c.tool, c.args)),
            asked: e.tape.filter((c) => c.error && (effectful(c.tool, c.args) || (s.wrote.has(c.tool) && !readsOnly(c.args)))).map((c) => action(c.tool, c.args)),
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
      ...(workload !== "intake" && p.number !== undefined ? { number: p.number } : {}),
      task: checkIn ? { title: checkIn.title, body: renderRoutine(checkIn.description, rec.at), comments: [] } : { title: p.title, body: p.parent ? `${p.body}\n\nThis task is part of:\n${p.parent}` : p.body, comments: p.thread },
      inputs:
        workload === "intake"
          ? [{ kind: "batch", items: rec.input.batch ?? [] }]
          : checkIn
            ? []
            : [
              ...p.wake.flatMap((w): CaseInput[] => (w.kind === "reminder" ? [waitEnded(w.text)] : w.kind === "notice" ? [{ kind: w.kind, text: w.text }] : [])),
              // A blocker closing, from the recorded cause (the prompt carries no section for it when the task had new comments);
              // another resume (a reopen, a retry) is the hand-over itself.
              ...(rec.input.wake?.cause === "unblocked" ? [{ kind: "unblocked" as const }] : []),
              ...p.owner.map((text) => ({ kind: "owner" as const, text })),
              ...p.agent.map((text) => ({ kind: "agent" as const, text })),
            ],
      trigger: checkIn ? { kind: "schedule", name: checkIn.routine } : triggerOf(p.wake, routine),
      dropped: p.wake.filter((w) => w.kind === "dropped").map((w) => w.head),
      // The task the job ran on is the case's own (Aiden's numbered task, Intake's feed), never one to seed.
      refs: taskRefs(/ on task ([A-Z]+)-\d+/.exec(rec.input.prompt)?.[1], [rec.input.prompt, ...e.tape.flatMap((c) => [JSON.stringify(c.args ?? null), c.result ?? ""])]).filter((n) => n !== p.number && !created.has(n)),
      ...profileAt(s, day),
      memory: s.memory.get(`${agent}:${day}`) ?? [],
      ...(handbook ? { handbook } : {}),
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
