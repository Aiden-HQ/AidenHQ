import { RepoInput, z } from "@aidenhq/core-sdk";
import { HttpError, Refused, request, splitRepo, type GitHub } from "./client.ts";
import { dig, list, str } from "./json.ts";
import { read, write, type Read, type Write } from "./tool.ts";

// The `github_checker` connection: GitHub as the checker App (the approval-carry module's identity), which only that App
// signs. Every request is REST under `/repos/<repo>/`, so the kernel can name the repository and narrow the App's token to it;
// a request the App can't send is refused, never sent as the owner.

const repoArg = RepoInput.describe("owner/repo, or the repository's GitHub address");
const number = z.number().int().min(1).max(9_999_999_999);
const SHA = /^[0-9a-f]{40}$/;
const PAGE_MAX = 100;
const WRITE_LEVELS = new Set(["admin", "maintain", "write"]);
/** The words on a dismissal, fixed in code. */
export const DISMISS_MESSAGE = "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed";
// Not a branch name GitHub accepts, so a compare naming it finds nothing: the base a PR had before a retarget that happened after the review.
const RETARGETED = "(retargeted after the review)";

/** Every page of a list (100 a page), `pick` taking the rows out of a page's body. */
async function pages(gh: GitHub, path: string, query: Record<string, string | number> = {}, pick: (body: unknown) => unknown[] = list): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 1; ; page++) {
    const rows = pick(await gh.get(path, { ...query, per_page: PAGE_MAX, page }));
    out.push(...rows);
    if (rows.length < PAGE_MAX) return out;
  }
}

/** Whether a login may review as a person: write access or more, and not a bot. Asked once per login in one call. */
async function writers(gh: GitHub, repo: string, logins: string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  for (const login of new Set(logins)) {
    if (/\[bot\]$/i.test(login) || login === "ghost") {
      out.set(login, false);
      continue;
    }
    try {
      const p = await gh.get(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
      out.set(login, WRITE_LEVELS.has(str(dig(p, "role_name"))) || ["admin", "write"].includes(str(dig(p, "permission"))));
    } catch (err) {
      // A login that is no collaborator answers 404: no access.
      if (!(err instanceof HttpError && err.status === 404)) throw err;
      out.set(login, false);
    }
  }
  return out;
}

const prState = (p: unknown) => (dig(p, "merged") === true || dig(p, "merged_at") ? "MERGED" : str(dig(p, "state")) === "open" ? "OPEN" : "CLOSED");

export const checkerReads: Record<string, Read> = {
  checker_pr: read(
    "A pull request: state, head commit and branch, base branch and commit, title, description, draft.",
    z.object({ repo: repoArg, number }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const p = await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`);
      return { state: prState(p), head: str(dig(p, "head", "sha")), head_ref: str(dig(p, "head", "ref")), base_ref: str(dig(p, "base", "ref")), base_sha: str(dig(p, "base", "sha")), title: str(dig(p, "title")), body: str(dig(p, "body")), draft: dig(p, "draft") === true };
    },
  ),
  checker_base_at: read(
    "The base branch the pull request had at a time: its current base, unless the PR was retargeted at or after that time (GitHub stamps whole seconds, so the same second counts as after), when the answer is a name no branch has (so a compare against it finds nothing and the retarget is plain).",
    z.object({ repo: repoArg, number, at: z.string().datetime({ offset: true }) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const at = Date.parse(a.at);
      const events = await pages(gh, `/repos/${owner}/${name}/issues/${a.number}/timeline`);
      const moved = events.some((e) => str(dig(e, "event")) === "base_ref_changed" && Date.parse(str(dig(e, "created_at"))) >= at);
      if (moved) return { base_ref: RETARGETED };
      return { base_ref: str(dig(await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`), "base", "ref")) };
    },
  ),
  checker_reviews: read(
    "A pull request's reviews, every page: id, reviewer, state, the commit reviewed, when, and whether the reviewer has write access and is not a bot (`writer`).",
    z.object({ repo: repoArg, number }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const rows = (await pages(gh, `/repos/${owner}/${name}/pulls/${a.number}/reviews`)).filter((r) => str(dig(r, "state")) !== "PENDING");
      const who = await writers(gh, `${owner}/${name}`, rows.map((r) => str(dig(r, "user", "login")) || "ghost"));
      return {
        reviews: rows.map((r) => {
          const reviewer = str(dig(r, "user", "login")) || "ghost";
          return { id: Number(dig(r, "id")), reviewer, state: str(dig(r, "state")), commit: str(dig(r, "commit_id")), at: str(dig(r, "submitted_at")), writer: who.get(reviewer) === true && str(dig(r, "user", "type")) !== "Bot" };
        }),
      };
    },
  ),
  checker_commits: read("A pull request's commits: sha and message.", z.object({ repo: repoArg, number }), async (a, { gh }) => {
    const { owner, name } = splitRepo(a.repo);
    return { commits: (await pages(gh, `/repos/${owner}/${name}/pulls/${a.number}/commits`)).map((c) => ({ sha: str(dig(c, "sha")), message: str(dig(c, "commit", "message")) })) };
  }),
  checker_threads: read("A pull request's review comments, every page: id, reviewer, file, text and the comment each replies to.", z.object({ repo: repoArg, number }), async (a, { gh }) => {
    const { owner, name } = splitRepo(a.repo);
    return {
      comments: (await pages(gh, `/repos/${owner}/${name}/pulls/${a.number}/comments`)).map((c) => ({
        id: Number(dig(c, "id")),
        reviewer: str(dig(c, "user", "login")) || "ghost",
        path: str(dig(c, "path")),
        body: str(dig(c, "body")),
        in_reply_to: typeof dig(c, "in_reply_to_id") === "number" ? Number(dig(c, "in_reply_to_id")) : null,
      })),
    };
  }),
  checker_open_prs: read("A repository's open pull requests, every page: number and head commit.", z.object({ repo: repoArg }), async (a, { gh }) => {
    const { owner, name } = splitRepo(a.repo);
    return { prs: (await pages(gh, `/repos/${owner}/${name}/pulls`, { state: "open" })).map((p) => ({ number: Number(dig(p, "number")), head: str(dig(p, "head", "sha")) })) };
  }),
  checker_compare: read(
    "How `head` stands to `base` (branch names or commits): `ahead`, `behind`, `diverged` or `identical`, and their merge base commit. A commit GitHub no longer holds, or no common history, answers `diverged` with an empty merge base.",
    z.object({ repo: repoArg, base: z.string().min(1).max(255), head: z.string().min(1).max(255) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const seg = (r: string) => r.split("/").map(encodeURIComponent).join("/");
      try {
        const c = await gh.get(`/repos/${owner}/${name}/compare/${seg(a.base)}...${seg(a.head)}`, { per_page: 1 });
        const status = str(dig(c, "status"));
        return { status: ["ahead", "behind", "diverged", "identical"].includes(status) ? status : "diverged", merge_base: str(dig(c, "merge_base_commit", "sha")) };
      } catch (err) {
        if (err instanceof HttpError && (err.status === 404 || err.status === 422)) return { status: "diverged", merge_base: "" };
        throw err;
      }
    },
  ),
};

