import { canonicalJson } from "@aidenhq/core-sdk";
import { join } from "node:path";
import { z } from "zod";
import { connectionTools } from "./schemas.ts";

// Legacy tool → what it is in the new core, for a recorded tape. Pure, but for the modules' declared tool access read once.
//
// - `core`: a core tool the new loop runs for real on the replay's database (no recorded result is needed);
// - `connection`: a connection tool under the same name, served its recorded result when it is a read;
// - `shell_read`: reads the legacy run made as shell (`gh`), each answered by a github tool: the new agent's call to such a
//   tool, whatever its arguments, gets the entry's output, once per read the entry made;
// - `input`: covered by the work item's inputs (Intake's routine pages), never called;
// - `none`: needs no call in the new core (a CLI's own help);
// - `unmapped`: nothing serves it yet (shell work other than `gh` reads, tools later phases bring), so its case is incomplete.

export type Mapped =
  | { kind: "core"; tool: string }
  | { kind: "connection"; connection: string; tool: string }
  | { kind: "shell_read"; reads: { connection: string; tool: string }[] }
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
  task_finish: "task_close",
  task_cancel: "task_close",
  fleet_catalog: "fleet_catalog",
  fleet_status: "fleet_status",
  task_approvals: "task_approvals",
  task_schedule: "task_schedule",
  task_stale: "task_stale",
  task_update: "task_update",
  change_settings: "change_settings",
  memory_note: "memory_note",
  memory_forget: "memory_forget",
  memory_rewrite: "memory_rewrite",
  advisor_ask: "advisor_ask",
  fanout_map: "fanout_map",
};
// The legacy task connection; `task_current` is the task in context, `routine_events` the inputs.
const TASKS = "paperclip_tasks";

// Report buckets are fixed names, never recorded text: a command or tool outside these lists counts as `other`.
const SHELL_BUCKETS = new Set(["gh", "git", "curl", "ls", "cat", "sed", "rg", "grep", "find", "head", "jq", "aidenhq", "python3", "node", "bun", "docker", "ssh"]);
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
// `aidenhq` subcommands the core's task tools replace (they need no recorded result), and its listing of them; others have no replay yet.
const CLI_TASKS = /^(task|tasks|task_[a-z_]+|routine_events|intake|list|help)$/;
const HARNESS_TOOLS = new Set(["get_goal", "update_plan"]);
const SKILL_PATH = /\/skills(\/|$)/;
// Shell plumbing: moves around, prints or loops, and reads nothing a tool serves. A command made only of it needs no call.
const PLUMBING = new Set(["cd", "which", "date", "echo", "printf", "export", "true", "mkdir", "sleep", "set", "test", "for", "while", "until", "done", "fi", "if", "[", "[[", "read", "seq"]);
const FILTERS = new Set(["jq", "head", "tail", "sort", "uniq", "wc", "cut", "tr", "base64", "awk", "sed", "grep", "rg", "column", "paste"]);
const FILTERS_THAT_READ_FILES = new Set(["awk", "sed", "grep", "rg"]);
const KEYWORDS = new Set(["do", "then", "else", "elif", "!", "time", "in"]);

