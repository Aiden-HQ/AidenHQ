import { commands, GH_VALUE_FLAGS, toolMap, writes } from "./tool-map.ts";

// A recorded GitHub read keyed by the object it is about, so any GitHub read tool on either connection can be answered from
// the recording of the same object: a pull request or issue (repo and number), a commit (repo and sha), a run or job (repo
// and id), a file (repo and path), or a search (repo and query). Pure.

export const GITHUB_CONNECTIONS = new Set(["github", "github_official"]);
export type Subject = { kind: "num" | "sha" | "run" | "job" | "file" | "search"; repo: string; id: string };
/** One recorded read: the tool that answers it (a shell `gh` read names the github tool for the same question) and what it is about. */
type GithubRead = { connection: string; tool: string; shell: boolean; subjects: Subject[] };
export type StoredGithub = { at: number; read: GithubRead; result: string };

const digits = (v: unknown): string | undefined => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
  return /^[1-9]\d*$/.test(s) ? s : undefined;
};
const SHA = /^[0-9a-f]{7,40}$/i;
// Commits compare on their first seven characters, so a short and a full sha are one object.
const shaKey = (s: string) => s.toLowerCase().slice(0, 7);
const clean = (id: string) => !/[$`]/.test(id);

// `o/r` from `o/r`, a github.com URL or `o/r#5`, lower-cased; a bare name stays bare.
export function repoOf(s: string): string | undefined {
  const path = s.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, "").replace(/^git@github\.com:/i, "").replace(/[#?].*$/s, "");
  const [a, b] = path.split("/");
  return a ? (b ? `${a}/${b.replace(/\.git$/, "")}` : a).toLowerCase() : undefined;
}
/** The pull request or issue number, or commit, a URL or `o/r#5` names. */
function urlObject(s: string): { repo: string; number?: string; sha?: string } | undefined {
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\/(?:pulls?|issues)\/(\d+)|#(\d+)|\/commit\/([0-9a-f]{7,40}))(?:[/?#].*)?$/i.exec(s.trim());
  const [, repo, n1, n2, sha] = m ?? [];
  return repo ? { repo: repo.toLowerCase(), ...(n1 ?? n2 ? { number: n1 ?? n2 } : {}), ...(sha ? { sha: shaKey(sha) } : {}) } : undefined;
}
/** A search's repo (its `repo:` qualifier) and the rest of its text. */
function splitQuery(q: string): { repo?: string; text: string } {
  let repo: string | undefined;
  const text = q.replace(/(^|\s)repo:"?([^\s"]+)"?/gi, (_all, _lead, r: string) => {
    repo ??= repoOf(r);
    return " ";
  });
  return { ...(repo ? { repo } : {}), text: text.replace(/\s+/g, " ").trim() };
}

/** What a GitHub tool call (recorded or live) is about, from its arguments, whichever way they name the repository. */
export function callSubjects(tool: string, args: unknown): Subject[] {
  const a: Record<string, unknown> = typeof args === "object" && args !== null && !Array.isArray(args) ? { ...args } : {};
  const str = (...keys: string[]) => keys.map((k) => a[k]).find((v): v is string => typeof v === "string" && v !== "");
  const first = (...keys: string[]) => keys.map((k) => digits(a[k])).find((v) => v !== undefined);
  const url = str("url", "html_url");
  const named = url ? urlObject(url) : undefined;
  const query = str("query", "q");
  const found = query ? splitQuery(query) : undefined;
  const repoArg = str("repo", "repository", "full_name");
  let repo = repoArg ? repoOf(repoArg) : undefined;
  const owner = str("owner");
  if (repo && !repo.includes("/") && owner) repo = `${owner}/${repo}`.toLowerCase();
  const at = repo ?? named?.repo ?? found?.repo;
  const out: Subject[] = [];
  // What changes the evidence a read returns: a page, a window, a revision.
  const flag = (k: string) => (a[k] === true ? k : "");
  const sel = [str("ref") ? `ref=${str("ref")}` : "", ...["offset", "body_offset", "page"].map((k) => (digits(a[k]) && !(k === "page" && a[k] === 1) ? `${k}=${String(a[k])}` : "")), str("since") ? `since=${str("since")}` : "", flag("patches"), flag("include_resolved"), flag("full"), flag("full_body")].filter(Boolean).join("&");
  const add = (kind: Subject["kind"], id: string | undefined) => {
    if (id && at && clean(id)) out.push({ kind, repo: at, id: sel && kind !== "sha" ? `${id}?${sel}` : id });
  };
  add("num", first("number", "pullNumber", "pull_number", "issue_number", "issueNumber", "prNumber", "pr") ?? named?.number);
  const path = str("path");
  add("file", path?.replace(/^\/+/, ""));
  if (!path) {
    const sha = [a["sha"], a["commit_sha"], a["head_sha"], a["head"], a["commit"], a["ref"]].find((v): v is string => typeof v === "string" && SHA.test(v));
    // One named workflow's runs on a commit are not the commit, nor another workflow's runs on it.
    const workflow = str("workflow");
    add("sha", sha ? `${shaKey(sha)}${workflow ? `?workflow=${workflow}` : ""}` : named?.sha);
  }
  add("job", digits(a["job_id"] ?? a["jobId"]));
  add("run", digits(a["run_id"] ?? a["runId"]));
  if (found && /search/i.test(tool) && found.text) out.push({ kind: "search", repo: found.repo ?? repo ?? "", id: found.text });
  // A list of a repo's pull requests or issues is a search with no words.
  if (!found && at && /^list_(pull_requests|issues)$/.test(tool)) out.push({ kind: "search", repo: at, id: "" });
  return out;
}

