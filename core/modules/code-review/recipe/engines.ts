// The review engines. Each runs only its vendor's own reviewer over the change from `base` to `head`, with no prompt of ours: the
// model and effort are the only things we choose. Its output is mapped to our findings here; review.ts places, dedupes and caps them.
//   codex:       `codex exec review --base <base>` (Codex's review mode; its structured review is the session's ExitedReviewMode).
//                Priority P0-P2 is important, P3 a nit.
//   claude-code: Claude Code's built-in `/code-review <effort> <base>..HEAD` skill. A leading `REVIEW.md wasn't followed: …` (or
//                `This repository has a REVIEW.md, but this review does not follow it: …`) notice is ignored before parsing its forked
//                reviewer's last message, the skill's own output contract: a JSON array of { file, line, summary, failure_scenario,
//                severity } (medium and up), one line per finding `path:line — important|pre_existing|nit — text`, or `path:line —
//                severity` with the text below it, or a table row (`| path:line | severity | text |`) (low), or a leading standalone
//                `(none)` / `[]`. Anything else is no review.
//   codegenie:   `codegenie review --base <base> --head <head> --format json` (its own planning and verification): critical, high and
//                medium are important, low a nit. Its working tree is the trusted base (it reads codegenie.toml from there).
// Every engine runs in its own throwaway clone of the box's history (snapshot), with no credential but the run's capped model token
// (through the gateway at OPENROUTER_BASE_URL) and nothing of the repository loaded as its own config: no AGENTS.md or CLAUDE.md,
// hooks, plugins, MCP servers or settings of the change. Threat model: docs/design/code-review.md (the review computer is the boundary).
import type { EngineResult, RawFinding } from "./engine-types.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { errProp, rolloutError, run, stopped } from "./proc.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

interface EngineInput {
  model: string; effort: string;
  /** A git repository holding `base` and `head` (the box's history, or an Engineer's clone). */
  root: string; base: string; head: string;
  /** The merge base: the trusted tree an engine that reads repo config takes it from. */
  trusted: string;
  minutes: number; scratch: string;
}

export function runEngine(engine: string, i: EngineInput): Promise<EngineResult> {
  if (engine === "codex") return codex(i);
  if (engine === "claude-code") return claudeCode(i);
  if (engine === "codegenie") return codegenie(i);
  throw new Error(`no engine ${engine}`);
}

const gateway = () => String(process.env.OPENROUTER_BASE_URL || "").replace(/\/$/, "");
const bare = (model: string) => String(model).replace(/^openrouter\//, "");
const failed = (cause: string): EngineResult => ({ findings: [], cause });
/** A path an engine gave, relative to the clone it ran in (it may give it absolute, through a link or not). */
const relTo = (roots: string[]) => (p: string) => { const r = roots.find((x) => p.startsWith(`${x}/`)); return r ? p.slice(r.length + 1) : p; };
const rootsOf = (dir: string) => [dir.replace(/\/$/, ""), realpathSync(dir)];

/** The git environment for a checkout whose branch wrote its own .gitattributes and config: attributes from the empty tree (never the work tree's, which could mark a file -diff or set a filter or driver), no system or global config, no attributes file. */
export function gitEnv(): Record<string, string> {
  const empty = execFileSync("git", ["hash-object", "-t", "tree", "/dev/null"], { encoding: "utf8" }).trim();
  return { GIT_ATTR_SOURCE: empty, GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: "/dev/null" };
}
export function gitSafe(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...gitEnv() }, stdio: ["ignore", "pipe", "ignore"] });
}
/** git's answer (a -z path list) decoded strictly: a file name that isn't valid UTF-8 can't be listed faithfully, so it is an error, named. */
export function gitListed(cwd: string, args: string[]) {
  const out = execFileSync("git", args, { cwd, maxBuffer: 1 << 28, env: { ...process.env, ...gitEnv() }, stdio: ["ignore", "pipe", "ignore"] });
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(out); } catch { throw new Error("a file name in the change is not valid UTF-8, so the change can't be listed faithfully"); }
}

/** An isolated repository at `dir` holding commit `at` checked out (detached) with the history before it: a shared clone of `root` (objects by reference, none of its config, attributes or hooks), checked out under gitEnv so the branch's own attributes can't choose a filter. */
export function snapshot(root: string, at: string, dir: string) {
  try {
    gitSafe(root, ["clone", "--shared", "--no-checkout", "--quiet", root, dir]);
    gitSafe(dir, ["checkout", "--detach", "--quiet", at]);
  } catch (e) { throw new Error(`the change could not be copied for the review (git exit ${String(errProp(e, "status"))})`); }
}

/** What a shell says, as the whole of its answer (one line), when it can't run any command: its sandbox failed to start. */
const DEAD_SHELL = /^(?:bwrap: \S[^\n]*|sandbox (?:failed|is unavailable|could not start|is required)\b[^\n]*)$/i;
const SAME_FAILS = 3;
/** One run's shell watch, fed each shell command's outcome: the reason to end the run now (its sandbox's own error before any command
 * worked, or the first SAME_FAILS commands all failing with one same output), or undefined. A command that worked disarms it. */