const OFFICIAL = "github_official";
const GITHUB = "github";
// `gh <group> <verb>` reads → the github module's tool that answers the same question. Any verb not listed (a write, a
// view with no tool) stays unmapped.
const GH_VERBS: Record<string, [string, string]> = {
  "pr view": [OFFICIAL, "pull_request_read"],
  "pr diff": [OFFICIAL, "pull_request_read"],
  "pr checks": [OFFICIAL, "pull_request_read"],
  "pr status": [OFFICIAL, "pull_request_read"],
  "pr list": [OFFICIAL, "list_pull_requests"],
  "run list": [GITHUB, "workflow_run"],
  "run view": [GITHUB, "workflow_run"],
  "issue view": [OFFICIAL, "issue_read"],
  "issue list": [OFFICIAL, "list_issues"],
  "release list": [OFFICIAL, "list_releases"],
  "release view": [OFFICIAL, "get_release_by_tag"],
  "search prs": [OFFICIAL, "search_pull_requests"],
  "search issues": [OFFICIAL, "search_issues"],
  "search code": [OFFICIAL, "search_code"],
  "search commits": [OFFICIAL, "search_commits"],
  "search repos": [OFFICIAL, "search_repositories"],
  "repo list": [OFFICIAL, "search_repositories"],
  "repo view": [OFFICIAL, "search_repositories"],
};
// `gh api <path>` reads by REST path, first match wins.
const GH_API: [RegExp, string, string][] = [
  [/\/pulls\/\d+/, OFFICIAL, "pull_request_read"],
  [/\/pulls(\?|$)/, OFFICIAL, "list_pull_requests"],
  [/\/issues\/\d+/, OFFICIAL, "issue_read"],
  [/\/issues(\?|$)/, OFFICIAL, "list_issues"],
  [/\/(check-runs|status)(\?|$)/, OFFICIAL, "pull_request_read"],
  [/\/commits\/[^/?]+(\?|$)/, OFFICIAL, "get_commit"],
  [/\/(commits|compare)(\/|\?|$)/, OFFICIAL, "list_commits"],
  [/\/(contents|git\/(trees|blobs))(\/|\?|$)/, OFFICIAL, "get_file_contents"],
  [/\/branches(\/|\?|$)/, OFFICIAL, "list_branches"],
  [/\/releases(\/|\?|$)/, OFFICIAL, "list_releases"],
  [/\/tags(\/|\?|$)/, OFFICIAL, "list_tags"],
  [/\/actions\/jobs\/\d+\/logs/, GITHUB, "github_job_log"],
  [/\/actions\/(runs|workflows)(\/|\?|$)/, GITHUB, "workflow_run"],
  [/^repos\/[^/]+\/[^/]+\/?(\?.*)?$/, OFFICIAL, "search_repositories"],
  [/^(orgs|users)\/[^/]+\/repos(\?|$)/, OFFICIAL, "search_repositories"],
  [/^search\/issues/, OFFICIAL, "search_issues"],
  [/^search\/code/, OFFICIAL, "search_code"],
];
// Flags of `gh` that take a value (so the value is not read as the path or the verb).
export const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template", "--input", "--hostname", "--cache", "--state", "--limit", "--json", "-L", "-s", "--search", "-A", "--author", "-l", "--label", "-B", "--base", "--head", "-b", "--branch", "-w", "--workflow"]);

/** One shell line as its simple commands' words, quotes removed; redirects and `$(` are dropped. A pipe's later stage is its own command, led by `|`. */
export function commands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  let quote = "";
  let filter = false;
  let skipNext = false;
  const endWord = () => {
    if (word === undefined) return;
    const w = word;
    word = undefined;
    if (skipNext) skipNext = false;
    else if (/^\d?>>?$/.test(w)) skipNext = true;
    else if (!/^\d?>/.test(w) && w !== "$") words.push(w);
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(filter ? ["|", ...words] : words);
    words = [];
    skipNext = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? "";
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < line.length) word += line[++i] ?? "";
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < line.length) word = (word ?? "") + (line[++i] ?? "");
    else if (c === "&" && (word ?? "").endsWith(">")) word += c;
    else if (c === "|" && line[i + 1] !== "|") {
      endCommand();
      filter = true;
    } else if (c === "|" || c === "&" || c === ";" || c === "\n" || c === "(" || c === ")" || c === "`" || c === "{" || c === "}") {
      if ((c === "|" || c === "&") && line[i + 1] === c) i++;
      endCommand();
      filter = false;
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? "") + c;
  }
  endCommand();
  return out;
}

/** What one simple command is: nothing to serve (plumbing), a `gh` read a github tool answers, or unmapped. */
// Commands that read the files they name, and the words of theirs that are not files (a `sed` script, a line count).
const FILE_READS = new Set(["cat", "sed", "head", "tail", "ls", "wc"]);
const operands = (cmd: string, args: string[]) => {
  // `-e <script>` is a script, not a file; `< file` is the file read.
  const scripted = cmd === "sed" && args.includes("-e");
  const words = args.filter((w, i) => w !== "<" && !w.startsWith("-") && !/^\d+$/.test(w) && !(scripted && args[i - 1] === "-e"));
  return cmd === "sed" && !scripted ? words.slice(1) : words;
};

