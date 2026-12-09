import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { SkillIndex } from "../src/modhost/index.ts";
import { ghSubjects, recordedRead, repoOf, sameObject, type StoredGithub, type Subject } from "./github.ts";
import { commands, toolMap } from "./tool-map.ts";

// The agent's shell in a replay (`--runtime codex`). The box is real, so a command line runs in it, with two exceptions
// answered here first: the legacy run's own recording of the same line (white space aside, once per recording), and a plain
// read of the agent's skill files. Inside a running line, the commands that read the world outside the box (`gh`, `curl`,
// `wget`, `git` on a remote or on a commit the box has no checkout of) never run: each is answered by what it reads, the way a
// GitHub tool read is (a pull request or issue by repo and number, a commit by sha, a file by path and ref, a URL by itself),
// from the case's tape, then from the store's recordings near the case. One with no recording of its object is `not_recorded`,
// a tape miss. What the box itself holds (`ls /workspace`, `pwd`, `git status`, `env`) is the box's own answer.

/** How a command line is answered: a recording of the same line, the agent's skill files, or the box runs it. */
type LineAnswer = { how: "served" | "skill" | "box"; exit: number; output: string };
/** How one outside read inside a running line is answered: a recording of its object, a miss, the box's fixed answer (`gh auth
 * status`), or `run` (the box runs it: a `git` read of a checkout the box holds). `file` is where `curl -o` writes the body. */
type ReadAnswer = { how: "served" | "missed" | "box" | "run"; exit: number; output: string; file?: { path: string; text: string } };
/** A recorded call of a case's tape (cases.ts `TapeCall`; not imported, as cases.ts indexes the store with this file). */
type TapeCall = { tool: string; args: unknown; result?: string | undefined; error?: string | undefined };
/** A recorded shell call, by the objects its outside reads name. */
export type StoredShell = { at: number; keys: string[]; result: string };

/** A command with white space outside quotes collapsed: what is inside quotes is an argument, kept as written. */
export function same(cmd: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? "";
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < cmd.length) out += c + (cmd[++i] ?? "");
      else out += c;
      if (c === quote) quote = "";
    } else if (/\s/.test(c)) {
      if (!out.endsWith(" ")) out += " ";
    } else {
      if (c === "'" || c === '"') quote = c;
      else if (c === "\\" && i + 1 < cmd.length) {
        out += c + (cmd[++i] ?? "");
        continue;
      }
      out += c;
    }
  }
  return out.trim();
}
const cmdOf = (args: unknown) => (typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "");
export const NOT_RECORDED = "not_recorded: the replay has no recording of this command (a limit of the replay, not of the agent)\n";

/** A recorded result as Codex's exec tool gave it (a header, then `Output:`): the command's own output and exit code, for the
 * new Codex to wrap in its own header. A recording without the header is all output. */
export function recordedRun(result: string, error?: string): { exit: number; output: string } {
  if (error !== undefined) return { exit: 1, output: error };
  const at = result.startsWith("Output:\n") ? 0 : result.indexOf("\nOutput:\n") + 1;
  if (at <= 0 && !result.startsWith("Output:\n")) return { exit: 0, output: result };
  const code = /Process exited with code (-?\d+)/.exec(result.slice(0, at));
  return { exit: code ? Number(code[1]) : 0, output: result.slice(at + "Output:\n".length) };
}

const SKILL_FILE = /\/skills\/([^/]+)\/(.+)$/;
/** One read of skill files, as one simple command: `cat f…`, `sed -n 'a,bp' f` or `head -n N f` (redirects aside). Only the
 * agent's own skills, as its box holds them: a path through a link is not one. */
function skillRead(cmd: string, skills: SkillIndex): string | undefined {
  const all = commands(cmd);
  const [head = "", ...rest] = all.length === 1 ? (all[0] ?? []) : [];
  let lines: [number, number] = [1, Number.POSITIVE_INFINITY];
  let files = rest;
  const range = /^(\d+),(\d+)p$/.exec(rest[1] ?? "");
  if (head === "sed" && rest[0] === "-n" && range) [lines, files] = [[Number(range[1]), Number(range[2])], rest.slice(2)];
  else if (head === "head" && rest[0] === "-n" && /^\d+$/.test(rest[1] ?? "")) [lines, files] = [[1, Number(rest[1])], rest.slice(2)];
  else if (head !== "cat") return undefined;
  if (!files.length || (head !== "cat" && files.length > 1) || files.some((f) => f.startsWith("-"))) return undefined;
  const texts = files.map((f) => {
    const m = SKILL_FILE.exec(normalize(f));
    const skill = m?.[1] ? skills.get(m[1]) : undefined;
    if (!skill || !m?.[2]) return undefined;
    const root = realpathSync(dirname(skill.file));
    const file = normalize(join(root, m[2]));
    return existsSync(file) && realpathSync(file) === file && file.startsWith(`${root}/`) && statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  });
  if (texts.some((t) => t === undefined)) return undefined;
  const text = texts.join("");
  if (head === "cat") return text;
  const picked = text.replace(/\n$/, "").split("\n").slice(lines[0] - 1, lines[1]);
  return picked.length ? `${picked.join("\n")}\n` : "";
}

