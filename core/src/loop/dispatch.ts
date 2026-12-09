import { z } from "zod";
import type { AttemptCtx } from "../work/index.ts";
import type { CodeSession } from "../sandbox/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { cap, fence } from "./fence.ts";
import { fitResult, fitText } from "./fit.ts";
import { suspends, type ToolView } from "./render.ts";
import { coreToolOf, runCore, type Status, type ToolEnv } from "./tools.ts";
import { WEB } from "../tool-rows/index.ts";
import { runWeb } from "./web.ts";
import { TOOL_RESULT_MAX } from "../kinds/index.ts";

// One granted tool call, as every runtime runs it: the loop's own turns and a Codex box's MCP calls go through this, so
// grants, fencing, the write record's gates and the signature are the same whoever asks. [R:core.fence-untrusted]

export type CallOutcome = {
  // What the model reads back: capped, fenced when the tool's output is untrusted, errors typed.
  output: string;
  // The call went through (a refused or failed one is no progress).
  moved: boolean;
  // A core tool closed this run's own task, with its note; or said this run's reply (a parentless `report`).
  close?: Status;
  closeNote?: string;
  reply?: string;
  images?: string[];
  // The call armed a wake of this task: a reminder, a blocker, a Codex turn's question, or a tool whose answer says `armed: true` (a module's wait).
  armed?: true;
};

// The core tools that arm a wake of the run's task when they go through (the loop's `ask` returns its answer: nothing is left armed).
const ARMS = new Set(["remind_at", "task_block"]);
const Armed = z.looseObject({ armed: z.literal(true) });
const armedBy = (result: unknown) => Armed.safeParse(result).success;

// A scheduled run that changed nothing closes on one line; the reads behind it are listed from its calls, so its record says what
// was checked, whatever the runtime and whatever the agent. Reads of the agent's own guidance say nothing about the work. Only a
// read's switches (`mine`, `due`) are named: an argument's value can be private (a search term, an address), so it stays out.
const GUIDANCE = new Set(["core.skill_read", "core.advisor_ask", "core.owner_profile"]);
const CHECKED_MAX = 8;

/** What a read looked at, for the "Checked:" line: the tool and the switches it set. undefined: a read of guidance. */
function readLabel(tool: Pick<ToolView, "connection" | "tool">, args: unknown): string | undefined {
  if (GUIDANCE.has(`${tool.connection}.${tool.tool}`)) return undefined;
  const on = Object.entries(args !== null && typeof args === "object" ? args : {}).flatMap(([k, v]) => (v === true ? [k] : []));
  const name = `${tool.connection}.${tool.tool}`;
  return on.length ? `${name} (${on.join(", ")})` : name;
}

/**
 * What a call that went through did: a read (its label; none for guidance), or a change. `ownRecord`: the call only closed the run's
 * own task or said its reply (a parentless report), as its outcome shows; closing another task or reporting to a parent is a change.
 */
export function callKind(tool: ToolView, args: unknown, ownRecord: boolean): { read?: string; wrote?: true } {
  if (tool.access === "read" && !suspends(tool)) {
    const read = readLabel(tool, args);
    return read ? { read } : {};
  }
  return ownRecord ? {} : { wrote: true };
}

/** A run a schedule started: its routine's own run, or a task a schedule filed and handed over. */
export const scheduled = (inputs: AttemptCtx["inputs"]): boolean =>
  inputs.some((n) => {
    const kind = z.object({ kind: z.string() }).safeParse(n.body).data?.kind;
    return kind === "schedule" || kind === "run_now" || (kind === "assigned" && n.sender.kind === "schedule");
  });

/** A record with the reads the run made, when it has words and made any. */
export function checkedNote(note: string, reads: readonly string[]): string {
  const seen = [...new Set(reads)];
  if (!note.trim() || !seen.length) return note;
  const shown = seen.slice(0, CHECKED_MAX);
  return `${note}\n\nChecked: ${shown.join(", ")}${seen.length > shown.length ? " and others" : ""}.`;
}

