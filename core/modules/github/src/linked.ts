import { type HostApi } from "@aidenhq/core-sdk";
import { LinkedInput, type LinkedAnswer, type LinkedFact } from "@aidenhq/core-sdk/official";
import type { GitHub } from "./client.ts";

// `linked:state`: what the kernel asks about the items a task links to. The module answers for the pull requests it recognises
// (github.com addresses) and leaves every other address out: the state, when it merged or closed, and the connected account's
// own submitted reviews. Judging what that means for the task is the kernel's and the agent's.

// A copied address may carry a tab, a query or a fragment (`/files`, `#discussion_r1`): it is still that pull request.
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/i;
/** The module stops starting reads this long before the call's deadline, so its partial answer still arrives. */
const CUTOFF_MS = 8_000;
/** Pages of reviews read at most (100 each, oldest first). */
const REVIEW_PAGES = 5;
/** Pull requests read per task at most: the task's own ask is first among the addresses. */
const PER_TASK = 3;
/** A review the code review module posts through the owner's account carries this mark: it is not the owner's own. */
const OUR_REVIEW_MARK = /<!-- aidenhq-review-run: /;

type Pull = { state: string; merged_at: string | null; closed_at: string | null };
type Review = { state?: string; submitted_at?: string | null; body?: string | null; user?: { login?: string } | null };

/** The account's own submitted reviews, the latest of each state, newest first (a later comment must not hide an earlier approval). */
export function ownReviews(reviews: Review[], self: string): { state: string; at: string }[] {
  const mine = reviews
    .filter((r) => typeof r.submitted_at === "string" && r.user?.login?.toLowerCase() === self.toLowerCase() && !OUR_REVIEW_MARK.test(String(r.body ?? "")) && typeof r.state === "string")
    .map((r) => ({ state: String(r.state).toLowerCase(), at: String(r.submitted_at) }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return mine.filter((x, n) => mine.findIndex((y) => y.state === x.state) === n);
}

export async function linkedState(input: unknown, gh: GitHub, ctx: HostApi): Promise<LinkedAnswer> {
  const { tasks } = LinkedInput.parse(input);
  let self: Promise<string> | undefined;
  const login = () => (self ??= gh.get<{ login: string }>("/user").then((u) => u.login));
  let named: Promise<void> | undefined;
  const out: LinkedAnswer["tasks"] = [];
  for (const t of tasks) {
    const items: LinkedFact[] = [];
    const unread: string[] = [];
    const skipped: string[] = [];
    for (const url of t.links.filter((u) => PR_URL.test(u)).slice(0, PER_TASK)) {
      const [, owner, name, number] = PR_URL.exec(url) ?? [];
      // Past the call's deadline a link is skipped, not judged: the kernel asks again on the task's next check.
      if (Date.now() >= ctx.call.deadline() - CUTOFF_MS) {
        skipped.push(url);
        continue;
      }
      try {
        const pr = await gh.get<Pull>(`/repos/${owner}/${name}/pulls/${number}`);
        // Every page of reviews within the deadline: an approval on a later page still settles the ask, so an incomplete list is an unread link, never a complete one.
        const reviews: Review[] = [];
        for (let page = 1; page <= REVIEW_PAGES; page++) {
          const got = await gh.get<Review[]>(`/repos/${owner}/${name}/pulls/${number}/reviews`, { per_page: 100, page });
          reviews.push(...got);
          if (got.length < 100) break;
          if (page === REVIEW_PAGES) throw new Error("more reviews than are read");
        }
        const me = await login();
        // The login the call's own credential is: keep it as the account's name, so a connection that predates the report has it too.
        if (!named) named = ctx.host("account.identify", { identity: me }).then(() => undefined, () => undefined);
        const own = ownReviews(reviews, me);
        const merged = pr.merged_at !== null && pr.merged_at !== undefined;
        items.push({
          url,
          state: merged ? "merged" : pr.state === "open" ? "open" : "closed",
          ...(merged && pr.merged_at ? { merged_at: pr.merged_at } : {}),
          ...(pr.closed_at ? { closed_at: pr.closed_at } : {}),
          ...(own.length ? { reviews: own } : {}),
        });
      } catch {
        // ignore: a read that fails (gone, no access, rate-limited) leaves that link unread, named in the answer
        unread.push(url);
      }
    }
    if (items.length || unread.length || skipped.length) out.push({ task: t.task, items, ...(unread.length ? { unread } : {}), ...(skipped.length ? { skipped } : {}) });
  }
  await named;
  return { tasks: out };
}