function shellGuard() {
  let off = false, n = 0, first = "";
  return (ok: boolean, output: string): string | undefined => {
    if (off) return undefined;
    const text = output.replace(/^\s*Exit code \d+\s*/, "").trim();
    if (ok) return void (off = true);
    if (DEAD_SHELL.test(text)) return `the shell can't run commands (${text.slice(0, 200)})`;
    if (!text || (n && text !== first)) return void (off = true);
    first = text;
    if (++n >= SAME_FAILS) return `the shell's first ${SAME_FAILS} commands all failed with the same error (${text.slice(0, 200)})`;
    return undefined;
  };
}
const lines = (text: string) => text.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

// ---- codex ----

/** Codex's config: the model through the gateway, a read-only permission profile with the network on (gVisor can't give it a network
 * namespace), the shell inheriting no credential, and nothing of the repository loaded (no project doc, hooks, plugins or memories). */
function codexConfig(model: string, effort: string) {
  const q = (s: unknown) => JSON.stringify(String(s)); // a TOML basic string is a JSON string
  return `model = ${q(model)}
model_provider = "review"
model_reasoning_effort = ${q(effort)}
model_context_window = 262144
default_permissions = "review"
approval_policy = "never"
web_search = "disabled"
check_for_update_on_startup = false
project_doc_max_bytes = 0

[permissions.review]
filesystem = { ":root" = "read" }
network = { enabled = true }

[model_providers.review]
name = "review"
base_url = ${q(gateway())}
env_key = "CI_REVIEW_KEY"
wire_api = "responses"

[features]
hooks = false
plugins = false
apps = false
memories = false

[shell_environment_policy]
inherit = "none"
exclude = ["CI_REVIEW_KEY", "*KEY*", "*TOKEN*", "*SECRET*"]
set = { ${Object.entries({ PATH: process.env.PATH, ...gitEnv() }).map(([k, v]) => `${k} = ${q(v)}`).join(", ")} }

[analytics]
enabled = false

[history]
persistence = "none"
`;
}

type NativeFinding = { title?: string | undefined; body?: string | undefined; priority?: number | undefined; code_location?: { absolute_file_path?: string | undefined; line_range?: { start?: number | undefined; end?: number | undefined } } };
type NativeReview = { findings?: NativeFinding[] | undefined; overall_correctness?: string | undefined };

/** The review Codex's review mode ended with: the session's ExitedReviewMode item (the shell can't write it). */
function nativeReview(rollouts: string[]): NativeReview | undefined {
  let found: NativeReview | undefined;
  for (const text of rollouts) for (const l of text.split("\n")) {
    if (!l.includes("ExitedReviewMode")) continue;
    // ignore: a line that isn't JSON reads as none
    try { const e = JSON.parse(l); if (e?.payload?.item?.type === "ExitedReviewMode" && e.payload.item.review_output) found = e.payload.item.review_output; } catch {}
  }
  return found;
}

/** Codex's findings as ours: P0-P2 important, P3 (or none) a nit. */
export function nativeFindings(v: NativeReview, rel: (p: string) => string): RawFinding[] {
  return (v.findings ?? []).map((f) => {
    const start = f.code_location?.line_range?.start, end = f.code_location?.line_range?.end;
    return {
      severity: [0, 1, 2].includes(f.priority ?? 3) ? "important" : "nit", path: rel(String(f.code_location?.absolute_file_path ?? "")), line: Number(start),
      ...(Number.isInteger(end) && Number.isInteger(start) && end! > start! ? { end_line: end! } : {}),
      title: String(f.title ?? "").replace(/^\s*\[P\d\]\s*/, ""), why: String(f.body ?? ""),
    };
  });
}

async function codex({ model, effort, root, base, head, minutes, scratch }: EngineInput): Promise<EngineResult> {
  const tmp = mkdtempSync(join(scratch, "codex-")), home = join(tmp, "home"), cwd = join(tmp, "repo");
  mkdirSync(home);
  snapshot(root, head, cwd);
  writeFileSync(join(home, "config.toml"), codexConfig(bare(model), effort));
  const guard = shellGuard();
  const watch = (l: string) => {
    let e: { type?: string; item?: { type?: string; status?: string; exit_code?: number | null; aggregated_output?: string } } | undefined;
    try { e = JSON.parse(l); } catch { return undefined; }
    const it = e?.type === "item.completed" ? e.item : undefined;
    return it?.type === "command_execution" ? guard(it.status === "completed" && it.exit_code === 0, String(it.aggregated_output ?? "")) : undefined;
  };
  const r = await run("codex", ["exec", "review", "--base", base, "--skip-git-repo-check", "--ignore-rules", "--json", "-o", join(tmp, "answer.txt")], {
    cwd, minutes, watch, env: { PATH: String(process.env.PATH), HOME: home, CODEX_HOME: home, CI_REVIEW_KEY: process.env.OPENROUTER_API_KEY ?? "" },
  });
  const events = lines(r.stdout);
  let rollouts: string[] = [];
  // ignore: a missing or unreadable folder reads as none
  try { rollouts = readdirSync(join(home, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(home, "sessions", f), "utf8")); } catch {}
  const logged = rolloutError(rollouts);
  const said = [events.filter((e) => e?.type === "error" || e?.type === "turn.failed").map((e) => e.message ?? e.error?.message ?? "").join(" "), logged].filter(Boolean).join(" ");
  const v = nativeReview(rollouts);
  // A review is one whose turn completed and whose verdict parsed (codex leaves overall_correctness empty when the model's answer didn't).
  if (r.code !== 0 || !events.some((e) => e?.type === "turn.completed") || !v || !["patch is correct", "patch is incorrect"].includes(String(v.overall_correctness))) {
    return failed(r.code === 0 && !r.timedOut ? `codex review gave no review${said ? `: ${said}` : ""}` : `${stopped(r, said)}${said ? `: ${said}` : ""}`);
  }
  const findings = nativeFindings(v, relTo(rootsOf(cwd)));
  // A verdict of "incorrect" with nothing to show for it is not a clean review.
  return { findings, ...(v.overall_correctness === "patch is incorrect" && !findings.length ? { incomplete: "codex review said the patch is incorrect but gave no finding" } : {}) };
}

