// The Maintainer's work pass: what its handlers recorded in `pending` that needs GitHub, and the daily sweep. It runs on its
// own event (`maintainer.due`), its minute tick and its daily tick, one slice at a time, and files work only as keyed effects
// bound to the event it runs on (with `of`, the event the work came from, so a stranger's issue keeps its authority). A read
// that fails waits and is tried again later (doubling, never dropped); nothing it reads is the issue's words.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { BUILD_LABEL, DECISION_LABEL, labelIs, readMaintainedRepos } from "@aidenhq/core-sdk/official";
import { github } from "./github.ts";
import { DUE, issueTask, ONE_RUN, same, triage, type Effect, type Query, type Repo } from "./shared.ts";

// A pass starts new items for this long, then asks for the next pass (well inside the kernel's 30 s per call).
const PASS_MS = 8_000;
// A pass returns at most this many effects before asking for the next (the kernel takes 500 per handler answer); one item adds a few.
const PASS_EFFECTS = 400;
const MAX_WAIT_MIN = 360;
const DAY_MS = 86_400_000;

const LabelEvents = z.object({ state: z.string(), events: z.array(z.object({ label: z.string(), action: z.string(), trusted: z.boolean(), created_at: z.string(), actor: z.string().nullable().optional(), app_id: z.number().nullable().optional() })), unreadable: z.string().optional(), pull_request: z.boolean().default(false) });
const Decision = z.object({ trusted: z.boolean() });
const Found = z.object({ tasks: z.array(z.object({ number: z.number(), status: z.string(), assignee: z.string().nullable(), assignee_module: z.string().nullish(), assignee_template: z.string().nullish() })) });
type FoundTask = z.infer<typeof Found>["tasks"][number];
const IssueFixes = z.object({ state: z.string(), author: z.string().default(""), member: z.boolean().default(false), labels: z.array(z.string()), updated_at: z.string(), last: z.object({ ours: z.boolean(), marker: z.string().nullable(), at: z.string() }).nullable(), ours_last: z.object({ marker: z.string().nullable(), at: z.string() }).nullable().default(null), open_prs: z.array(z.number()).optional() });
const PrFixes = z.object({ state: z.string(), closing: z.array(z.number()).default([]), merged: z.boolean(), merge_sha: z.string().nullable(), into_default: z.boolean(), fixes: z.array(z.object({ number: z.number(), state: z.string(), refs: z.boolean().default(false) })) });
const Inventory = z.object({ issues: z.array(z.object({ number: z.number(), author: z.string(), member: z.boolean(), labels: z.array(z.string()), updated_at: z.string(), fleet_filed: z.boolean().default(false) })), next_page: z.number().optional() });
const Item = z.object({ id: z.coerce.string(), position: z.string(), kind: z.string(), repo: z.string(), number: z.number(), data: z.record(z.string(), z.unknown()), tries: z.number() });
type Item = z.infer<typeof Item>;

const open = (status: string) => status === "open" || status === "waiting_owner";

/** Whether an open task carries any of these markers (a key, or a plain marker an older task carries), optionally only one accepted by `accept`. */
async function openTask(ctx: HostApi, markers: string[], accept?: (t: FoundTask) => boolean): Promise<boolean> {
  const found = Found.parse(await ctx.host("tasks.find", { markers }));
  return found.tasks.some((t) => open(t.status) && (accept === undefined || accept(t)));
}

/**
 * The agent that takes code work now (the core setting `code_agent`, read each pass) and every agent that took it before, kept in
 * `code_agents` (the historical default, `engineer`, is its first row). A fix filed to a former one stays in flight after the
 * selection changes.
 */
async function codeAgents(ctx: HostApi): Promise<{ current: string; held: string[] }> {
  // Once a call (a pass checks many items): the selection read at its start is the one it files by.
  const known = passAgents.get(ctx);
  if (known) return known;
  const got = z.object({ code_agent: z.object({ value: z.string().min(1) }) }).parse(await ctx.host("settings.read", { keys: ["code_agent"] }));
  const current = got.code_agent.value;
  await ctx.db.query("insert into code_agents (agent) values ($1) on conflict do nothing", [current]);
  const agents = { current, held: (await ctx.db.query("select agent from code_agents")).rows.map((r) => String(r.agent)) };
  passAgents.set(ctx, agents);
  return agents;
}
const passAgents = new WeakMap<HostApi, { current: string; held: string[] }>();