const VALUE_FLAGS = new Set([...GH_VALUE_FLAGS, "-S", "-j", "--job", "-c", "--commit"]);
const LEAD = new Set(["do", "then", "else", "elif", "!", "time"]);

/** What one `gh` command reads, by its object: `pr view 5`, `issue view 5`, `run view 9`, `search issues q`, `api repos/o/r/...`. */
export function ghSubjects(args: string[], envRepo: string | undefined): Subject[] {
  const flags = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const x = args[i] ?? "";
    if (!x.startsWith("-")) pos.push(x);
    else {
      const [name = "", inline] = x.split(/=(.*)/s);
      flags.set(name, inline ?? (VALUE_FLAGS.has(name) ? (args[++i] ?? "") : ""));
    }
  }
  const flagged = flags.get("-R") ?? flags.get("--repo");
  const scope = (flagged ? repoOf(flagged) : undefined) ?? envRepo;
  const out: Subject[] = [];
  const add = (kind: Subject["kind"], id: string | undefined, repo: string | undefined = scope) => {
    if (id && repo && clean(id)) out.push({ kind, repo, id });
  };
  const search = (q: string | undefined) => {
    const f = q ? splitQuery(q) : undefined;
    if (f?.text) out.push({ kind: "search", repo: f.repo ?? scope ?? "", id: f.text });
  };
  const [group, verb, target] = pos;
  if (group === "api") {
    const path = (pos[1] ?? "").replace(/^\//, "").replace("{owner}/{repo}", scope ?? "{owner}/{repo}");
    const cut = path.indexOf("?");
    const route = cut < 0 ? path : path.slice(0, cut);
    const query = new URLSearchParams(cut < 0 ? "" : path.slice(cut + 1));
    // The query parameters that change what comes back: a revision, a page, a window.
    const sel = ["ref", "page", "since", "offset"].flatMap((k) => (query.get(k) && !(k === "page" && query.get(k) === "1") ? [`${k}=${query.get(k)}`] : [])).join("&");
    const keyed = (id: string) => (sel ? `${id}?${sel}` : id);
    const m = /^repos\/([^/]+\/[^/]+)\/(.*)$/.exec(route);
    if (m) {
      const repo = (m[1] ?? "").toLowerCase();
      const rest = m[2] ?? "";
      const k = [/^(?:pulls|issues)\/(\d+)(?:\/|$)/.exec(rest), /^commits\/([0-9a-f]{7,40})(?:\/|$)/i.exec(rest), /^actions\/jobs\/(\d+)/.exec(rest), /^actions\/runs\/(\d+)/.exec(rest), /^contents\/(.+)$/.exec(rest)];
      // A commit's workflow runs (`actions/runs?head_sha=`, a workflow's runs) are about that commit.
      const runs = /^actions\/(?:runs|workflows\/([^/]+)\/runs)$/.exec(rest);
      const head = runs ? query.get("head_sha") : null;
      if (head && SHA.test(head)) add("sha", `${shaKey(head)}${runs?.[1] ? `?workflow=${runs[1]}` : ""}`, repo);
      else if (k[0]) add("num", keyed(k[0][1] ?? ""), repo);
      else if (k[1]) add("sha", shaKey(k[1][1] ?? ""), repo);
      else if (k[2]) add("job", keyed(k[2][1] ?? ""), repo);
      else if (k[3]) add("run", keyed(k[3][1] ?? ""), repo);
      else if (k[4]) {
        try {
          add("file", keyed(decodeURIComponent(k[4][1] ?? "")), repo);
        } catch {
          // an undecodable path names no file
        }
      }
    } else if (/^search\/(issues|code|commits|repositories)$/.test(route)) search(query.get("q") ?? undefined);
  } else if ((group === "pr" || group === "issue") && /^(view|diff|checks|status)$/.test(verb ?? "")) {
    const u = target ? urlObject(target) : undefined;
    add("num", u?.number ?? digits(target), u?.repo ?? scope);
  } else if (group === "run" && verb === "list") {
    const c = flags.get("--commit") ?? flags.get("-c");
    const workflow = flags.get("--workflow") ?? flags.get("-w");
    if (c && SHA.test(c)) add("sha", `${shaKey(c)}${workflow ? `?workflow=${workflow}` : ""}`);
  } else if (group === "run" && verb === "view") {
    add("run", digits(target));
    add("job", digits(flags.get("--job") ?? flags.get("-j")));
  } else if (group === "search") search(pos.slice(2).join(" "));
  else if ((group === "pr" || group === "issue") && verb === "list" && scope) {
    const q = flags.get("--search") ?? flags.get("-S");
    if (q) search(q);
    else out.push({ kind: "search", repo: scope, id: "" });
  }
  return out;
}

