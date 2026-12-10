// The Maintainer's event handlers, for the repos in `maintainer_repos`. They do database work only: what can be settled from
// the event itself is (a new issue's triage task, a reject label on the cap, a decision row), and an event that needs GitHub
// (a label's trust, a decision comment, a merged PR, a fix task that ended, a brief) is recorded in `pending` for the work pass
// (`work.ts`), which the `maintainer.due` they emit runs. Each event settles once: its rows and effects commit together under
// its position, so a re-delivered batch returns the same effects. A task's text names the repo and number, never the issue's words.
import type { HostApi } from "@aidenhq/core-sdk";
import { closedIssues, deliverBatch, deliverEach, z } from "@aidenhq/core-sdk";
import { github } from "./github.ts";
import { BUILD, DECISION, DUE, Repos, REJECT, same, Stored, triage, type Effect, type Query, type Repo } from "./shared.ts";
import { onCallOutcome, pass, sweepAll } from "./work.ts";

const Events = z.object({ events: z.array(z.object({ position: z.string(), kind: z.string(), body: z.unknown() })) });
const Body = z.object({ resource: z.string().optional(), text: z.string().optional(), id: z.string().optional(), author: z.string().optional(), labels: z.array(z.string()).optional(), data: z.record(z.string(), z.unknown()).optional() });

// What each typed authority means to the owner; the github module's label tool accepts only these.
const AUTHORITY: Record<string, string> = { money: "it spends money", credential: "it needs a credential only you can create", security_tradeoff: "it is a security trade-off", user_visible: "it reverses a decision you recorded about what users see" };

type Ev = { position: string; kind: string; body: unknown };

/** Work owed for the pass: once per (kind, issue, event). */
async function owe(q: Query, position: string, kind: string, repo: string, number: number, data: Record<string, unknown> = {}): Promise<boolean> {
  return (await q("insert into pending (position, kind, repo, number, data) values ($1, $2, $3, $4, $5) on conflict do nothing", [position, kind, repo, number, JSON.stringify(data)])).rowCount > 0;
}

async function settle(q: Query, repo: string, number: number, patch: "answered" | "closed_reject"): Promise<void> {
  if (patch === "answered") await q("update triage_runs set answered = true, reject_labels = '{}', closed_reject = false where repo = $1 and number = $2", [repo, number]);
  else await q("update triage_runs set closed_reject = true where repo = $1 and number = $2", [repo, number]);
}