/** A code agent's task: the agent itself (the selected one or an earlier one) or a member copied from its template. */
async function isCodeTask(ctx: HostApi): Promise<(t: FoundTask) => boolean> {
  const { held } = await codeAgents(ctx);
  return (t) => held.includes(t.assignee ?? "") || held.includes(t.assignee_template ?? "");
}

/** The fix in flight on an issue, if any: an open code-agent task the Maintainer filed (or an older one naming the issue), or an open PR from the repo saying it closes the issue. `closed`: the issue itself is closed now. */
export async function fixInFlight(ctx: HostApi, repo: string, number: number): Promise<{ closed: boolean; task: boolean; prs: number[] }> {
  const ref = `${repo}#${number}`;
  const task = (await openTask(ctx, [`maintainer-fix:${ref}`])) || (await openTask(ctx, [`issue:${ref.toLowerCase()}`], await isCodeTask(ctx)));
  const fixes = IssueFixes.parse(await github(ctx, "github_issue_fixes", { repo, number, prs: true }));
  return { closed: fixes.state !== "open", task, prs: fixes.open_prs ?? [] };
}

async function activeFix(ctx: HostApi, repo: string, number: number): Promise<{ task: boolean; prs: number[] } | undefined> {
  const { task, prs } = await fixInFlight(ctx, repo, number);
  return task || prs.length ? { task, prs } : undefined;
}

/** The code agent's fix task, from the Maintainer's brief. `refs`: a bundle's bug part, whose merge must leave the issue open on its decision. */
export function fixTask(position: string, agent: string, repo: string, number: number, brief: string, refs: boolean, of: string[]): Effect {
  const ref = `${repo}#${number}`;
  const line = refs ? `whose body says \`Refs ${ref}\` and not \`Fixes\`: the issue stays open on its decision after the merge` : `whose body says \`Fixes ${ref}\`, so its merge closes the issue`;
  return { position, kind: "create_task", agent, title: `Fix ${ref}`, body: `${brief}\n\nOpen a pull request on ${repo} ${line}.`, key: `maintainer-fix:${ref}`, ...(refs ? { markers: [`maintainer-refs:${ref}`] } : {}), of };
}

/** The latest label event of `label` (case-insensitive for the repo's own label), trusted and still on. */
function trusted(events: z.infer<typeof LabelEvents>, label: string): boolean {
  const latest = events.events.filter((e) => labelIs(e.label, label)).at(-1);
  return latest?.action === "labeled" && latest.trusted;
}

/**
 * Why a brief on this issue may not be filed now, if it may not: `agent-build` is on but no longer trusted (the issue was edited
 * after the owner's label, or a stranger added it) and no trusted fix label backs the work. The owner approved the text as it was.
 */
export async function unapprovedBuild(ctx: HostApi, r: Repo, number: number): Promise<string | undefined> {
  const events = LabelEvents.parse(await github(ctx, "github_label_events", { repo: r.repo, number }));
  if (events.unreadable) return `${r.repo}#${number}'s label history can't be read (${events.unreadable}), so its approval can't be checked`;
  const build = events.events.filter((e) => e.label === BUILD_LABEL).at(-1);
  if (build?.action !== "labeled" || build.trusted || (r.fixes && trusted(events, r.fix_label))) return undefined;
  return `${r.repo}#${number} carries agent-build that no longer holds (the issue was edited after the label, or it wasn't a trusted collaborator's): the owner relabels it to approve the text as it reads now`;
}

async function seenAt(q: Query, repo: string, number: number, updated: string): Promise<void> {
  await q("insert into seen (repo, number, updated_at) values ($1, $2, $3) on conflict (repo, number) do update set updated_at = greatest(seen.updated_at, excluded.updated_at)", [repo.toLowerCase(), number, updated]);
}

