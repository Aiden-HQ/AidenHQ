// Keeps the `aidenhq/review` commit status of each head in step with its verdict. A state change (a review recorded, posted or
// failed, a finding answered, a push) announces the head with a module event; this subscriber turns each announced head into
// one `github_commit_status` call effect.
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { plain } from "./comment-text.ts";
import { gatesAny, readConfig, type Entry } from "./config.ts";
import { statusOf, verdict, type FailureCause } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { factsFor, type Ref, type Tx } from "./state.ts";

const HEAD_CHANGED = "code_review.head_changed";
export const CONTEXT = "aidenhq/review";


export type CallEffect = { position: string; kind: "call"; connection: "github"; tool: "github_commit_status" | "github_pr_review" | "github_pr_line_comment" | "github_issue_comment" | "pr_setup" | "github_pr_thread_resolve"; ref?: string; args: Record<string, unknown> };

/** Tells the status subscriber a head's verdict may have changed; `change` names what changed so each change is one event. */
export async function announce(ctx: HostApi, at: Ref & { head: string }, change: string): Promise<void> {
  await ctx.events.append({ kind: HEAD_CHANGED, sourceId: `${at.repo}#${at.number}@${at.head}:${change}`, body: { resource: at.repo, data: { repo: at.repo, number: at.number, head: at.head } } });
}

/** The PR's current head (the one a finding's answer changes the verdict of). */
export async function headOf(tx: Tx, at: Ref): Promise<string | undefined> {
  const h = (await tx.query("select head from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0]?.head;
  return typeof h === "string" ? h : undefined;
}

/** GitHub refuses a comment body past ~65,000 characters; the cause gets the room its header and footer leave. */
const CAUSE_MAX = 55_000;

/** The whole cause of a failed mandatory review, as one PR comment: the commit status it pairs with cuts its description at 140 characters. */
export function causeBody(c: FailureCause): string {
  const full = plain(c.why, Number.MAX_SAFE_INTEGER);
  const why = plain(c.why, CAUSE_MAX) || "the review recorded no cause";
  const cut = full.length > why.length;
  return [
    "### Aiden review: a mandatory review failed",
    "",
    `\`${c.head.slice(0, 7)}\` · ${plain(c.label, 200)} · run \`${plain(c.run, 80)}\``,
    "",
    why,
    ...(cut ? ["", "_The cause is longer than one comment; the run's record holds the rest._"] : []),
    "",
    cut
      ? "The `aidenhq/review` status shows a shortened reason; the comment above is as much of the cause as one comment holds. Comment `aiden review` on the pull request to try the review again."
      : "The `aidenhq/review` status shows a shortened reason; this is its whole cause. Comment `aiden review` on the pull request to try the review again.",
  ].join("\n");
}

/** A pending status for a head whose verdict is being read again (a retarget's new tier): an earlier success no longer stands. */
export function pendingStatus(entry: Entry | undefined, at: Ref & { head: string }, position: string, description: string): CallEffect[] {
  if (!(entry && gatesAny(entry))) return [];
  return [{ position, kind: "call", connection: "github", tool: "github_commit_status", ref: `status:${at.repo}#${at.number}`, args: { repo: at.repo, sha: at.head, context: CONTEXT, state: "pending", description } }];
}

/** The status call a head's verdict owes now: none when the repo is not gated or nothing is known. Every state change asks again, so a write GitHub refused is repaired by the next one. */
export async function statusCall(tx: Tx, entry: Entry | undefined, at: Ref & { head: string }, position: string): Promise<CallEffect[]> {
  if (!(entry && gatesAny(entry))) return [];
  const v = verdict(await factsFor(tx, entry, at, at.head));
  const status = statusOf(v);
  if (!status) return [];
  // The state set, kept with its head: a snapshot showing another state there marks the PR due to set it again (subscriber.ts onState).
  // Only for the PR's current head: a late call for an older head never replaces the record of the current one.
  await tx.query("insert into status_set (repo, number, head, state) select $1, $2, $3, $4 where exists (select 1 from prs where repo = $1 and number = $2 and head = $3) on conflict (repo, number) do update set head = excluded.head, state = excluded.state where (status_set.head, status_set.state) is distinct from (excluded.head, excluded.state)", [at.repo, at.number, at.head, status.state]);
  const out: CallEffect[] = [{ position, kind: "call", connection: "github", tool: "github_commit_status", ref: `status:${at.repo}#${at.number}`, args: { repo: at.repo, sha: at.head, context: CONTEXT, state: status.state, description: status.description } }];
  // The status carries 140 characters, so each failed run's whole cause is posted once, whatever number of status writes follow.
  for (const cause of v.causes ?? []) {
    const claimed = (await tx.query("update runs set cause_position = $2 where id = $1 and cause_position is null returning cause_position", [cause.run, position])).rows[0]?.cause_position;
    if (claimed === position) out.push({ position, kind: "call", connection: "github", tool: "github_issue_comment", ref: `cause:${cause.run}`, args: { repo: at.repo, number: at.number, body: causeBody(cause) } });
  }
  // A caller stores these effects in this position's deliveries row in the same transaction, so the claim and the comment commit together.
  return out;
}

export const isCall = (x: unknown): x is CallEffect => isMap(x) && x.kind === "call" && (x.tool === "github_commit_status" || x.tool === "github_pr_review" || x.tool === "github_pr_line_comment" || x.tool === "github_issue_comment" || x.tool === "pr_setup" || x.tool === "github_pr_thread_resolve");
