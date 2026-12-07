// The module's tools. Reads answer from its rows; the writes are its own: a check's result and the post's outcome
// (granted to the PR reviewer), an answer to a finding, and the owner's dismissal.
import { text, type HostApi } from "@aidenhq/core-sdk";
import { authorKind, classify, factsOf, tooMany, TOO_MANY_FILES, type FileChange } from "../recipe/tiers.ts";
import { CATALOG, described, detect, whyNot, type Mode } from "./catalog.ts";
import { ENGINES, label, readConfig, type Entry } from "./config.ts";
import { answer, dismiss, FINDING_ID, SLUG } from "./findings.ts";
import { verdict, waitsOn } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { announce, headOf } from "./status.ts";
import { startQueued } from "./runs.ts";
import { factsFor, runHead, settlePost } from "./state.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function config(ctx: HostApi) {
  return readConfig(await readSetting(ctx, "code_review"));
}
function ref(a: unknown): { repo: string; number: number } {
  const repo = isMap(a) ? text(a.repo).toLowerCase() : "";
  const number = isMap(a) ? a.number : undefined;
  if (!SLUG.test(repo) || typeof number !== "number" || !Number.isInteger(number)) throw new Error("give repo (owner/name) and number");
  return { repo, number };
}
const findingId = (a: unknown) => {
  const id = isMap(a) ? text(a.id) : "";
  if (!FINDING_ID.test(id)) throw new Error("give the finding's id");
  return id;
};
const by = (ctx: HostApi) => (ctx.call.ref ? `agent ${ctx.call.ref.agent}` : "owner");

/** The verdict for a PR head: what the merge rule and the review status read. */
export async function gate(input: unknown, ctx: HostApi) {
  const at = ref(input);
  // A run stranded before its check started (its worker stopped between the two) is started again here, as at every event.
  await startQueued(ctx);
  const head = isMap(input) ? text(input.head) : "";
  if (!/^[0-9a-f]{7,64}$/.test(head)) throw new Error("give the head's sha");
  const cfg = await config(ctx);
  const entry: Entry | undefined = cfg.repos.find((r) => r.repo === at.repo);
  const facts = await ctx.db.tx((tx) => factsFor(tx, entry, at, head, cfg.errors));
  // An opening review the head owes but nobody queued (a combo added since) is queued by announcing the head: the gate's advice, "it starts by itself", then holds.
  if (ctx.call.bound && facts.watched && facts.seen === head && facts.tier) {
    const missing = waitsOn(facts.tier.cfg, facts.rounds, facts.runs, head).missing;
    if (missing.length) await announce(ctx, { ...at, head }, `owed:${missing.map(label).join(",")}`);
  }
  return verdict(facts);
}

export const codeReviewConfig = async (_a: unknown, ctx: HostApi) => {
  const c = await config(ctx);
  return { repos: c.repos.map((r) => ({ repo: r.repo, preset: r.preset, repo_class: r.repo_class, drafts: r.drafts, forks: r.forks, tiers: r.tiers })), errors: c.errors, engines: Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.efforts])) };
};

/** The reviews the gate runs on a change, for an Engineer's self-review: the tier of the change from its merge base (renames detected) and the mandatory combos of that tier. A repo nobody lists gets the defaults. */
export const codeReviewCombos = async (a: unknown, ctx: HostApi) => {
  const repo = isMap(a) ? text(a.repo).toLowerCase() : "";
  const base = isMap(a) ? text(a.base) : "";
  const given = isMap(a) && Array.isArray(a.files) ? a.files : undefined;
  if (!SLUG.test(repo) || !base || !given || given.length > TOO_MANY_FILES + 1) throw new Error("repo is owner/name, base a branch and files a list");
  const files: FileChange[] = given.flatMap((f) => (isMap(f) && typeof f.path === "string" ? [{ path: f.path, ...(typeof f.previous === "string" ? { previous: f.previous } : {}), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 }] : []));
  const cfg = await config(ctx);
  const entry = cfg.repos.find((r) => r.repo === repo) ?? readConfig({ repos: [{ repo }] }).repos[0];
  if (!entry) throw new Error("repo is owner/name");
  // The instance's own App opens an Engineer's PR: a member's.
  const c = files.length > TOO_MANY_FILES ? tooMany(files.length) : classify(factsOf(files, { author: authorKind("", "MEMBER"), base, repo_class: entry.repo_class }), entry.rules);
  const mandatory = (l: { engine: string; model: string; effort: string; mandatory: boolean }[]) => l.filter((x) => x.mandatory).map(({ engine, model, effort }) => ({ engine, model, effort }));
  return { tier: c.tier, ignore: entry.ignore, on_open: mandatory(entry.tiers[c.tier].on_open), on_push: mandatory(entry.tiers[c.tier].on_push) };
};

