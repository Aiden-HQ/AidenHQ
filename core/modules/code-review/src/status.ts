// Keeps the `aidenhq/review` commit status of each head in step with its verdict. A state change (a review recorded, posted or
// failed, a finding answered, a push) announces the head with a module event; this subscriber turns each announced head into
// one `github_commit_status` call effect.
import { text, type HostApi } from "@aidenhq/core-sdk";
import { gatesAny, readConfig, type Entry } from "./config.ts";
import { statusOf, verdict } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { factsFor, type Ref, type Tx } from "./state.ts";

const HEAD_CHANGED = "code_review.head_changed";
const CONTEXT = "aidenhq/review";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type CallEffect = { position: string; kind: "call"; connection: "github"; tool: "github_commit_status" | "github_pr_review" | "github_pr_line_comment" | "github_issue_comment"; ref?: string; args: Record<string, unknown> };

/** Tells the status subscriber a head's verdict may have changed; `change` names what changed so each change is one event. */
export async function announce(ctx: HostApi, at: Ref & { head: string }, change: string): Promise<void> {
  await ctx.events.append({ kind: HEAD_CHANGED, sourceId: `${at.repo}#${at.number}@${at.head}:${change}`, body: { resource: at.repo, data: { repo: at.repo, number: at.number, head: at.head } } });
}

/** The PR's current head (the one a finding's answer changes the verdict of). */
export async function headOf(tx: Tx, at: Ref): Promise<string | undefined> {
  const h = (await tx.query("select head from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0]?.head;
  return typeof h === "string" ? h : undefined;
}

/** The status call a head's verdict owes now: none when the repo is not gated or nothing is known. Every state change asks again, so a write GitHub refused is repaired by the next one. */
export async function statusCall(tx: Tx, entry: Entry | undefined, at: Ref & { head: string }, position: string): Promise<CallEffect[]> {
  const status = entry && gatesAny(entry) ? statusOf(verdict(await factsFor(tx, entry, at, at.head))) : undefined;
  if (!status) return [];
  return [{ position, kind: "call", connection: "github", tool: "github_commit_status", args: { repo: at.repo, sha: at.head, context: CONTEXT, state: status.state, description: status.description } }];
}

export const isCall = (x: unknown): x is CallEffect => isMap(x) && x.kind === "call" && (x.tool === "github_commit_status" || x.tool === "github_pr_review" || x.tool === "github_pr_line_comment" || x.tool === "github_issue_comment");