// ---- claude-code ----

/** The severity words the skill uses. */
const SEVERITY = /^(important|pre_existing|nit)$/i;
/** One severity token wrapped in backticks or bold, as the skill writes it after a colon. */
const WRAPPED_SEVERITY_TOKEN = String.raw`(?:\*\*[A-Za-z_]+\*\*|\x60[A-Za-z_]+\x60)`;
/** One severity token as the skill writes it, optionally wrapped; severityOf validates it. */
const SEVERITY_TOKEN = String.raw`(?:${WRAPPED_SEVERITY_TOKEN}|[A-Za-z_]+)`;
/** Normalize one severity token: trim, unwrap one matching Markdown pair (backticks or `**`), then validate it exactly. */
function severityOf(token: string): string | undefined {
  let s = token.trim();
  if (s.length >= 4 && s.startsWith("**") && s.endsWith("**")) s = s.slice(2, -2);
  else if (s.length >= 2 && s.startsWith("`") && s.endsWith("`")) s = s.slice(1, -1);
  return SEVERITY.test(s) ? s.toLowerCase() : undefined;
}
/** A markdown table row and a cell holding only `path:line`. */
const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const LOCATION_CELL = /^`?([^\s`:][^`:]*?):(\d+)(?:-\d+)?`?$/;
/** An ATX heading and its level: a deeper heading below a finding is part of its explanation, not a new section. */
const HEADING = /^\s*(#{1,6})\s+/;
const headingLevel = (line: string) => HEADING.exec(line)?.[1]?.length;
/** A code fence's opening marker: its character and run length, so a wider fence closes only on one as wide. */
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const titleOf = (text: string) => (/^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text).slice(0, 120);
/** One path character: no whitespace, quotes, colon, commas, braces or markdown/table punctuation; parentheses and brackets stay. */
const PATH_CHARS = String.raw`[^\s\x60'"':,;*<>|—–{}]`;
/** A path token: no whitespace, so `path:line` splits cleanly. */
const PATH_TOKEN = String.raw`${PATH_CHARS}+`;
/** A location at the start of a string: `path`, `path:line`, `path:~line` or `path:~a-b`. */
const PLAIN_LOCATION = new RegExp(String.raw`^(${PATH_TOKEN})(?::(~?)(\d+)(?:-(\d+))?)?`);
/** A backticked location: backticks delimit a path that may hold spaces. */
const BACKTICK_LOCATION = /^`([^`\n]+?)(?::(~?)(\d+)(?:-(\d+))?)?`/;
/** An anchored location with a line marker whose unbackticked path may hold spaces (`src/my file.ts:12`). */
const SPACED_LOCATION = new RegExp(String.raw`^(${PATH_CHARS}(?:${PATH_CHARS}| )*?):(~?)(\d+)(?:-(\d+))?`);
/** Every candidate location token in a line, for a finding after a prose intro. */
const LOCATION_TOKEN = new RegExp(PATH_TOKEN, "g");
/** Layout prefixes before a finding: heading, bullet, numbered item or bold label plus bullet. */
const PREFIX = /^(?:#{1,6}\s+|\d+[.)]\s+|[-*+]\s+|\*\*[^*\n]+\*\*\s*[-*+]\s+)\s*/;
/** A sibling-level numbered or bulleted list marker, whose located item with no severity is an unreadable finding. */
const LIST_MARKER = /^(?:\d+[.)]|[-*+])[ \t]+/;
const COVERAGE_HEADING = /^\s*#{1,6}\s+(?:(?:files?|locations?)\s+reviewed|reviewed\s+(?:files?|locations?)|coverage)\b.*$/i;
const COVERAGE_LABEL = /^\s*(?:(?:files?|locations?)\s+reviewed|reviewed\s+(?:files?|locations?)|coverage)\s*:?\s*$/i;
const NONE = /^\s*\(none\)\s*$/i;
const SECTION_LABEL = /^\s*(?:\*\*|__)?[A-Za-z][^:\n]{0,60}:\s*(?:\*\*|__)?\s*$/;
const SEVERITY_LIKE = /^(?:\*\*|`)?(?:important|pre_existing|nit|critical|high|medium|low|major|minor|blocker|warning|info|p\d+)(?:\*\*|`)?$/i;
/** The severity-first form: `important: path:line — text`, `important path:line — text` or `nit — path:line — text`. */
const SEVERITY_FIRST = new RegExp(`^(${SEVERITY_TOKEN})(?:[ \\t]*:[ \\t]*|[ \\t]+(?:[—–-]+[ \\t]*)?|[ \\t]*[—–-]+[ \\t]+)`);
/** `path:line — severity — text`, `path:line — severity: text`, `path:line: `wrapped` severity: text`, or a severity with text below. */
const SEVERITY_TAIL = new RegExp(String.raw`^\s*(?:[—–-]+\s*(${SEVERITY_TOKEN})|:\s*(${WRAPPED_SEVERITY_TOKEN}))(?:\s*(?:[—–-]+|:)\s*(\S.*)|\s*:?\s*)$`);
/** The text after a severity-first location: `: text` or `— text`. */
const COLON_TEXT = /^\s*(?:[—–-]+|:)\s*(\S.*)$/;
/** An anchored bare location followed by a separator and a severity word, even when the rest is malformed. */
const NEAR_FINDING = new RegExp(String.raw`^\s*(?:[—–-]+\s*(${SEVERITY_TOKEN})|:\s*(${WRAPPED_SEVERITY_TOKEN}))`);

interface Located {
  path: string;
  line: number;
  end_line?: number | undefined;
  hasLine: boolean;
  backticked: boolean;
  end: number;
}

interface ParsedFinding {
  location: Located;
  severity: string;
  context?: string | undefined;
  text?: string | undefined;
}

/** Whether a location is unmistakable in prose: it has a line, is backticked, or names a file path. */
const fileLike = (location: Located) => location.hasLine || location.backticked || location.path.includes("/") || location.path.includes(".");
/** Whether a location has path evidence without relying on a dotted label: a line or a directory path. */
const pathLike = (location: Located) => location.hasLine || location.path.includes("/");

/** The lines that are a code fence or inside one, so an example never reads as a heading, table or finding. */
function fenceMask(lines: string[]): boolean[] {
  let open: { char: string; length: number } | undefined;
  return lines.map((l) => {
    const m = FENCE.exec(l);
    if (!open) {
      if (!m) return false;
      open = { char: m[1]![0]!, length: m[1]!.length };
      return true;
    }
    if (m && m[1]![0] === open.char && m[1]!.length >= open.length && !m[2]!.trim()) open = undefined;
    return true;
  });
}

/** Strip a line's markdown layout prefixes, leaving the location or severity-first form. */
function withoutPrefixes(line: string): string {
  let rest = line.replace(/^\s+/, "");
  for (;;) {
    // A bold severity followed by a dash is a severity-first finding, not a bold label before a bulleted line.
    const bold = /^\*\*([^*\n]+)\*\*\s*[—–-]\s+/.exec(rest);
    if (bold && severityOf(bold[1]!)) return rest;
    const m = PREFIX.exec(rest);
    if (!m) return rest;
    rest = rest.slice(m[0].length);
  }
}

/** Split a trailing balanced `(...)` off a bare file path so it stays the finding's context. */
function splitContext(path: string): { path: string; at?: number } {
  if (!path.endsWith(")")) return { path };
  let depth = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i] === ")") depth++;
    else if (path[i] === "(" && --depth === 0) return i > 0 ? { path: path.slice(0, i), at: i } : { path };
  }
  return { path };
}

/** A `path`, `path:line` or `path:~a-b` at `at`, with optional backticks around the whole location. */
function locationAt(s: string, at: number): Located | undefined {
  if (s[at] === "`") {
    const m = BACKTICK_LOCATION.exec(s.slice(at));
    if (!m) return undefined;
    const start = m[3] !== undefined ? Number(m[3]) : 1;
    const stop = m[4] !== undefined ? Number(m[4]) : undefined;
    return { path: m[1]!, line: start, ...(stop !== undefined && stop > start ? { end_line: stop } : {}), hasLine: m[3] !== undefined, backticked: true, end: at + m[0].length };
  }
  const m = PLAIN_LOCATION.exec(s.slice(at));
  if (!m) return undefined;
  let path = m[1]!;
  let end = at + m[0].length;
  if (!m[3]) {
    // Trailing sentence punctuation is not part of a bare file path; a trailing parenthetical stays the context.
    path = path.replace(/[.,;!?]+$/, "");
    const cut = splitContext(path);
    path = cut.path;
    if (cut.at !== undefined) end = at + cut.at;
  }
  if (!path) return undefined;
  const start = m[3] !== undefined ? Number(m[3]) : 1;
  const stop = m[4] !== undefined ? Number(m[4]) : undefined;
  return { path, line: start, ...(stop !== undefined && stop > start ? { end_line: stop } : {}), hasLine: m[3] !== undefined, backticked: false, end };
}