/** What a labelled, reopened or swept issue's trusted labels file: the labelled-issue task, the build task, the decision row. */
async function fromLabels(q: Query, ctx: HostApi, r: Repo, number: number, events: z.infer<typeof LabelEvents>, labels: string[], position: string, of: string[] | undefined): Promise<Effect[]> {
  const ref = `${r.repo}#${number}`;
  const rk = r.repo.toLowerCase();
  const decides = r.fixes || r.features;
  const out: Effect[] = [];
  for (const l of labels) {
    if (!trusted(events, l)) continue;
    if (r.fixes && labelIs(l, r.fix_label)) {
      await q("update triage_runs set answered = true, reject_labels = '{}', closed_reject = false where repo = $1 and number = $2", [rk, number]);
      if (!(await openTask(ctx, [`maintainer-issue:${ref}`])) && !(await activeFix(ctx, r.repo, number))) out.push(issueTask(position, "maintainer-issue", ref, `Maintainer: ${ref} is labelled for a fix`, `${ref} carries the ${r.fix_label} label that passed the trust check. Follow "A labelled issue".`, of));
    } else if (decides && l === BUILD_LABEL) {
      if (!(await openTask(ctx, [`maintainer-build:${ref}`])) && !(await activeFix(ctx, r.repo, number))) out.push(issueTask(position, "maintainer-build", ref, `Maintainer: build ${ref} (agent-build)`, `${ref} carries agent-build from a trusted collaborator. Follow "A build request".`, of));
    } else if (decides && l === DECISION_LABEL) {
      await q("insert into decisions (repo, number) values ($1, $2) on conflict do nothing", [rk, number]);
      await q("update triage_runs set answered = true, reject_labels = '{}', closed_reject = false where repo = $1 and number = $2", [rk, number]);
    }
  }
  return out;
}

/**
 * An issue whose fix ended without closing it goes back to the Maintainer, naming why, so what the Engineer found reaches it: unless
 * it is closed, no longer labelled, an open PR is still its fix, or a task of the Maintainer's already holds it.
 */
async function backToMaintainer(ctx: HostApi, r: Repo, number: number, why: string, position: string, of: string[]): Promise<Effect[]> {
  const ref = `${r.repo}#${number}`;
  const f = IssueFixes.parse(await github(ctx, "github_issue_fixes", { repo: r.repo, number, prs: true }));
  if (f.state !== "open" || (f.open_prs ?? []).length || !f.labels.some((l) => labelIs(l, r.fix_label) || l === BUILD_LABEL)) return [];
  if ((await openTask(ctx, [`maintainer-issue:${ref}`])) || (await openTask(ctx, [`maintainer-fix:${ref}`]))) return [];
  return [issueTask(position, "maintainer-issue", ref, `Maintainer: ${ref} is labelled for a fix`, `${ref} is still open: ${why}, with no open or merged pull request fixing it. Read what that work found, then follow "A labelled issue".`, of)];
}