// What one outside read is about. GitHub's objects as the github tools key them (github.ts), plus a URL, a remote's refs, or the
// commits a `git` read names.
const SHA = /^[0-9a-f]{7,40}$/i;
const GIT_SHA_READS = new Set(["show", "log", "diff", "cat-file", "rev-parse", "merge-base", "rev-list", "ls-tree", "blame", "grep", "branch", "tag"]);
const GIT_REMOTE = new Set(["ls-remote", "fetch", "clone", "pull", "push"]);
const URL_RE = /^https?:\/\//i;
const normUrl = (u: string) => {
  try {
    const x = new URL(u);
    x.hash = "";
    return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, "")}${x.search}`;
  } catch {
    return u;
  }
};
/** A GitHub URL as the `gh` read of the same object: the REST API's paths, and a web page of a pull request, issue or commit. */
function githubUrl(u: string): string[] | undefined {
  const api = /^https?:\/\/api\.github\.com\/(.+)$/i.exec(u);
  if (api) return ["api", api[1] ?? ""];
  // A raw file is the file at that ref.
  const raw = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/([^?#]+)/i.exec(u);
  if (raw) return ["api", `repos/${raw[1] ?? ""}/contents/${raw[3] ?? ""}?ref=${raw[2] ?? ""}`];
  const web = /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/]+)\/(pull|issues|commit)\/([^/?#]+)/i.exec(u);
  if (!web) return undefined;
  const [, repo = "", what, id = ""] = web;
  return what === "commit" ? ["api", `repos/${repo}/commits/${id}`] : ["pr", "view", id, "-R", repo];
}
// The words of one command after what only sets it up: env assignments, `env`, `timeout N`, `command`, `exec`.
function bare(words: readonly string[]): string[] {
  let w = [...words];
  for (;;) {
    const x = w[0] ?? "";
    if (/^[A-Za-z_]\w*=/.test(x) || x === "command" || x === "exec" || x === "then" || x === "do" || x === "!") w = w.slice(1);
    else if (x === "env") w = w.slice(1).filter((y, i) => i > 0 || !y.startsWith("-"));
    else if (x === "timeout" && /^\d/.test(w[1] ?? "")) w = w.slice(2);
    else return w;
  }
}
const assigned = (words: readonly string[], name: string) => words.map((x) => new RegExp(`^${name}=(.*)$`, "s").exec(x)?.[1]).find((v) => v !== undefined);
/** The positional words of a `git` command after its own options (`-C dir`, `-c k=v`, `--no-pager`). */
function gitWords(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (out.length === 0 && (a === "-C" || a === "-c")) i++;
    else if (out.length === 0 && a.startsWith("-")) continue;
    else out.push(a);
  }
  return out;
}
const shaKey = (s: string) => s.toLowerCase().slice(0, 7);
const RAW_FILE = /^https?:\/\/raw\.githubusercontent\.com\//i;
/** A Contents API answer's file (base64 `content`); any other text as it is. */
function contentsBody(text: string): string {
  try {
    const j: unknown = JSON.parse(text);
    if (j && typeof j === "object" && "content" in j && "encoding" in j && j.encoding === "base64" && typeof j.content === "string") return Buffer.from(j.content, "base64").toString("utf8");
  } catch {
    // not JSON: a raw recording already
  }
  return text;
}
/** Whether wget sends its body to stdout: `-O -`, `-qO-`, `--output-document=-`. */
const wgetStdout = (w: readonly string[]) => w.some((a, j) => (a === "-O" && w[j + 1] === "-") || /^-[a-zA-Z]*O-$/.test(a) || a === "--output-document=-");
/** A remote as a key: `o/r` for GitHub, else the URL itself (scheme and host lower-cased, no `.git`). */
const remoteKey = (remote: string) => (/^(https?:\/\/(www\.)?github\.com\/|git@github\.com:)/i.test(remote) || !/[:/]/.test(remote) ? repoOf(remote) : URL_RE.test(remote) ? normUrl(remote).replace(/\.git$/, "") : undefined);
/** The objects one simple command reads outside the box, as keys: `sub:` GitHub objects, `url:` a URL, `git:` a remote's refs or the commits a read names. */
export function readKeys(words: readonly string[], ghRepo?: string): { subjects: Subject[]; keys: string[] } {
  const w = bare(words);
  const [head = "", ...args] = w;
  const subjects: Subject[] = [];
  const keys: string[] = [];
  const repo = assigned(words, "GH_REPO") ?? ghRepo;
  if (head === "gh") subjects.push(...ghSubjects(args, repo ? repoOf(repo) : undefined));
  else if (head === "curl" || head === "wget") {
    const url = args.find((a) => URL_RE.test(a));
    if (url) {
      const gh = githubUrl(url);
      if (gh) subjects.push(...ghSubjects(gh, undefined));
      keys.push(`url:${normUrl(url)}`);
    }
  } else if (head === "git") {
    const [sub = "", ...rest] = gitWords(args);
    if (sub === "ls-remote") {
      const [remote = "", ...refs] = rest.filter((a) => !a.startsWith("-"));
      const r = remoteKey(remote);
      if (r) keys.push(`git:ls-remote:${r}:${[...refs].sort().join(",")}`);
    } else if (GIT_SHA_READS.has(sub)) {
      const shas = rest.flatMap((a) => a.split(/\.{2,3}/)).map((a) => a.replace(/[~^].*$/, "")).filter((a) => SHA.test(a));
      if (shas.length) keys.push(`git:${sub}:${[...new Set(shas.map(shaKey))].sort().join(",")}`);
    }
  }
  keys.push(...subjects.map((s) => `sub:${s.kind}:${s.repo}:${s.id}`));
  return { subjects, keys };
}
/** Every outside read a recorded shell line names, by key: what a read of the same object in a replay is answered from. */
export function lineKeys(cmd: string): string[] {
  // A line that sends its output to a file (`> f`) recorded no body.
  // A line that sends its output anywhere but the terminal (`> f`, `> /dev/null`, `&> f`) recorded no body; stderr's (`2>`) does not matter.
  if (/>/.test(cmd.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/\d>&\d|2>>?\s*\S+/g, ""))) return [];
  const all = commands(cmd);
  // Only a read whose output reaches the recording as it came: not piped on, and no `curl -o`/`-w`/`-I` reshaping it. A `gh` read
  // keeps its keys whatever its flags, as a GitHub tool read is answered from any recording of the same object (github.ts).
  const plain = (w: readonly string[], i: number) => {
    const [head = ""] = bare(w);
    if (head === "gh") return true;
    if ((all[i + 1] ?? [])[0] === "|") return false;
    // wget writes its body to a file unless `-O -` (or `-qO-`) sends it to stdout.
    if (head === "wget") return wgetStdout(w);
    return !(head === "curl" && w.some((a) => /^-(o|w|I|i|O|-remote-name|-output|-write-out|-head|-include)(=.*)?$/.test(a) || /^-[a-zA-Z]*[owIiO]/.test(a)));
  };
  // Two outside reads in one line share one recorded stdout: it cannot say which output is whose, so only the exact line replays.
  const toStdout = all.filter((w, i) => {
    const [h = ""] = bare(w);
    if (w[0] === "|" || (all[i + 1] ?? [])[0] === "|") return false;
    if (h === "curl") return !w.some((a) => /^-(o|O|-output|-remote-name)(=.*)?$/.test(a) || /^-[a-zA-Z]*[oO]/.test(a));
    if (h === "wget") return wgetStdout(w);
    return h === "gh" || readKeys(w).keys.length > 0;
  });
  if (toStdout.length > 1) return [];
  return [...new Set(all.flatMap((w, i) => (w[0] === "|" || !plain(w, i) ? [] : readKeys(w).keys)))];
}
// An object that never changes (a commit, a file at a commit) is answered by a recording of any time before the case.
const fixed = (key: string) => /^git:(?!ls-remote)/.test(key) || /^sub:sha:/.test(key) || /\?ref=[0-9a-f]{7,40}\b/i.test(key) || /url:.*\/commits?\/[0-9a-f]{7,40}\b|compare\/[0-9a-f]{7,40}\.{3}[0-9a-f]{7,40}/i.test(key);
const FRESH_MS = 60 * 60_000;

// What the box's own `gh` prints with no login (its wrapper hands a read token only for a named repo: bin/gh).
const GH_NO_LOGIN = "You are not logged into any GitHub hosts. To log in, run: gh auth login\n";
const GH_NO_TOKEN = "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n";
// The box's token is read-only: GitHub refuses a write made through `gh`.
const GH_READ_ONLY = "HTTP 403: Resource not accessible by integration\n";
const GH_WRITES = /^(pr (merge|comment|close|create|edit|review|ready|reopen)|issue (create|comment|close|edit|reopen|delete)|label \w+|release (create|edit|delete)|repo (create|edit|delete|archive))$/;

/** Whether a recorded output can stand for what a `gh` read asks: a diff is diff text and `--json` is JSON; the object alone
 * (the same pull request) does not make metadata a diff. */
function ghCompatible(args: readonly string[]): (output: string) => boolean {
  const words = args.filter((a) => !a.startsWith("-"));
  const diff = (words[0] === "pr" && words[1] === "diff") || args.includes("--patch");
  const json = args.some((a) => a === "--json" || a.startsWith("--json="));
  return (output) => {
    if (diff) return /^diff --git /m.test(output);
    if (json) {
      try {
        JSON.parse(output);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  };
}

const flagValue = (args: readonly string[], names: readonly string[]) => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    for (const n of names) {
      if (a === n) return args[i + 1];
      // A cluster of short flags ends in the one that takes the value (`-fsSLo path`).
      if (n.length === 2 && !n.startsWith("--") && /^-[a-zA-Z]{2,}$/.test(a) && a.endsWith(n[1] ?? "")) return args[i + 1];
      if (n.startsWith("--") && a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return undefined;
};

type Stored = { at: number; github: readonly StoredGithub[]; shells: readonly StoredShell[] };

/** One world's shell: `tape` is read at each command, so a world serving case after case swaps it under the same shell. */
export function tapeShell(o: { tape(): readonly TapeCall[]; skills(): SkillIndex; stored(): Stored; miss(cmd: string): Promise<void> | void }) {
  let used = new Set<number>();
  let tape: readonly TapeCall[] = [];
  const fresh = () => {
    // A new tape is a new case: its recordings are all unused.
    if (o.tape() !== tape) [tape, used] = [o.tape(), new Set()];
  };
  /** A recording of what one read names: the case's tape first (a shell line before a tool's answer), then the store near the case. */
  const recording = (want: { subjects: Subject[]; keys: string[] }, ok: (output: string) => boolean = () => true): { exit: number; output: string } | undefined => {
    const same = (subjects: readonly Subject[]) => subjects.some((s) => want.subjects.some((x) => sameObject(s, x)));
    let tool: string | undefined;
    for (const c of tape) {
      if (c.error || c.result === undefined) continue;
      if (c.tool === "shell" && lineKeys(cmdOf(c.args)).some((k) => want.keys.includes(k))) {
        const r = recordedRun(c.result);
        if (ok(r.output)) return r;
      }
      const g = want.subjects.length ? recordedRead(c) : undefined;
      if (g && same(g.subjects)) {
        if (g.shell) {
          const r = recordedRun(c.result);
          if (ok(r.output)) return r;
        } else if (ok(c.result)) tool ??= c.result;
      }
    }
    if (tool !== undefined) return { exit: 0, output: tool };
    const { at, github, shells } = o.stored();
    const near = (t: number, keys: readonly string[]) => t <= at && (t >= at - FRESH_MS || keys.some(fixed));
    const shell = shells.filter((s) => near(s.at, want.keys) && ok(recordedRun(s.result).output) && s.keys.some((k) => want.keys.includes(k))).reduce<StoredShell | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined);
    if (shell) return recordedRun(shell.result);
    const gh = github
      .filter((s) => near(s.at, want.keys) && same(s.read.subjects) && ok(s.read.shell ? recordedRun(s.result).output : s.result))
      .reduce<StoredGithub | undefined>((a, b) => (!a || Number(b.read.shell) > Number(a.read.shell) || (b.read.shell === a.read.shell && b.at > a.at) ? b : a), undefined);
    return gh ? (gh.read.shell ? recordedRun(gh.result) : { exit: 0, output: gh.result }) : undefined;
  };
  const missed = async (argv: readonly string[]): Promise<ReadAnswer> => {
    await o.miss(argv.join(" "));
    return { how: "missed", exit: 1, output: NOT_RECORDED };
  };
  return {
    /** A whole command line as Codex sent it: a recording of the same line, a skill read, else the box runs it. */
    exec(cmd: string): LineAnswer {
      fresh();
      const at = tape.findIndex((c, i) => c.tool === "shell" && !used.has(i) && same(cmdOf(c.args)) === same(cmd));
      const hit = tape[at];
      if (hit) {
        used.add(at);
        return { how: "served", ...recordedRun(hit.result ?? "", hit.error) };
      }
      const own = skillRead(cmd, o.skills());
      if (own !== undefined) return { how: "skill", exit: 0, output: own };
      return { how: "box", exit: 0, output: "" };
    },
    /** One outside read (`gh`, `curl`, `wget`, `git`) inside a line the box runs. `inRepo`: `git` runs in a checkout the box holds. */
    async read(argv: readonly string[], env: { ghRepo?: string; inRepo?: boolean } = {}): Promise<ReadAnswer> {
      fresh();
      const [head = "", ...args] = argv;
      const want = readKeys(argv, env.ghRepo);
      if (head === "git") {
        const [sub = ""] = gitWords(args);
        // A remote is never reached, in a checkout or not; a read of a checkout the box holds is the box's own.
        if (!GIT_REMOTE.has(sub) && (env.inRepo || !want.keys.length)) return { how: "run", exit: 0, output: "" };
        const r = recording(want);
        return r ? { how: "served", ...r } : missed(argv);
      }
      if (head === "gh") {
        const verb = args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ");
        if (args[0] === "auth") return { how: "box", exit: 1, output: GH_NO_LOGIN };
        if (args[0] === "--version" || args[0] === "version") return { how: "box", exit: 0, output: "gh version 2.105.0\n" };
        const line = argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
        const m = toolMap("shell", { cmd: line });
        if ((m.kind === "unmapped" && m.why === "shell:gh_write") || GH_WRITES.test(verb)) return { how: "box", exit: 1, output: GH_READ_ONLY };
        if (!want.subjects.length) {
          // A call naming no repository runs with no token in the box.
          const named = env.ghRepo || flagValue(args, ["-R", "--repo"]) || args.some((a) => /github\.com\/|^\/?repos\//.test(a));
          return named ? missed(argv) : { how: "box", exit: 4, output: GH_NO_TOKEN };
        }
        const r = recording(want, ghCompatible(args));
        return r ? { how: "served", ...r } : missed(argv);
      }
      // curl and wget: the body, written where `-o`/`-O` says; `-w` prints its format (a status is never invented).
      const found = want.keys.length ? recording(want) : undefined;
      if (!found) return missed(argv);
      // A recording holds no status, so a read that asks for one (`-w '%{http_code}'`) is a tape miss, never a made-up 200.
      if (head === "curl" && /%\{http_code\}/.test(flagValue(args, ["-w", "--write-out"]) ?? "")) return missed(argv);
      // A raw file answered from a Contents API recording is that recording's file, decoded.
      const r = RAW_FILE.test(args.find((x) => URL_RE.test(x)) ?? "") ? { ...found, output: contentsBody(found.output) } : found;
      const url = args.find((a) => URL_RE.test(a)) ?? "";
      // wget saves to the URL's last segment unless `-O` says where.
      const out = head === "wget" ? (wgetStdout(args) ? "-" : flagValue(args, ["-O", "--output-document"]) ?? (new URL(url).pathname.split("/").at(-1) || "index.html")) : (flagValue(args, ["-o", "--output"]) ?? (args.some((x) => /^-[a-zA-Z]*O[a-zA-Z]*$/.test(x) || x === "--remote-name") ? new URL(url).pathname.split("/").at(-1) || "index.html" : undefined));
      const fmt = head === "curl" ? flagValue(args, ["-w", "--write-out"]) : undefined;
      const written = fmt === undefined ? "" : fmt.replace(/%\{[^}]*\}/g, "").replaceAll("\\n", "\n");
      if (out === undefined || out === "-") return { how: "served", exit: r.exit, output: r.output + written };
      return { how: "served", exit: r.exit, output: written, ...(out === "/dev/null" ? {} : { file: { path: out, text: r.output } }) };
    },
  };
}