async function onEvent(q: Query, r: Repo, position: string, kind: string, body: z.infer<typeof Body>): Promise<Effect[]> {
  const data = body.data ?? {};
  const number = Number(data.number);
  if (!Number.isInteger(number) || number < 1) return [];
  const ref = `${r.repo}#${number}`;
  // The tables key a repo in lower case (a listed repo's own spelling may differ from the feed's, and from the legacy store's).
  const rk = r.repo.toLowerCase();
  const label = typeof data.label === "string" ? data.label : "";
  const decides = r.fixes || r.features;
  // A PR that says it closes an issue is that issue's fix in flight (not a fork's, nor an outsider's: neither is a claim on the work): the tasks the Maintainer keeps on the issue are told, so
  // they follow it (or rebase onto it) instead of briefing another. The text names refs only, never the PR's words.
  if (kind === "pull_request.opened") {
    if (data.fork === true || data.author_kind === "outside") return [];
    return closedIssues(body.text ?? "", r.repo).map((n): Effect => ({ position, kind: "comment_marked", markers: [...["maintainer-issue", "maintainer-build", "maintainer-triage", "maintainer-fix"].map((m) => `${m}:${r.repo}#${n}`), `issue:${r.repo.toLowerCase()}#${n}`], body: `${r.repo}#${number} is open and says it closes ${r.repo}#${n}. Follow it (see its state and review) instead of briefing or building a second fix; a task of yours already on this fix stops or rebases onto it, unless this PR is your own.` }));
  }
  // A merged PR closes the loop on the issues it fixes (read in the pass: the event carries no body).
  // A closed PR settles the issues it says it fixes (read in the pass: the event carries no body): merged, the loop closes; closed
  // unmerged, an issue still waiting on that fix goes back to the Maintainer.
  if (kind === "pull_request.closed") return data.fork !== true && (await owe(q, position, "pr_closed", r.repo, number)) ? [due(position)] : [];
  if (kind === "issues.labeled") {
    if (REJECT.some((x) => same(x, label))) {
      await q("update triage_runs set reject_labels = array(select distinct unnest(reject_labels || $3::text[])) where repo = $1 and number = $2", [rk, number, [label.toLowerCase()]]);
      return [];
    }
    const watched = (r.fixes && same(label, r.fix_label)) || (decides && (label === BUILD || label === DECISION));
    return watched && (await owe(q, position, "label", r.repo, number, { label })) ? [due(position)] : [];
  }
  if (kind === "github.decision_asked") {
    // The App placed needs-decision for a typed authority, on a repo whose workflow answers it: each placement is one event, so one ask.
    const reason = z.object({ authority: z.string(), evidence: z.string(), decision_ref: z.string().optional() }).safeParse(data);
    if (!decides || !reason.success) return [];
    // The tool's gate passed it: it is not re-judged by the sweep.
    await q("insert into decisions (repo, number, checked) values ($1, $2, true) on conflict (repo, number) do update set checked = true", [rk, number]);
    // The owner's board task, not a channel notice: one per issue (its key), closed when the issue is decided or closed.
    const why = `${AUTHORITY[reason.data.authority] ?? reason.data.authority}${reason.data.decision_ref ? ` (${reason.data.decision_ref})` : ""}`;
    const body = `${ref} waits on you because ${why}: ${reason.data.evidence}\n\nhttps://github.com/${r.repo}/issues/${number}\n\nAnswer on the issue: a comment, or the agent-build label to build it as written.`;
    return [{ position, kind: "create_task", owner: true, title: `Decide ${ref}: ${reason.data.evidence}`.slice(0, 200), body: body.slice(0, 4_000), key: askKey(ref) }];
  }
  if (kind === "issues.unlabeled") {
    if (label === DECISION) await q("delete from decisions where repo = $1 and number = $2", [rk, number]);
    if (REJECT.some((x) => same(x, label))) await q("update triage_runs set reject_labels = array_remove(reject_labels, $3) where repo = $1 and number = $2", [rk, number, label.toLowerCase()]);
    return label === DECISION ? [answered(position, ref, "decided")] : [];
  }
  if (kind === "issues.reopened") {
    await q("update triage_runs set closed_reject = false where repo = $1 and number = $2", [rk, number]);
    // A closed issue that already carried a label has no task yet: its labels are read afresh, in one read.
    return (r.fixes || decides) && (await owe(q, position, "reopen", r.repo, number)) ? [due(position)] : [];
  }
  if (kind === "issues.closed") {
    await q("delete from decisions where repo = $1 and number = $2", [rk, number]);
    if (data.state_reason === "not_planned" || data.state_reason === "duplicate") await settle(q, rk, number, "closed_reject");
    return [answered(position, ref, "closed")];
  }
  if (kind === "issues.opened") {
    const labels = [...(body.labels ?? []), ...(Array.isArray(data.labels) ? data.labels.map(String) : [])];
    const labelled = labels.some((l) => same(l, r.fix_label) || l === BUILD || l === DECISION);
    if (r.triage === "off" || data.state === "closed" || labelled) return [];
    const author = String(body.author ?? "").toLowerCase();
    return triage(q, r, number, author, data.member === true, position);
  }
  if (kind === "issue_comment.created") {
    const comment = Number(/^comment:(\d+)$/.exec(body.id ?? "")?.[1] ?? 0);
    // A needs-decision label still waiting for its trust read counts: the pass reads the comment after it.
    const inDecisions = (await q("select 1 from decisions where repo = $1 and number = $2 union all select 1 from pending where kind in ('label', 'reopen') and lower(repo) = $1 and number = $2 and coalesce(data->>'label', $3) = $3", [rk, number, DECISION])).rowCount > 0;
    // Only a member's comment costs a read: the reporter's, a stranger's and the fleet's own cost nothing.
    if (inDecisions && comment && data.author_kind === "owner" && (await owe(q, position, "comment", r.repo, number, { comment }))) return [due(position)];
  }
  return [];
}

const askKey = (ref: string) => `maintainer-decision-ask:${ref}`;
/** The owner's board task for an issue's escalation ends when the issue is decided (needs-decision taken off) or closed; no task, no effect. */
const answered = (position: string, ref: string, how: "decided" | "closed"): Effect => ({ position, kind: "close_keyed", key: askKey(ref), as: "done", body: `${ref} is ${how}.` });