const pathChunk = (c: string) => c.includes("/") || c.includes("[") || c.includes("(") || /\.[A-Za-z0-9_-]+$/.test(c);

/** A location whose line marker lets its unbackticked path hold spaces; an anchored line may start with one plain word (`my file.ts`). */
function spacedLocation(s: string, at: number, anchored = false): Located | undefined {
  const m = SPACED_LOCATION.exec(s.slice(at));
  if (!m) return undefined;
  const path = m[1]!;
  const chunks = path.split(" ");
  if (!chunks.every(Boolean)) return undefined;
  if (anchored) {
    const firstPath = chunks.findIndex(pathChunk);
    if (firstPath < 0 || firstPath > 1 || (firstPath === 1 && chunks.some((c) => c.includes("/")))) return undefined;
  } else if (!chunks.every(pathChunk)) return undefined;
  const start = Number(m[3]);
  const stop = m[4] !== undefined ? Number(m[4]) : undefined;
  return { path, line: start, ...(stop !== undefined && stop > start ? { end_line: stop } : {}), hasLine: true, backticked: false, end: at + m[0].length };
}

/** A location at `at`: its no-space or backticked form first, then its spaced form when they differ. */
function locationCandidates(s: string, at: number, anchored: boolean): Located[] {
  const plain = locationAt(s, at);
  const spaced = spacedLocation(s, at, anchored);
  if (plain && spaced && (plain.path !== spaced.path || plain.end !== spaced.end)) return [plain, spaced];
  const only = plain ?? spaced;
  return only ? [only] : [];
}

