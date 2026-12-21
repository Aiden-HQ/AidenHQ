import { z } from "zod";
import type { AttemptCtx } from "../work/index.ts";
import { pageSpendLimit } from "../work/index.ts";
import { grantOnly } from "../sandbox/index.ts";
import { holds } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { fence } from "./fence.ts";
import { fitText, resultText } from "../tool-text/index.ts";
import type { ToolView } from "./render.ts";
import { coreToolOf, runCore } from "./tools/index.ts";
import { refOf, type Status, type ToolEnv } from "./core-kit.ts";
import { WEB } from "../tool-rows/index.ts";
import { runWeb } from "./web.ts";
import { TOOL_RESULT_MAX, log, type ToolFailure } from "../kinds/index.ts";


// One granted tool call, as a Codex box's MCP call runs it: grants, fencing, the write record's gates and the signature apply
// whoever asks. [R:core.fence-untrusted]

type CallOutcome = {
  // What the model reads back: capped, fenced when the tool's output is untrusted, errors typed.
  output: string;
  // The call went through (a refused or failed one is no progress).
  moved: boolean;
  // A core tool closed this run's own task, with its note; or said this run's reply (a parentless `report`).
  close?: Status;
  closeNote?: string;
  // A core tool ended this run unfinished with a retry later; its note becomes the attempt's failure reason.
  retryLater?: string;
  reply?: string;
  images?: string[];
  // The call armed a wake of this task: a reminder, a blocker, a Codex turn's question, or a tool whose answer says `armed: true` (a module's wait).
  armed?: true;
  // How an error answer failed when the dispatch knows (a tool that ran and failed); an error with none is the tool's own refusal.
  failure?: ToolFailure;
  // A read's account, as the module host resolved it (`core.tool_calls.account`).
  account?: string;
};

const Armed = z.looseObject({ armed: z.literal(true) });
const armedBy = (result: unknown) => Armed.safeParse(result).success;

// A scheduled run that changed nothing closes on one line; the reads behind it are listed from its calls, so its record says what
// was checked, whatever the runtime and whatever the agent. Reads of the agent's own guidance say nothing about the work. Only a
// read's switches (`mine`, `due`) are named: an argument's value can be private (a search term, an address), so it stays out.
const CHECKED_MAX = 8;

/** What a read looked at, for the "Checked:" line: the tool and the switches it set. undefined: a read of guidance. */
function readLabel(tool: Pick<ToolView, "connection" | "tool">, args: unknown): string | undefined {
  if (tool.connection === "core" && coreToolOf(tool.tool)?.guidance) return undefined;
  const on = Object.entries(args !== null && typeof args === "object" ? args : {}).flatMap(([k, v]) => (v === true ? [k] : []));
  const name = `${tool.connection}.${tool.tool}`;
  return on.length ? `${name} (${on.join(", ")})` : name;
}

/**
 * What a call that went through did: a read (its label; none for guidance), or a change. `ownRecord`: the call only closed the run's
 * own task or said its reply (a parentless report), as its outcome shows; closing another task or reporting to a parent is a change.
 */
export function callKind(tool: ToolView, args: unknown, ownRecord: boolean): { read?: string; wrote?: true } {
  if (tool.access === "read" && !grantOnly(tool)) {
    const read = readLabel(tool, args);
    return read ? { read } : {};
  }
  return ownRecord ? {} : { wrote: true };
}

/** A record with the reads the run made, when it has words and made any. */
export function checkedNote(note: string, reads: readonly string[]): string {
  const seen = [...new Set(reads)];
  if (!note.trim() || !seen.length) return note;
  const shown = seen.slice(0, CHECKED_MAX);
  return `${note}\n\nChecked: ${shown.join(", ")}${seen.length > shown.length ? " and others" : ""}.`;
}

/** Pages the owner that the install's spend limit refused this attempt's call, while it still holds its task; a failed page
 * is logged, and the call is answered without it. */
export async function pageSpendLimitFor(store: Store, a: AttemptCtx): Promise<void> {
  try {
    await store.tx(async (tx) => {
      if (await holds(tx, refOf(a))) await pageSpendLimit(tx, a.ws, a);
    });
  } catch (e) {
    log("error", "loop", "spend-limit page failed; the call is answered without it", String(e).slice(0, 200));
  }
}

type DispatchDeps = {
  // Keeps the run's lease while a long call runs.
  beating<T>(fn: () => Promise<T>): Promise<T>;
  // Time a write spends on the owner's decision or its delivery is not idle time.
  waiting<T>(fn: () => Promise<T>): Promise<T>;
};


/**
 * Runs one validated call as step `name` of the attempt. `detach`: a write the gate escalates is held by a self-task and the call returns at once (the owner chat's rule, and every Codex turn's).
 */
export async function runCall(env: ToolEnv, d: DispatchDeps, c: { name: string; tool: ToolView; args: unknown; detach: boolean; epoch?: string }): Promise<CallOutcome> {
  const { name, tool, args } = c;
  const a: AttemptCtx = env.a;
  const core = tool.connection === "core" ? coreToolOf(tool.tool) : undefined;
  if (core) {
    const r = await d.beating(() => runCore(env, name, tool.tool, args));
    return {
      output: tool.fenced && !r.error ? fence(fitText(r.text, TOOL_RESULT_MAX), `core.${tool.tool}`) : r.text,
      moved: !r.error,
      ...(r.close ? { close: r.close, ...(r.note !== undefined ? { closeNote: r.note } : {}) } : {}),
      ...(r.retryLater !== undefined ? { retryLater: r.retryLater } : {}),
      ...(r.reply ? { reply: r.reply } : {}),
      ...(r.images ? { images: r.images } : {}),
      ...(!r.error && core.arms ? { armed: true as const } : {}),
    };
  }
  if (tool.connection === WEB) {
    const r = await d.beating(() => runWeb(env, name, tool.tool, args));
    // An error can carry what the remote side said too, so it is fenced like the answer.
    return { output: fence(fitText(r.text, TOOL_RESULT_MAX), `${WEB}.${tool.tool}`), moved: !r.error };
  }
  const use = () => d.beating(() => a.tool(name, { connection: tool.connection, tool: tool.tool, args, ...(c.detach ? { detachDecision: true } : {}), ...(c.epoch ? { epoch: c.epoch } : {}) }));
  // A write may wait on the owner's decision or its delivery; that wait is not idle time.
  const r = await (tool.access === "read" ? use() : d.waiting(use));
  // An install limit refuses the call before it runs, and the answer alone never ends the attempt: page the owner here,
  // where the refusal surfaces, as an attempt ending at the limit would.
  if ("kind" in r && r.kind === "refused" && r.code === "spend_limit") await pageSpendLimitFor(env.store, a);
  return { output: resultText(r, tool), moved: r.kind === "ok" || r.kind === "unknown", ...(r.kind === "ok" && armedBy(r.result) ? { armed: true as const } : {}), ...(r.kind === "failed" ? { failure: "failed" as const } : {}), ...(r.kind === "ok" && r.account !== undefined ? { account: r.account } : {}) };
}