async function handle(q: Query, ctx: HostApi, r: Repo, it: Item, position: string): Promise<Effect[]> {
  const ref = `${r.repo}#${it.number}`;
  const of = [it.position];
  const decides = r.fixes || r.features;
  switch (it.kind) {
    case "label":
    case "reopen": {
      const label = typeof it.data.label === "string" ? it.data.label : undefined;
      // One timeline read; a timeline too long to read is no trusted label (it files nothing).
      const events = LabelEvents.parse(await github(ctx, "github_label_events", { repo: r.repo, number: it.number, ...(label ? { label } : {}) }));
      // A pull request's number is no issue's: nothing of an issue's applies to it (a read of it as an issue is refused for ever).
      if (events.pull_request) return [];
      // The event that queued this item may be long past: a closed issue files nothing (a reopen queues its own item).
      if (events.state !== "open") return [];
      const filed = await fromLabels(q, ctx, r, it.number, events, label ? [label] : [r.fix_label, BUILD_LABEL, DECISION_LABEL], position, of);
      if (it.kind !== "reopen" || filed.length || r.triage === "off") return filed;
      const f = IssueFixes.parse(await github(ctx, "github_issue_fixes", { repo: r.repo, number: it.number }));
      // A trusted fix, build or decision label already has its task (or one is open); anything else is triaged again.
      const labelled = f.labels.some((l) => ((r.fixes && labelIs(l, r.fix_label)) || (decides && (l === BUILD_LABEL || l === DECISION_LABEL))) && trusted(events, l));
      if (f.state !== "open" || labelled || (await openTask(ctx, [`maintainer-triage:${ref}`]))) return filed;
      return triage(q, r, it.number, f.author, f.member, position, true, of);
    }
    case "comment": {
      const comment = Number(it.data.comment);
      if (!Decision.parse(await github(ctx, "github_decision_comment", { repo: r.repo, number: it.number, comment })).trusted) return [];
      return [issueTask(position, "maintainer-decision", `${ref}:${comment}`, `Maintainer: decision on ${ref}`, `A trusted collaborator commented on ${ref} (comment ${comment}), which waits on a decision. Follow "A decision comment".`, of)];
    }
    case "pr_opened": {
      const pr = PrFixes.parse(await github(ctx, "github_pr_fixes", { repo: r.repo, number: it.number }));
      if (pr.state !== "open") return [];
      // Only the issues the PR's body still says it closes now (an edit may have taken one out).
      const claimed = new Set(pr.closing);
      return z.array(z.number().int()).catch([]).parse(it.data.closes).filter((n) => claimed.has(n)).map((n): Effect => ({ position, kind: "comment_marked", markers: [...["maintainer-issue", "maintainer-build", "maintainer-triage", "maintainer-fix"].map((m) => `${m}:${r.repo}#${n}`), `issue:${r.repo.toLowerCase()}#${n}`], body: `${r.repo}#${it.number} is open and says it closes ${r.repo}#${n}. Follow it (see its state and review) instead of briefing or building a second fix; a task of yours already on this fix stops or rebases onto it, unless this PR is your own.` }));
    }
    case "pr_closed": {
      // Each issue the PR says it fixes that has a fix task of the Maintainer's: merged into the default branch and the issue closed,
      // its fix task ends and the citation is posted; otherwise (closed unmerged, or the issue still open) it is re-read as when its
      // fix task ends.
      const pr = PrFixes.parse(await github(ctx, "github_pr_fixes", { repo: r.repo, number: it.number }));
      const out: Effect[] = [];
      for (const f of pr.fixes) {
        const fixRef = `${r.repo}#${f.number}`;
        const merged = pr.merged && pr.into_default && pr.merge_sha !== null;
        // A bundle's `Refs` fix leaves its issue open on the decision by design: it counts only as the fix of an open refs brief.
        if (f.refs && !(await openTask(ctx, [`maintainer-refs:${fixRef}`]))) continue;
        // A PR the Maintainer briefed no fix for: a merge that closed the issue needs nothing; otherwise the issue, if still labelled
        // and unfixed, goes back to the Maintainer (a PR it left the fix to, closed unmerged).
        if (!Found.parse(await ctx.host("tasks.find", { markers: [`maintainer-fix:${fixRef}`] })).tasks.length) {
          if (!(merged && f.state === "closed")) out.push(...(await backToMaintainer(ctx, r, f.number, `the pull request fixing it, ${r.repo}#${it.number}, ${pr.merged ? "merged but left the issue open" : "closed unmerged"}`, position, of)));
          continue;
        }
        if (merged && pr.merge_sha && (f.state === "closed" || f.refs)) {
          out.push({ position, kind: "close_keyed", key: `maintainer-fix:${fixRef}`, as: "done", body: `${r.repo}#${it.number} merged and closed ${fixRef}.` });
          out.push({ position, kind: "call", connection: "github", tool: "github_issue_verdict", args: { repo: r.repo, number: f.number, verdict: "merged", pr: `${r.repo}#${it.number}`, merge_sha: pr.merge_sha }, ref: `merged:${fixRef}` });
        } else out.push(...(await backToMaintainer(ctx, r, f.number, `its pull request ${r.repo}#${it.number} ${pr.merged ? "merged but left the issue open" : "closed unmerged"}`, position, of)));
      }
      return out;
    }
    case "fix_ended":
      return backToMaintainer(ctx, r, it.number, `its fix task (${String(it.data.task ?? "")}) ended ${String(it.data.ended ?? "")}`, position, of);
    case "brief": {
      const fix = await fixInFlight(ctx, r.repo, it.number);
      if (fix.closed || fix.task || fix.prs.length || (await unapprovedBuild(ctx, r, it.number))) return [];
      return [fixTask(position, (await codeAgents(ctx)).current, r.repo, it.number, String(it.data.brief ?? ""), it.data.refs === true, of)];
    }
    case "sweep_repo":
      return sweepRepo(q, ctx, r, position, Number(it.data.page ?? 1));
    case "sweep_issue":
      return sweepIssue(q, ctx, r, it, position);
    case "quiet":
      return quiet(q, ctx, r, it, position);
    case "recheck_repo":
      return recheckRepo(q, ctx, r, it);
    case "recheck_issue":
      return recheckIssue(ctx, r, it, position);
    default:
      return [];
  }
}