/** Whether `at` lies inside a double-quoted string on the line, so JSON string contents never read as findings. */
function insideQuotes(s: string, at: number): boolean {
  let quotes = 0;
  for (let i = 0; i < at; i++) if (s[i] === '"' && s[i - 1] !== "\\") quotes++;
  return quotes % 2 === 1;
}

/** Whitespace and an optional balanced parenthetical after a location, kept verbatim as the finding's context. Code spans are skipped when they balance. */
function contextAt(s: string, at: number): { context?: string | undefined; at: number } {
  const ws = /^\s*/.exec(s.slice(at))?.[0].length ?? 0;
  const open = at + ws;
  if (s[open] !== "(") return { at };
  const scan = (ignoreTicks: boolean) => {
    let depth = 0;
    let tick = false;
    for (let i = open; i < s.length; i++) {
      const ch = s[i]!;
      if (ignoreTicks && ch === "`") { tick = !tick; continue; }
      if (tick) continue;
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return s.slice(open, i + 1);
    }
    return undefined;
  };
  const context = scan(true) ?? scan(false);
  return context ? { context, at: open + context.length } : { at };
}

/** The severity and optional text after a location or its context. */
function severityTail(tail: string): { severity: string; text?: string | undefined } | undefined {
  const m = SEVERITY_TAIL.exec(tail);
  if (!m) return undefined;
  const severity = severityOf(m[1] ?? m[2] ?? "");
  return severity ? { severity, text: m[3]?.trim() } : undefined;
}

/** Whether a tail after a location starts a finding's severity with a malformed remainder. */
function nearFinding(tail: string): boolean {
  const m = NEAR_FINDING.exec(tail);
  return m ? severityOf(m[1] ?? m[2] ?? "") !== undefined : false;
}

/** A finding line anchored at its start (after layout prefixes): either severity-first or location-first. */
function parseAnchored(line: string): ParsedFinding | undefined {
  const rest = withoutPrefixes(line);
  const first = SEVERITY_FIRST.exec(rest);
  const firstSeverity = first ? severityOf(first[1]!) : undefined;
  if (first && firstSeverity) {
    const boldLabel = rest.startsWith("**");
    for (const location of locationCandidates(rest, first[0].length, true)) {
      if (!first[0].includes(":") && !fileLike(location)) continue;
      const c = contextAt(rest, location.end);
      if (boldLabel) {
        // A bold severity label before a dash may be a prefix: when the location after it is itself followed by a severity
        // (`**important** - a.js:10 — important`), the location-first form keeps the explanation below it.
        const tail = severityTail(rest.slice(c.at));
        if (tail) return { location, severity: tail.severity, context: c.context, text: tail.text };
      }
      const text = COLON_TEXT.exec(rest.slice(c.at))?.[1]?.trim();
      if (text) return { location, severity: firstSeverity, context: c.context, text };
    }
    return undefined;
  }
  for (const location of locationCandidates(rest, 0, true)) {
    const c = contextAt(rest, location.end);
    const tail = severityTail(rest.slice(c.at));
    if (tail) return { location, severity: tail.severity, context: c.context, text: tail.text };
  }
  return undefined;
}

/** Every location candidate after a prose intro on a line, in order. */
function* introLocations(rest: string): Generator<Located> {
  for (const m of rest.matchAll(LOCATION_TOKEN)) {
    const backticked = m.index > 0 && rest[m.index - 1] === "`";
    const at = backticked ? m.index - 1 : m.index;
    if (insideQuotes(rest, at)) continue;
    let yielded = false;
    for (const location of locationCandidates(rest, at, false)) {
      if (!fileLike(location)) continue;
      yielded = true;
      yield location;
    }
    if (backticked && !yielded) for (const location of locationCandidates(rest, m.index, false)) if (fileLike(location)) yield location;
  }
}

/** A finding line: an anchored shape, or a location after a prose intro on the same line. */
function parseLine(line: string): ParsedFinding | undefined {
  const anchored = parseAnchored(line);
  if (anchored) return anchored;
  const rest = withoutPrefixes(line);
  for (const location of introLocations(rest)) {
    const c = contextAt(rest, location.end);
    const tail = severityTail(rest.slice(c.at));
    if (!tail) continue;
    return { location, severity: tail.severity, context: c.context, text: tail.text };
  }
  return undefined;
}

/** A line that names a located finding with a severity-shaped tail but does not parse. */
function malformedLine(line: string): boolean {
  const rest = withoutPrefixes(line);
  const first = SEVERITY_FIRST.exec(rest);
  if (first && severityOf(first[1]!)) {
    return locationCandidates(rest, first[0].length, true).some((location) => {
      const c = contextAt(rest, location.end);
      return fileLike(location) && /^\s*(?:[—–-]+|:)?\s*$/.test(rest.slice(c.at));
    });
  }
  for (const location of locationCandidates(rest, 0, true)) {
    const c = contextAt(rest, location.end);
    if (nearFinding(rest.slice(c.at))) return true;
  }
  for (const location of introLocations(rest)) {
    const c = contextAt(rest, location.end);
    if (nearFinding(rest.slice(c.at))) return true;
  }
  return false;
}

