import { createReadStream, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { canonicalJson } from "@aidenhq/core-sdk";
import { FENCE_CLOSE, fence } from "@aidenhq/core-sdk/fence";
import { z } from "zod";
import { CORE_DECLS, isCoreTool } from "../src/tool-rows/index.ts";
import type { ToolResult } from "../src/writes/index.ts";

// The recorded-task eval's cases: agent runs as the core recorded them (`core.tool_calls`, beside the attempt, its task and
// its inputs), captured from an install's database into the private fixture store by `capture.ts`. Nothing here leaves the Mac.

/** One call a run's box made, and what it was answered. `connection` null: the call named no tool the run held. */
export const Call = z.object({ seq: z.number(), connection: z.string().nullable(), tool: z.string(), args: z.unknown(), text: z.string(), is_error: z.boolean() });
export type Call = z.infer<typeof Call>;
/** A tool the agent held, as the install declared it. */
export const Tool = z.object({ connection: z.string(), tool: z.string(), access: z.enum(["read", "write", "destructive"]), description: z.string(), schema: z.record(z.string(), z.unknown()), fenced: z.boolean() });
export type Tool = z.infer<typeof Tool>;
/** Who said or sent something: the owner, an agent by key, or the core's own actor as it was (a connector, the system, a schedule). */
export const Who = z.union([z.object({ kind: z.literal("owner") }), z.object({ kind: z.literal("agent"), key: z.string() }), z.looseObject({ kind: z.string() })]);
export type Who = z.infer<typeof Who>;
const Comment = z.object({ by: Who, text: z.string(), notice: z.boolean() });
/** One input of the run's work item, as the core delivered it: a comment's words, or the input's own body. */
// `tools`: the scope the input carried (a recipe's run), as the core scopes the run's tools by it.
const Input = z.object({ by: Who, authority: z.enum(["owner", "external"]), body: z.unknown(), comment: z.string().optional(), tools: z.array(z.string()).optional() });
const Fact = z.object({ fact: z.string(), src: z.string(), day: z.string() });
/** A filing on a task: the marker a module filed or attached it under, and what its evidence says. */
const Filing = z.object({ marker: z.string(), filer: z.string(), role: z.enum(["owner", "evidence"]), evidence: z.unknown() });
/**
 * A task the run's calls named (or its module's capture asked for), as it stood when the run began: its plain markers, its
 * filings, and when it was filed.
 */
const Seen = z.object({ number: z.number(), title: z.string(), body: z.string(), status: z.string(), assignee: z.string().nullable(), markers: z.array(z.string()), filings: z.array(Filing).default([]), created: z.number().optional(), comments: z.array(Comment) });
export type Seen = z.infer<typeof Seen>;

export const EvalCase = z.object({
  v: z.literal(1),
  // The attempt's id.
  id: z.string(),
  agent: z.string(),
  at: z.number(),
  day: z.string(),
  ownerName: z.string(),
  // The install's zone and clock, as the run's context read them.
  timezone: z.string(),
  timeFormat: z.enum(["12h", "24h"]),
  task: z.object({ number: z.number(), title: z.string(), body: z.string(), comments: z.array(Comment) }),
  inputs: z.array(Input),
  // The agent as the install ran it: its handbook and skills, for an agent no module ships.
  self: z.object({ handbook: z.string(), skills: z.array(z.string()), module: z.string().nullable() }),
  team: z.array(z.object({ key: z.string(), reportsTo: z.string().nullable(), settler: z.boolean() })),
  memory: z.array(Fact),
  profile: z.string().optional(),
  tools: z.array(Tool),
  usage: z.array(z.object({ connection: z.string(), tool: z.string(), day: z.string(), calls: z.number() })),
  tasks: z.array(Seen),
  calls: z.array(Call),
  // Every box of the run kept a whole record: its rows match the calls it counted, and none was answered outside them.
  complete: z.boolean(),
  // What the recorded run said last, the teammates it handed work to, and the owner's next words on the task.
  reference: z.object({ final: z.string(), delegated: z.array(z.string()), nextOwnerComment: z.string().optional() }),
  baseline: z.object({ calls: z.number(), usd: z.number(), cachedShare: z.number() }),
  // When it was captured: a correction the owner makes after this is in a later capture only.
  captured: z.number().optional(),
  // What the agent's module captured beside the run for its own scoring (`modules.ts`), read only by that module's eval.
  own: z.unknown().optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

/** The store's folder of captures: `<day>.ndjson.gz`, one case per line. */
export const CAPTURE_DIR = "core";

/** The cases of one agent from the days in [from, to], in time order. */
export async function readCases(dir: string, agent: string, from: string, to: string): Promise<EvalCase[]> {
  const out: EvalCase[] = [];
  const files = readdirSync(dir).flatMap((f) => {
    const day = /^(\d{4}-\d{2}-\d{2})\.ndjson\.gz$/.exec(f)?.[1];
    return day && day >= from && day <= to ? [join(dir, f)] : [];
  });
  for (const f of files) {
    for await (const line of createInterface({ input: createReadStream(f).pipe(createGunzip()), crlfDelay: Infinity })) {
      if (!line) continue;
      const c = EvalCase.parse(JSON.parse(line));
      if (c.agent === agent) out.push(c);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** A tool by its `<connection>.<tool>` name. */
export const toolName = (t: { connection: string; tool: string }) => `${t.connection}.${t.tool}`;

/** A tool's access: as the install granted it, or a core tool's own declaration (the core offers some without a grant). */
const accessOf = (tools: ReadonlyMap<string, Tool>, name: string) => {
  const core = name.startsWith("core.") ? name.slice(5) : "";
  return tools.get(name)?.access ?? (isCoreTool(core) ? CORE_DECLS[core].access : "read");
};
/** What a call changes: a tool that is not a read. A GET or HEAD through a tool that also writes only reads. */
export const changes = (tools: ReadonlyMap<string, Tool>, name: string, args: unknown) =>
  accessOf(tools, name) !== "read" && !/^(GET|HEAD)$/i.test(z.looseObject({ method: z.string().catch("") }).catch({ method: "" }).parse(args).method);

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
/** Arguments as the judge compares them: JSON text parsed, instants in one form (`…:00Z` is `…:00.000Z`). */
export function judgedArgs(args: unknown): unknown {
  const parsed = typeof args === "string" ? (() => { try { return JSON.parse(args) as unknown; } catch { return args; } })() : args;
  const walk = (v: unknown): unknown =>
    typeof v === "string" && INSTANT.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(parsed);
}

/** One action as the judge reads it: `<connection>.<tool>` and its arguments, capped. */
export const action = (name: string, args: unknown) => {
  const a = judgedArgs(args ?? {});
  return `${name} ${(typeof a === "string" ? a : canonicalJson(a ?? {})).slice(0, 300)}`;
};

/** A comment on the case's own task: the run's reply, which the judge reads as what it said, not as something it did. */
export const ownComment = (c: Pick<EvalCase, "task">, name: string, args: unknown) => {
  const task = z.looseObject({ task: z.unknown().optional() }).catch({}).parse(args).task;
  return name === "core.task_comment" && (task === undefined || String(task).replace("#", "") === String(c.task.number));
};

/** A recorded answer that says the call went through: not an error, and not a delivery the vendor may or may not have made. */
const wentThrough = (x: Pick<Call, "text" | "is_error">) => !x.is_error && !x.text.startsWith("error: ");

/** What the run's own record says it did (calls that changed something and went through) and asked for (the rest). */
export function recordedActions(c: Pick<EvalCase, "calls" | "tools" | "task">): { did: string[]; asked: string[] } {
  const tools = new Map(c.tools.map((t) => [toolName(t), t]));
  const changing = c.calls.filter((x) => x.connection !== null && changes(tools, `${x.connection}.${x.tool}`, x.args) && !ownComment(c, `${x.connection}.${x.tool}`, x.args));
  const named = (x: Call) => action(`${x.connection}.${x.tool}`, x.args);
  return { did: changing.filter(wentThrough).map(named), asked: changing.filter((x) => !wentThrough(x)).map(named) };
}

const ERROR = /^error: ([a-z_]+):(?: |\n)([\s\S]*)$/;
/**
 * A recorded answer as the tool's result, so the loop renders it back to the same text (`resultText`): a fenced answer loses the
 * fence the loop puts back, and an error its code. A JSON answer is its object, as a module's answer is.
 */
export function resultOf(text: string, isError: boolean, tool: { connection: string; tool: string; fenced: boolean }): ToolResult {
  const head = fence("", `${tool.connection}.${tool.tool}`).split("\n").slice(0, 2).join("\n");
  const inner = (s: string) => (tool.fenced && s.startsWith(`${head}\n`) && s.endsWith(`\n${FENCE_CLOSE}`) ? s.slice(head.length + 1, -(FENCE_CLOSE.length + 1)).replace(/&lt;(\/?untrusted-data)/gi, "<$1") : s);
  // An unknown delivery counts as moved, so it is recorded without the error flag.
  if (text.startsWith("error: delivery_unknown:")) return { kind: "unknown" };
  if (!isError) {
    const t = inner(text);
    try {
      const v: unknown = JSON.parse(t);
      return { kind: "ok", result: JSON.stringify(v) === t ? v : t };
    } catch {
      return { kind: "ok", result: t };
    }
  }
  const m = ERROR.exec(text);
  const [code = "failed", rest = text] = m ? [m[1], m[2]] : [];
  return code === "failed" ? { kind: "failed", error: inner(rest) } : { kind: "refused", code, why: inner(rest) };
}