/**
 * What a shell call read: every `gh` read in it (a loop's variable taking each of its listed values), whose joint output
 * answers a read of any one of those objects. A variable no loop lists names nothing.
 */
export function shellSubjects(cmd: string): Subject[] {
  if (toolMap("shell", { cmd }).kind !== "shell_read") return [];
  let env: string | undefined;
  const vars = new Map<string, string[]>();
  const out: Subject[] = [];
  for (let w of commands(cmd)) {
    if (w[0] === "|") continue;
    if (w[0] === "for" && w[2] === "in") vars.set(w[1] ?? "", w.slice(3));
    // An assignment before a command is that command's; alone, or exported, it holds for the commands after.
    let local = env;
    let scoped = false;
    while (/^[A-Za-z_]\w*=/.test(w[0] ?? "") || w[0] === "export" || LEAD.has(w[0] ?? "")) {
      const assign = /^([A-Za-z_]\w*)=(.*)$/s.exec(w[0] === "export" ? (w[1] ?? "") : (w[0] ?? ""));
      if (assign?.[1] === "GH_REPO") [local, scoped] = [repoOf(assign[2] ?? ""), w[0] !== "export"];
      w = w.slice(w[0] === "export" ? 2 : 1);
    }
    if (local !== env && (!scoped || w.length === 0)) env = local;
    if (w[0] !== "gh") continue;
    let variants = [w.slice(1)];
    for (const [name, values] of vars) {
      const braced = "${" + name + "}";
      const bare = "$" + name;
      const swap = (a: string, x: string) => a.replaceAll(braced, x).replaceAll(bare, x);
      variants = variants.flatMap((v) => (v.some((a) => a.includes(bare) || a.includes(braced)) ? values.map((x) => v.map((a) => swap(a, x))) : [v]));
    }
    for (const v of variants) out.push(...ghSubjects(v, local));
  }
  return out;
}

const cache = new WeakMap<object, GithubRead | null>();
/** A recorded call as a GitHub read keyed by its object: a `github`/`github_official` read tool, or a shell call's `gh` reads. */
export function recordedRead(c: { tool: string; args: unknown }): GithubRead | undefined {
  const known = cache.get(c);
  if (known !== undefined) return known ?? undefined;
  const m = toolMap(c.tool, c.args);
  let read: GithubRead | undefined;
  if (m.kind === "connection" && GITHUB_CONNECTIONS.has(m.connection) && !writes(m.connection, m.tool, c.args)) {
    const subjects = callSubjects(m.tool, c.args);
    if (subjects.length) read = { connection: m.connection, tool: m.tool, shell: false, subjects };
  } else if (m.kind === "shell_read") {
    const cmd = typeof c.args === "object" && c.args !== null && "cmd" in c.args ? String(c.args.cmd) : "";
    const subjects = shellSubjects(cmd);
    const r = m.reads[0];
    if (subjects.length && r) read = { connection: r.connection, tool: r.tool, shell: true, subjects };
  }
  cache.set(c, read ?? null);
  return read;
}