/** Whether a sibling-level numbered or bulleted location with colon text and no severity satisfies the context's path rule. */
function severitylessListLineMatching(line: string, matches: (location: Located) => boolean): boolean {
  if (!LIST_MARKER.test(line)) return false;
  const rest = withoutPrefixes(line);
  const first = SEVERITY_FIRST.exec(rest);
  if (first && severityOf(first[1]!)) return false;
  return locationCandidates(rest, 0, true).some((location) => {
    const c = contextAt(rest, location.end);
    return COLON_TEXT.test(rest.slice(c.at)) && matches(location);
  });
}

/** A sibling-level located list item with no severity is an unreadable finding attempt when its location is unmistakably a path. */
function severitylessListLine(line: string): boolean {
  return severitylessListLineMatching(line, pathLike);
}

/** A list item that still starts a new finding inside a location-only body: it carries a line or is explicitly backticked. */
function severitylessBodyBoundary(line: string): boolean {
  return severitylessListLineMatching(line, (location) => location.hasLine || location.backticked);
}

/** A line that tried to name a located finding but still can't be read, so a readable answer beside it is marked incomplete. */
function unreadableLine(line: string): boolean {
  return malformedLine(line) || severitylessListLine(line);
}

function tableCells(line: string): string[] | undefined {
  const row = TABLE_ROW.exec(line);
  return row?.[1]?.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** A finding-shaped table row that the parser cannot read. */
function unreadableTableLine(line: string, covered: boolean): boolean {
  const cells = tableCells(line);
  if (!cells) return false;
  const at = cells.findIndex((c) => LOCATION_CELL.test(c));
  if (at < 0) return false;
  const other = cells.filter((c, i) => i !== at && c);
  return other.some((c) => SEVERITY_LIKE.test(c)) || (!covered && other.length >= 2);
}

/** A table row carrying `path:line`, a severity and the finding's text. */
function tableLine(line: string, rel: (p: string) => string): RawFinding | undefined {
  const cells = tableCells(line);
  if (!cells) return undefined;
  const at = cells.findIndex((c) => LOCATION_CELL.test(c));
  if (at < 0) return undefined;
  const severities = cells.map((c) => severityOf(c));
  const sevAt = severities.findIndex((s, i) => i !== at && s !== undefined);
  if (sevAt < 0) return undefined;
  const why = cells.filter((c, i) => i !== at && i !== sevAt && c).join(" — ");
  if (!why) return undefined;
  const m = LOCATION_CELL.exec(cells[at]!)!;
  return { severity: severities[sevAt]!, path: rel(m[1]!), line: Number(m[2]), title: titleOf(why), why };
}

/** A JSON findings array from the skill's answer. */
function jsonFindings(source: string, rel: (p: string) => string): EngineResult | undefined {
  let list: unknown;
  try { list = JSON.parse(source); } catch { return undefined; }
  if (!Array.isArray(list)) return undefined;
  return { findings: list.map((f) => {
    // as: an untyped JSON value read for the fields this code uses; each is checked where it is used (clean)
    const x = (f ?? {}) as { file?: unknown; line?: unknown; summary?: unknown; failure_scenario?: unknown; severity?: unknown };
    const summary = String(x.summary ?? "");
    return { severity: severityOf(String(x.severity ?? "")) ?? "", path: rel(String(x.file ?? "")), line: Number(x.line), title: titleOf(summary), why: x.failure_scenario ? `${summary}\n\nFailure scenario: ${String(x.failure_scenario)}` : summary };
  }) };
}

/** Whether each line belongs to an explicit coverage heading or list. */
function coverageLines(lines: string[], inFence: boolean[]): boolean[] {
  const covered = lines.map(() => false);
  let section = false, list = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inFence[i]) continue;
    if (headingLevel(line) !== undefined) {
      section = COVERAGE_HEADING.test(line);
      list = false;
      covered[i] = section;
      continue;
    }
    if (COVERAGE_LABEL.test(line)) {
      list = true;
      covered[i] = true;
      continue;
    }
    if (SECTION_LABEL.test(line)) {
      section = false;
      list = false;
      continue;
    }
    if (list) {
      if (!line.trim() || LIST_MARKER.test(line) || TABLE_ROW.test(line)) {
        covered[i] = true;
        continue;
      }
      list = false;
    }
    covered[i] = section;
  }
  return covered;
}

