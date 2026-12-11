import { RepoInput, z, type HostApi } from "@aidenhq/core-sdk";
import { errorDetail, HttpError, parse, Refused, request, splitRepo } from "./client.ts";
import { publishable, reviewOf } from "./codehost.ts";
import { write, type Write } from "./tool.ts";

// The GitHub App's approving review (legacy `github.approve`), on the App-only connection `github_approve`: no sign-in is ever used
// here, since the owner's own approval would count as a person's (a code owner's included). Ship's alone to file (no agent is granted
// it); each App approval's review id is recorded (`app_approvals`, by `recordApproval` in codehost.ts) so only those are the App's.

const SHA = /^[0-9a-f]{40}$/;
const DISMISS = "Ship: this approval was made on another commit; the current head is approved afresh once it is ready";
const Pull = z.looseObject({ state: z.string(), user: z.looseObject({ type: z.string().optional() }).nullish(), labels: z.array(z.looseObject({ name: z.string() })).optional(), head: z.looseObject({ sha: z.string() }) });
const Review = z.looseObject({ state: z.string() });
/** The default label that holds a PR from every automatic step; the caller names its own as `stop_label`. */
const STOP = "ship:stop";

export const approveWrites: Record<string, Write> = {
  pr_approve: write(
    "Approve a pull request as the GitHub App at the head you name (the review is bound to that commit) once code review has passed that head, and dismiss the App's own earlier approvals made on another commit; with `dismiss_only`, only that dismissal. Never the owner's sign-in (that would count as a person's): where the App can't send it, the call is refused. Only a module's own filing (Ship's), only while the PR is open at that head.",
    z.object({
      repo: RepoInput.describe("owner/repo, or the repository's GitHub address"),
      number: z.number().int().min(1).max(9_999_999_999),
      head: z.string().regex(SHA).describe("The head commit it is for (40 hex): nothing is sent once the PR has moved past it"),
      ask: z.string().min(1).max(200).optional().describe("A module's own filing names its ask (its event position)"),
      dismiss_only: z.boolean().optional().describe("Dismiss the App's earlier approvals and approve nothing"),
      stop_label: z.string().min(1).max(50).optional().describe("The label that holds the PR from approval (default `ship:stop`)"),
      dismiss: z.array(z.number().int().positive()).max(20).optional().describe("Set by the code host"),
    }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.dismiss) throw new Refused("the approval was not checked: ask for it again");
      const base = `/repos/${owner}/${name}/pulls/${a.number}/reviews`;
      const dismissals = a.dismiss.map((id) => request("PUT", `${base}/${id}/dismissals`, { message: DISMISS }));
      return { requests: a.dismiss_only ? dismissals : [...dismissals, request("POST", base, { event: "APPROVE", commit_id: a.head })] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      // The tier's approval setting is Ship's subscriber's to apply: an agent's run never files one, whatever it holds.
      if (ctx.call.ref?.task || !a.ask) throw new Refused("an approval is Ship's own filing (it names its ask), never an agent run's: label the PR `ship` instead");
      await publishable(ctx, repo);
      const got = await gh.raw(`/repos/${owner}/${name}/pulls/${a.number}`);
      if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET /repos/${repo}/pulls/${a.number}: ${errorDetail(parse(got.body))}`);
      const pr = Pull.parse(parse(got.body));
      if (pr.state !== "open") throw new Refused(`${repo}#${a.number} is ${pr.state}: nothing was sent`);
      if (pr.head.sha !== a.head) throw new Refused(`${repo}#${a.number} moved to \`${pr.head.sha.slice(0, 12)}\` since \`${a.head.slice(0, 12)}\`: nothing was sent`);
      if (!a.dismiss_only) {
        // A PR the App opened (through pr_open, or the kernel's own for the owner's app code) can't be approved by it: GitHub refuses a self-approval.
        const own = pr.user?.type === "Bot" && (await ctx.db.query("select 1 from pr_tasks where repo = $1 and number = $2 union all select 1 from pr_publications where repo = $1 and number = $2 limit 1", [repo.toLowerCase(), a.number])).rows.length > 0;
        if (own) throw new Refused(`${repo}#${a.number}: approval needs a person (the GitHub App opened it)`);
        const stop = a.stop_label ?? STOP;
        if ((pr.labels ?? []).some((l) => l.name.toLowerCase() === stop.toLowerCase())) throw new Refused(`${repo}#${a.number} carries the \`${stop}\` label: not approved`);
        // The approval stands only on a head code review passes, asked again right before sending.
        const seen = await reviewOf(ctx, repo, a.number, a.head);
        if (seen.review === "unchecked" || seen.review.verdict !== "pass") throw new Refused(`${repo}#${a.number}: code review hasn't passed this head, so it is not approved`);
      }
      // The App's own earlier approvals (recorded ids, never another bot's): one still standing on another commit is dismissed, one
      // GitHub no longer holds as an approval is forgotten; a lookup that failed any other way stops the write, never drops the record.
      const { rows } = await ctx.db.query("select review_id::text as id from app_approvals where repo = $1 and number = $2 and head <> $3 order by review_id", [repo.toLowerCase(), a.number, a.head]);
      const dismiss: number[] = [];
      for (const r of rows) {
        const id = Number(r.id);
        const review = await gh.raw(`/repos/${owner}/${name}/pulls/${a.number}/reviews/${id}`);
        if (review.status === 404) await forget(ctx, repo, a.number, id);
        else if (review.status >= 300) throw new HttpError(review.status, `GitHub ${review.status} for GET review ${id} of ${repo}#${a.number}: ${errorDetail(parse(review.body))}`);
        else if (Review.parse(parse(review.body)).state === "APPROVED") dismiss.push(id);
        else await forget(ctx, repo, a.number, id);
      }
      if (a.dismiss_only && !dismiss.length) throw new Refused(`${repo}#${a.number} holds no App approval of an earlier commit: nothing was sent`);
      // Right before sending, exactly the approvals decided on must still be the ones to dismiss.
      const decided = a.dismiss ?? [];
      if (recheck && (decided.length !== dismiss.length || decided.some((id, i) => id !== dismiss[i]))) throw new Refused(`${repo}#${a.number}'s earlier App approvals changed since the approval was decided: nothing was sent`);
      return { ...a, repo, dismiss };
    },
  ),
};

async function forget(ctx: HostApi, repo: string, number: number, id: number): Promise<void> {
  await ctx.db.query("delete from app_approvals where repo = $1 and number = $2 and review_id = $3", [repo.toLowerCase(), number, id]);
}