const sameRepo = (a: string, b: string) => a === b || (!a.includes("/") && a !== "" && b.endsWith(`/${a}`)) || (!b.includes("/") && b !== "" && a.endsWith(`/${b}`));
// A search's words: those that are not qualifiers, and the qualifiers apart (`is:pr`).
const words = (q: string) => {
  const all = q.toLowerCase().split(/\s+/).map((w) => w.replace(/^"|"$/g, "")).filter(Boolean);
  return { free: new Set(all.filter((w) => !/^-?[a-z-]+:/.test(w))), quals: new Set(all.filter((w) => /^-?[a-z-]+:/.test(w))) };
};
const subset = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].every((x) => b.has(x));
/** Two searches ask alike when their qualifiers are the same and one's words are all in the other's (never an empty one). */
function looseQuery(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  if (x.free.size === 0 && y.free.size === 0) return x.quals.size === y.quals.size && subset(x.quals, y.quals);
  const sameQuals = x.quals.size === y.quals.size && subset(x.quals, y.quals);
  return sameQuals && x.free.size > 0 && y.free.size > 0 && (subset(x.free, y.free) || subset(y.free, x.free));
}
export const sameObject = (a: Subject, b: Subject) => a.kind === b.kind && sameRepo(a.repo, b.repo) && (a.kind === "search" ? looseQuery(a.id, b.id) : a.id === b.id);

/** How well a recording answers a read of `connection.tool` about the same object: 0 the same tool, 1 a shell read, 2 another tool; undefined when it is another object. */
export function answers(read: GithubRead, connection: string, tool: string, want: readonly Subject[]): number | undefined {
  if (!read.subjects.some((s) => want.some((w) => sameObject(s, w)))) return undefined;
  return read.connection === connection && read.tool === tool ? 0 : read.shell ? 1 : 2;
}

/** The recording of the same object nearest in time, within the window before `at`, best fitting first. */
export function latestObject(list: readonly StoredGithub[] | undefined, at: number, within: number, connection: string, tool: string, args: unknown): string | undefined {
  const want = GITHUB_CONNECTIONS.has(connection) && !writes(connection, tool, args) ? callSubjects(tool, args) : [];
  if (!want.length) return undefined;
  let best: { rank: number; at: number; result: string } | undefined;
  for (const s of list ?? []) {
    if (s.at > at || s.at < at - within) continue;
    const rank = answers(s.read, connection, tool, want);
    if (rank !== undefined && (!best || rank < best.rank || (rank === best.rank && s.at > best.at))) best = { rank, at: s.at, result: s.result };
  }
  return best?.result;
}

// Words that only filter a search (state, type, order) say nothing about what it is about.
const FILTER_ONLY = /^-?(is|state|sort|type|order|draft|archived|in):/;
const termsOf = (q: string) => new Set(q.toLowerCase().split(/\s+/).map((w) => w.replace(/^"|"$/g, "")).filter((w) => w && !FILTER_ONLY.test(w)));

/**
 * A search of a repo the tape lacks, answered by the newest recorded search of the same repo in the window before `at` whose
 * words overlap at least half (Jaccard, filter-only qualifiers dropped); else by the newest recorded list of that repo's pull
 * requests or issues (no words), which holds what a search would find. Never a later recording.
 */
export function latestSearch(list: readonly StoredGithub[] | undefined, at: number, within: number, args: unknown): string | undefined {
  const want = callSubjects("github_search_issues", args).find((s) => s.kind === "search");
  if (!want?.repo) return undefined;
  const mine = termsOf(want.id);
  let best: { score: number; at: number; result: string } | undefined;
  for (const s of list ?? []) {
    if (s.at > at || s.at < at - within) continue;
    for (const r of s.read.subjects) {
      if (r.kind !== "search" || !sameRepo(r.repo, want.repo)) continue;
      const theirs = termsOf(r.id);
      const both = new Set([...mine, ...theirs]);
      const score = both.size === 0 ? 1 : [...mine].filter((w) => theirs.has(w)).length / both.size;
      if (score < 0.5 && !(theirs.size === 0 && mine.size > 0)) continue;
      if (!best || score > best.score || (score === best.score && s.at > best.at)) best = { score, at: s.at, result: s.result };
    }
  }
  return best?.result;
}
