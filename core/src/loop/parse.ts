import { z } from "zod";
import type { Parsed as Decided } from "./decide.ts";
import type { ToolView } from "./render.ts";

// Pure: a model turn → what the loop does with it. Malformed output is named, never repaired: a bad call is answered
// as an error result, a bad final gets one corrective turn. [R:core.strict-output]

/** A model turn as the models module returns and the model step stores it. */
export type ParseTurn =
  | { kind: "calls"; text: string; calls: { id: string; name: string; arguments: string }[]; output: Record<string, unknown>[] }
  | { kind: "final"; text: string; output: Record<string, unknown>[] }
  | { kind: "incomplete"; reason: string; text: string; output: Record<string, unknown>[] };

export type Planned = { kind: "run"; id: string; tool: ToolView; args: unknown } | { kind: "reject"; id: string; why: "unknown_tool" | "bad_json" | "schema"; detail: string };
export type Parsed = Decided<Planned>;

export const NO_REPLY = "NO_REPLY";

// The element names a model writes as a tool call when it leaks call markup into its text, the DSML spelling included.
const CALL_MARKUP = /<\/?(?:[｜|]*DSML[｜|]*)?(?:tool_call|tool_calls|function_calls|invoke)\b[^<>]*>/i;

/** Spans of fenced code (``` or ~~~): a fenced example is the reply's own words about a call. Ported from the lane. */
function fenceSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  let open: { at: number; mark: string; len: number } | undefined;
  for (const m of text.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*$/gm)) {
    const run = m[1] ?? "";
    const at = m.index ?? 0;
    if (!open) {
      open = { at, mark: run.charAt(0), len: run.length };
      continue;
    }
    if (run.charAt(0) === open.mark && run.length >= open.len && m[0].trim() === run) {
      spans.push([open.at, at + m[0].length]);
      open = undefined;
    }
  }
  if (open) spans.push([open.at, text.length]);
  return spans;
}

/** Whether the text carries tool-call markup outside its fenced code. */
export function leaksMarkup(text: string): boolean {
  let outside = text;
  for (const [a, b] of fenceSpans(text).reverse()) outside = outside.slice(0, a) + outside.slice(b);
  return CALL_MARKUP.test(outside);
}

// One converted validator per input schema text, so a tool's schema is compiled once however often it is called.
const validators = new Map<string, z.ZodType>();
function validator(schema: Record<string, unknown>): z.ZodType | undefined {
  const key = JSON.stringify(schema);
  if (!validators.has(key)) {
    try {
      validators.set(key, z.fromJSONSchema(schema));
    } catch {
      // A schema Zod cannot read refuses every call to that tool, loudly, rather than passing arguments unchecked.
      return undefined;
    }
  }
  return validators.get(key);
}

function plan(call: { id: string; name: string; arguments: string }, tools: ReadonlyMap<string, ToolView>): Planned {
  const tool = tools.get(call.name);
  if (!tool) return { kind: "reject", id: call.id, why: "unknown_tool", detail: `no tool named ${call.name.slice(0, 80)} is offered here` };
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch (e) {
    return { kind: "reject", id: call.id, why: "bad_json", detail: `the arguments are not valid JSON (${e instanceof Error ? e.message.slice(0, 120) : "parse error"})` };
  }
  const v = validator(tool.parameters);
  if (!v) return { kind: "reject", id: call.id, why: "schema", detail: `the input schema of ${tool.name} cannot be read` };
  const ok = v.safeParse(args);
  if (!ok.success) return { kind: "reject", id: call.id, why: "schema", detail: z.prettifyError(ok.error).slice(0, 600) };
  return { kind: "run", id: call.id, tool, args: ok.data };
}

export function parse(t: ParseTurn, tools: readonly ToolView[]): Parsed {
  switch (t.kind) {
    case "incomplete":
      return { kind: "malformed", why: "incomplete", detail: t.reason };
    case "calls": {
      // Every call needs its own id, since each result is matched to its call by id: a turn that breaks that runs nothing.
      const ids = t.calls.map((c) => c.id);
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return { kind: "malformed", why: "bad_call_ids", detail: "repeated or missing call ids" };
      const byName = new Map(tools.map((x) => [x.name, x]));
      return { kind: "tools", calls: t.calls.map((c) => plan(c, byName)) };
    }
    case "final": {
      const text = t.text.trim();
      if (text === NO_REPLY) return { kind: "no_reply" };
      if (!text) return { kind: "malformed", why: "empty_final", detail: "the answer was empty" };
      if (leaksMarkup(text)) return { kind: "malformed", why: "markup_in_final", detail: "the answer holds tool-call markup instead of a tool call" };
      return { kind: "final", text };
    }
    default: {
      const never: never = t;
      return never;
    }
  }
}