/**
 * The daily sweep of one repo: each open issue that changed since the Maintainer last acted on it becomes an item of its own,
 * and each issue quiet for the repo's no-reply or inactive days is proposed to the verdict tool, whose own check decides.
 */
async function sweepRepo(q: Query, ctx: HostApi, r: Repo, position: string, page: number): Promise<Effect[]> {
  const inv = Inventory.parse(await github(ctx, "github_maintained_issues", { repo: r.repo, page }));
  // A repo past one read's pages: the rest is its own item, read in a later slice.
  if (inv.next_page) await q("insert into pending (position, kind, repo, number, data) values ($1, 'sweep_repo', $2, $3, $4) on conflict do nothing", [position, r.repo, inv.next_page, JSON.stringify({ page: inv.next_page })]);
  const rk = r.repo.toLowerCase();
  const seen = new Map((await q("select number, updated_at, no_reply_at, quiet_at from seen where repo = $1", [rk])).rows.map((x) => [Number(x.number), { updated: String(x.updated_at), no_reply: x.no_reply_at === null ? null : String(x.no_reply_at), quiet: x.quiet_at === null ? null : String(x.quiet_at) }]));
  const cached = new Set((await q("select number from decisions where repo = $1", [rk])).rows.map((x) => Number(x.number)));
  const decides = r.fixes || r.features;
  for (const i of inv.issues) {
    const has = (l: string) => i.labels.some((x) => labelIs(x, l));
    const fix = r.fixes && has(r.fix_label);
    const build = decides && i.labels.includes(BUILD_LABEL);
    const decision = decides && i.labels.includes(DECISION_LABEL);
    // The decisions row is a cache the event handler reads: a stale unlabel event can delete it while the label stands, so a
    // missing row is reconciled on every listing, even when the issue has not changed.
    const reconcile = decision && !cached.has(i.number);
    const s = seen.get(i.number);
    const changed = !s || i.updated_at > s.updated;
    const unlabelled = r.triage !== "off" && !has(r.fix_label) && !i.labels.includes(BUILD_LABEL) && !i.labels.includes(DECISION_LABEL);
    const untriaged = unlabelled && r.triage === "new+backlog";
    // An unlabelled issue that changed may hold a reply to the Maintainer's request for details (read in its item).
    if ((changed || reconcile) && (fix || build || decision || unlabelled)) await q("insert into pending (position, kind, repo, number, data) values ($1, 'sweep_issue', $2, $3, $4) on conflict do nothing", [position, r.repo, i.number, JSON.stringify({ author: i.author, member: i.member, fix, build, decision, untriaged, changed })]);
    // Quiet issues: proposed once per revision of the issue; the verdict's own check (made again right before sending) decides.
    const held = has(r.fix_label) || i.labels.includes(BUILD_LABEL) || i.labels.includes(DECISION_LABEL) || r.protected_labels.some((p) => has(p));
    if (held) continue;
    const age = Date.now() - Date.parse(i.updated_at);
    const verdict = r.no_reply_days !== null && age >= r.no_reply_days * DAY_MS && s?.no_reply !== i.updated_at ? "no_reply" : r.inactive_issue_days !== null && age >= r.inactive_issue_days * DAY_MS && s?.quiet !== i.updated_at ? "quiet" : undefined;
    // Each proposal is its own item, so one pass's answer stays within the kernel's effect limit however many issues are quiet.
    if (verdict) await q("insert into pending (position, kind, repo, number, data) values ($1, 'quiet', $2, $3, $4) on conflict do nothing", [position, r.repo, i.number, JSON.stringify({ verdict, updated: i.updated_at })]);
  }
  return [];
}

