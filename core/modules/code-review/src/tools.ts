// The module's tools. Reads answer from its rows; the writes are its own: a check's result and the post's outcome
// (granted to the PR reviewer), an answer to a finding, and the owner's dismissal.
import { text, type HostApi, isMap, numberedIntent, numberedRef, Refused, repoName, repoNumberArgs, REPO_EXAMPLE } from "@aidenhq/core-sdk";
import { authorKind, classify, factsOf, tooMany, TOO_MANY_FILES, type FileChange } from "../recipe/tiers.ts";
import { awaitsAdd, comboEfforts, entryOf, label, readConfig, type Entry } from "./config.ts";
import { answer, answeredWith, dismiss, FINDING_ID } from "./findings.ts";
import { verdict } from "./rubric.ts";
import { loadConfig } from "./settings.ts";
import { announce, headOf } from "./status.ts";
import { askPass } from "./delivery.ts";
import { factsFor, markDue, type Tx } from "./state.ts";
import { owe } from "./events.ts";

// `repo` is owner/name in any form people paste, or a pull request's address (then `number` may be left out).
function ref(a: unknown): { repo: string; number: number } {
  const at = repoNumberArgs(isMap(a) ? a : {});
  return { repo: at.repo.toLowerCase(), number: at.number };
}
const findingId = (a: unknown) => {
  const id = isMap(a) ? text(a.id) : "";
  if (!FINDING_ID.test(id)) throw new Refused("give the finding's id");
  return id;
};
const by = (ctx: HostApi) => (ctx.call.ref ? `agent ${ctx.call.ref.agent}` : "owner");

/** A finding's PR: named by `number` or a pull request address, else by an id that appears on exactly one PR of a plain repository. */
async function findingAt(a: unknown, ctx: HostApi): Promise<{ repo: string; number: number; id: string }> {
  const id = findingId(a);
  const given = isMap(a) ? a : {};
  const noNumber = given.number === undefined || given.number === null || given.number === "";
  if (!noNumber || numberedRef(given.repo)) return { ...ref(given), id };
  // A malformed pull request address (e.g. .../pull/08 or ...#ref) must not be read as its plain repository: the fallback
  // below could otherwise resolve or dismiss a finding on a different pull request of that repository.
  if (numberedIntent(given.repo)) throw new Refused("repo is not a valid pull request address: give owner/name with number, or a pull request's address (https://github.com/acme/api/pull/12)");
  const repo = typeof given.repo === "string" ? repoName(given.repo)?.toLowerCase() : undefined;
  if (!repo) return { ...ref(given), id };
  const { rows } = await ctx.db.query("select number from findings where repo = $1 and id = $2 order by number", [repo, id]);
  if (rows.length === 1) return { repo, number: Number(rows[0]?.number), id };
  if (rows.length > 1) throw new Refused(`finding ${id} is on several pull requests in ${repo}: give the pull request's number`);
  throw new Refused(`no matching finding ${id} on ${repo}: give the pull request's number`);
}

/** The verdict for a PR head: what the merge rule and the review status read. */
export async function gate(input: unknown, ctx: HostApi) {
  const at = ref(input);
  const head = isMap(input) ? text(input.head) : "";
  if (!/^[0-9a-f]{7,64}$/.test(head)) throw new Refused("give the head's sha");
  const cfg = await loadConfig(ctx);
  const entry: Entry | undefined = entryOf(cfg, at.repo);
  // A repo of the fleet's org is added to the setting on its first event: until then its PR waits for that, never passes unreviewed.
  if (!entry && awaitsAdd(cfg, at.repo)) return verdict({ watched: true, head, runs: [], open: [] });
  // A pure read: every state change marks its PR for the work pass, so nothing here schedules.
  return verdict(await ctx.db.tx((tx) => factsFor(tx, entry, at, head, cfg.errors)));
}

export const codeReviewConfig = async (_a: unknown, ctx: HostApi) => {
  const c = await loadConfig(ctx);
  return { repos: c.repos.map((r) => ({ repo: r.repo, preset: r.preset, repo_class: r.repo_class, drafts: r.drafts, forks: r.forks, tiers: r.tiers })), errors: c.errors, engines: comboEfforts() };
};

/** The reviews the gate runs on a change, for an Engineer's self-review: the tier of the change from its merge base (renames detected) and the mandatory combos of that tier. A repo nobody lists gets the defaults. */
export const codeReviewCombos = async (a: unknown, ctx: HostApi) => {
  const repo = (isMap(a) ? repoName(a.repo) : undefined)?.toLowerCase() ?? "";
  const base = isMap(a) ? text(a.base) : "";
  const given = isMap(a) && Array.isArray(a.files) ? a.files : undefined;
  if (!repo || !base || !given || given.length > TOO_MANY_FILES + 1) throw new Refused(`repo is a GitHub repository (for example ${REPO_EXAMPLE}), base a branch and files a list`);
  const files: FileChange[] = given.flatMap((f) => (isMap(f) && typeof f.path === "string" ? [{ path: f.path, ...(typeof f.previous === "string" ? { previous: f.previous } : {}), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 }] : []));
  const cfg = await loadConfig(ctx);
  const entry = entryOf(cfg, repo) ?? readConfig({ repos: [{ repo }] }).repos[0];
  if (!entry) throw new Refused("repo is owner/name");
  // The instance's own App opens an Engineer's PR: a member's.
  const c = files.length > TOO_MANY_FILES ? tooMany(files.length) : classify(factsOf(files, { author: authorKind("", "MEMBER"), base, repo_class: entry.repo_class }), entry.rules);
  const mandatory = (l: { engine: string; model: string; effort: string; mandatory: boolean }[]) => l.filter((x) => x.mandatory).map(({ engine, model, effort }) => ({ engine, model, effort }));
  return { tier: c.tier, ignore: entry.ignore, on_open: mandatory(entry.tiers[c.tier].on_open), on_push: mandatory(entry.tiers[c.tier].on_push) };
};