// Claude Code /code-review prepends this notice when the repo has a REVIEW.md and project docs are off; it is not part of the answer.
const REVIEW_NOTICE = /^(?:REVIEW\.md wasn['’]t followed:|This repository has a REVIEW\.md, but this review does not follow it:)[^\n]*(?:\n|$)/i;

/** The /code-review skill's own answer as our findings, or undefined when it isn't one of its output shapes. */
export function skillFindings(message: string, rel: (p: string) => string): EngineResult | undefined {
  const text = message.trim().replace(REVIEW_NOTICE, "").trim();
  if (/^\(none\)$/i.test(text)) return { findings: [] };
  // An unfenced JSON array is the answer itself; read it before scanning its string contents as prose.
  if (text.startsWith("[")) {
    const json = jsonFindings(text, rel);
    if (json) return json;
  }
  const lines = text.split("\n");
  const inFence = fenceMask(lines);
  const covered = coverageLines(lines, inFence);
  const found: RawFinding[] = [];
  let unreadable = 0;
  const leadingNone = NONE.test(lines[0] ?? "");
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue;
    if (TABLE_ROW.test(lines[i]!)) {
      const table = tableLine(lines[i]!, rel);
      if (table) found.push(table);
      else if (unreadableTableLine(lines[i]!, covered[i]!)) unreadable++;
      continue;
    }
    const parsed = parseLine(lines[i]!);
    if (!parsed) {
      if (covered[i] ? malformedLine(lines[i]!) : unreadableLine(lines[i]!)) unreadable++;
      continue;
    }
    let body = parsed.text;
    if (body === undefined) {
      // The explanation below a `path:line — severity` line, ending at the next finding, table or section heading. A deeper
      // heading than the finding's own stays in it (`#### Failure scenario`), so its text isn't cut off.
      const own = headingLevel(lines[i]!);
      const below: string[] = [];
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        const level = inFence[j] ? undefined : headingLevel(l);
        if (!inFence[j] && (TABLE_ROW.test(l) || parseLine(l) || malformedLine(l) || severitylessBodyBoundary(l) || (level !== undefined && (own === undefined || level <= own)))) { end = j; break; }
        // Keep an example's indentation; prose loses the list's own indent.
        if (inFence[j]) below.push(l);
        else if (l.trim()) below.push(l.trim());
      }
      body = below.join("\n");
      i = end - 1;
    }
    // A finding with no text has no title, and `findings.ts` drops it: not a readable finding.
    if (!body) { unreadable++; continue; }
    const why = parsed.context ? `${parsed.context} ${body}` : body;
    const { location } = parsed;
    found.push({
      severity: parsed.severity,
      path: rel(location.path),
      line: location.line,
      ...(location.end_line !== undefined ? { end_line: location.end_line } : {}),
      title: titleOf(why),
      why,
    });
  }
  if (found.length) return { findings: found, ...(unreadable ? { incomplete: `${unreadable} unreadable finding${unreadable === 1 ? "" : "s"} in Claude Code's answer` } : {}) };
  // A JSON answer is read when no line or table finding was: a finding's own fenced example must not replace it.
  const encoded = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
  if (encoded !== undefined) return jsonFindings(encoded, rel);
  // A leading `(none)` is no findings once no finding shape, unreadable finding line or unfenced JSON was found. A `(none)`
  // after prose or a section is not the findings verdict.
  return leadingNone && unreadable === 0 && !/^\s*[[{]/m.test(text) ? { findings: [] } : undefined;
}

/** The skill's forked reviewer's last message: its transcript, the task named `/code-review` in the stream. */
function forkedAnswer(events: Record<string, unknown>[], configDir: string): string | undefined {
  const task = events.find((e) => e.type === "system" && e.subtype === "task_started" && e.description === "/code-review")?.task_id;
  if (typeof task !== "string" || !/^[\w-]+$/.test(task)) return undefined;
  let file: string | undefined;
  // ignore: a missing folder reads as none
  try { file = readdirSync(join(configDir, "projects"), { recursive: true }).map(String).find((f) => f.endsWith(`/subagents/agent-${task}.jsonl`)); } catch {}
  if (!file) return undefined;
  let last: string | undefined;
  for (const e of lines(readFileSync(join(configDir, "projects", file), "utf8"))) {
    if (e?.type !== "assistant") continue;
    const t = (e.message?.content ?? []).filter((c: { type?: string }) => c?.type === "text").map((c: { text?: string }) => String(c.text ?? "")).join("\n").trim();
    if (t) last = t;
  }
  return last;
}

async function claudeCode({ model, effort, root, base, head, minutes, scratch }: EngineInput): Promise<EngineResult> {
  const tmp = mkdtempSync(join(scratch, "claude-")), home = join(tmp, "home"), config = join(home, ".claude"), cwd = join(tmp, "repo");
  mkdirSync(config, { recursive: true });
  snapshot(root, head, cwd);
  // Claude Code's own sandbox off: it always gives Bash a network namespace, which gVisor refuses.
  writeFileSync(join(config, "settings.json"), JSON.stringify({ sandbox: { enabled: false } }));
  const m = bare(model);
  const env = {
    PATH: String(process.env.PATH), HOME: home, CLAUDE_CONFIG_DIR: config,
    // The gateway's Anthropic-format route with the run's capped token; every model id Claude Code might send is the combo's, so every call is priced and capped.
    ANTHROPIC_BASE_URL: gateway().replace(/\/v1$/, ""), ANTHROPIC_AUTH_TOKEN: process.env.OPENROUTER_API_KEY ?? "", ANTHROPIC_API_KEY: "",
    ANTHROPIC_DEFAULT_OPUS_MODEL: m, ANTHROPIC_DEFAULT_SONNET_MODEL: m, ANTHROPIC_DEFAULT_HAIKU_MODEL: m, CLAUDE_CODE_SUBAGENT_MODEL: m,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    ...gitEnv(),
  };
  const guard = shellGuard(), bash = new Set<string>();
  const watch = (l: string) => {
    let e: { type?: string; message?: { content?: { type?: string; name?: string; id?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }[] } } | undefined;
    try { e = JSON.parse(l); } catch { return undefined; }
    for (const c of e?.message?.content ?? []) {
      if (e!.type === "assistant" && c.type === "tool_use" && c.name === "Bash" && c.id) bash.add(c.id);
      if (e!.type === "user" && c.type === "tool_result" && c.tool_use_id && bash.has(c.tool_use_id)) {
        const why = guard(!c.is_error, typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((b) => String(b?.text ?? "")).join("\n") : "");
        if (why) return why;
      }
    }
    return undefined;
  };
  const r = await run("claude", ["-p", `/code-review ${effort} ${base}..HEAD --max-findings all`, "--model", m, "--setting-sources", "user", "--strict-mcp-config",
    "--tools", "Agent,Bash", "--allowedTools", "Agent,Bash", "--output-format", "stream-json", "--verbose"], { cwd, env, minutes, watch });
  const events = lines(r.stdout);
  const end = events.findLast((e) => e?.type === "result");
  if (r.code !== 0 || end?.subtype !== "success" || end.is_error) return failed(stopped(r, String(end?.result ?? "")));
  const answer = forkedAnswer(events, config);
  const review = answer === undefined ? undefined : skillFindings(answer, relTo(rootsOf(cwd)));
  if (review) return review;
  // An answer in no shape we read is an incomplete review, never a failed run: the gate fails open on a reviewer's own output.
  if (answer) return { findings: [], incomplete: `Claude Code's /code-review answer was not in its output format (it said: ${[...answer].slice(0, 200).join("")})` };
  return failed("Claude Code's /code-review gave no answer");
}

// ---- codegenie ----

type GenieFinding = { title?: string | undefined; severity?: string | undefined; path?: string | undefined; anchor?: { line?: number | undefined }; publication?: string | undefined; failureMode?: string | undefined; whyThisMatters?: string | undefined; suggestedFix?: string | undefined };
type GenieReview = { findings?: GenieFinding[] | undefined; summaryOnlyFindings?: GenieFinding[] | undefined; coverage?: { totalHunks?: number | undefined; reviewedHunks?: number | undefined }; budgetSummary?: { completeness?: string | undefined } };
const GENIE_SEVERITY: Record<string, string> = { critical: "important", high: "important", medium: "important", low: "nit" };
// Codegenie refuses a reasoning level the model doesn't list (DeepSeek Flash lists low, high and max), so medium asks high and xhigh max.
const REASONING: Record<string, string> = { low: "low", medium: "high", high: "high", xhigh: "max", max: "max" };

export function genieFindings(v: GenieReview, rel: (p: string) => string): RawFinding[] {
  return [...(v.findings ?? []), ...(v.summaryOnlyFindings ?? [])].filter((f) => f.publication !== "suppressed").map((f) => ({
    severity: GENIE_SEVERITY[String(f.severity)] ?? "nit", path: rel(String(f.path ?? "")), line: Number(f.anchor?.line), title: String(f.title ?? ""),
    why: [f.whyThisMatters, f.failureMode ? `Failure scenario: ${f.failureMode}` : "", f.suggestedFix ? `Fix: ${f.suggestedFix}` : ""].filter(Boolean).join("\n\n"),
  }));
}

async function codegenie({ model, effort, root, base, head, trusted, minutes, scratch }: EngineInput): Promise<EngineResult> {
  const tmp = mkdtempSync(join(scratch, "codegenie-")), home = join(tmp, "home"), cwd = join(tmp, "repo");
  mkdirSync(home);
  // Its working tree is the trusted base (codegenie reads codegenie.toml and .codegenie/skills from it); the head is review data.
  snapshot(root, trusted, cwd);
  const r = await run("codegenie", ["review", "--base", base, "--head", head, "--provider", "openrouter", "--model", bare(model), "--reasoning", REASONING[effort] ?? effort,
    "--max-time", String(Math.max(1, minutes - 2)), "--format", "json", "--no-progress", "--ci", "--no-cache"], {
    cwd, minutes,
    // It has no base-URL option: gateway-fetch.ts sends its OpenRouter calls to the run's gateway.
    env: { PATH: String(process.env.PATH), HOME: home, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "", CODEGENIE_GATEWAY: gateway(), NODE_OPTIONS: `--import=${join(HERE, "gateway-fetch.ts")}`, ...gitEnv() },
  });
  let v: GenieReview | undefined;
  // ignore: a body that isn't JSON reads as none
  try { v = JSON.parse(r.stdout); } catch {}
  if (r.code !== 0 || !v || !Array.isArray(v.findings)) return failed(stopped(r));
  const b = v.budgetSummary, cov = v.coverage;
  if (cov?.totalHunks && !cov.reviewedHunks) return { findings: [], cause: `codegenie reviewed none of the change's ${cov.totalHunks} hunks` };
  const partial = b?.completeness && b.completeness !== "complete" ? `codegenie's review was ${b.completeness}` : cov?.totalHunks && (cov.reviewedHunks ?? 0) < cov.totalHunks ? `codegenie reviewed ${cov.reviewedHunks ?? 0} of ${cov.totalHunks} hunks` : undefined;
  return { findings: genieFindings(v, relTo(rootsOf(cwd))), ...(partial ? { incomplete: partial } : {}) };
}