const CheckRun = z.object({
  repo: repoArg,
  sha: z.string().regex(SHA),
  name: z.string().min(1).max(200),
  conclusion: z.enum(["success", "failure", "neutral"]).nullable(),
  title: z.string().max(1000),
  summary: z.string().max(65_000),
});
const Reviewers = z.object({ repo: repoArg, number, reviewers: z.array(z.string().regex(/^[A-Za-z0-9-]{1,39}$/)).min(1).max(15) });
const Dismiss = z.object({ repo: repoArg, number, review_id: z.number().int().min(1), head: z.string().regex(SHA), message: z.string().max(500).optional() });

export const checkerWrites: Record<string, Write> = {
  checker_check_run: write(
    "Post a check result on a commit as the checker App. A null conclusion is in progress.",
    CheckRun,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("POST", `/repos/${owner}/${name}/check-runs`, { name: a.name, head_sha: a.sha, status: a.conclusion === null ? "in_progress" : "completed", ...(a.conclusion === null ? {} : { conclusion: a.conclusion }), output: { title: a.title, summary: a.summary } })] };
    },
  ),
  checker_request_reviewers: write("Ask people to review a pull request.", Reviewers, async (a) => {
    const { owner, name } = splitRepo(a.repo);
    return { requests: [request("POST", `/repos/${owner}/${name}/pulls/${a.number}/requested_reviewers`, { reviewers: a.reviewers })] };
  }),
  checker_dismiss_review: write(
    "Dismiss one approving review of a pull request while it is still at the head named, with fixed words.",
    Dismiss,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/reviews/${a.review_id}/dismissals`, { message: DISMISS_MESSAGE })] };
    },
    // At intent and again right before sending: the PR is still open at the head, and the review is still an approval.
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const p = await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`);
      if (prState(p) !== "OPEN") throw new Refused(`${owner}/${name}#${a.number} is not open: nothing was dismissed`);
      if (str(dig(p, "head", "sha")) !== a.head) throw new Refused(`${owner}/${name}#${a.number} moved past ${a.head.slice(0, 12)}: nothing was dismissed`);
      const review = await gh.get(`/repos/${owner}/${name}/pulls/${a.number}/reviews/${a.review_id}`);
      if (str(dig(review, "state")) !== "APPROVED") throw new Refused(`review ${a.review_id} is no longer an approval: nothing was dismissed`);
      return { ...a, repo: `${owner}/${name}`, message: DISMISS_MESSAGE };
    },
  ),
};