/** Every model a gating review of any watched repo or tier runs, the default entry's too: what an Engineer's box may call for its self-review (the op `review:models`). */
export async function reviewModels(ctx: HostApi): Promise<string[]> {
  const cfg = await loadConfig(ctx);
  const entries = [...cfg.repos, ...(readConfig({ repos: [{ repo: "owner/name" }] }).repos)];
  const out = new Set<string>();
  for (const e of entries) for (const t of Object.values(e.tiers)) for (const c of [...t.on_open, ...t.on_push]) if (c.mandatory) out.add(c.model);
  return [...out];
}

export type ReviewTarget = { engine: string; model: string };

/** Every combo any watched repo or tier runs, mandatory or not, the default entry's too: what the model canary probes on each engine's route (the op `review:targets`). */
export async function reviewTargets(ctx: HostApi): Promise<ReviewTarget[]> {
  const cfg = await loadConfig(ctx);
  const entries = [...cfg.repos, ...(readConfig({ repos: [{ repo: "owner/name" }] }).repos)];
  const out = new Map<string, ReviewTarget>();
  for (const e of entries) for (const t of Object.values(e.tiers)) for (const c of [...t.on_open, ...t.on_push]) out.set(`${c.engine}\u0000${c.model}`, { engine: c.engine, model: c.model });
  return [...out.values()];
}

export const codeReviewFindings = async (a: unknown, ctx: HostApi) => {
  const at = ref(a);
  // `run`: one recorded review's own findings, with the head it reviewed (what its post carries).
  const run = isMap(a) && typeof a.run === "string" ? a.run : undefined;
  if (run !== undefined) {
    const head = (await ctx.db.query("select head from runs where id = $1 and repo = $2 and number = $3 and receipt is not null", [run, at.repo, at.number])).rows[0]?.head;
    if (typeof head !== "string") throw new Refused(`no recorded review ${run} on ${at.repo}#${at.number}`);
    const { rows } = await ctx.db.query(
      "select rf.id, rf.severity, rf.path, rf.line, rf.title, rf.why, rf.evidence, f.outcome from run_findings rf join findings f on f.repo = $1 and f.number = $2 and f.id = rf.id where rf.run = $3 order by rf.id",
      [at.repo, at.number, run],
    );
    return { run, head, findings: rows };
  }
  const { rows } = await ctx.db.query("select id, severity, path, line, title, outcome, outcome_reason from findings where repo = $1 and number = $2 order by (outcome is null) desc, id", [at.repo, at.number]);
  return { findings: rows };
};

/**
 * A finding's outcome, closed in one transaction with what the PR's current head then owes: its PR marked due and its verdict
 * owed again, so the work pass (its next due event, else the tick) writes the head's status even when the wake below is lost.
 */
async function close(
  ctx: HostApi,
  at: { repo: string; number: number; id: string },
  closeIt: (tx: Tx) => Promise<boolean>,
  already?: (tx: Tx) => Promise<boolean>,
): Promise<void> {
  const head = await ctx.db.tx(async (tx) => {
    if (await closeIt(tx)) {
      const h = await headOf(tx, at);
      if (h) {
        await markDue(tx, at);
        await owe(tx, { repo: at.repo, number: at.number, head: h }, { verdict: true });
      }
      return h;
    }
    // A repeated resolve of the same answer is a no-op: the first close already queued its thread resolve and owed the head's verdict.
    if (already && (await already(tx))) return undefined;
    throw new Refused(`finding ${at.id} isn't open on ${at.repo}#${at.number}`);
  });
  // Only the wake: the obligation is already stored, so a lost event delays the status to the next pass, never loses it.
  if (head) await announce(ctx, { repo: at.repo, number: at.number, head }, `finding:${at.id}`).catch((e: unknown) => console.warn(`code-review: ${at.repo}#${at.number}'s status waits for the next pass: ${e instanceof Error ? e.message : String(e)}`));
}

/** An agent's answer to an open finding, stored with no GitHub write. */
export const codeReviewResolve = async (a: unknown, ctx: HostApi) => {
  const at = await findingAt(a, ctx);
  const w = { word: isMap(a) ? text(a.word) : "", reason: isMap(a) ? text(a.reason) : "" };
  await close(ctx, at, (tx) => answer(tx, at, w, by(ctx)), (tx) => answeredWith(tx, at, w));
  return { resolved: at.id };
};

export const codeReviewDismiss = async (a: unknown, ctx: HostApi) => {
  const at = await findingAt(a, ctx);
  await close(ctx, at, (tx) => dismiss(tx, at, isMap(a) ? text(a.reason) : "", by(ctx)));
  return { dismissed: at.id };
};
