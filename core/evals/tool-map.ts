// Legacy tool → what it is in the new core, for a recorded tape. Pure.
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
  task_wait: "remind_at",
  task_finish: "task_close",
  task_cancel: "task_close",
  fleet_catalog: "team",
  memory_note: "memory_note",
  memory_forget: "memory_forget",
  advisor_ask: "advisor_ask",
  fanout_map: "fanout_map",
};
// The legacy task connection; `task_current` is the task in context, `routine_events` the inputs.
const TASKS = "paperclip_tasks";
const READ_UTILS = new Set(["cat", "sed", "head", "tail", "ls", "echo", "printf", "cd", "for", "do", "done", "true", "wc"]);

// Report buckets are fixed names, never recorded text: a command or tool outside these lists counts as `other`.
const SHELL_BUCKETS = new Set(["gh", "git", "curl", "ls", "cat", "sed", "rg", "grep", "find", "head", "jq", "aidenhq", "python3", "node", "bun", "docker", "ssh"]);
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
// `aidenhq` subcommands the core's task tools replace (they need no recorded result); others have no replay yet.
const CLI_TASKS = new Set(["task", "tasks", "routine_events"]);
// Shell plumbing: moves around, prints or loops, and reads nothing a tool serves. A command made only of it needs no call.
const PLUMBING = new Set(["cd", "date", "echo", "printf", "export", "true", "mkdir", "sleep", "set", "test", "for", "while", "until", "done", "fi", "if", "[", "[[", "read", "seq"]);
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
  [/^repos\/[^/]+\/[^/]+\/?(\?.*)?$/, OFFICIAL, "search_repositories"],
  [/^search\/issues/, OFFICIAL, "search_issues"],
  [/^search\/code/, OFFICIAL, "search_code"],
];
// Flags of `gh` that take a value (so the value is not read as the path or the verb).
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template", "--input", "--hostname", "--cache", "--state", "--limit", "--json", "-L", "-s", "--search", "-A", "--author", "-l", "--label", "-B", "--base", "--head", "-b", "--branch", "-w", "--workflow"]);

/** One shell line as its simple commands' words, quotes removed; redirects and `$(` are dropped. A pipe's later stage is its own command, led by `|`. */
function commands(line: string): string[][] {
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
function simpleMap(all: string[]): Mapped | undefined {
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
  if (first === "gh") return ghMap(words.slice(1), all.join(" "));
  if (first === "aidenhq") {
    const sub = words[1] ?? "";
    return !sub || sub.startsWith("-") || sub.startsWith("2>") || CLI_TASKS.has(sub) ? undefined : { kind: "unmapped", why: "shell:aidenhq" };
  }
  return { kind: "unmapped", why: SHELL_BUCKETS.has(first) ? `shell:${first}` : "shell:other" };
}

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
  const found = (c: string, t: string): Mapped => ({ kind: "shell_read", reads: [{ connection: c, tool: t }] });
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
  const hit = GH_VERBS[`${positional[0] ?? ""} ${positional[1] ?? ""}`];
  return hit ? found(hit[0], hit[1]) : unmapped("shell:gh");
}

/** A shell command a core tool now covers: reading skill files (`skill_read`), the legacy CLI's help and task commands, and `gh` reads; plumbing around them is ignored. */
function shellMap(cmd: string): Mapped {
  const words = cmd.split(/[\s;&|()]+/).filter(Boolean);
  const paths = words.filter((w) => w.includes("/"));
  const heads = cmd.split(/[;&|]+|\bdo\b|\bthen\b/).map((s) => s.trim().split(/\s+/)[0] ?? "").filter((c) => c && !c.includes("=") && !/^\d?>/.test(c));
  if (paths.length > 0 && paths.every((p) => p.includes("/skills/")) && heads.every((c) => READ_UTILS.has(c))) return { kind: "core", tool: "skill_read" };
  const maps = commands(cmd).flatMap((c) => simpleMap(c) ?? []);
  const bad = maps.find((m) => m.kind === "unmapped");
  if (bad) return bad;
  const reads = maps.flatMap((m) => (m.kind === "shell_read" ? m.reads : []));
  return reads.length ? { kind: "shell_read", reads } : (maps[0] ?? { kind: "none" });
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

/** Whether a tape is fully served in the new core: every call is mapped. Lists what is not, by legacy tool. */
export function coverage(tape: readonly { tool: string; args: unknown }[]): { complete: boolean; unmapped: string[] } {
  const unmapped = tape.flatMap((c) => {
    const m = toolMap(c.tool, c.args);
    return m.kind === "unmapped" ? [m.why] : [];
  });
  return { complete: unmapped.length === 0, unmapped };
}
