// The module's tools on its worker connection `approval_carry`. Reads answer from its own rows (and the checker's live reads);
// `approval_carry_dismiss` is the module's one action: it records the request, and the module's own subscriber dismisses.
import { RepoInput, repoNumberArgs, text, z, type HostApi } from "@aidenhq/core-sdk";
import * as gh from "./checker.ts";
import { waitingForApp } from "./queue.ts";
import { bindingOf } from "./verdict.ts";
import { allRepos, DEFAULT_MODEL, readSetting, repoSetting, validate } from "./settings.ts";

const PrShape = { repo: z.string(), number: z.number().int().positive().optional() };
// `repo` may be a pull request's full address (then `number` may be left out).
const Pr = z.strictObject(PrShape).transform((a) => ({ ...a, ...repoNumberArgs(a) }));
const Head = z.strictObject({ ...PrShape, head: z.string().regex(/^[0-9a-f]{40}$/) }).transform((a) => ({ ...a, ...repoNumberArgs(a) }));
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

/** The board page's view: each enabled repo with its mode and model, and its open PRs with the verdict now stored for them. */
async function overview(_input: unknown, ctx: HostApi) {
  const setting = await readSetting(ctx);
  const repos = [];
  for (const [repo, s] of Object.entries(allRepos(setting.value))) {
    if (!s.enabled) continue;
    const prs = [];
    let missing = await waitingForApp(ctx.db.query, repo);
    let open: { number: number; head: string }[] = [];
    if (!missing) {
      try {
        open = await gh.openPrs(ctx, repo);
      } catch (err) {
        if (!(err instanceof gh.AppRequired)) throw err;
        missing = true;
      }
    }
    for (const p of open) {
      const v = (await ctx.db.query("select conclusion, reason, title, uncovered from verdicts where repo = $1 and number = $2 and head = $3 order by at desc limit 1", [repo, p.number, p.head])).rows[0];
      prs.push({ number: p.number, head: p.head, verdict: v ? { conclusion: v.conclusion, reason: text(v.reason), title: text(v.title), uncovered: z.array(z.coerce.number()).parse(v.uncovered) } : null });
    }
    repos.push({ repo, mode: s.mode, model: s.model, prs, needs_app: missing });
  }
  return { repos, problems: validate(setting.value) };
}

const Edit = z.strictObject({ repo: RepoInput, enabled: z.boolean().optional(), mode: z.enum(["observe", "enforce"]).optional(), model: z.string().optional(), remove: z.literal(true).optional() });
const Configure = z.strictObject({ edits: z.array(Edit).min(1) });

/** The one change to `settings.approval_carry`: every edit applied together to the saved setting at its revision. The owner's page only proposes it (the Board's Save applies it); an agent never changes it. */
async function configure(input: unknown, ctx: HostApi) {
  if (ctx.call.ref) throw new Error("only the owner changes approval carry-forward, on its page");
  const { edits } = Configure.parse(input);
  const { value, rev } = await readSetting(ctx);
  const raw = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  const repos = { ...allRepos(raw) };
  const changes: string[] = [];
  for (const a of edits) {
    const name = own(a.repo);
    const before = JSON.stringify(repos[name]);
    if (a.remove) delete repos[name];
    else repos[name] = { enabled: a.enabled ?? repos[name]?.enabled ?? true, mode: a.mode ?? repos[name]?.mode ?? "observe", model: a.model ?? repos[name]?.model ?? DEFAULT_MODEL };
    if (JSON.stringify(repos[name]) !== before) changes.push(`${a.remove ? "stop" : "set"} ${name}`);
  }
  const next = { repos };
  const bad = validate(next);
  if (bad.length) throw new Error(`that wouldn't work: ${bad.join("; ")}`);
  const same = JSON.stringify(next) === JSON.stringify({ repos: allRepos(raw) });
  return { changes: same ? ["no changes"] : changes, _aidenhq: { settings_change: same ? [] : [{ kind: "setting", key: "approval_carry", value: next, base: rev }] } };
}

export const approvalCarryTools = { approval_carry_status: status, approval_carry_verify: verify, approval_carry_dismiss: dismiss, approval_carry_overview: overview, approval_carry_configure: configure };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const PR = { repo: { type: "string", description: "owner/name, or the pull request's full address (https://github.com/owner/name/pull/12)" }, number: { type: "integer", description: "the pull request's number; optional when repo is its full address" } };
export const DECLARED = {
  approval_carry: {
    approval_carry_status: { description: "A pull request's current approval verdict: pass or fail, why, and how each approval stands against the current head.", input_schema: obj(PR, ["repo"]) },
    approval_carry_verify: { description: "Whether the pull request's approval check passes for exactly this head as it stands now (read right before a merge or an enqueue). A check that no longer matches the pull request answers false and is judged again.", input_schema: obj({ ...PR, head: { type: "string" } }, ["repo", "head"]) },
    approval_carry_dismiss: { description: "Dismiss the approvals the failing check could not carry to this head and ask their reviewers again; GitHub's own approval and code-owner rules then ask for a fresh review. Enforce mode only, and only while the check fails for approvals it could not carry.", input_schema: obj({ ...PR, head: { type: "string" } }, ["repo", "head"]) },
    approval_carry_configure: { description: "Turn approval carry-forward on or off for repositories, switch them between observe and enforce, or set their models, several repositories in one call: { edits: [{ repo, enabled?, mode?, model?, remove? }] }. The owner's page only proposes it: Save applies it. Agents never change it.", input_schema: obj({ edits: { type: "array", minItems: 1, items: obj({ repo: { type: "string", description: "owner/name or the repository's GitHub address" }, enabled: { type: "boolean" }, mode: { enum: ["observe", "enforce"] }, model: { type: "string" }, remove: { type: "boolean" } }, ["repo"]) } }, ["edits"]) },
    approval_carry_overview: { description: "The board page's view: each enabled repository's mode, model and open pull requests with their verdicts.", input_schema: obj({}) },
  },
};
