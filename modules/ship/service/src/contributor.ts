// The quiet_pr_days duty: `prTick` (at most hourly) reads each opted-in repo's open PRs through github-mcp, nudges a quiet human PR and closes it once it stayed quiet after the nudge (`prDue`); author activity clears the nudge. Ship posts both itself in fixed words (contributorPrAct).
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
export type Kv = { meta(key: string): string | undefined; setMeta(key: string, value: string): void };
type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

/** One open PR as github-mcp's pr_list reads it (no title or body: they are a stranger's text). */
export interface PrRow {
  number: number;
  author_kind: "bot" | "fleet" | "human";
  draft: boolean;
  last_author_activity: string;
  review_requested: boolean;
  waiting_on_author: string | null;
}
export interface MaintainerPrBatch {
  repos: { repo: string; quiet_pr_days: number; prs?: PrRow[]; error?: string }[];
}
type Prs = (only?: string[]) => Promise<MaintainerPrBatch>;
export interface PrTask {
  number: number;
  kind: "nudge" | "close";
  /** What waits on the author (a red check, a requested change, a conflict), or null for a draft with nothing asked yet. */
  waiting: string | null;
  close_by: string;
  /** The author's latest activity: part of the task's source, so a later quiet spell is a new nudge. */
  activity: string;
}
/** Does a nudge or close: `done`, `noted` (the close's comment posted, the close itself not: a retry only closes), or false. */
type FirePr = (repo: string, task: PrTask, o?: { noted?: boolean }) => Promise<"done" | "noted" | false>;
interface Nudge {
  at: string;
  author_activity_at: string;
  /** The date the nudge promised the PR closes, so a later `quiet_pr_days` change never moves a deadline the author was told. */
  close_at?: string;
  closed?: true;
  close_noted?: true;
}

/** What a quiet PR is due. Only a human's PR the author is being waited on counts (one waiting on a review is a maintainer's to answer). Quiet: no author activity for `staleDays` (a draft: twice). A nudge is due once; then a close at the nudge's own `close_at` (older nudges: `at` plus the current window), so lowering `quiet_pr_days` never closes before the promised date. Author activity after the nudge clears it. */
export function prDue(pr: PrRow, nudge: Nudge | undefined, staleDays: number, now: number): "nudge" | "close" | undefined {
  if (pr.author_kind !== "human" || pr.review_requested || (!pr.draft && pr.waiting_on_author === null)) return undefined;
  const window = staleDays * DAY * (pr.draft ? 2 : 1);
  if (!nudge) return now - Date.parse(pr.last_author_activity) >= window ? "nudge" : undefined;
  if (Date.parse(pr.last_author_activity) > Date.parse(nudge.author_activity_at)) return undefined;
  const closes = nudge.close_at ? Date.parse(nudge.close_at) : Date.parse(nudge.at) + window;
  return !nudge.closed && now >= closes ? "close" : undefined;
}

export const nudgeDeadline = (now: number, staleDays: number, draft: boolean) => now + staleDays * DAY * (draft ? 2 : 1);

// Key kept so promised nudges keep their dates.
const PR_STATE_KEY = "maintainer_prs";
/** At most this often: each human PR costs several GitHub reads. */
const PR_EVERY = 60 * MIN;
interface PrState {
  at?: number;
  repos?: Record<string, { nudged: Record<number, Nudge> }>;
}

