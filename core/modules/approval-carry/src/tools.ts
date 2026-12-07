// The module's tools on its worker connection `approval_carry`. Reads answer from its own rows (and the checker's live reads);
// `approval_carry_dismiss` is the module's one action: it records the request, and the module's own subscriber dismisses.
import { text, z, type HostApi } from "@aidenhq/core-sdk";
import * as gh from "./checker.ts";
import { bindingOf, changedRepos } from "./evaluate.ts";
import { allRepos, DEFAULT_MODEL, readSetting, repoSetting, validate } from "./settings.ts";

const Pr = z.strictObject({ repo: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/), number: z.number().int().positive() });
const Head = Pr.extend({ head: z.string().regex(/^[0-9a-f]{40}$/) });
const Report = z.strictObject({ repo: z.string().optional() });
const own = (repo: string) => repo.toLowerCase();

const again = (ctx: HostApi, repo: string, number: number, why: string) =>
  ctx.events.append({ kind: "approval_carry.reevaluate_requested", sourceId: `reevaluate:${repo}#${number}:${why}`, body: { resource: repo, data: { repo, number } } });

/** The current verdict of a PR (the newest stored) and each approval's cover. */
async function status(input: unknown, ctx: HostApi) {
  const a = Pr.parse(input);
  const v = (await ctx.db.query("select head, mode, conclusion, reason, title, uncovered, covers, summary, at from verdicts where repo = $1 and number = $2 order by at desc limit 1", [own(a.repo), a.number])).rows[0];
  return v ? { ...v, uncovered: z.array(z.coerce.number()).parse(v.uncovered) } : { none: true };
}

/** What Ship reads right before a merge or an enqueue: the stored verdict for the head, held to what the PR stands at now. */
async function verify(input: unknown, ctx: HostApi) {
  const a = Head.parse(input);
  const repo = own(a.repo);
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, repo);
  if (!set?.enabled) return { pass: true, why: "approval carry-forward is not on for this repository" };
  // The observe context is never required, so it never gates.
  if (set.mode === "observe") return { pass: true, why: "observe" };
  const pr = await gh.pr(ctx, repo, a.number);
  if (pr.state !== "OPEN") return { pass: false, why: "the pull request is not open" };
  if (pr.head !== a.head) return { pass: false, why: "the pull request's head is not the one asked about" };
  const reviews = await gh.reviews(ctx, repo, a.number);
  const { binding } = await bindingOf(ctx, pr, repo, a.number, reviews, setting.rev);
  const stored = (await ctx.db.query("select binding, conclusion, reason, title from verdicts where repo = $1 and number = $2 and head = $3 order by at desc limit 1", [repo, a.number, a.head])).rows[0];
  if (stored && stored.binding === binding) return stored.conclusion === "success" ? { pass: true, why: "ok" } : { pass: false, why: text(stored.title) };
  // The check at GitHub no longer matches the PR (a retarget, a review, a setting changed under it): judged again, and nothing passes meanwhile.
  await again(ctx, repo, a.number, binding);
  return { pass: false, why: "the approval check does not match the pull request as it stands now; it is being judged again" };
}

/** Dismisses the approvals the current failing enforce verdict at this head could not carry, and asks those reviewers again. */
async function dismiss(input: unknown, ctx: HostApi) {
  const a = Head.parse(input);
  const repo = own(a.repo);
  const set = repoSetting((await readSetting(ctx)).value, repo);
  if (!set?.enabled) throw new Error("approval carry-forward is not on for this repository");
  if (set.mode !== "enforce") throw new Error("in observe mode nothing is dismissed");
  const v = (await ctx.db.query("select conclusion, uncovered from verdicts where repo = $1 and number = $2 and head = $3 and mode = 'enforce' order by at desc limit 1", [repo, a.number, a.head])).rows[0];
  const ids = v ? z.array(z.coerce.number()).parse(v.uncovered) : [];
  if (v?.conclusion !== "failure" || !ids.length) throw new Error("the approval check is not failing for approvals it could not carry at that head: there is nothing to dismiss");
  await ctx.events.append({ kind: "approval_carry.dismiss_requested", sourceId: `dismiss:${repo}#${a.number}:${a.head}:${ids.join(",")}`, body: { resource: repo, data: { repo, number: a.number, head: a.head, review_ids: ids } } });
  return { requested: ids };
}

/** Observe mode's tuning record: each rating beside what its approver did next. */
async function report(input: unknown, ctx: HostApi) {
  const a = Report.parse(input);
  const rows = (
    await ctx.db.query(
      `select r.repo, r.number, r.head, r.approved, b.reviewer, r.result->>'model' as model, r.result->>'rating' as rating, r.result->>'reason' as reason, r.result->>'change' as change, coalesce(o.next_state, 'none yet') as next, r.at
       from ratings r left join baseline b on b.repo = r.repo and b.number = r.number and b.commit = r.approved
       left join outcomes o on o.rating_id = r.id and lower(o.by) = lower(b.reviewer)
       where r.state = 'done' and r.result->>'kind' = 'rated' and ($1::text is null or r.repo = $1) order by r.at desc limit 500`,
      [a.repo ? own(a.repo) : null],
    )
  ).rows;
  return { ratings: rows };
}