/**
 * A quiet issue proposed to the verdict tool, unless its fix is in flight (the verdict's own check also reads its open PRs), it
 * ever carried needs-decision, or a no-reply verdict's own last-comment guard will refuse it: a refusal here would be recorded as
 * a dead event.
 */
async function quiet(q: Query, ctx: HostApi, r: Repo, it: Item, position: string): Promise<Effect[]> {
  const verdict = it.data.verdict === "no_reply" ? "no_reply" : "quiet";
  if ((await openTask(ctx, [`maintainer-fix:${r.repo}#${it.number}`])) || (await openTask(ctx, [`issue:${r.repo.toLowerCase()}#${it.number}`], await isCodeTask(ctx)))) return [];
  // Any labeled or unlabeled needs-decision event ever, and an unreadable timeline, mirror the verdict's own check (sweepStep).
  const events = LabelEvents.parse(await github(ctx, "github_label_events", { repo: r.repo, number: it.number, label: DECISION_LABEL }));
  if (events.unreadable || events.events.length > 0) return [];
  if (verdict === "no_reply") {
    // The verdict closes only on the Maintainer's own request for details, once it and the issue's update are old enough.
    const f = IssueFixes.parse(await github(ctx, "github_issue_fixes", { repo: r.repo, number: it.number }));
    const days = r.no_reply_days;
    if (days === null) return [];
    if (!f.last?.ours || f.last.marker !== "ask") {
      // Settle the revision as a refusal would, so a repo with inactive-issue days on still reaches its quiet verdict.
      await settleSeen(q, r.repo, it.number, "no_reply", String(it.data.updated ?? ""));
      return [];
    }
    const now = Date.now();
    if (now - Date.parse(f.last.at) < days * DAY_MS || now - Date.parse(f.updated_at) < days * DAY_MS) return [];
  }
  return [sweepCall(position, r, it.number, verdict, String(it.data.updated ?? ""))];
}

const sweepCall = (position: string, r: Repo, number: number, verdict: "no_reply" | "quiet", updated: string): Effect => ({ position, kind: "call", connection: "github", tool: "github_issue_verdict", args: { repo: r.repo, number, verdict }, ref: `sweep:${verdict}:${r.repo}#${number}@${updated}` });

/** One issue the sweep found changed: the work its labels call for that no open task already holds, or its triage. */
async function sweepIssue(q: Query, ctx: HostApi, r: Repo, it: Item, position: string): Promise<Effect[]> {
  const f = IssueFixes.parse(await github(ctx, "github_issue_fixes", { repo: r.repo, number: it.number }));
  const ref = `${r.repo}#${it.number}`;
  const looked = async (out: Effect[]) => {
    await seenAt(q, r.repo, it.number, f.updated_at);
    return out;
  };
  const d = it.data;
  const changed = d.changed !== false;
  // The event handler recognizes a decision wait from the `decisions` row, so the label's trust is read even when there is no new
  // activity to review; a reporter's label is not the owner's decision.
  let decision = false;
  if (d.decision === true && f.state === "open") {
    const events = LabelEvents.parse(await github(ctx, "github_label_events", { repo: r.repo, number: it.number, label: DECISION_LABEL }));
    decision = trusted(events, DECISION_LABEL);
    if (decision) await q("insert into decisions (repo, number) values ($1, $2) on conflict do nothing", [r.repo.toLowerCase(), it.number]);
    else await q("delete from decisions where repo = $1 and number = $2", [r.repo.toLowerCase(), it.number]);
  }
  // Closed since the listing, or the Maintainer's own comment is the newest change: its last look saw everything before it.
  if (f.state !== "open" || (f.last?.ours && Date.parse(f.last.at) >= Date.parse(f.updated_at) - 60_000)) return looked([]);
  const out: Effect[] = [];
  if (d.fix === true || d.build === true) {
    const events = LabelEvents.parse(await github(ctx, "github_label_events", { repo: r.repo, number: it.number }));
    out.push(...(await fromLabels(q, ctx, r, it.number, events, [...(d.fix === true ? [r.fix_label] : []), ...(d.build === true ? [BUILD_LABEL] : [])], position, undefined)));
  }
  // Someone wrote since the last look on an issue waiting on a decision (a bundle with a fix label too): a collaborator's answer
  // may be among the comments (a member's answer missed as an event).
  if (changed && decision && !(await openTask(ctx, [`maintainer-review:${ref}`]))) {
    out.push(issueTask(position, "maintainer-review", ref, `Maintainer: new activity on ${ref} (needs-decision)`, `${ref} waits on a decision and changed since your last look. Read its new comments; for each one a member wrote, github_decision_comment says whether it is a trusted answer, and a trusted one is carried out as "A decision comment" says.`));
  }
  // An untrusted decision label is not a decision wait: treat the label as absent, so an issue carrying only that label is triaged.
  const untriaged = d.untriaged === true || (changed && d.decision === true && !decision && d.fix !== true && d.build !== true && r.triage === "new+backlog");
  if (d.fix === true || d.build === true || decision) return looked(out);
  // Someone answered the Maintainer's request for details (its newest comment is an ask, and a comment came after it): judged again.
  const replied = f.ours_last?.marker === "ask" && f.last !== null && !f.last.ours;
  if ((!untriaged && !replied) || (await openTask(ctx, [`maintainer-triage:${ref}`]))) return looked([]);
  // Past its author's cap the issue is not looked at yet: a later sweep, once the cap allows, triages it.
  const triaged = await triage(q, r, it.number, String(d.author ?? ""), d.member === true, position, true);
  return triaged.length ? looked(triaged) : triaged;
}

