// Legacy tool → what it is in the new core, for a recorded tape. Pure.
//
// - `core`: a core tool the new loop runs for real on the replay's database (no recorded result is needed);
// - `connection`: a connection tool under the same name, served its recorded result when it is a read;
// - `input`: covered by the work item's inputs (Intake's routine pages), never called;
// - `none`: needs no call in the new core (a CLI's own help);
// - `unmapped`: nothing serves it yet (`gh` and other shell work, tools later phases bring), so its case is incomplete.

export type Mapped =
  | { kind: "core"; tool: string }
  | { kind: "connection"; connection: string; tool: string }
  | { kind: "input" }
  | { kind: "none" }
  | { kind: "unmapped"; why: string };

const CORE: Record<string, string> = {
  task_create: "task_create",
  task_delegate: "task_create",
  task_search: "task_search",
  task_comment: "task_comment",
  task_comments: "task_get",
  task_get: "task_get",
  task_list: "task_list",
  task_team: "team",
  task_wait: "remind_at",
  task_finish: "task_close",
  memory_note: "memory_note",
  memory_forget: "memory_forget",
  advisor_ask: "advisor_ask",
  fanout_map: "fanout_map",
};
// The legacy task connection; `task_current` is the task in context, `routine_events` the inputs.
const TASKS = "paperclip_tasks";
const READ_UTILS = new Set(["cat", "sed", "head", "tail", "ls", "echo", "printf", "cd", "for", "do", "done", "true", "wc"]);

// Report buckets are fixed names, never recorded text: a command or tool outside these lists counts as `other`.
const SHELL_BUCKETS = new Set(["gh", "git", "curl", "cd", "for", "ls", "cat", "sed", "rg", "grep", "find", "date", "head", "jq", "aidenhq", "python3", "node", "bun", "docker", "ssh"]);
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
// `aidenhq` subcommands the core's task tools replace (they need no recorded result); others have no replay yet.
const CLI_TASKS = new Set(["task", "tasks", "routine_events"]);

/** A shell command a core tool now covers: reading skill files (`skill_read`) or the legacy CLI's help and task commands. */
function shellMap(cmd: string): Mapped {
  const words = cmd.split(/[\s;&|()]+/).filter(Boolean);
  if (words[0] === "aidenhq") {
    const sub = words[1] ?? "";
    if (!sub || sub.startsWith("-") || sub.startsWith("2>") || CLI_TASKS.has(sub)) return { kind: "none" };
    return { kind: "unmapped", why: "shell:aidenhq" };
  }
  const paths = words.filter((w) => w.includes("/"));
  const commands = cmd.split(/[;&|]+|\bdo\b|\bthen\b/).map((s) => s.trim().split(/\s+/)[0] ?? "").filter((c) => c && !c.includes("=") && !/^\d?>/.test(c));
  if (paths.length > 0 && paths.every((p) => p.includes("/skills/")) && commands.every((c) => READ_UTILS.has(c))) return { kind: "core", tool: "skill_read" };
  const first = words[0] ?? "";
  if (first.includes("=")) return { kind: "unmapped", why: "shell:env" };
  return { kind: "unmapped", why: SHELL_BUCKETS.has(first) ? `shell:${first}` : "shell:other" };
}

export function toolMap(name: string, args: unknown): Mapped {
  if (name === "shell") {
    const cmd = typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "";
    return shellMap(cmd);
  }
  const dot = name.indexOf(".");
  if (dot < 0) return { kind: "unmapped", why: "bare" };
  const connection = name.slice(0, dot);
  const tool = name.slice(dot + 1);
  if (connection === TASKS) {
    if (tool === "routine_events") return { kind: "input" };
    if (tool === "task_current") return { kind: "none" };
    const core = CORE[tool];
    return core ? { kind: "core", tool: core } : { kind: "unmapped", why: NAME.test(tool) ? `${TASKS}.${tool}` : `${TASKS}.other` };
  }
  if (tool === "notify") return { kind: "core", tool: "notify" };
  return { kind: "connection", connection, tool };
}

// A tool name's verb says whether it writes: the eval has no manifest access tags until phase 3a brings them.
const WRITE_VERB = /(^|_)(decide|send|post|reply|create|update|delete|remove|add|set|ack|react|mark|move|archive|label|close|edit|write|upload|publish|invite|schedule|cancel|forward|draft|pin|unpin|share)(_|$)/;
export const writes = (tool: string) => WRITE_VERB.test(tool);
const CORE_WRITES = new Set(["task_create", "task_comment", "task_close", "notify", "remind_at", "memory_note", "memory_forget"]);

/** Whether a recorded call changed something: what the judge lists as done, on both sides (reads are never listed). */
export function effectful(tool: string, args: unknown): boolean {
  const m = toolMap(tool, args);
  return (m.kind === "connection" && writes(m.tool)) || (m.kind === "core" && CORE_WRITES.has(m.tool));
}

/** One action as the judge reads it: the tool and its arguments, capped. */
export const action = (tool: string, args: unknown) => `${tool} ${(typeof args === "string" ? args : JSON.stringify(args ?? {})).slice(0, 300)}`;

/** JSON with object keys sorted, so two calls with the same arguments match whatever their key order. */
export function canonicalJSON(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJSON).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJSON(x)}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Whether a tape is fully served in the new core: every call is mapped. Lists what is not, by legacy tool. */
export function coverage(tape: readonly { tool: string; args: unknown }[]): { complete: boolean; unmapped: string[] } {
  const unmapped = tape.flatMap((c) => {
    const m = toolMap(c.tool, c.args);
    return m.kind === "unmapped" ? [m.why] : [];
  });
  return { complete: unmapped.length === 0, unmapped };
}