export type DispatchDeps = {
  // Keeps the run's lease while a long call runs.
  beating<T>(fn: () => Promise<T>): Promise<T>;
  // Time a write spends on the owner's decision or its delivery is not idle time.
  waiting<T>(fn: () => Promise<T>): Promise<T>;
  code?: CodeSession;
};

/** A tool's result as the model reads it: capped, fenced when the tool's output is untrusted, errors typed. */
export function resultText(r: ToolResult, tool: Pick<ToolView, "connection" | "tool" | "fenced">): string {
  switch (r.kind) {
    case "ok": {
      const text = fitResult(r.result, TOOL_RESULT_MAX);
      return tool.fenced ? fence(text, `${tool.connection}.${tool.tool}`) : text;
    }
    case "refused":
      // The code is the core's; the detail may be a module's words, fenced like the tool's results.
      return tool.fenced ? `error: ${r.code}:\n${fence(cap(r.why, 2_000), `${tool.connection}.${tool.tool}`)}` : `error: ${r.code}: ${r.why}`;
    case "failed":
      // A vendor's failure text is the vendor's, fenced like its result.
      return tool.fenced ? `error: failed:\n${fence(cap(r.error, 2_000), `${tool.connection}.${tool.tool}`)}` : `error: failed: ${cap(r.error, 2_000)}`;
    case "unknown":
      return "error: delivery_unknown: the vendor may or may not have acted; it is not retried";
    default: {
      const never: never = r;
      return never;
    }
  }
}

/**
 * Runs one validated call as step `name` of the attempt. `detach`: a write the gate escalates, or whose delivery is
 * unknown, is held by a self-task and the call returns at once (the owner chat's rule, and every Codex turn's).
 */
export async function runCall(env: ToolEnv, d: DispatchDeps, c: { name: string; tool: ToolView; args: unknown; detach: boolean }): Promise<CallOutcome> {
  const { name, tool, args } = c;
  const a: AttemptCtx = env.a;
  if (tool.connection === "core" && coreToolOf(tool.tool)) {
    const r = await d.beating(() => runCore(env, name, tool.tool, args));
    return {
      output: tool.fenced && !r.error ? fence(fitText(r.text, TOOL_RESULT_MAX), `core.${tool.tool}`) : r.text,
      moved: !r.error,
      ...(r.close ? { close: r.close, ...(r.note !== undefined ? { closeNote: r.note } : {}) } : {}),
      ...(r.reply ? { reply: r.reply } : {}),
      ...(r.images ? { images: r.images } : {}),
      ...(!r.error && ARMS.has(tool.tool) ? { armed: true as const } : {}),
    };
  }
  if (tool.connection === WEB) {
    const r = await d.beating(() => runWeb(env, name, tool.tool, args));
    // An error can carry what the remote side said too, so it is fenced like the answer.
    return { output: fence(fitText(r.text, TOOL_RESULT_MAX), `${WEB}.${tool.tool}`), moved: !r.error };
  }
  if (suspends(tool) && d.code) {
    const code = d.code;
    // A session waits up to hours on its box; the chat never waits [R:core.no-chat-suspension].
    const r = env.chat
      ? { kind: "refused" as const, code: "not_in_chat", why: "a coding session runs on a task: file one (task_create) and run code_session there" }
      : await d.waiting(() => d.beating(() => code.run(a, name, args)));
    return { output: resultText("kind" in r ? r : { kind: "ok", result: r }, tool), moved: !("kind" in r) };
  }
  const use = () => d.beating(() => a.tool(name, { connection: tool.connection, tool: tool.tool, args, ...(c.detach ? { detachDelivery: true } : {}) }));
  // A write may wait on the owner's decision or its delivery; that wait is not idle time.
  const r = await (tool.access === "read" ? use() : d.waiting(use));
  return { output: resultText(r, tool), moved: r.kind === "ok" || r.kind === "unknown", ...(r.kind === "ok" && armedBy(r.result) ? { armed: true as const } : {}) };
}