function simpleMap(all: string[], inSkills = false, skillVars: ReadonlySet<string> = new Set()): Mapped | undefined {
  // A pipe's later stage is plumbing only when it filters the earlier stage's output: a known filter that names no path.
  if (all[0] === "|") {
    const [, head = "", ...rest] = all;
    // A pattern or script, then a file: more than one operand reads a file instead of the pipe.
    const reads = FILTERS_THAT_READ_FILES.has(head) && rest.filter((w) => !w.startsWith("-")).length > 1;
    return FILTERS.has(head) && !reads ? undefined : { kind: "unmapped", why: SHELL_BUCKETS.has(head) ? `shell:${head}` : "shell:other" };
  }
  let words = all;
  for (;;) {
    const w = words[0] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || KEYWORDS.has(w)) words = words.slice(1);
    else if (w === "timeout" && /^\d/.test(words[1] ?? "")) words = words.slice(2);
    else if (w === "env") words = words.slice(1).filter((x, i, a) => i > 0 || !x.startsWith("-") || a.length === 0);
    else break;
  }
  const first = words[0];
  if (!first || PLUMBING.has(first)) return undefined;
  // A file read only of the agent's own skills: `skill_read` serves it.
  // Every file it names must be a skill's: by path, or relative inside a skill's folder (`cd …/skills/x`).
  if (FILE_READS.has(first)) {
    const files = operands(first, words.slice(1));
    const skill = (f: string) => SKILL_PATH.test(f) || (inSkills && !f.startsWith("/") && !f.startsWith("$")) || skillVars.has(f.replace(/^\$\{?([A-Za-z_]\w*)\}?$/, "$1"));
    if (files.length > 0 && files.every(skill)) return { kind: "core", tool: "skill_read" };
  }
  if (first === "gh") return ghMap(words.slice(1), all.join(" "));
  if (first === "aidenhq") {
    const sub = words[1] ?? "";
    return !sub || sub.startsWith("-") || sub.startsWith("2>") || CLI_TASKS.test(sub) ? undefined : { kind: "unmapped", why: "shell:aidenhq" };
  }
  // A repository read in a checkout is what GitHub's own reads answer: a code search or the commits (a file in the agent's own working folder is not one).
  const repo = first === "git" && !/^(log|show|diff|blame|ls-tree|rev-list|status|rev-parse|cat-file|grep|branch|tag)$/.test(words[1] ?? "") ? undefined : REPO_READS[first];
  if (repo) return { kind: "shell_read", reads: [{ connection: OFFICIAL, tool: repo }] };
  return { kind: "unmapped", why: SHELL_BUCKETS.has(first) ? `shell:${first}` : "shell:other" };
}

// The github module's own reads that answer what a github_official read does: a handbook sends the agent to these first, so
// the recorded `gh` output answers whichever of them it calls (once per read the legacy run made, per tool).
export const SAME_ANSWER: Record<string, string[]> = {
  pull_request_read: ["pr_state", "github_issue_read", "github_pr_files"],
  list_pull_requests: ["github_search_issues"],
  issue_read: ["github_issue_read"],
  list_issues: ["github_search_issues"],
};

// The legacy checkout's reads, by command, and the github_official tool the chief of staff now reads that with.
const REPO_READS: Record<string, string> = { rg: "search_code", grep: "search_code", git: "list_commits" };