/**
 * A release went good: each open issue this install's fleet filed on the repo is rechecked for that release, as its own item
 * (a page of the inventory can list a thousand). Issues waiting on a decision are left to it.
 */
async function recheckRepo(q: Query, ctx: HostApi, r: Repo, it: Item): Promise<Effect[]> {
  const release = String(it.data.release ?? "");
  const inv = Inventory.parse(await github(ctx, "github_maintained_issues", { repo: r.repo, page: it.number }));
  if (inv.next_page) await q("insert into pending (position, kind, repo, number, data) values ($1, 'recheck_repo', $2, $3, $4) on conflict do nothing", [it.position, r.repo, inv.next_page, JSON.stringify({ release })]);
  for (const i of inv.issues) {
    if (i.fleet_filed && !i.labels.includes(DECISION_LABEL)) await q("insert into pending (position, kind, repo, number, data) values ($1, 'recheck_issue', $2, $3, $4) on conflict do nothing", [it.position, r.repo, i.number, JSON.stringify({ release })]);
  }
  return [];
}

/**
 * One fleet-filed issue's recheck task for the release (keyed by issue and release), unless a task of the Maintainer's or an
 * Engineer's already holds the issue. The run repeats the report's read-only reproduction and closes the issue when it is gone.
 */
async function recheckIssue(ctx: HostApi, r: Repo, it: Item, position: string): Promise<Effect[]> {
  const release = String(it.data.release ?? "");
  const ref = `${r.repo}#${it.number}`;
  const held = ["maintainer-issue", "maintainer-triage", "maintainer-build", "maintainer-review", "maintainer-fix"].map((m) => `${m}:${ref}`);
  if ((await openTask(ctx, held)) || (await openTask(ctx, [`issue:${ref.toLowerCase()}`], await isCodeTask(ctx)))) return [];
  return [issueTask(position, "maintainer-recheck", `${ref}@${release}`, `Maintainer: recheck ${ref} on ${release}`, `${ref} is a product-bug report this install's fleet filed, and release ${release} now runs healthy. Follow "A fleet-filed issue after an update".`, [it.position])];
}

/** The issue revision a sweep verdict is settled at, so it is not proposed again until the issue changes. */
async function settleSeen(q: Query, repo: string, number: number, verdict: "no_reply" | "quiet", updated: string): Promise<void> {
  const col = verdict === "no_reply" ? "no_reply_at" : "quiet_at";
  await q(`insert into seen (repo, number, updated_at, ${col}) values ($1, $2, '', $3) on conflict (repo, number) do update set ${col} = excluded.${col}`, [repo.toLowerCase(), number, updated]);
}