/** The board page's view: each enabled repo with its mode and model, and its open PRs with the verdict now stored for them. */
async function overview(_input: unknown, ctx: HostApi) {
  const setting = await readSetting(ctx);
  // Opening the page is also a prompt: a repo just enabled or switched, and a PR left in an outage, are judged again (as events the subscriber handles).
  const switched = await changedRepos(ctx);
  for (const repo of switched.repos) for (const p of await gh.openPrs(ctx, repo)) await again(ctx, repo, p.number, `settings:${setting.rev}`);
  await switched.seen();
  for (const r of (await ctx.db.query("select distinct on (repo, number) repo, number, reason from verdicts order by repo, number, at desc")).rows.filter((x) => x.reason === "outage")) await again(ctx, text(r.repo), Number(r.number), `outage:${Date.now()}`);
  const repos = [];
  for (const [repo, s] of Object.entries(allRepos(setting.value))) {
    if (!s.enabled) continue;
    const prs = [];
    for (const p of await gh.openPrs(ctx, repo)) {
      const v = (await ctx.db.query("select conclusion, reason, title, uncovered from verdicts where repo = $1 and number = $2 and head = $3 order by at desc limit 1", [repo, p.number, p.head])).rows[0];
      prs.push({ number: p.number, head: p.head, verdict: v ? { conclusion: v.conclusion, reason: text(v.reason), title: text(v.title), uncovered: z.array(z.coerce.number()).parse(v.uncovered) } : null });
    }
    repos.push({ repo, mode: s.mode, model: s.model, prs });
  }
  return { repos, problems: validate(setting.value) };
}

const Configure = z.strictObject({ repo: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/), enabled: z.boolean().optional(), mode: z.enum(["observe", "enforce"]).optional(), model: z.string().optional(), remove: z.literal(true).optional() });

/** The one change to `settings.approval_carry`. The owner's page only proposes it (the Board's Save applies it); an agent never changes it. */
async function configure(input: unknown, ctx: HostApi) {
  if (ctx.call.ref) throw new Error("only the owner changes approval carry-forward, on its page");
  const a = Configure.parse(input);
  const { value, rev } = await readSetting(ctx);
  const raw = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  const repos = { ...allRepos(raw) };
  const name = own(a.repo);
  if (a.remove) delete repos[name];
  else repos[name] = { enabled: a.enabled ?? repos[name]?.enabled ?? true, mode: a.mode ?? repos[name]?.mode ?? "observe", model: a.model ?? repos[name]?.model ?? DEFAULT_MODEL };
  const next = { repos };
  const bad = validate(next);
  if (bad.length) throw new Error(`that wouldn't work: ${bad.join("; ")}`);
  const same = JSON.stringify(next) === JSON.stringify({ repos: allRepos(raw) });
  return { changes: same ? ["no changes"] : [`${a.remove ? "stop" : "set"} ${name}`], _aidenhq: { settings_change: same ? [] : [{ kind: "setting", key: "approval_carry", value: next, base: rev }] } };
}

export const approvalCarryTools = { approval_carry_status: status, approval_carry_verify: verify, approval_carry_dismiss: dismiss, approval_carry_report: report, approval_carry_overview: overview, approval_carry_configure: configure };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const PR = { repo: { type: "string", description: "owner/name" }, number: { type: "integer" } };
export const DECLARED = {
  approval_carry: {
    approval_carry_status: { description: "A pull request's current approval verdict: pass or fail, why, and how each approval stands against the current head.", input_schema: obj(PR, ["repo", "number"]) },
    approval_carry_verify: { description: "Whether the pull request's approval check passes for exactly this head as it stands now (read right before a merge or an enqueue). A check that no longer matches the pull request answers false and is judged again.", input_schema: obj({ ...PR, head: { type: "string" } }, ["repo", "number", "head"]) },
    approval_carry_dismiss: { description: "Dismiss the approvals the failing check could not carry to this head and ask their reviewers again; GitHub's own approval and code-owner rules then ask for a fresh review. Enforce mode only, and only while the check fails for approvals it could not carry.", input_schema: obj({ ...PR, head: { type: "string" } }, ["repo", "number", "head"]) },
    approval_carry_report: { description: "Each judged post-approval change with its rating and reason beside what the approver did next (re-approved, changes requested, or nothing yet): the data the rubric is tuned on in observe mode.", input_schema: obj({ repo: { type: "string" } }) },
    approval_carry_configure: { description: "Turn approval carry-forward on or off for a repository, switch it between observe and enforce, or set its model: { repo, enabled?, mode?, model?, remove? }. The owner's page only proposes it: Save applies it. Agents never change it.", input_schema: obj({ repo: { type: "string" }, enabled: { type: "boolean" }, mode: { enum: ["observe", "enforce"] }, model: { type: "string" }, remove: { type: "boolean" } }, ["repo"]) },
    approval_carry_overview: { description: "The board page's view: each enabled repository's mode, model and open pull requests with their verdicts.", input_schema: obj({}) },
  },
};
