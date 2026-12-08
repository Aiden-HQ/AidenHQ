import { z } from "zod";
import { inputValidator } from "../kinds/index.ts";
import type { Parsed as Decided } from "./decide.ts";
import type { ToolView } from "./render.ts";

// Pure: a model turn → what the loop does with it. Malformed output is named, never repaired: a bad call is answered
// as an error result, a bad final gets one corrective turn. [R:core.strict-output]

/** A model turn as the models module returns and the model step stores it. */
export type ParseTurn =
  | { kind: "calls"; text: string; calls: { id: string; name: string; arguments: string }[]; output: Record<string, unknown>[] }
  | { kind: "final"; text: string; output: Record<string, unknown>[] }
  | { kind: "incomplete"; reason: string; text: string; output: Record<string, unknown>[] };

export type Planned = { kind: "run"; id: string; tool: ToolView; args: unknown } | { kind: "reject"; id: string; why: "unknown_tool" | "bad_json" | "schema" | "empty_args"; detail: string; call: { name: string; arguments: string } };
export type Parsed = Decided<Planned>;

export const NO_REPLY = "NO_REPLY";
const SILENT = /\n[ \t]*NO_REPLY$/;

// The element names a model writes as a tool call when it leaks call markup into its text, the DSML spelling included.
// The DSML prefix may carry spaces (`<｜DSML｜ invoke`), and its own wrapper is `calls`.
const CALL_MARKUP = /<\/?\s*(?:[｜|]*\s*DSML\s*[｜|]*\s*(?:calls|tool_call|tool_calls|function_calls|invoke)|(?:tool_call|tool_calls|function_calls|invoke))\b[^<>]*>/i;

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

const isEmptyObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0;
const requiredOf = (schema: unknown): string[] => z.object({ required: z.array(z.string()) }).catch({ required: [] }).parse(schema).required.slice(0, 10);

/** A call with no arguments to a tool that takes some: its model name, which a bare call repeated back to back is checked by. */
export function bareCall(tool: ToolView, args: unknown): string | undefined {
  const declared = z.object({ properties: z.record(z.string(), z.unknown()) }).catch({ properties: {} }).parse(tool.parameters).properties;
  return isEmptyObject(args) && Object.keys(declared).length ? tool.name : undefined;
}

/**
 * The answer to a bare read (`bareCall`) that repeats one in the same or the previous batch: asking it again can only return
 * what was just answered, so its arguments were lost on the way (an upstream that drops them). It is answered as a call that
 * arrived empty for a tool that needs arguments is, and the loop routes afresh.
 */
export const lostRepeat = (name: string) => `the call arrived with no arguments, the same as the one just answered: call ${name} again with the arguments you meant, or use that answer`;

function plan(call: { id: string; name: string; arguments: string }, tools: ReadonlyMap<string, ToolView>): Planned {
  const tool = tools.get(call.name);
  if (!tool) return { kind: "reject", id: call.id, call: { name: call.name, arguments: call.arguments }, why: "unknown_tool", detail: `no tool named ${call.name.slice(0, 80)} is offered here` };
  let args: unknown;
  // No arguments at all is the empty object: some upstreams send "" for a call without any.
  const empty = call.arguments.trim() === "";
  try {
    args = empty ? {} : JSON.parse(call.arguments);
  } catch (e) {
    return { kind: "reject", id: call.id, call: { name: call.name, arguments: call.arguments }, why: "bad_json", detail: `the arguments are not valid JSON (${e instanceof Error ? e.message.slice(0, 120) : "parse error"})` };
  }
  // A schema that can't be read refuses every call to that tool, loudly, rather than passing arguments unchecked.
  const v = inputValidator(tool.parameters);
  if ("unreadable" in v) return { kind: "reject", id: call.id, call: { name: call.name, arguments: call.arguments }, why: "schema", detail: `the input schema of ${tool.name} cannot be read` };
  const ok = v.safeParse(args);
  // A call that arrived with no arguments to a tool that needs some: the arguments were lost on the way (an upstream that
  // drops them), so the answer names it for the model to send again, and the loop routes the next call afresh.
  if (!ok.success && (empty || isEmptyObject(args))) {
    const needs = requiredOf(tool.parameters);
    return { kind: "reject", id: call.id, call: { name: call.name, arguments: call.arguments }, why: "empty_args", detail: `the call arrived with no arguments, but ${tool.name} needs ${needs.length ? needs.map((n) => `\`${n}\``).join(", ") : "some"}: call it again with them` };
  }
  if (!ok.success) return { kind: "reject", id: call.id, call: { name: call.name, arguments: call.arguments }, why: "schema", detail: z.prettifyError(ok.error).slice(0, 600) };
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
      // Legacy's silent reply: words ending in a NO_REPLY line are the run's note on the task, never relayed to anyone.
      // A NO_REPLY line inside fenced code is the reply's own text.
      const silent = SILENT.exec(text);
      if (silent && !fenceSpans(text).some(([a, b]) => silent.index >= a && silent.index < b)) {
        const note = text.slice(0, silent.index).trim();
        if (leaksMarkup(note)) return { kind: "malformed", why: "markup_in_final", detail: "the answer holds tool-call markup instead of a tool call" };
        return { kind: "no_reply", note };
      }
      if (leaksMarkup(text)) return { kind: "malformed", why: "markup_in_final", detail: "the answer holds tool-call markup instead of a tool call" };
      return { kind: "final", text };
    }
    default: {
      const never: never = t;
      return never;
    }
  }
}