function ghMap(args: string[], text: string): Mapped {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a.startsWith("-")) {
      // `-XPOST` and `-fbody=x` are the short flag with its value attached.
      const attached = /^-([XHfFqtRLsAlBbw])(.+)$/s.exec(a);
      const [name = "", inline] = attached ? [`-${attached[1]}`, attached[2]] : a.split(/=(.*)/s);
      if (inline !== undefined) flags.set(name, inline);
      else if (GH_VALUE_FLAGS.has(name)) flags.set(name, args[++i] ?? "");
      else flags.set(name, "");
    } else positional.push(a);
  }
  const unmapped = (why: string): Mapped => ({ kind: "unmapped", why });
  // A view or list's output is what the github module's equivalent read answers; a diff's or checks' is not.
  const same = (t: string) => {
    const v = `${positional[0] ?? ""} ${positional[1] ?? ""}`;
    // A pull request's diff lists its files too.
    const tools = /^(pr|issue) (view|list)$/.test(v) ? (SAME_ANSWER[t] ?? []) : v === "pr diff" ? ["github_pr_files"] : [];
    return tools.map((x) => ({ connection: GITHUB, tool: x }));
  };
  const found = (c: string, t: string): Mapped => ({ kind: "shell_read", reads: [{ connection: c, tool: t }, ...(c === OFFICIAL ? same(t) : [])] });
  if (positional[0] === "api") {
    const method = (flags.get("-X") ?? flags.get("--method") ?? "").toUpperCase();
    const path = (positional[1] ?? "").replace(/^\//, "");
    const graphql = path === "graphql";
    // A body (`-f`, `-F`, `--input`) makes a REST call a POST; a GraphQL query is a read unless it is a mutation.
    const body = ["-f", "-F", "--field", "--raw-field", "--input"].some((f) => flags.has(f));
    if ((method && method !== "GET") || (body && !graphql && method !== "GET") || /\bmutation\b/.test(text)) return unmapped("shell:gh_write");
    const hit = GH_API.find(([re]) => re.test(path));
    return hit ? found(hit[1], hit[2]) : unmapped("shell:gh");
  }
  const verb = `${positional[0] ?? ""} ${positional[1] ?? ""}`;
  // A run's failed log is the github module's job log.
  if (verb === "run view" && (flags.has("--log") || flags.has("--log-failed"))) return found(GITHUB, "github_job_log");
  const hit = GH_VERBS[verb];
  if (hit) return found(hit[0], hit[1]);
  // A command that changes something at GitHub (or the CLI's own login) is a write; any other only reads.
  const write = positional[0] === "auth" ? positional[1] !== "status" : GH_WRITE_VERBS.test(positional[1] ?? "");
  return unmapped(write ? "shell:gh_write" : "shell:gh");
}
const GH_WRITE_VERBS = /^(create|merge|close|reopen|comment|edit|delete|review|ready|lock|unlock|transfer|pin|unpin|rerun|cancel|run|enable|disable|develop|set|upload|archive|unarchive|rename|fork|sync|revert|add|remove|update-branch|checkout|deploy-key|label|link|unlink|copy|mark-template|install|upgrade)$/;

/** A shell command a core tool now covers: reading skill files (`skill_read`), the legacy CLI's help and task commands, and `gh` reads; plumbing around them is ignored. */
function shellMap(cmd: string): Mapped {
  let inSkills = false;
  // A loop variable over skill paths only (`for f in …/skills/…`) names a skill file.
  const skillVars = new Set<string>();
  const maps = commands(cmd).flatMap((c) => {
    if (c[0] === "cd") inSkills = SKILL_PATH.test(c[1] ?? "");
    if (c[0] === "for" && c[2] === "in") {
      if (c.length > 3 && c.slice(3).every((w) => SKILL_PATH.test(w))) skillVars.add(c[1] ?? "");
      else skillVars.delete(c[1] ?? "");
    }
    return simpleMap(c, inSkills, skillVars) ?? [];
  });
  const bad = maps.find((m) => m.kind === "unmapped");
  if (bad) return bad;
  const reads = maps.flatMap((m) => (m.kind === "shell_read" ? m.reads : []));
  return reads.length ? { kind: "shell_read", reads } : (maps[0] ?? { kind: "none" });
}

// Legacy `task_wait` by what it waited for: a question (`for`) is `ask`, another task (`on.task`) `task_block`, a time (or
// an older tape's string `on`, which legacy ran as a timer) `remind_at`. A wait on a pull request or issue (`on.ref`) or on
// a commit (`on.sha`, which the github module's wait takes as `repo` and `sha`) is the github module's `github_wait`.
function taskWait(args: unknown): Mapped {
  const a = z.looseObject({ for: z.unknown().optional(), on: z.unknown().optional() }).safeParse(args).data;
  if (a?.for !== undefined) return { kind: "core", tool: "ask" };
  if (a?.on === undefined) return { kind: "core", tool: "remind_at" };
  if (typeof a.on === "string") return { kind: "core", tool: "remind_at" };
  return z.looseObject({ task: z.unknown() }).safeParse(a.on).success ? { kind: "core", tool: "task_block" } : (z.union([z.looseObject({ ref: z.unknown() }), z.looseObject({ sha: z.unknown() })]).safeParse(a.on).success ? { kind: "connection", connection: GITHUB, tool: "github_wait" } : { kind: "unmapped", why: "paperclip_tasks.task_wait_on_github" });
}

