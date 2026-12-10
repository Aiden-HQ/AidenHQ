// The Maintainer's wake-up on the GitHub feed's issue events, for the repos in `maintainer_repos`. Each event settles in code
// once (rows and effects commit together under its position, so a re-delivered batch returns the same effects) and files
// work only as keyed `create_task` effects for the Maintainer. A label counts only through the github module's one trust
// read (a collaborator holding one of the repo's trusted roles, or the fleet's own App on an issue; the event's own actor
// never decides). A task's text names the repo and number, never the issue's words.
import type { HostApi } from "@aidenhq/core-sdk";
import { closedIssues, deliverOnce, z } from "@aidenhq/core-sdk";
import { github } from "./github.ts";
import { admit, DEFAULT_CAP, type Run } from "./rules.ts";

const AGENT = "maintainer";
const DECISION = "needs-decision";
const BUILD = "agent-build";
const REJECT = ["invalid", "duplicate"];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type Effect =
  | { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] }
  | { position: string; kind: "comment_marked"; markers: string[]; body: string }
  | { position: string; kind: "notify"; notice: { kind: "decision"; text: string; dedupe_key: string } };

// What each typed authority means to the owner; the github module's label tool accepts only these.
const AUTHORITY: Record<string, string> = { money: "it spends money", credential: "it needs a credential only you can create", security_tradeoff: "it is a security trade-off", user_visible: "it changes what users see" };

const Repo = z.object({ repo: z.string(), fixes: z.boolean(), triage: z.string(), features: z.boolean(), fix_label: z.string(), triage_cap_per_author_day: z.number() });
const Repos = z.object({ repos: z.array(Repo) });
const Events = z.object({ events: z.array(z.object({ position: z.string(), kind: z.string(), body: z.unknown() })) });
const Body = z.object({ resource: z.string().optional(), text: z.string().optional(), id: z.string().optional(), author: z.string().optional(), labels: z.array(z.string()).optional(), data: z.record(z.string(), z.unknown()).optional() });
const LabelEvents = z.object({ events: z.array(z.object({ label: z.string(), action: z.string(), trusted: z.boolean() })) });
const Decision = z.object({ trusted: z.boolean() });

type Query = HostApi["db"]["query"];
type Repo = z.infer<typeof Repo>;

/** Whether this is the first time the marker is filed: a fix or build task is filed once per issue, ever (the daily run follows an open one). */
async function firstFiling(q: Query, marker: string): Promise<boolean> {
  return (await q("insert into filed (marker) values ($1) on conflict do nothing", [marker.toLowerCase()])).rowCount > 0;
}

const task = (position: string, title: string, body: string, marker: string): Effect => ({ position, kind: "create_task", agent: AGENT, title, body, markers: [marker] });

async function trusted(ctx: HostApi, repo: string, number: number, label: string): Promise<boolean> {
  const r = LabelEvents.parse(await github(ctx, "github_label_events", { repo, number, label }));
  const latest = r.events.filter((e) => e.label === label || same(e.label, label)).at(-1);
  return latest?.action === "labeled" && latest.trusted;
}

async function settle(q: Query, repo: string, number: number, patch: "answered" | "closed_reject"): Promise<void> {
  if (patch === "answered") await q("update triage_runs set answered = true, reject_labels = '{}', closed_reject = false where repo = $1 and number = $2", [repo, number]);
  else await q("update triage_runs set closed_reject = true where repo = $1 and number = $2", [repo, number]);
}