const due = (position: string): Effect => ({ position, kind: "emit", event: DUE, body: {} });

export async function onGithub(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = Events.parse(input).events;
  if (!events.length) return [];
  const repos = Repos.parse(await github(ctx, "github_maintained_repos", {})).repos;
  return deliverBatch(ctx, events, (effects) => Stored.parse(effects), async (e, { query: q }) => {
    const body = Body.safeParse(e.body);
    const r = body.success ? repos.find((x) => same(x.repo, body.data.resource ?? "")) : undefined;
    return r && body.success ? onEvent(q, r, e.position, e.kind, body.data) : [];
  });
}

const CoreEv = z.object({ position: z.string(), kind: z.string(), taskId: z.string().optional(), body: z.object({ markers: z.array(z.string()).default([]), filings: z.array(z.unknown()).default([]) }).loose().nullish() });
const FIX = /^maintainer-fix:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

const Settled = z.object({ position: z.string(), kind: z.literal("deploy.settled"), body: z.object({ release: z.string() }).loose() });

/**
 * The core's events: an Engineer task the Maintainer filed for a fix is learned at its creation, and its end re-reads the issue;
 * a release that went good (`deploy.settled`) has each maintained repo's fleet-filed issues rechecked in the work pass.
 */
export async function onCore(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = z.object({ events: z.array(z.object({ position: z.string(), kind: z.string() }).loose()) }).parse(input).events;
  const repos = events.some((e) => e.kind === "deploy.settled") ? Repos.parse(await github(ctx, "github_maintained_repos", {})).repos : [];
  return deliverBatch(ctx, events, (effects) => Stored.parse(effects), async (raw, { query: q }) => {
    const settled = Settled.safeParse(raw);
    if (settled.success) {
      const { position, body } = settled.data;
      let owed = false;
      for (const r of repos) owed = (await owe(q, position, "recheck_repo", r.repo, 1, { release: body.release })) || owed;
      return owed ? [due(position)] : [];
    }
    const e = CoreEv.safeParse(raw);
    if (!e.success || !e.data.taskId) return [];
    const task = e.data.taskId;
    if (e.data.kind === "task.created") {
      const keys = [...(e.data.body?.markers ?? []), ...(e.data.body?.filings ?? []).map((f) => (typeof f === "string" ? f : z.object({ key: z.string() }).loose().safeParse(f).data?.key ?? ""))];
      for (const k of keys) {
        const m = FIX.exec(k);
        if (m) await q("insert into fix_tasks (task, repo, number) values ($1, $2, $3) on conflict do nothing", [task, m[1], Number(m[2])]);
      }
      return [];
    }
    if (e.data.kind !== "task.done" && e.data.kind !== "task.cancelled") return [];
    const fix = (await q("delete from fix_tasks where task = $1 returning repo, number", [task])).rows[0];
    if (!fix) return [];
    return (await owe(q, e.data.position, "fix_ended", String(fix.repo), Number(fix.number), { task, ended: e.data.kind === "task.done" ? "done" : "cancelled" })) ? [due(e.data.position)] : [];
  });
}

const Brief = z.object({ repo: z.string(), number: z.number().int().positive(), brief: z.string(), refs: z.boolean().optional() });

/** The module's own events: a brief its tool queued, the work pass's ask (`maintainer.due`), its clock, and how a sweep verdict went. */
export async function onOwn(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = Events.parse(input).events;
  return deliverEach(ctx, events, (effects) => Stored.parse(effects), async (e: Ev, { query: q }) => {
    if (e.kind === "maintainer.brief") {
      const b = Brief.safeParse(z.object({ data: z.unknown() }).loose().safeParse(e.body).data?.data);
      return b.success && (await owe(q, e.position, "brief", b.data.repo, b.data.number, { brief: b.data.brief, refs: b.data.refs === true })) ? [due(e.position)] : [];
    }
    if (e.kind === "call.outcome") return onCallOutcome(q, e.body);
    const daily = e.kind === "maintainer.tick" && z.object({ name: z.string() }).loose().safeParse(e.body).data?.name === "daily";
    return [...(daily ? await sweepAll(q, ctx, e.position) : []), ...(await pass(q, ctx, e.position))];
  });
}
