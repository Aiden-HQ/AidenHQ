// The task's other PRs already merged into a change's base, for the AI reviewer (reviewer@1 `siblings`, rendered by the kernel's siblings.ts). Candidates: the PRs this code host opened for the same task (pr-tasks.json), less the change's own. A sibling counts only as GitHub's own merge commit into exactly this base, present on the base in the cache clone; its files and later base changes are read there by git. Unread stays undefined ("not read", never "unchanged"); a failed or too-slow read leaves that sibling out, never failing the plan.

/** The most candidates read for one change, and how long all the reads may take. */
export const MAX_CANDIDATES = 10;
export const DEADLINE_MS = 10_000;

/** The PRs pr-tasks.json names for task `identifier`, as {repo, number}, less a merge card's own (`own`: `repo#n`, repo in lower case). */
export function candidatesOf(prTasks: Record<string, { task?: string } | undefined> | undefined, identifier: string | undefined, own: Set<string> = new Set()) {
  if (!identifier) return [];
  const out: { repo: string; number: number }[] = [];
  for (const [url, v] of Object.entries(prTasks ?? {})) {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i.exec(url);
    const repo = m?.[1]!.toLowerCase();
    if (!m || v?.task !== identifier || own.has(`${repo}#${m[2]}`)) continue;
    out.push({ repo: repo!, number: Number(m[2]) });
  }
  return out.slice(-MAX_CANDIDATES);
}

/** Siblings merged into each base: `bases` [{repo, base, dir, tip}] (a cache clone holding the base at `tip`), `pr(repo, n)` GitHub's PR read, `git(dir, args)`. */
export async function readSiblings({ candidates, bases, pr, git, deadline = Date.now() + DEADLINE_MS }: {
  candidates: { repo: string; number: number }[];
  bases: { repo: string; base?: string; dir: string; tip?: string }[];
  pr: (repo: string, n: number) => Promise<{ merge_commit_sha?: unknown; merged?: boolean; base?: { ref?: string } } | undefined>;
  git: (dir: string, args: string[]) => Promise<string>;
  deadline?: number;
}) {
  const out: { repo: string; number: number; base?: string; mergeCommit: string; files?: string[]; changed?: string[] }[] = [];
  for (const c of candidates) {
    if (Date.now() > deadline) break;
    const b = bases.find((x) => x.base && x.tip && x.repo.toLowerCase() === c.repo);
    if (!b) continue;
    // ignore: a failed read reads as none
    const p = await pr(c.repo, c.number).catch(() => undefined);
    const sha = typeof p?.merge_commit_sha === "string" ? p.merge_commit_sha : "";
    if (p?.merged !== true || !/^[0-9a-f]{40}$/.test(sha) || p.base?.ref !== b.base) continue;
    if (!(await git(b.dir, ["merge-base", "--is-ancestor", sha, b.tip!]).then(() => true, () => false))) continue;
    const names = (from: string, to: string) => git(b.dir, ["diff", "--no-renames", "--name-only", from, to]).then((t: string) => t.split("\n").filter(Boolean), () => undefined);
    const files = await names(`${sha}^1`, sha);
    const since = await names(sha, b.tip!);
    out.push({ repo: c.repo, number: c.number, base: b.base, mergeCommit: sha, ...(files ? { files } : {}), ...(files && since ? { changed: files.filter((f: string) => since.includes(f)) } : {}) });
  }
  return out;
}
