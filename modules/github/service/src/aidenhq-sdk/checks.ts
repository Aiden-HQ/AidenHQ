// How GitHub check results are read: the one copy the merge gate and the PR watcher share. A rollup's contexts
// (check runs and commit statuses) become named checks; a skipped image scan on a PR that could change an image is not green.
type Json = any;

/** Code review's commit status: a mirror of its merge verdict for people and `gh pr checks`; never a second gate (the merge queue asks code review directly). */
export const CODE_REVIEW_STATUS = "aidenhq/review";
/** The aggregate check a repository's CI may end with (the product's ci.yml `ci-required`). */
export const GATE_CHECK = "ci-required";
/** The product's PR-metadata job: its title check (and the supply-chain checks), the one job an `edited` run still runs. */
export const POLICY_CHECK = "policy";

/** The conclusions a check run fails a head on: a re-run is the recovery for the transient ones. */
export const FAILING_CONCLUSIONS = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** The head's check rollup as a GraphQL selection: every field a reader here, the merge gate and the PR watcher use. */
export const ROLLUP_FIELDS = "statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { id databaseId name status conclusion startedAt completedAt checkSuite { workflowRun { databaseId } } } ... on StatusContext { context state description createdAt } } } }";
/** A PR's head rollup, as read with `commits(last: 1) { nodes { commit { ROLLUP_FIELDS } } }`. */
export const rollupOf = (pr: Json): Json => pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
/** A rollup node that is red: a completed check run with a failing conclusion, or a failed or errored status other than code review's mirror. */
export const isRedNode = (n: Json): boolean =>
  n.__typename === "CheckRun" ? n.status === "COMPLETED" && FAILING_CONCLUSIONS.has(String(n.conclusion ?? "")) : ["FAILURE", "ERROR"].includes(n.state) && n.context !== CODE_REVIEW_STATUS;

export const contextStatus = (n: Json): string | null | undefined => (n.__typename === "CheckRun" ? (n.status === "COMPLETED" ? n.conclusion : "PENDING") : n.state);

/** Which judgement a context is: a check run and a status context that share a name are different judgements, both counted. */
export const contextKind = (n: Json): "run" | "status" => (n.__typename === "CheckRun" ? "run" : n.__typename === "StatusContext" || n.state !== undefined ? "status" : "run");

const numOf = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const timeOf = (v: unknown): number | undefined => {
  const t = Date.parse(String(v ?? ""));
  return Number.isNaN(t) ? undefined : t;
};

/** A context's position in its name's history (higher is later): check run `databaseId`, else numeric `id`, else start/completion time; status `id`, else `createdAt`. Undefined when none, so nobody trusts a rollup's node order. */
export function contextRank(n: Json): number | undefined {
  if (contextKind(n) === "status") return numOf(n.id) ?? timeOf(n.createdAt ?? n.created_at);
  // A run's id is the authority; else its start (shared by every run of a name), never completion: a cancelled run finishes after its replacement starts.
  return numOf(n.databaseId ?? n.id) ?? timeOf(n.startedAt ?? n.started_at) ?? timeOf(n.completedAt ?? n.completed_at);
}

/** One judgement per name and kind: the newest check run and the newest status of a name (a run and a status sharing a name both survive; the gate takes the worst). Entries without `rank` or `kind`, and ties on rank, all stay judgements so the worst counts, not whichever the rollup listed first. */
export function latestChecks<T extends { name?: string; kind?: "run" | "status"; rank?: number }>(checks: T[]): T[] {
  const out: T[] = [];
  const groups = new Map<string, { top: number; items: T[] }>();
  for (const c of checks) {
    if (!c.kind || c.rank === undefined) { out.push(c); continue; }
    const key = `${c.kind}\u0000${c.name ?? ""}`;
    const g = groups.get(key);
    if (!g) { groups.set(key, { top: c.rank, items: [c] }); continue; }
    if (c.rank > g.top) { g.top = c.rank; g.items = [c]; }
    else if (c.rank === g.top) g.items.push(c);
  }
  for (const g of groups.values()) out.push(...g.items);
  return out;
}

export type Check = { name: string; status: string | null | undefined; kind: "run" | "status"; rank?: number; ok: boolean; success: boolean; pending: boolean; skipped?: true; /** When it last reported: a run's completion, a status's creation. */ at?: string };