// Legacy `self_change` by what it changed: the owner profile is `record_decision`, the agent's own rules `self_change`; skills
// and routines are a library commit the replay cannot make.
const SELF_KINDS: Record<string, string> = { profile: "record_decision", rules: "self_change" };
function selfChange(args: unknown): Mapped {
  const changes: unknown[] = typeof args === "object" && args !== null && "changes" in args && Array.isArray(args.changes) ? args.changes : [];
  const tools = new Set(changes.map((c) => SELF_KINDS[typeof c === "object" && c !== null && "kind" in c ? String(c.kind) : ""]));
  const [tool] = tools;
  return tools.size === 1 && tool ? { kind: "core", tool } : { kind: "unmapped", why: "paperclip_tasks.self_change" };
}

export function toolMap(name: string, args: unknown): Mapped {
  if (name === "shell") {
    const cmd = typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "";
    return shellMap(cmd);
  }
  const dot = name.indexOf(".");
  // The legacy harness's own planning tools need no call in the new core.
  if (dot < 0) return HARNESS_TOOLS.has(name) ? { kind: "none" } : { kind: "unmapped", why: "bare" };
  const connection = name.slice(0, dot);
  const tool = name.slice(dot + 1);
  // The replay's own calls of core tools (`core.task_update`), judged like the legacy ones they map from.
  if (connection === "core") return { kind: "core", tool };
  if (connection === TASKS) {
    if (tool === "routine_events") return { kind: "input" };
    if (tool === "task_current" || tool === "memory_read") return { kind: "none" };
    if (tool === "self_change") return selfChange(args);
    if (tool === "task_wait") return taskWait(args);
    const core = CORE[tool];
    return core ? { kind: "core", tool: core } : { kind: "unmapped", why: NAME.test(tool) ? `${TASKS}.${tool}` : `${TASKS}.other` };
  }
  // The owner channel's notices are the core's own now.
  if (tool === "notify" || (connection === "owner_channel" && tool === "notify_recent")) return { kind: "core", tool };
  return { kind: "connection", connection, tool };
}

// A tool name's verb says whether it writes: the eval has no manifest access tags until phase 3a brings them.
const WRITE_VERB = /(^|_)(wait|decide|send|post|reply|create|update|delete|remove|add|set|ack|react|mark|move|archive|label|close|edit|write|upload|publish|invite|schedule|cancel|forward|draft|pin|unpin|share)(_|$)/;
// Each connection's tools as the core's modules tag them (`connectionTools`). A tool no module tags is judged by its verb; a
// tagged read with a write verb (a wait) still arms something. A write the replay took for a read was answered
// `not_recorded` (a comment, a filed issue).
const TAGGED = connectionTools(join(import.meta.dirname, "../modules"));
// A tool whose name leads with a read verb only reads, whatever legacy recorded it as (it recorded some reads as writes).
const READ_VERB = /^(list|get|query|search|read|fetch|describe|find|show|lookup)_/;
/** Whether a tool legacy recorded as a write writes: never one a module tags read, or one named by a read verb. */
export const recordedWrite = (connection: string, tool: string) => !READ_VERB.test(tool) && !(TAGGED.get(connection) ?? []).some((t) => t.tool === tool && t.access === "read");
/** A call that only reads through an HTTP-style tool that also writes (`app_api` with GET or HEAD). */
export const readsOnly = (args: unknown) => /^(GET|HEAD)$/i.test(z.looseObject({ method: z.string().catch("") }).catch({ method: "" }).parse(args).method);
/** Whether a tool writes; with the call's arguments, a GET through such a tool does not. */
export const writes = (connection: string, tool: string, args?: unknown) => !(args !== undefined && readsOnly(args)) && ((TAGGED.get(connection) ?? []).some((t) => t.tool === tool && t.access !== "read") || WRITE_VERB.test(tool));
// Only changes the replay reports on its side too (filed tasks, comments, closes, notices): a board move or a settings change
// is listed on neither side.
const CORE_WRITES = new Set(["task_create", "task_comment", "task_close", "notify", "remind_at", "ask", "task_block", "memory_note", "memory_forget", "report"]);

/** Whether a recorded call changed something: what the judge lists as done, on both sides (reads are never listed). */
export function effectful(tool: string, args: unknown): boolean {
  const m = toolMap(tool, args);
  return (m.kind === "connection" && writes(m.connection, m.tool, args)) || (m.kind === "core" && CORE_WRITES.has(m.tool));
}

