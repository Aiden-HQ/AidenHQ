import { z } from "zod";
import { Refused } from "./util.ts";

// The one place a repository (or a pull request or issue) a person or agent typed is read: every module page and tool takes the
// forms people paste, and keeps the canonical `owner/name`, in the case it was given. core/src/board/page-kit.js carries a copy
// for module pages (pages are plain HTML with no imports); core/sdk/test/repo-ref.test.ts runs both against one table.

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

/** `repoName`, refusing with the accepted forms when the value is none; `label` names the argument in the words. */
export function repoArg(input: unknown, label = "repo"): string {
  const r = repoName(input);
  if (r === undefined) throw new Refused(`${label} is owner/name, for example ${REPO_EXAMPLE}`);
  return r;
}

/** A tool's `repo` and `number`: `repo` is `owner/name` in any accepted form, or a pull request's or issue's full URL (then `number` may be left out; given too, it must agree). */
export function repoNumberArgs(a: { repo?: unknown; number?: unknown }): { repo: string; number: number } {
  const ref = numberedRef(a.repo);
  const number = a.number === undefined || a.number === null || a.number === "" ? ref?.number : a.number;
  const repo = ref?.repo ?? repoName(a.repo);
  if (repo === undefined) throw new Refused(`repo is owner/name, for example ${REPO_EXAMPLE} (or a pull request's address, https://github.com/acme/api/pull/12)`);
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new Refused("give the pull request's number, or its full address (https://github.com/acme/api/pull/12)");
  if (ref && ref.number !== number) throw new Refused(`repo names #${ref.number} but number is ${number}`);
  return { repo, number };
}

/** A zod field for a repository in any accepted form, parsed to the canonical `owner/name`; a refusal shows an accepted example. */
export const RepoInput = z.string().max(500).transform((v, ctx) => {
  const r = repoName(v);
  if (r === undefined) {
    ctx.issues.push({ code: "custom", message: `owner/name, for example ${REPO_EXAMPLE}`, input: v });
    return z.NEVER;
  }
  return r;
});