/** How a sweep verdict went: refused for good at this revision, it is not proposed again until the issue changes. */
export async function onCallOutcome(q: Query, body: unknown): Promise<Effect[]> {
  const o = z.object({ ref: z.string(), outcome: z.string(), why: z.string().optional() }).safeParse(body);
  const m = o.success ? /^sweep:(no_reply|quiet):([^#]+)#(\d+)@(.+)$/.exec(o.data.ref) : null;
  // Only a refusal for good settles the revision: a delivered verdict changes the issue anyway, and a failed or unknown send, or a
  // refusal that is only "not yet", is proposed again by the next sweep.
  if (!o.success || !m || o.data.outcome !== "refused" || (o.data.why ?? "").includes("not yet:")) return [];
  await settleSeen(q, m[2] ?? "", Number(m[3]), m[1] === "no_reply" ? "no_reply" : "quiet", m[4] ?? "");
  return [];
}

/** The daily tick: each maintained repo is swept and one resolved-check task is filed for the day. */
export async function sweepAll(q: Query, ctx: HostApi, position: string): Promise<Effect[]> {
  const repos = await readMaintainedRepos(ctx);
  for (const r of repos) await q("insert into pending (position, kind, repo, number) values ($1, 'sweep_repo', $2, 0) on conflict do nothing", [position, r.repo]);
  if (!repos.length) return [];
  const day = new Date().toISOString().slice(0, 10);
  return [{ position, kind: "create_task", agent: "maintainer", title: `Maintainer: resolved-check ${day}`, body: `Run the skill resolved-check on each maintained repo (${repos.map((r) => r.repo).join(", ")}).`, key: `maintainer-resolved:${day}`, labels: [ONE_RUN] }];
}

const backOff = (q: Query, id: string, wait: number) => q("update pending set tries = tries + 1, next_at = now() + make_interval(mins => $2) where id = $1", [id, wait]);

/** An item failed on a database error, which aborts the transaction it ran in: the caller writes `wait` for `id` once the transaction is rolled back, then runs the pass again. */
export class ItemFailed extends Error {
  readonly id: string;
  readonly wait: number;
  constructor(id: string, wait: number, cause: unknown) {
    super(`pending item ${id} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.id = id;
    this.wait = wait;
  }
}

/** Writes the backoff of an item whose transaction rolled back (see `ItemFailed`); false when the item was made in that transaction and is gone with it. */
export const backOffFailed = async (q: Query, e: ItemFailed): Promise<boolean> => (await backOff(q, e.id, e.wait)).rowCount > 0;

/** One slice of the owed work, oldest first; a slice that runs out of time, or leaves work ready, asks for the next pass. */
export async function pass(q: Query, ctx: HostApi, position: string): Promise<Effect[]> {
  if (!(await q("select 1 from pending where next_at <= now() limit 1")).rowCount) return [];
  const repos = await readMaintainedRepos(ctx);
  const start = Date.now();
  const out: Effect[] = [];
  for (;;) {
    if (Date.now() - start >= PASS_MS || out.length >= PASS_EFFECTS) return [...out, { position, kind: "emit", event: DUE, body: {} }];
    const row = (await q("select id, position, kind, repo, number, data, tries from pending where next_at <= now() order by id limit 1 for update skip locked")).rows[0];
    if (!row) return out;
    const it = Item.parse(row);
    const r = repos.find((x) => same(x.repo, it.repo));
    if (!r) {
      await q("delete from pending where id = $1", [it.id]);
      continue;
    }
    try {
      out.push(...(await handle(q, ctx, r, it, position)));
      await q("delete from pending where id = $1", [it.id]);
    } catch (err) {
      // A read that failed (GitHub, a grant, the connection) waits and is tried again: doubling, never dropped.
      const wait = Math.min(2 ** it.tries, MAX_WAIT_MIN);
      console.warn(`maintainer: ${it.kind} ${it.repo}#${it.number} failed (try ${it.tries + 1}, again in ${wait} min): ${err instanceof Error ? err.message : String(err)}`);
      try {
        await backOff(q, it.id, wait);
      } catch {
        // A database error aborted the pass's transaction: the backoff is written after it rolls back.
        throw new ItemFailed(it.id, wait, err);
      }
    }
  }
}