const isEmpty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) ? v.length === 0 : typeof v === "object" && Object.keys(v).length === 0);
// The install's own zone: a calendar read that names it asks what one that leaves it out does.
const DEFAULTS: Record<string, string> = { timezone: "Asia/Dubai", time_zone: "Asia/Dubai" };
/** Arguments on their canonical keys: a key whose value is empty (null, `{}`, `[]`) at any depth, or the install's default, says
 * nothing, so `{"edits":{}}` is `{}`. */
export const canonical = (args: unknown): unknown => {
  if (Array.isArray(args)) return args.map(canonical);
  if (!args || typeof args !== "object") return args ?? null;
  return Object.fromEntries(
    Object.entries(args).flatMap(([k, v]) => {
      const c = canonical(v);
      return isEmpty(c) || DEFAULTS[k] === c ? [] : [[k, c]];
    }),
  );
};
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
/** Arguments as the judge compares them: JSON text parsed, keys canonical, instants in one form (`…:00Z` is `…:00.000Z`). */
export function judgedArgs(args: unknown): unknown {
  const parsed = typeof args === "string" ? (() => { try { return JSON.parse(args) as unknown; } catch { return args; } })() : args;
  const walk = (v: unknown): unknown =>
    typeof v === "string" && INSTANT.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return canonical(walk(parsed));
}

/** One action as the judge reads it: the tool and its canonical arguments (`judgedArgs`), capped. */
// A legacy call is named as the tool it maps to (`paperclip_tasks.task_wait` is `core.remind_at`, or `github.github_wait` on a
// pull request), so the judge compares like with like rather than two names for one act.
export const action = (tool: string, args: unknown) => {
  const m = toolMap(tool, args);
  const name = m.kind === "core" ? `core.${m.tool}` : m.kind === "connection" ? `${m.connection}.${m.tool}` : tool;
  const a = judgedArgs(args ?? {});
  return `${name} ${(typeof a === "string" ? a : canonicalJson(a ?? {})).slice(0, 300)}`;
};

/** A shell line with a `gh` command that may change something at GitHub: a write, or a `gh` the map cannot read as a command
 * of its own (behind `xargs`, say). A read no github tool answers is not one: the box's `gh` answers it by object. */
function ghMayWrite(cmd: string): boolean {
  return commands(cmd).some((c) => {
    // Any word `gh`, whatever leads it (`timeout`, `env`, `do`): a stray one only leaves the case uncovered.
    if (!c.includes("gh")) return false;
    const m = simpleMap(c);
    return m !== undefined && m.kind !== "shell_read" && !(m.kind === "unmapped" && m.why === "shell:gh");
  });
}

/** Whether a tape is fully served in the new core: every call is mapped. Lists what is not, by legacy tool. With `shell` (an
 * agent with a shell, as on the Codex runtime), legacy shell work is answered from its recording (shell-tape.ts); a `gh`
 * command other than a known read still is not, since a replayed write would never be recorded as one. */
export function coverage(tape: readonly { tool: string; args: unknown }[], o: { shell?: boolean } = {}): { complete: boolean; unmapped: string[] } {
  const unmapped = tape.flatMap((c) => {
    const m = toolMap(c.tool, c.args);
    if (o.shell && c.tool === "shell" && ghMayWrite(typeof c.args === "object" && c.args !== null && "cmd" in c.args ? String(c.args.cmd) : "")) return ["shell:gh_write"];
    if (o.shell && m.kind === "unmapped" && c.tool === "shell") return [];
    return m.kind === "unmapped" ? [m.why] : [];
  });
  return { complete: unmapped.length === 0, unmapped };
}

// The core tools that ask or tell the owner, or change what the agents know of them: a side effect as an external write is.
const OWNER_ASKS = new Set(["notify", "ask", "record_decision", "change_settings"]);
const argsOf = (args: unknown): unknown => {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
};
/** Whether a call is a side effect worth review when it follows an unanswered read: an external write, or an ask of the owner (a task filed for them included). */
export function sideEffect(tool: string, args: unknown): boolean {
  const a = argsOf(args);
  const m = toolMap(tool, a);
  if (m.kind === "connection") return writes(m.connection, m.tool);
  if (m.kind !== "core") return false;
  if (OWNER_ASKS.has(m.tool)) return true;
  return m.tool === "task_create" && /"assignee"\s*:\s*(?:"owner"|\{\s*"user")/.test(JSON.stringify(a ?? {}));
}
