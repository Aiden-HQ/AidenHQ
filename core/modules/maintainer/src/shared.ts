// What the Maintainer's handlers and its work pass share: the repo entry as the github module reads it, the effects they
// return, and the one shape of a task the Maintainer files on an issue.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { admit, DEFAULT_CAP, type Run } from "./rules.ts";

export const AGENT = "maintainer";
export const ENGINEER = "engineer";
export const DECISION = "needs-decision";
export const BUILD = "agent-build";
export const REJECT = ["invalid", "duplicate"];
export const DUE = "maintainer.due";
// The core's label for a task that is one run: the run's end closes it (the follow-up is this module's code).
export const ONE_RUN = "one-run";
/** The key of the owner's board task for an issue waiting on a decision. */
export const askKey = (ref: string) => `maintainer-decision-ask:${ref}`;
export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const Repo = z.object({
  repo: z.string(),
  fixes: z.boolean(),
  triage: z.string(),
  features: z.boolean(),
  fix_label: z.string(),
  triage_cap_per_author_day: z.number(),
  no_reply_days: z.number().nullable().default(null),
  inactive_issue_days: z.number().nullable().default(null),
  protected_labels: z.array(z.string()).default([]),
});
export const Repos = z.object({ repos: z.array(Repo) });
export type Repo = z.infer<typeof Repo>;
export type Query = HostApi["db"]["query"];

// Effects stored before the keyed filing carried `markers` and no key: they still parse, so an old delivery replays as it was.
const CreateTask = z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string().optional(), owner: z.literal(true).optional(), title: z.string(), body: z.string(), key: z.string().optional(), markers: z.array(z.string()).optional(), labels: z.array(z.string()).optional(), of: z.array(z.string()).optional() });
const Effects = [
  CreateTask,
  z.object({ position: z.string(), kind: z.literal("comment_marked"), markers: z.array(z.string()), body: z.string() }),
  z.object({ position: z.string(), kind: z.literal("close_keyed"), key: z.string(), as: z.enum(["done", "cancelled"]), body: z.string() }),
  // Only a delivery stored before decisions became owner board tasks holds one: it replays as it was.
  z.object({ position: z.string(), kind: z.literal("notify"), notice: z.object({ kind: z.literal("decision"), text: z.string(), dedupe_key: z.string() }) }),
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.string(), body: z.record(z.string(), z.never()) }),
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional() }),
] as const;
export const Effect = z.union(Effects);
export type Effect = z.infer<typeof Effect>;
export const Stored = z.array(Effect);

/**
 * A task of the Maintainer's on one issue, keyed by what it is for (`maintainer-issue|triage|build|decision:<repo>#<n>`, the
 * strings its tasks carried as plain markers before), so the kernel files one while one is open. It is one run: its end closes it.
 * `of`: the events it is for, when the effect rides a later event (the work pass), so it carries their authority.
 */
export function issueTask(position: string, kind: string, ref: string, title: string, body: string, of?: string[]): Extract<Effect, { kind: "create_task" }> {
  return { position, kind: "create_task", agent: AGENT, title, body, key: `${kind}:${ref}`, labels: [ONE_RUN], ...(of ? { of } : {}) };
}

/**
 * The issue's triage task, when the per-author cap admits it (past the cap it waits: the sweep has it, with `triage: new+backlog`).
 * An opening triages an issue once; the sweep (`again`) triages one again that changed since the last look.
 */
export async function triage(q: Query, r: Repo, number: number, author: string, member: boolean, position: string, again = false): Promise<Effect[]> {
  const rk = r.repo.toLowerCase();
  const runs = (await q("select author, reject_labels, closed_reject, answered from triage_runs where repo = $1 and author = $2 and at > now() - interval '1 day'", [rk, author])).rows.map((x): Run => ({ author: String(x.author), reject_labels: z.array(z.string()).parse(x.reject_labels), closed_reject: x.closed_reject === true, answered: x.answered === true }));
  if (!admit(runs, author, member, r.triage_cap_per_author_day || DEFAULT_CAP).ok) return [];
  const filed = await q(`insert into triage_runs (repo, number, author) values ($1, $2, $3) on conflict (repo, number) do ${again ? "update set author = excluded.author, at = now(), reject_labels = '{}', closed_reject = false, answered = false" : "nothing"}`, [rk, number, author]);
  if (!filed.rowCount) return [];
  const ref = `${r.repo}#${number}`;
  return [issueTask(position, "maintainer-triage", ref, `Maintainer: triage ${ref}`, `${ref} is open without a fix label. Judge it by the skill triage and give your verdict with github_issue_verdict.`)];
}