/** Every ready-made reviewer a repo review may tick, in the board's words. */
export const codeReviewCatalog = async () => ({ options: CATALOG.map(described) });

/** The options a repo's paths fit, which are ticked by default and why each other one cannot run. */
export const codeReviewAvailable = async (a: unknown) => {
  const paths = isMap(a) && Array.isArray(a.paths) ? a.paths.filter((p): p is string => typeof p === "string") : undefined;
  if (!paths) throw new Error("give paths: the repo's file paths");
  const mode: Mode = isMap(a) && a.mode === "continuous" ? "continuous" : "one_off";
  const fit = detect(paths, CATALOG, mode);
  return { mode, available: fit.available.map(described), recommended: fit.recommended, unavailable: CATALOG.flatMap((o) => { const why = whyNot(o, paths, mode); return why ? [{ id: o.id, why }] : []; }) };
};

export const codeReviewFindings = async (a: unknown, ctx: HostApi) => {
  const at = ref(a);
  // `run`: one recorded review's own findings, with the head it reviewed (what its post carries).
  const run = isMap(a) && typeof a.run === "string" ? a.run : undefined;
  if (run !== undefined) {
    const head = (await ctx.db.query("select head from runs where id = $1 and repo = $2 and number = $3 and receipt is not null", [run, at.repo, at.number])).rows[0]?.head;
    if (typeof head !== "string") throw new Error(`no recorded review ${run} on ${at.repo}#${at.number}`);
    const { rows } = await ctx.db.query(
      "select rf.id, rf.severity, rf.path, rf.line, rf.title, rf.why, rf.evidence, f.outcome from run_findings rf join findings f on f.repo = $1 and f.number = $2 and f.id = rf.id where rf.run = $3 order by rf.id",
      [at.repo, at.number, run],
    );
    return { run, head, findings: rows };
  }
  const { rows } = await ctx.db.query("select id, severity, path, line, title, outcome, outcome_reason from findings where repo = $1 and number = $2 order by (outcome is null) desc, id", [at.repo, at.number]);
  return { findings: rows };
};

export const codeReviewGate = gate;

/** A run's state changed: its head's status may too. */
async function changed(ctx: HostApi, run: string, change: string): Promise<void> {
  const at = await ctx.db.tx((tx) => runHead(tx, run));
  if (at && at.number > 0) await announce(ctx, at, `${run}:${change}`);
}

export const codeReviewPosted = async (a: unknown, ctx: HostApi) => {
  const run = isMap(a) ? text(a.run) : "";
  const state = isMap(a) && a.state === "refused" ? "refused" : "posted";
  const out = await ctx.db.tx(async (tx) => (await settlePost(tx, run, state, isMap(a) ? text(a.why) || undefined : undefined), { run, state }));
  await changed(ctx, run, state);
  return out;
};

/** A finding's outcome changed: the PR's current head's status may too. */
async function answered(ctx: HostApi, at: { repo: string; number: number; id: string }): Promise<void> {
  const head = await ctx.db.tx((tx) => headOf(tx, at));
  if (head) await announce(ctx, { repo: at.repo, number: at.number, head }, `finding:${at.id}`);
}

/** An agent's answer to an open finding, stored with no GitHub write. */
export const codeReviewResolve = async (a: unknown, ctx: HostApi) => {
  const at = { ...ref(a), id: findingId(a) };
  const ok = await ctx.db.tx((tx) => answer(tx, at, { word: isMap(a) ? text(a.word) : "", reason: isMap(a) ? text(a.reason) : "" }, by(ctx)));
  if (!ok) throw new Error(`finding ${at.id} isn't open on ${at.repo}#${at.number}`);
  await answered(ctx, at);
  return { resolved: at.id };
};

export const codeReviewDismiss = async (a: unknown, ctx: HostApi) => {
  const at = { ...ref(a), id: findingId(a) };
  const ok = await ctx.db.tx((tx) => dismiss(tx, at, isMap(a) ? text(a.reason) : "", by(ctx)));
  if (!ok) throw new Error(`finding ${at.id} isn't open on ${at.repo}#${at.number}`);
  await answered(ctx, at);
  return { dismissed: at.id };
};