/** One look at every opted-in repo: files a nudge or close task once per due PR, drops a nudge the author answered or whose PR is gone; a refused filing retries next look. Returns the tasks filed. */
export async function prTick(d: { prs: Prs; firePr: FirePr; store: Kv; log: Log; now?: number }): Promise<number> {
  const now = d.now ?? Date.now();
  let state: PrState = {};
  try {
    state = JSON.parse(d.store.meta(PR_STATE_KEY) ?? "{}") as PrState;
  // ignore: a malformed state means no earlier run
  } catch {}
  if (state.at && now - state.at < PR_EVERY) return 0;
  let batch: MaintainerPrBatch;
  try {
    batch = await d.prs();
  } catch (err) {
    d.log.warn({ err: String(err instanceof Error ? err.message : err).slice(0, 300) }, "maintainer PRs not read; the next look asks again");
    return 0;
  }
  const repos: NonNullable<PrState["repos"]> = {};
  let count = 0;
  for (const b of batch.repos) {
    // Kept by the repo's lower-case name: the same repo spelled differently (the product setting, an entry) is one history.
    const key = b.repo.toLowerCase();
    const before = state.repos?.[key] ?? Object.entries(state.repos ?? {}).find(([r]) => r.toLowerCase() === key)?.[1];
    const nudged = { ...(before?.nudged ?? {}) };
    repos[key] = { nudged };
    if (b.error || !b.prs) {
      d.log.warn({ repo: b.repo, err: b.error ?? "no PRs" }, "maintainer PRs not read for this repo; the next look asks again");
      continue;
    }
    const open = new Set(b.prs.map((p) => p.number));
    for (const n of Object.keys(nudged)) if (!open.has(Number(n))) delete nudged[Number(n)];
    for (const pr of b.prs) {
      const before = nudged[pr.number];
      if (before && Date.parse(pr.last_author_activity) > Date.parse(before.author_activity_at)) delete nudged[pr.number];
      let due = prDue(pr, nudged[pr.number], b.quiet_pr_days, now);
      if (!due) continue;
      // A close reads the PR again first: the author may have acted, or a review been asked, since the batch was read.
      if (due === "close") {
        // ignore: a failed read reads as none
        const fresh = (await d.prs([b.repo]).catch(() => undefined))?.repos.find((x) => x.repo === b.repo)?.prs?.find((p) => p.number === pr.number);
        if (!fresh) continue; // gone, or unread: the next look decides
        if (Date.parse(fresh.last_author_activity) > Date.parse(nudged[pr.number]!.author_activity_at)) { delete nudged[pr.number]; continue; }
        due = prDue(fresh, nudged[pr.number], b.quiet_pr_days, now);
        if (due !== "close") continue;
      }
      const deadline = due === "nudge" ? nudgeDeadline(now, b.quiet_pr_days, pr.draft) : Date.parse(nudged[pr.number]!.close_at ?? "") || Date.parse(nudged[pr.number]!.at) + b.quiet_pr_days * DAY * (pr.draft ? 2 : 1);
      const task = { number: pr.number, kind: due, waiting: pr.waiting_on_author, close_by: new Date(deadline).toISOString().slice(0, 10), activity: pr.last_author_activity };
      const did = await d.firePr(b.repo, task, { noted: nudged[pr.number]?.close_noted }).catch(() => false as const);
      if (did !== "done") {
        if (did === "noted") nudged[pr.number] = { ...nudged[pr.number]!, close_noted: true };
        d.log.warn({ repo: b.repo, pr: pr.number, kind: due }, "quiet PR not nudged or closed; the next look retries it");
        continue;
      }
      nudged[pr.number] = due === "nudge" ? { at: new Date(now).toISOString(), author_activity_at: pr.last_author_activity, close_at: new Date(deadline).toISOString() } : { ...nudged[pr.number]!, closed: true };
      count++;
    }
  }
  d.store.setMeta(PR_STATE_KEY, JSON.stringify({ at: now, repos }));
  return count;
}

/** github-mcp's internal read of each repo's open PRs, at most 50 a request; a failed batch sets `error` on its repos, the rest still read. */
export function contributorPrs(o: { url: string; token: () => string; repos: () => { repo: string; quiet_pr_days: number }[] }): Prs {
  return async (only) => {
    const repos = o.repos().filter((r) => !only || only.includes(r.repo));
    const out: MaintainerPrBatch["repos"] = [];
    for (let i = 0; i < repos.length; i += 50) {
      const batch = repos.slice(i, i + 50);
      try {
        const res = await fetch(o.url, { method: "POST", headers: { authorization: `Bearer ${o.token()}`, "content-type": "application/json" }, body: JSON.stringify({ repos: batch }), signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(`github-mcp: ${res.status} ${(await res.text()).slice(0, 200)}`);
        out.push(...((await res.json()) as MaintainerPrBatch).repos);
      } catch (e) { out.push(...batch.map((r) => ({ ...r, error: String((e as Error).message).slice(0, 300) }))); }
    }
    return { repos: out };
  };
}

/** The nudge's words: fixed text naming only what waits and the date (a PR's title, body and comments are a stranger's words). */
export const nudgeText = (t: PrTask) => `This pull request is waiting on its author: ${t.waiting ?? "it is still a draft"}. Still working on this? Push or reply by ${t.close_by} to keep it open.`;
export const closeText = (repo: string) => `Closed for inactivity. Reopen it if you pick it back up. If the change is still wanted, [file an issue](https://github.com/${repo}/issues/new) describing it.`;

/** Ship's own nudge or close of a quiet PR as the owner through github's ship routes: a nudge is a comment; a close is a comment, then the PR closed. */
export function contributorPrAct(o: { comment: (repo: string, n: number, text: string) => Promise<boolean>; close: (repo: string, n: number) => Promise<boolean> }): FirePr {
  return async (repo, t, opt) => {
    if (t.kind === "nudge") return (await o.comment(repo, t.number, nudgeText(t))) ? "done" : false;
    if (!opt?.noted && !(await o.comment(repo, t.number, closeText(repo)))) return false;
    // Once the comment is up, any failure of the close (a refusal or a throw) leaves it `noted`: a retry only closes.
    return (await o.close(repo, t.number).catch(() => false)) ? "done" : "noted";
  };
}