/** Every context in a rollup as a named check, advisory ones (code review's status) included; `ok` counts neutral and skipped as passed, `success` only success. A name's newest run is picked where it is judged (latestChecks). */
export function contextChecks(rollup: Json): Check[] {
  const pass = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
  return (rollup?.contexts?.nodes ?? [])
    .map((n: Json) => ({ name: n.name ?? n.context, status: contextStatus(n), kind: contextKind(n), ...(contextRank(n) !== undefined ? { rank: contextRank(n) } : {}), ...(n.completedAt ?? n.createdAt ? { at: String(n.completedAt ?? n.createdAt) } : {}) }))
    .filter((c: Json) => c.name)
    .map((c: Json) => ({ ...c, ok: pass.has(c.status), success: c.status === "SUCCESS", pending: ["PENDING", "EXPECTED", "QUEUED", null, undefined].includes(c.status), ...(c.status === "SKIPPED" ? { skipped: true } : {}) }));
}

/** The named checks in a rollup without code review's status (contextChecks); a name's newest run is picked where it is judged (latestChecks). */
export function namedChecks(rollup: Json): Check[] {
  return contextChecks(rollup).filter((c) => c.name !== CODE_REVIEW_STATUS);
}

/** A check is the aggregate gate reporting it judged nothing: `ci-required` skipped (job `if`, as in an `edited` run) or cancelled before it started. GitHub counts a skip as a pass for branch protection; nothing here does. A suite's own skip is a real result. */
export const gateJudgedNothing = (c: { name?: string; status?: string | null }) => c.name === GATE_CHECK && ["SKIPPED", "CANCELLED"].includes(String(c.status ?? "").toUpperCase());

export const judgedSomething = (c: { status?: string | null }) => !["SKIPPED", "CANCELLED"].includes(String(c.status ?? "").toUpperCase());

/** Whether the head's newest aggregate report judged nothing (the `ci-required` an `edited` run posts, with a skip for every job it didn't run): those skips are newer than the run that tested the head and are no verdict. */
export function newestGateSkipped<T extends { name?: string; kind?: "run" | "status"; rank?: number; status?: string | null }>(checks: T[]): boolean {
  const runs = checks.filter((c) => c.name === GATE_CHECK && (c.kind ?? "run") === "run" && typeof c.rank === "number");
  const newest = runs.reduce<T | undefined>((a, b) => (a === undefined || (b.rank as number) > (a.rank as number) ? b : a), undefined);
  return newest !== undefined && gateJudgedNothing(newest);
}

/** The reports that judge a head: per name and kind, when the newest report is `skipped` and an older report of that name judged something, the skip is dropped (an `edited` run's skips must not read as green over a real failure). A name whose only report is a skip keeps it (the change didn't touch that suite); an unranked report is never dropped; `cancelled` is left alone (latestChecks reads it as a superseded run's red). */
export function judgedOnHead<T extends { name?: string; kind?: "run" | "status"; rank?: number; status?: string | null }>(checks: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const c of checks) {
    if (typeof c.rank !== "number") continue;
    const key = `${c.name ?? ""}\u0000${c.kind ?? "run"}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const drop = new Set<T>();
  for (const group of groups.values()) {
    const ranked = [...group].sort((a, b) => (b.rank as number) - (a.rank as number));
    if (String(ranked[0]?.status ?? "").toUpperCase() !== "SKIPPED") continue;
    // Drop the newest run of skips only when something older judged the name: then they are a later run's skips, not its result.
    const firstJudged = ranked.findIndex((c) => judgedSomething(c));
    if (firstJudged <= 0) continue;
    for (const c of ranked.slice(0, firstJudged)) drop.add(c);
  }
  return drop.size ? checks.filter((c) => !drop.has(c)) : checks;
}

const IMAGE_FILE = /(^|\/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$/i;
/** `image-scan` skipped on a PR that changes an image definition (or whose files weren't read): nothing was scanned. The newest report that judged the head decides (judgedOnHead). A truncated file list is answered on the pages read (paging is the caller's). Deleting an image definition is not a change: the workflow selects Dockerfiles from the head's tree, so no commit could unskip it. A missing `changeType` counts as a change (fail closed). */
export function skippedImageScan(pr: Json): boolean {
  const nodes = rollupOf(pr)?.contexts?.nodes ?? [];
  const scans = latestChecks(judgedOnHead(contextChecks({ contexts: { nodes } })).filter((c) => c.name === "image-scan"));
  if (!scans.some((c) => c.status === "SKIPPED")) return false;
  // No file list at all (ship's list read carries none) is no evidence: the full PR read answers instead.
  if (!Array.isArray(pr.files?.nodes)) return true;
  return pr.files.nodes.some((f: Json) => IMAGE_FILE.test(f.path ?? "") && f.changeType !== "DELETED");
}
