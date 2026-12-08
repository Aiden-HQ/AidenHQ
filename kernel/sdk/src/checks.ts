// How GitHub check results are read: the one copy the merge gate and the PR watcher share. A rollup's contexts
// (check runs and commit statuses) become named checks; a skipped image scan on a PR that could change an image is not green.
type Json = any;

/** Code review's commit status: a mirror of its merge verdict for people and `gh pr checks`; never a second gate (the merge queue asks code review directly). */
export const CODE_REVIEW_STATUS = "aidenhq/review";
/** The aggregate check a repository's CI may end with (the product's ci.yml `ci-required`). */
export const GATE_CHECK = "ci-required";
/** The aggregate gate's own spellings: its static name, its scheduled run's name, and the raw `name:` expression GitHub leaves on a run it cancelled. */
export const GATE_CHECK_NAMES: ReadonlySet<string> = new Set([GATE_CHECK, "nightly-required", "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'"]);
/** Whether a context's name is the aggregate gate in one of its spellings. */
export const isGateCheck = (name?: string | null): boolean => name !== null && name !== undefined && GATE_CHECK_NAMES.has(name);
/** The gate spellings a pull_request run posts: its static name, and the raw `name:` expression GitHub leaves on a run it cancelled before interpolating it. Never `nightly-required`, the scheduled run's name: a scheduled pass is not the PR's aggregate. This is what `withGate` and "is the PR's gate coming" test, where the gate must actually be the PR's own report. */
export const PR_GATE_NAMES: ReadonlySet<string> = new Set([GATE_CHECK, "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'"]);
export const isPrGateCheck = (name?: string | null): boolean => name !== null && name !== undefined && PR_GATE_NAMES.has(name);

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

/** A check is the aggregate gate reporting it judged nothing: the gate skipped or cancelled before it started, under any of its spellings. GitHub counts a skip as a pass for branch protection; nothing here does. A suite's own skip is a real result. */
export const gateJudgedNothing = (c: { name?: string; status?: string | null }) => isGateCheck(c.name) && ["SKIPPED", "CANCELLED"].includes(String(c.status ?? "").toUpperCase());

type Judged = { name?: string; kind?: "run" | "status"; rank?: number; skipped?: boolean; status?: string | null };
const isSkipped = (c: Judged): boolean => c.skipped === true || String(c.status ?? "").toUpperCase() === "SKIPPED";
const isCancelled = (c: Judged): boolean => String(c.status ?? "").toUpperCase() === "CANCELLED";

/** The contexts that judged a head: the gate's skipped or cancelled runs judged nothing (gateJudgedNothing), and a skip never replaces a real result of its name. A cancellation is no real result, so a newer skip over an older cancellation stands and the cancellation is no verdict; a name whose only run was cancelled keeps it (red, never pending). */
export function judgedChecks<T extends Judged>(checks: T[]): T[] {
  const real = new Set(checks.filter((c) => !isSkipped(c) && !isCancelled(c)).map((c) => c.name ?? ""));
  return checks.filter((c) => !gateJudgedNothing(c) && !(isSkipped(c) && real.has(c.name ?? "")));
}

/** Whether the aggregate gate on a head has a judged result: a gate whose newest context was skipped or cancelled, with no run replacing it, has none (the head is not green and not finished). */
export const gateJudged = (checks: { name?: string; status?: string | null }[]): boolean => !checks.some((c) => isGateCheck(c.name)) || checks.some((c) => isGateCheck(c.name) && !gateJudgedNothing(c));

const IMAGE_FILE = /(^|\/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$/i;
/** `image-scan` skipped on a PR that changes an image definition (or whose files weren't read): nothing was scanned. A truncated file list is answered on the pages read (paging is the caller's). Deleting an image definition is not a change: the workflow selects Dockerfiles from the head's tree, so no commit could unskip it. A missing `changeType` counts as a change (fail closed). */
export function skippedImageScan(pr: Json): boolean {
  const nodes = rollupOf(pr)?.contexts?.nodes ?? [];
  const reports = contextChecks({ contexts: { nodes } }).filter((c) => c.name === "image-scan");
  // A skip newer than a real scan (a run an earlier edit made, or a retarget) says nothing about the scan the head already has.
  const real = reports.filter((c) => c.status === "SUCCESS");
  const scans = latestChecks(real.length ? real : reports);
  if (!scans.some((c) => c.status === "SKIPPED")) return false;
  // No file list at all (ship's list read carries none) is no evidence: the full PR read answers instead.
  if (!Array.isArray(pr.files?.nodes)) return true;
  return pr.files.nodes.some((f: Json) => IMAGE_FILE.test(f.path ?? "") && f.changeType !== "DELETED");
}
