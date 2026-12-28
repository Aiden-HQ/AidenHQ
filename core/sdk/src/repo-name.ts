// The one place a repository (or a pull request or issue) a person or agent typed is read: every module page and tool takes the
// forms people paste, and keeps the canonical `owner/name`, in the case it was given. No imports: the computer's CLI
// (core/image/bin/aidenhq) and the board's web build (core/web, ModuleShare) run this file itself. core/src/board/page-kit.js carries a
// copy for module pages (pages are plain HTML with no imports); core/sdk/test/repo-ref.test.ts runs all of them against one table.

const PART = /^[\w.-]{1,100}$/;
// What may follow `owner/name` in a repository's address: a branch, file, pull request, issue, commit or other page of the repo.
const PAGES = new Set(["tree", "blob", "pull", "pulls", "issues", "commit", "commits", "compare", "actions", "releases", "tags", "branches", "wiki", "settings", "blame", "raw", "labels", "milestones", "projects", "security", "pulse", "graphs", "discussions"]);
const NUMBER = /^[1-9]\d{0,9}$/;

/** An accepted example, for the error a refusal shows. */
export const REPO_EXAMPLE = "acme/api or https://github.com/acme/api";

type Split = { owner: string; name: string; rest: string[] };

function split(input: unknown, tail = false): Split | undefined {
  if (typeof input !== "string") return undefined;
  const s = input.trim();
  if (!s || /\s/.test(s)) return undefined;
  const url = s.match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(.+)$/i);
  if (!url && /[:@]/.test(s.replace(/#\d+$/, ""))) return undefined;
  const path = (url?.[1] ?? s).replace(/[?#].*$/, "");
  const parts = path.split("/");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  // A dot segment is resolved by a browser before it navigates: refuse it rather than read a different repository than the address opens.
  if (parts.some((p) => /^(?:\.|%2e){1,2}$/i.test(p))) return undefined;
  const [owner, rawName, ...rest] = parts;
  const name = rawName?.replace(/\.git$/, "");
  if (owner === undefined || name === undefined || !PART.test(owner) || !PART.test(name)) return undefined;
  if (rest.length > 0 && ((!url && !tail) || !PAGES.has(rest[0] ?? ""))) return undefined;
  return { owner, name, rest };
}

/** The canonical `owner/name` of a repository as people write it, or undefined: `owner/name`, a github.com address (any of https, http, `www.`, no scheme, `git@github.com:`) with a trailing slash, `.git`, or a `/tree/…`, `/pull/<n>`, `/issues/<n>` tail, with surrounding whitespace. Another host or a malformed value is undefined. */
export function repoName(input: unknown): string | undefined {
  const s = split(input);
  return s ? `${s.owner}/${s.name}` : undefined;
}

/** A pull request or issue as `{ repo, number }`, from its full URL (`https://github.com/owner/name/pull/12`, `/issues/12`) or `owner/name#12`, or undefined. */
export function numberedRef(input: unknown): { repo: string; number: number; kind: "pull" | "issue" | "either" } | undefined {
  if (typeof input !== "string") return undefined;
  const hash = input.trim().match(/^(\S+?)#(\d{1,10})$/);
  if (hash && !/^(?:https?:|www\.|github\.com|git@)/i.test(hash[1] ?? "")) {
    const repo = repoName(hash[1]);
    return repo ? { repo, number: Number(hash[2]), kind: "either" } : undefined;
  }
  const s = split(input, true);
  const [kind, n] = s?.rest ?? [];
  if (!s || (kind !== "pull" && kind !== "issues") || !NUMBER.test(n ?? "")) return undefined;
  return { repo: `${s.owner}/${s.name}`, number: Number(n), kind: kind === "pull" ? "pull" : "issue" };
}

// The JSON-schema `pattern` for a numbered reference: the forms `numberedRef` reads, held to it by `repo-ref.test.ts`.
const PART_SRC = String.raw`[\w.-]{1,100}`;
const GH_SRC = String.raw`[Gg][Ii][Tt][Hh][Uu][Bb]\.[Cc][Oo][Mm]`;
const GH_URL_SRC = String.raw`(?:(?:[Hh][Tt][Tt][Pp][Ss]?://)?(?:[Ww]{3}\.)?${GH_SRC}/|(?:[Ss][Ss][Hh]://)?[Gg][Ii][Tt]@${GH_SRC}[:/])`;
const OWNER_SRC = String.raw`(?!(?:\.{1,2})/)${PART_SRC}`;
const NAME_SRC = String.raw`(?!(?:\.{1,2}|\.git)(?:[/?#]|$))${PART_SRC}(?:\.git)?`;
const SSH_URL_SRC = String.raw`[Ss][Ss][Hh]://[Gg][Ii][Tt]@${GH_SRC}[:/]`;
const HASH_EXCLUDED_SRC = String.raw`(?:[Hh][Tt][Tt][Pp][Ss]?:|[Ww]{3}\.|${GH_SRC}|[Gg][Ii][Tt]@)`;
const PAGES_SRC = [...PAGES].join("|");
/** A pull request or issue reference in the forms `numberedRef` reads, for a tool's JSON-schema `pattern`. */
export const NUMBERED_REF = new RegExp(
  String.raw`^\s*(?:(?!${HASH_EXCLUDED_SRC})${OWNER_SRC}/${NAME_SRC}/*#\d{1,10}|${SSH_URL_SRC}${OWNER_SRC}/${NAME_SRC}(?:/(?:${PAGES_SRC})(?:/[^?#\s]*)?)?/*#\d{1,10}|(?:${GH_URL_SRC}${OWNER_SRC}/${NAME_SRC}|(?!${GH_URL_SRC})${OWNER_SRC}/${NAME_SRC})/(?:pull|issues)/[1-9]\d{0,9}(?:[/?#]\S*)?)\s*$`,
);

/** Whether a value aims at a pull request or issue even when it is malformed: a `/pull/…` or `/issues/…` page, or a `#` ref. */
export function numberedIntent(input: unknown): boolean {
  if (typeof input !== "string") return false;
  if (input.includes("#")) return true;
  const [kind] = split(input, true)?.rest ?? [];
  return kind === "pull" || kind === "issues";
}

/** A repository setting's value as people paste it, saved as `owner/name`s: a text of space-separated repositories or a list of them. A word that is no repository stays as it is, for the setting's pattern to refuse. */
export function repoValue(v: unknown): unknown {
  const one = (x: string) => repoName(x) ?? x;
  if (typeof v === "string") return v.trim().split(/\s+/).filter(Boolean).map(one).join(" ");
  return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? one(x.trim()) : x)) : v;
}

/** The owner (an org or a user) of an `owner/name`, lowercased: GitHub's names ignore case. */
export const orgOf = (repo: string): string => (repo.split("/")[0] ?? "").toLowerCase();
/** Whether `repo` is in one of `orgs`, case ignored. */
export const inOrgs = (repo: string, orgs: readonly string[]): boolean => orgs.some((o) => o.toLowerCase() === orgOf(repo));