async function onEvent(q: Query, ctx: HostApi, r: Repo, position: string, kind: string, body: z.infer<typeof Body>): Promise<Effect[]> {
  const data = body.data ?? {};
  const number = Number(data.number);
  if (!Number.isInteger(number) || number < 1) return [];
  const ref = `${r.repo}#${number}`;
  // A PR that says it closes an issue is that issue's fix in flight (not a fork's, nor an outsider's: neither is a claim on the work): the tasks the Maintainer keeps on the issue are told, so
  // they follow it (or rebase onto it) instead of briefing another. The text names refs only, never the PR's words.
  if (kind === "pull_request.opened" && data.fork !== true && data.author_kind !== "outside") {
    return closedIssues(body.text ?? "", r.repo).map((n): Effect => ({ position, kind: "comment_marked", markers: [...["maintainer-issue", "maintainer-build", "maintainer-triage"].map((m) => `${m}:${r.repo}#${n}`), `issue:${r.repo.toLowerCase()}#${n}`], body: `${ref} is open and says it closes ${r.repo}#${n}. Follow it (see its state and review) instead of briefing or building a second fix; a task of yours already on this fix stops or rebases onto it, unless this PR is your own.` }));
  }
  // The tables key a repo in lower case (a listed repo's own spelling may differ from the feed's, and from the legacy store's).
  const rk = r.repo.toLowerCase();
  const label = typeof data.label === "string" ? data.label : "";
  const decides = r.fixes || r.features;
  const out: Effect[] = [];
  const fileFix = async (l: string) => {
    if (r.fixes && same(l, r.fix_label) && (await trusted(ctx, r.repo, number, l))) {
      await settle(q, rk, number, "answered");
      if (await firstFiling(q, `maintainer-issue:${ref}`)) out.push(task(position, `Maintainer: ${ref} is labelled for a fix`, `${ref} carries the ${r.fix_label} label that passed the trust check. Follow "Each run: a labelled issue".`, `maintainer-issue:${ref}`));
    } else if (decides && l === BUILD && (await trusted(ctx, r.repo, number, l))) {
      if (await firstFiling(q, `maintainer-build:${ref}`)) out.push(task(position, `Maintainer: build ${ref} (agent-build)`, `${ref} carries agent-build from a trusted collaborator. Follow "Each run: a build request".`, `maintainer-build:${ref}`));
    } else if (decides && l === DECISION && (await trusted(ctx, r.repo, number, l))) {
      await q("insert into decisions (repo, number) values ($1, $2) on conflict do nothing", [rk, number]);
      await settle(q, rk, number, "answered");
    }
  };

  if (kind === "issues.labeled") {
    if (REJECT.some((x) => same(x, label))) await q("update triage_runs set reject_labels = array(select distinct unnest(reject_labels || $3::text[])) where repo = $1 and number = $2", [rk, number, [label.toLowerCase()]]);
    else await fileFix(label);
  } else if (kind === "github.decision_asked") {
    // The App placed needs-decision for a typed authority: one owner ask per issue until the label comes off.
    const reason = z.object({ authority: z.string(), evidence: z.string() }).safeParse(data);
    if (reason.success && (await firstFiling(q, `maintainer-ask:${ref}`))) {
      out.push({ position, kind: "notify", notice: { kind: "decision", text: `${ref} waits on you because ${AUTHORITY[reason.data.authority] ?? reason.data.authority}: ${reason.data.evidence} The options and my recommendation are in its comment; answer there, or label it agent-build to build it as written.`.slice(0, 4_000), dedupe_key: `maintainer-ask:${ref}` } });
    }
  } else if (kind === "issues.unlabeled") {
    if (label === DECISION) {
      await q("delete from decisions where repo = $1 and number = $2", [rk, number]);
      await q("delete from filed where marker = $1", [`maintainer-ask:${ref}`.toLowerCase()]);
    }
    // The owner relabels to approve edited text: taking the build label off lets the next label file a fresh task.
    if (label === BUILD) await q("delete from filed where marker = $1", [`maintainer-build:${ref}`.toLowerCase()]);
    if (REJECT.some((x) => same(x, label))) await q("update triage_runs set reject_labels = array_remove(reject_labels, $3) where repo = $1 and number = $2", [rk, number, label.toLowerCase()]);
  } else if (kind === "issues.reopened") {
    await q("update triage_runs set closed_reject = false where repo = $1 and number = $2", [rk, number]);
    // A closed issue that already carried a label has no task yet: its labels are read afresh.
    for (const l of [r.fix_label, BUILD, DECISION]) await fileFix(l);
  } else if (kind === "issues.closed") {
    await q("delete from decisions where repo = $1 and number = $2", [rk, number]);
    await q("delete from filed where marker = $1", [`maintainer-ask:${ref}`.toLowerCase()]);
    if (data.state_reason === "not_planned" || data.state_reason === "duplicate") await settle(q, rk, number, "closed_reject");
  } else if (kind === "issues.opened") {
    const labels = [...(body.labels ?? []), ...(Array.isArray(data.labels) ? data.labels.map(String) : [])];
    const labelled = labels.some((l) => same(l, r.fix_label) || l === BUILD || l === DECISION);
    if (r.triage !== "off" && data.state !== "closed" && !labelled) {
      const author = String(body.author ?? "").toLowerCase();
      const runs = (await q("select author, reject_labels, closed_reject, answered from triage_runs where repo = $1 and author = $2 and at > now() - interval '1 day'", [rk, author])).rows.map((x): Run => ({ author: String(x.author), reject_labels: z.array(z.string()).parse(x.reject_labels), closed_reject: x.closed_reject === true, answered: x.answered === true }));
      // Past the cap the issue waits: the daily run has it (with `triage: new+backlog`).
      if (admit(runs, author, data.member === true, r.triage_cap_per_author_day || DEFAULT_CAP).ok) {
        const filed = await q("insert into triage_runs (repo, number, author) values ($1, $2, $3) on conflict do nothing returning number", [rk, number, author]);
        if (filed.rowCount) out.push(task(position, `Maintainer: triage ${ref}`, `${ref} was opened without a fix label. Follow the skill triage for it.`, `maintainer-triage:${ref}`));
      }
    }
  } else if (kind === "issue_comment.created") {
    const comment = Number(/^comment:(\d+)$/.exec(body.id ?? "")?.[1] ?? 0);
    const inDecisions = (await q("select 1 from decisions where repo = $1 and number = $2", [rk, number])).rowCount > 0;
    // Only a member's comment costs a read: the reporter's, a stranger's and the fleet's own cost nothing.
    if (inDecisions && comment && data.author_kind === "owner" && Decision.parse(await github(ctx, "github_decision_comment", { repo: r.repo, number, comment })).trusted) {
      out.push(task(position, `Maintainer: decision on ${ref}`, `A trusted collaborator commented on ${ref} (comment ${comment}), which waits on a decision. Follow "Each run: a decision".`, `maintainer-decision:${ref}:${comment}`));
    }
  }
  return out;
}

export async function onGithub(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = Events.parse(input).events;
  if (!events.length) return [];
  const repos = Repos.parse(await github(ctx, "github_maintained_repos", {})).repos;
  return ctx.db.tx(async ({ query: q }) => {
    const out: Effect[] = [];
    const Stored = z.array(z.union([z.object({ position: z.string(), kind: z.literal("create_task"), agent: z.string(), title: z.string(), body: z.string(), markers: z.array(z.string()) }), z.object({ position: z.string(), kind: z.literal("comment_marked"), markers: z.array(z.string()), body: z.string() }), z.object({ position: z.string(), kind: z.literal("notify"), notice: z.object({ kind: z.literal("decision"), text: z.string(), dedupe_key: z.string() }) })]));
    for (const e of events) {
      const mine = await deliverOnce(q, e.position, (effects) => Stored.parse(effects), async () => {
        const body = Body.safeParse(e.body);
        const r = body.success ? repos.find((x) => same(x.repo, body.data.resource ?? "")) : undefined;
        return r && body.success ? onEvent(q, ctx, r, e.position, e.kind, body.data) : [];
      });
      out.push(...mine);
    }
    return out;
  });
}
