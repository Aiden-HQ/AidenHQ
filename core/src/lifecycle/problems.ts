import { createHash } from "node:crypto";
import { z } from "zod";
import { argsDigest } from "@aidenhq/core-sdk";
import { append, LOG_DAYS, pagedSince } from "../events/index.ts";
import { AGENT_FAILED, onceEvery, runCause, type WorkspaceId, log } from "../kinds/index.ts";
import { RunEndCode } from "../kinds/telemetry.ts";
import { CAP_REFUSAL } from "../policy/index.ts";
import { singleFlight } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { needSubject, signinPageKey, signinSubjects } from "../work/index.ts";
import { RECHECK_MS, reservedNameClaim, type Signin } from "../modhost/index.ts";
import type { ToolResult } from "../writes/index.ts";
import type { OwnerNotice } from "./review.ts";

// The kernel's own check after an update (owner, 2026-12-09: "if they face these issues, their Aiden creates issues on our
// repo"). For a day after a release opens, the update loop runs it; each problem it can see in its own tables becomes one
// `upgrade.problem` event, which the module that files product bugs (github: `github_product_issue`) turns into an issue or a
// comment on the issue carrying its fingerprint. What goes public is built here from a closed vocabulary: fixed text, the
// names of official modules, connections, settings and routines, and an official module's own load error. An enabled official
// module refused at load is filed; a local or third-party one (or one using an official name) is the install's own code, the
// fleet's incident or the owner's news (module-compat.ts), never filed. A local or third-party agent or routine is counted,
// never named. A problem whose latest filing outcome is terminal (or that never got one) is confirmed with GitHub before
// the owner is offered a link: an existing issue suppresses the link and marks the problem reported, a confirmed absence
// offers the prefilled new-issue link once with the cause, and an unconfirmed lookup logs an error and leaves the problem
// for a later pass; retryable spend-limit and unknown outcomes stay out of that fallback while the github module retries.
// A connection problem waits for two passes in a row before it is recorded: one pass can catch a transient status blip.
// A sign-in that was connected under the release before and needs connecting now is also the owner's alone to fix, whatever
// broke it: they are paged once per sign-in, on the subject an agent's access page uses, unless one already reached them.

const DAY_MS = 86_400_000;
/** Keep pre-migration rows whose filing outcome may still be in the event log. */
const EVENT_LOG_MS = LOG_DAYS * DAY_MS;
/** Matches the github module's seven-day cleanup of its recorded upgrade-problem retries. */
const RETRY_WINDOW_MS = 7 * DAY_MS;
/** How often the check runs while a release is in its first day. */
const PASS_MS = 10 * 60_000;
/** How long a recorded problem waits for its filer before the owner gets the link instead. */
const FILE_WAIT_MS = 5 * 60_000;
const SETTLE_MS = 30 * 60_000;
/** The digest revalidates held notices under its cursor and notice locks, so its probes get a shorter deadline. */
const REVALIDATE_PROBE_MS = 10_000;
/** The github module's `github_product_issue_status` accepts at most this many fingerprints per read. */
const ISSUE_BATCH = 20;
/** Failed or refused runs of one kind, in one module, since the release opened, that make a problem. */
const RUN_FAILURES = 5;
const LINES = 20;
const LINE_MAX = 300;
const LINK_MAX = 1_200;
const NOTICE_MAX = 3_800;
/** The subject that carries a notice's problems, so the digest re-checks them before it sends. */
const COVERAGE = "upgrade-problems:";
// Refusals that are the owner's settings or the run being replaced, not a defect.
// A run refused because its authority changed under it (a setting, a freeze) is the kernel working as meant, not a defect.
const NOT_A_DEFECT = new Set(["superseded", "spend_limit", "task_limit", "paused", "stale_authority"]);
/** The provider, its account or the network failed the run's last model call, whatever release made it; a refused `request` may be ours. */
const outside = (code: string, call: { outcome: unknown; provider: unknown }): boolean =>
  call.outcome === "quota" || call.outcome === "auth"
  // The Claude plan's calls read `transient` for any end of the harness they don't know.
  || (call.outcome === "transient" && call.provider !== "claude")
  // A sent call that got no answer, which the run named as its end: a stopped session's stand-in row is `ambiguous` too.
  || (call.outcome === "ambiguous" && code === "provider");

/** What product telemetry sends of a problem (lifecycle/telemetry.ts): literals and official names set where the problem is built, never read back from its text. */
type ProblemTel = { check: "module" | "settings" | "connection" | "schedule" | "runs"; module: string; subject: string | null; run_end: "failed" | "harness_failed" | "refused" | null };
type Problem = { fingerprint: string; module: string; title: string; check: string; lines: string[]; tel: ProblemTel; /** The connections a connection problem stands for; a tier's fingerprint groups several. */ connections?: string[]; /** The line each of those connections contributes, so a confirmed group reports only the connections both passes saw. */ connectionLines?: { name: string; line: string }[] };
/** The event's body: everything a filer needs, already public-safe. */
type ProblemBody = { fingerprint: string; module: string; title: string; text: string; reproduction: string; log: string; release: string; product: string; modules: string[]; local: number; thirdParty: number; baseline: string[]; tel: ProblemTel };
// `baseline` (the release's own pre-update connections, as name digests) and the module inventory are kept from the pass that
// recorded the problem: a later release's baseline or module versions must not be read back into this release's reports.
const Body = z.object({
  fingerprint: z.string(),
  title: z.string(),
  text: z.string(),
  reproduction: z.string(),
  product: z.string(),
  baseline: z.array(z.string()).optional(),
  modules: z.array(z.string()).optional(),
  local: z.number().optional(),
  thirdParty: z.number().optional(),
});
const FilingBody = z.object({
  fingerprint: z.string(),
  module: z.string(),
  title: z.string(),
  text: z.string(),
  reproduction: z.string(),
  log: z.string(),
  product: z.string(),
}).loose();
const filingDigest = (raw: unknown): string | undefined => {
  const body = FilingBody.safeParse(raw);
  if (!body.success) return undefined;
  const b = body.data;
  return argsDigest({ fingerprint: b.fingerprint, title: b.title, body: b.text, upstream: true, evidence: { module: b.module, version: b.product, reproduction: b.reproduction, log: b.log } });
};
type NoticeBody = Pick<ProblemBody, "fingerprint" | "title" | "text" | "reproduction">;
const CallOutcome = z.object({
  outcome: z.string().optional(),
  code: z.unknown().optional(),
  why: z.unknown().optional(),
  error: z.unknown().optional(),
}).loose();
type CallOutcome = z.infer<typeof CallOutcome>;
type NoticeProblem = { body: NoticeBody; cause: string };
/** The product repo's issues carrying each fingerprint (open or closed), as the github module's status read returns them. */
const IssueHits = z.object({
  issues: z.array(z.object({
    fingerprint: z.string(),
    requested: z.string().optional(),
    number: z.number().int().positive(),
    url: z.string().optional(),
    state: z.string(),
    state_reason: z.string().nullable().optional(),
  })),
  unresolved: z.array(z.object({ fingerprint: z.string(), why: z.string() })).optional(),
});
type IssueHit = z.infer<typeof IssueHits>["issues"][number];
/** What the product repo says about one fingerprint: a marker-verified issue, confirmed absent, unconfirmed, or not asked (a documented precondition). */
type IssueStatus = { kind: "found"; issue: IssueHit } | { kind: "absent" } | { kind: "unknown" } | { kind: "skip" };
type IssueStatusLookup = (fingerprints: string[], o?: { timeoutMs?: number }) => Promise<ToolResult>;
const parsedOutcome = (raw: unknown): CallOutcome | undefined => {
  const parsed = CallOutcome.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
};
const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const outcomeCode = (outcome: CallOutcome | undefined) => textOf(outcome?.code);
const outcomeWhy = (outcome: CallOutcome | undefined) => textOf(outcome?.why) ?? textOf(outcome?.error);
// Before outcomes carried a code, a spend-limit refusal named the cap only in its text.
const SPEND_LIMIT_WHY = "the install's spend limit is reached";
const retryPendingOutcome = (outcome: CallOutcome | undefined) =>
  outcome?.outcome === "unknown" ||
  (outcome?.outcome === "refused" &&
    (outcomeCode(outcome) === "spend_limit" || (outcomeCode(outcome) === undefined && textOf(outcome?.why) === SPEND_LIMIT_WHY)));
const retryFresh = (at: unknown, now: Date) => {
  const parsed = at instanceof Date ? at : new Date(String(at ?? ""));
  return Number.isFinite(parsed.getTime()) && now.getTime() - parsed.getTime() < RETRY_WINDOW_MS;
};
/** A connection's name as kept on a recorded problem: a local module's connection is never named in the event feed. */
const nameKey = (name: string) => createHash("sha256").update(name).digest("hex");

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const fp = (...parts: string[]) => `product-bug:upgrade-${parts.map(slug).filter(Boolean).join("-")}`;
const cut = (s: string) => (s.length > LINE_MAX ? `${s.slice(0, LINE_MAX - 1)}…` : s);
type Tier = "official" | "local" | "third-party";
const Tiers = z.enum(["official", "local", "third-party"]);

const outcomeCause = (outcome: CallOutcome | undefined): string | undefined => {
  if (!outcome?.outcome) return undefined;
  const code = outcomeCode(outcome);
  const why = outcomeWhy(outcome);
  if (outcome.outcome === "refused") return cut(`GitHub refused the filing${code || why ? ` (${[code, why].filter(Boolean).join(": ")})` : ""}`);
  if (outcome.outcome === "failed") return cut(`the last filing attempt failed${why ? `: ${why}` : ""}`);
  if (outcome.outcome === "unknown") return "the last filing attempt's outcome is unknown";
  return cut(`the last filing attempt ended ${outcome.outcome}${code || why ? ` (${[code, why].filter(Boolean).join(": ")})` : ""}`);
};

/** An official module's own load error with any quoted text taken out (a setting's value can sit in quotes). */
const loadError = (why: string) => cut(why.replace(/"[^"]*"|`[^`]*`|'[^']*'/g, "…"));

/** A problem per subject, its lines merged: the same fingerprint seen twice (two rows of one module) is one report. */
function group(items: { key: string; module: string; title: string; check: string; line: string; tel: ProblemTel; connection?: string }[]): Problem[] {
  const out = new Map<string, Problem>();
  for (const i of items) {
    const p = out.get(i.key) ?? { fingerprint: i.key, module: i.module, title: i.title, check: i.check, lines: [], tel: i.tel };
    if (!p.lines.includes(i.line)) p.lines.push(i.line);
    if (i.connection !== undefined) {
      if (!p.connections?.includes(i.connection)) (p.connections ??= []).push(i.connection);
      (p.connectionLines ??= []).push({ name: i.connection, line: i.line });
    }
    out.set(i.key, p);
  }
  return [...out.values()].map((p) => ({ ...p, lines: p.lines.length > LINES ? [...p.lines.slice(0, LINES), `and ${p.lines.length - LINES} more`] : p.lines }));
}

type Q = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
type ProblemSet = { problems: Problem[]; unsettled: Set<string> };

/**
 * Enabled official modules refused at load: their code is the product's, so the error is filed. An official name a local or
 * third-party folder claims is that folder's problem instead (its reason names the folder), told to the owner, never filed.
 */
async function refusedModules(q: Q, ws: WorkspaceId): Promise<Problem[]> {
  const rows = await q("select name, why from core.modules where workspace_id = $1 and enabled and state = 'refused' and tier = 'official' order by name", [ws]);
  return group(rows.filter((r) => reservedNameClaim(String(r.why ?? "")) === undefined).map((r) => {
    const name = String(r.name);
    return { key: fp("module", name), module: name, title: `Upgrade: the ${name} module is refused at load`, check: "the loaded modules (core.modules) after the update", line: loadError(String(r.why)), tel: { check: "module", module: name, subject: name, run_end: null } };
  }));
}

/**
 * A module's settings the catalog left out (a secret-looking key, an undeclared writer tool, a key another module declares).
 * An official module's error is filed, with any other module's name in it that is not official taken out; the other
 * tiers' are only counted.
 */
function settingErrors(errors: DeclError[], tiers: Map<string, Tier>): Problem[] {
  const official = errors.filter((e) => tiers.get(e.module) === "official");
  const others = new Set(errors.filter((e) => tiers.get(e.module) !== "official").map((e) => e.module));
  const scrub = (e: DeclError) => (e.others ?? []).filter((n) => tiers.get(n) !== "official").reduce((w, n) => w.split(`both ${n} and ${e.module}`).join(`both another module and ${e.module}`), e.why);
  return group([
    ...official.map((e) => ({ key: fp("settings", e.module), module: e.module, title: `Upgrade: the ${e.module} module's settings are left out`, check: "the settings catalog the loaded modules' declarations build", line: loadError(scrub(e)), tel: { check: "settings" as const, module: e.module, subject: e.module, run_end: null } })),
    ...(others.size ? [{ key: fp("settings", "local"), module: "kernel", title: "Upgrade: a local module's settings are left out", check: "the settings catalog the loaded modules' declarations build", line: `${others.size} local or third-party ${others.size === 1 ? "module declares" : "modules declare"} settings the catalog leaves out`, tel: { check: "settings" as const, module: "kernel", subject: "local", run_end: null } }] : []),
  ]);
}

/** A connection connected when the last release last looked (`before`, the baseline) and not connected now. */
async function brokenConnections(q: Q, ws: WorkspaceId, before: string[], o: { check?: Signin["check"]; only?: ReadonlySet<string>; timeoutMs?: number } = {}): Promise<ProblemSet> {
  const rows = await q(
    `select c.name, c.status, m.tier, c.module, exists (select 1 from core.added_connections a where a.workspace_id = c.workspace_id and a.name = c.name) as added from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module
      where c.workspace_id = $1 and c.status in ('problem', 'needs_connect') and not c.optional and m.enabled and m.state = 'loaded' and c.name = any($2) order by c.name`,
    [ws, before],
  );
  const unsettled = new Set<string>();
  // Probes run together, each self-only and bounded, so one slow vendor or a lender's check never decides another row.
  const checked = await Promise.all(rows.map(async (r): Promise<Record<string, unknown> | undefined> => {
    const key = fp("connection", r.tier === "official" ? String(r.name) : String(r.tier));
    if (o.only !== undefined && !o.only.has(key)) return undefined;
    const name = String(r.name);
    let status = String(r.status);
    if (o.check) {
      let live: SigninCheck | undefined;
      try {
        live = await o.check(name, { selfOnly: true, timeoutMs: o.timeoutMs ?? RECHECK_MS });
      } catch (err) {
        log("error", "upgrade check", `checking ${name}'s connection failed`, err);
      }
      if (!live) {
        unsettled.add(key);
        return undefined;
      }
      const current = (await q("select status from core.connections where workspace_id = $1 and name = $2", [ws, name]))[0];
      const broken = current?.status === "problem" || current?.status === "needs_connect";
      if (live.ok) {
        if (broken) unsettled.add(key);
        return undefined;
      }
      if (live.outage || live.waiting) {
        unsettled.add(key);
        return undefined;
      }
      if (!broken) return undefined;
      status = String(current?.status);
    }
    return { ...r, status };
  }));
  const kept: typeof rows = checked.filter((r): r is Record<string, unknown> => r !== undefined);
  return {
    problems: group(kept.map((r) => {
      const official = r.tier === "official";
      const name = official ? String(r.name) : String(r.tier);
      return { key: fp("connection", name), module: official ? String(r.module) : "kernel", title: `Upgrade: the ${official ? `${name} connection` : `a ${name} module's connection`} stopped working`, check: "the connections connected under the release before (core.upgrade_baseline) against their status now", line: `${official ? name : "a connection"}: connected before the update, ${String(r.status).replace("_", " ")} after it`, tel: { check: "connection", module: official ? String(r.module) : "kernel", subject: official && r.added !== true ? name : "local", run_end: null }, connection: String(r.name) };
    })),
    unsettled,
  };
}

/** A schedule that should run (not paused, its agent on, its needed connections connected) whose next slot passed two hours ago. */
async function stuckSchedules(q: Q, ws: WorkspaceId, now: Date): Promise<Problem[]> {
  const rows = await q(
    `select s.key, s.module, m.tier from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       left join core.modules m on m.workspace_id = s.workspace_id and m.name = s.module
      where s.workspace_id = $1 and not s.paused and a.enabled and s.cron is not null and s.next_at < $2
        and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))
      order by s.key`,
    [ws, new Date(now.getTime() - 2 * 3_600_000)],
  );
  return group(rows.map((r) => {
    const official = r.tier === "official";
    const m = official ? String(r.module) : "local";
    return { key: fp("schedule-stuck", m), module: official ? m : "kernel", title: `Upgrade: ${official ? `${m}'s` : "a local"} repeating tasks stopped running`, check: "each schedule that should run (not paused, agent on, needs connected) and its next slot (core.schedules.next_at)", line: official ? `${String(r.key)}: its next slot is more than two hours past` : "a local routine's next slot is more than two hours past", tel: { check: "schedule", module: official ? m : "kernel", subject: official ? m : "local", run_end: null } };
  }));
}

/** Five or more failed or refused runs of one kind in one module since the release opened; an end the machinery made, or a model
 *  provider or network that failed the run's last call, is no run's failure. */
async function failedRuns(q: Q, ws: WorkspaceId, opened: Date): Promise<Problem[]> {
  // The last call counts even when nothing says how it ended: an older failure it retried did not end the run.
  const rows = await q(
    `select a.module, m.tier, t.state, t.why, t.outcome->>'code' as outcome_code, lc.outcome as call_outcome, lc.http_status as call_status, lc.provider as call_provider, count(*)::int as n from core.attempts t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.agent_id
       left join core.modules m on m.workspace_id = t.workspace_id and m.name = a.module
       left join lateral (select s.outcome, s.http_status, s.provider from core.spend s where s.workspace_id = t.workspace_id and s.attempt_id = t.id and (s.parent_id is not null or s.component is distinct from 'sandbox')
                           order by s.at desc limit 1) lc on true
      where t.workspace_id = $1 and (t.state = 'refused' or ${AGENT_FAILED("t")}) and t.started_at >= $2 group by 1, 2, 3, 4, 5, 6, 7, 8`,
    [ws, opened],
  );
  const counts = new Map<string, { module: string; official: boolean; code: string; n: number; causes: Map<string, number> }>();
  for (const r of rows) {
    const why = String(r.why ?? "");
    const outcome = String(r.outcome_code ?? "");
    // A refusal's why is the kernel's own code; a spend-cap stop is the setting working, not a defect; the rest of a
    // failure's text is not told, only that the harness or the run failed.
    const code = r.state === "refused"
      ? (/^[a-z][a-z_]{2,40}$/.test(why) ? why : "refused")
      : outcome === "spend_limit" || outcome === "task_limit" ? outcome
      : why.startsWith(CAP_REFUSAL) ? "task_limit"
      : outcome === "harness_failed" || /^harness_failed\b/.test(why) ? "harness_failed"
      : "failed";
    if (NOT_A_DEFECT.has(code) || why === "stopped by the owner") continue;
    const call = { outcome: r.call_outcome, status: r.call_status, provider: r.call_provider };
    const cause = r.state === "refused" ? null : runCause(outcome || null, String(r.state), call);
    if (cause?.startsWith("model_") && outside(outcome, call)) continue;
    const official = r.tier === "official";
    // Counted per real module; a local or third-party one is named only by its tier once it passes the threshold.
    const k = `${String(r.module)}\0${code}`;
    const c = counts.get(k) ?? { module: official ? String(r.module) : "local", official, code, n: 0, causes: new Map() };
    c.n += Number(r.n);
    // The cause, or the run's own end code where no cause names it: both closed vocabularies, never the failure's text.
    const named = cause === "other" ? RunEndCode.catch("failed").parse(outcome) : cause;
    if (named && named !== code) c.causes.set(named, (c.causes.get(named) ?? 0) + Number(r.n));
    counts.set(k, c);
  }
  return group([...counts.values()].filter((c) => c.n >= RUN_FAILURES).map((c) => ({
    key: fp("runs", c.module, c.code), module: c.official ? c.module : "kernel",
    title: `Upgrade: ${c.official ? `${c.module}'s` : "a local module's"} runs keep ending ${c.code}`,
    check: "the runs (core.attempts) since the release opened, by module and how they ended",
    line: `${c.official ? "" : "a local module: "}${c.n} runs ended ${c.code} since the update${c.causes.size ? ` (${[...c.causes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k}: ${n}`).join(", ")})` : ""}`,
    tel: { check: "runs", module: c.official ? c.module : "kernel", subject: c.official ? c.module : "local", run_end: c.code === "failed" || c.code === "harness_failed" ? c.code : "refused" },
  })));
}

/** What the filer posts and the owner's link carries: the problem, the release and the official modules it ran. */
function compose(p: Problem, o: { release: string; product: string; modules: string[]; local: number; thirdParty: number; baseline: string[] }): ProblemBody {
  const others = [o.local ? `${o.local} local` : "", o.thirdParty ? `${o.thirdParty} third-party` : ""].filter(Boolean).join(", ");
  const text = [
    `AidenHQ's own check found this after an update to release ${o.release} (product ${o.product.slice(0, 12)}). It reports what its tables show, not a person's guess.`,
    p.lines.map((l) => `- ${l}`).join("\n"),
    `**Modules on:** ${o.modules.join(", ") || "none"}${others ? ` (plus ${others} modules, not named)` : ""}`,
  ].join("\n\n");
  const reproduction = `1. Update an install running these modules to release ${o.release}.\n2. Read ${p.check}.\n3. Expected: nothing listed. Actual: the lines below.`;
  return { fingerprint: p.fingerprint, module: p.module, title: p.title, text, reproduction, log: p.lines.join("\n"), release: o.release, product: o.product, modules: o.modules, local: o.local, thirdParty: o.thirdParty, baseline: o.baseline, tel: p.tel };
}

/** Everything the check sees now. */
async function collectProblems(store: Store, ws: WorkspaceId, o: { opened: Date; now: Date; before: string[]; declErrors: DeclError[]; signinCheck?: Signin["check"] | undefined; only?: ReadonlySet<string> | undefined; timeoutMs?: number | undefined }): Promise<ProblemSet> {
  const q: Q = async (sql, params) => (await store.pool.query(sql, params)).rows;
  const tiers = new Map((await q("select name, tier from core.modules where workspace_id = $1", [ws])).map((r) => [String(r.name), Tiers.parse(r.tier)]));
  // A connection is judged once the release has run half an hour: one still starting (an adapter being placed) is not broken.
  const settled = o.now.getTime() - o.opened.getTime() >= SETTLE_MS;
  const connections: ProblemSet = settled
    ? await brokenConnections(q, ws, o.before, {
        ...(o.signinCheck ? { check: o.signinCheck } : {}),
        ...(o.only !== undefined ? { only: o.only } : {}),
        ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      })
    : { problems: [], unsettled: new Set<string>() };
  return {
    problems: [...(await refusedModules(q, ws)), ...settingErrors(o.declErrors, tiers), ...connections.problems, ...(await stuckSchedules(q, ws, o.now)), ...(await failedRuns(q, ws, o.opened))],
    unsettled: connections.unsettled,
  };
}

/** A prefilled new-issue link for one problem, short enough to sit in a notice; it ends with the fingerprint the filer dedupes on. */
function issueLink(repo: string, b: Pick<ProblemBody, "fingerprint" | "title" | "text" | "reproduction">): string {
  const mark = `\n\nFingerprint: ${b.fingerprint}`;
  const url = (body: string) => `https://github.com/${repo}/issues/new?title=${encodeURIComponent(b.title)}&body=${encodeURIComponent(body + mark)}`;
  let body = `${b.text}\n\n**Reproduction**\n\n${b.reproduction}`;
  while (url(body).length > LINK_MAX && body.length > 0) body = body.slice(0, Math.max(0, body.length - 100)).replace(/[\ud800-\udbff]$/, "");
  return url(body);
}

type DeclError = { module: string; why: string; others?: string[] };
type SigninCheck = Awaited<ReturnType<Signin["check"]>>;
type ProblemDeps = {
  store: Store;
  ws: WorkspaceId;
  owner: OwnerNotice;
  repo(): string;
  now(): Date;
  /** Module settings the catalog left out (settings `catalogErrors`). */
  declErrors?(): DeclError[];
  /** A live check of a connection before recording it or paging about its sign-in; absent without a module host, where the stored row stands. */
  signinCheck?: Signin["check"] | undefined;
  /** A live read of the product repo's issues for the fingerprints (the github module's `github_product_issue_status` with `upstream`); absent, every lookup is `unknown`. */
  issueStatus?: IssueStatusLookup | undefined;
};

/** The connection fingerprints (and connection names) the previous pass saw broken, kept on core.upgrade_baseline. */
const Pending = z.object({ release: z.string(), fingerprints: z.array(z.string()), connections: z.array(z.string()) });

/**
 * The check, run from the update loop while a release is healthy. Single-flight; any error is logged and the next tick tries
 * again, so it never holds or fails the update.
 */
export function upgradeProblems(d: ProblemDeps) {
  const due = onceEvery(PASS_MS, () => d.now().getTime());
  const q = async (sql: string, params: unknown[]) => (await d.store.pool.query(sql, params)).rows;
  // A pre-migration row has no digest; an absent outcome only proves it was never filed while the event log would still
  // hold it, so recent rows count while older ones may have been filed before their outcome was pruned.
  const hasFiling = `(p.filing_digest is not null or p.at > $4 or exists (
    select 1 from events.log e
     where e.workspace_id = p.workspace_id and e.kind = 'call.outcome' and e.position > p.position
       and e.body->>'ref' = p.fingerprint and e.body->>'connection' = 'github' and e.body->>'tool' = 'github_product_issue'
  ))`;
  // The connection fingerprints (and the connections themselves, because a tier's fingerprint groups several) the previous
  // pass saw broken; a release change starts over, so a state carried in from an earlier release's day is never counted as
  // this release's confirmation. The sets are kept on core.upgrade_baseline too, so a kernel restart between passes keeps the
  // confirmation the day's last pass was owed.
  let seenRelease: string | undefined;
  let seenFingerprints = new Set<string>();
  let seenConnections = new Set<string>();
  async function pass(release: string, product: string): Promise<void> {
    const opened = (await q("select at from core_meta.reopened where release = $1", [release]))[0]?.at;
    if (!(opened instanceof Date)) return;
    if (seenRelease !== release) {
      // Tolerate the bad data an existing row can carry: `pending` is SQL NULL until the first pass writes it, and a partial
      // value must not abort every pass either. Falling back to no kept set just starts confirmation fresh.
      const kept = Pending.nullable().optional().safeParse((await q("select pending from core.upgrade_baseline where workspace_id = $1", [d.ws]))[0]?.pending);
      const same = kept.success && kept.data?.release === release ? kept.data : undefined;
      seenFingerprints = new Set(same?.fingerprints ?? []);
      seenConnections = new Set(same?.connections ?? []);
      // Only after the read: a query that throws must leave the next pass reloading the kept set rather than running empty.
      seenRelease = release;
    }
    const now = d.now();
    const { before, connected: connectedNow } = await baseline(release, opened);
    // After the first day nothing new is looked for; a problem found at its end is still told, and a connection the day's
    // last pass saw broken gets the one confirmation pass it was owed.
    const late = now.getTime() - opened.getTime() > DAY_MS;
    if (late && !seenConnections.size) return tell(release, now);
    const { problems: found } = await collectProblems(d.store, d.ws, { opened, now, before, declErrors: d.declErrors?.() ?? [], signinCheck: d.signinCheck });
    const broken = found.filter((p) => p.tel.check === "connection");
    const connections = new Set(broken.flatMap((p) => p.connections ?? []));
    const confirmed = found.flatMap((p) => {
      if (p.tel.check !== "connection") return late ? [] : [p];
      if (!seenFingerprints.has(p.fingerprint)) return [];
      // A tier's fingerprint groups several connections: report only the ones this pass and the one before both saw broken. A
      // connection that broke for the first time now must wait for its own next pass, not ride along on another's break.
      const kept = (p.connectionLines ?? []).filter((c) => seenConnections.has(c.name));
      if (!kept.length) return [];
      const lines = [...new Set(kept.map((c) => c.line))];
      return [{ ...p, connections: [...new Set(kept.map((c) => c.name))], lines: lines.length > LINES ? [...lines.slice(0, LINES), `and ${lines.length - LINES} more`] : lines }];
    });
    const nextFingerprints = late ? new Set<string>() : new Set(broken.map((p) => p.fingerprint));
    const nextConnections = late ? new Set<string>() : connections;
    if (confirmed.length) {
      // The baseline and the module inventory travel with each problem: a held notice is rebuilt from what this release saw,
      // never from a later release's baseline or the modules loaded when the digest happens to send.
      const ctx = { ...(await context(release, product)), baseline: before.map(nameKey) };
      await d.store.tx(async (tx) => {
        for (const problem of confirmed) {
          const scope = release;
          const body = compose(problem, ctx);
          const fresh = await tx.query("insert into core.upgrade_problems (workspace_id, scope, fingerprint, body, at, filing_digest) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [d.ws, scope, problem.fingerprint, JSON.stringify(body), now, filingDigest(body) ?? null]);
          if (!fresh.rowCount) continue;
          const e = await append(tx, d.ws, { source: "core", sourceId: `upgrade.problem:${scope}:${problem.fingerprint}`, kind: "upgrade.problem", actor: { kind: "system" }, body });
          if ("position" in e) await tx.query("update core.upgrade_problems set position = $4 where workspace_id = $1 and scope = $2 and fingerprint = $3", [d.ws, scope, problem.fingerprint, e.position.toString()]);
        }
      });
    }
    seenFingerprints = nextFingerprints;
    seenConnections = nextConnections;
    await q(
      `insert into core.upgrade_baseline (workspace_id, release, connected, before, pending) values ($1, $2, $3, $4, $5)
       on conflict (workspace_id) do update set pending = excluded.pending`,
      [d.ws, release, connectedNow, before, JSON.stringify({ release, fingerprints: [...seenFingerprints], connections: [...seenConnections] })],
    );
    if (late) return tell(release, now);
    if (now.getTime() - opened.getTime() >= SETTLE_MS) await lostSignIns(release, before, now);
    await tell(release, now);
  }
  /**
   * Each sign-in connected under the release before that needs connecting now: one alert while no page about it is queued or
   * delivered, and a later pass records a new one if the earlier send ended unknown. A connection that borrows another's
   * sign-in is told as its lender, so Slack and its user connection are one page. Skipped when the owner was already paged about
   * it (an agent's access page) since it last worked, or within the last day, for an optional extra (the fleet's, never the owner's), and for a connection the owner disconnected (its
   * last success cleared): that was their own word, not the update.
   */
  async function lostSignIns(release: string, before: string[], now: Date): Promise<void> {
    const check = d.signinCheck;
    const rows = await q(
      `select coalesce(c.transport->'auth'->>'credential', c.name) as signin, max(c.last_ok_at) as last_ok from core.connections c
         join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module
        where c.workspace_id = $1 and c.status = 'needs_connect' and not c.optional and c.last_ok_at is not null and m.enabled and m.state = 'loaded' and c.name = any($2) group by 1 order by 1`,
      [d.ws, before],
    );
    for (const r of rows) {
      const signin = String(r.signin);
      // A stored row is not proof after a wake: probe the sign-in live before paging. An outage or a reconnecting adapter skips
      // this pass; only a check that still leaves the sign-in signed out and its row `needs_connect` pages the owner.
      if (check) {
        let live: SigninCheck;
        try {
          live = await check(signin);
        } catch (err) {
          log("error", "upgrade check", `checking ${signin}'s sign-in failed`, err);
          continue;
        }
        if (live.ok || live.outage || live.waiting) continue;
        const current = (await q("select status from core.connections where workspace_id = $1 and name = $2", [d.ws, signin]))[0];
        if (current?.status !== "needs_connect") continue;
      }
      const subject = needSubject(signin);
      const since = new Date(Math.max(r.last_ok instanceof Date ? r.last_ok.getTime() : 0, now.getTime() - DAY_MS));
      // The check and the record are one transaction on the sign-in's lock, shared with an agent's access page: whichever gets
      // there first is the one page. The id carries this pass's instant, so a later pass can record again after an unknown send.
      const subjects = await signinSubjects(d.store.pool, d.ws, signin);
      const text = `${signin} stopped working after the update to ${release}: it was connected before and needs connecting again now. Only you can sign in: Connections → ${signin} → Connect.`;
      await d.owner.once(`connection-lost:${release}:${signin}:${now.toISOString()}`, text, "alert", subject, {
        lock: signinPageKey(d.ws, signin),
        want: async (tx) => !(await pagedSince(tx, d.ws, subjects, since)),
      });
    }
  }
  /**
   * The connections connected now, kept for the next release, and the set the release before left (`before`): read once
   * when this release first runs, then held for its day. A first run of the check has none.
   */
  const Baseline = z.object({ release: z.string(), connected: z.array(z.string()), before: z.array(z.string()) });
  const priorBaseline = async () => Baseline.optional().parse((await q("select release, connected, before from core.upgrade_baseline where workspace_id = $1", [d.ws]))[0]);
  // The first release the check runs on has no set kept: the connections whose last status before it opened said connected.
  async function firstConnected(opened: Date): Promise<string[]> {
    return (await q(
      `select name from (select distinct on (e.body->>'connection') e.body->>'connection' as name, e.body->>'status' as status from events.log e
         where e.workspace_id = $1 and e.kind = 'connection.status' and e.body ? 'status' and e.at < $2 order by e.body->>'connection', e.position desc) x where status = 'connected'`,
      [d.ws, opened],
    )).map((r) => String(r.name));
  }
  /** The connections connected under the release before this one, as the check compares them. */
  async function before(release: string, opened: Date): Promise<string[]> {
    const prior = await priorBaseline();
    return !prior ? firstConnected(opened) : prior.release === release ? prior.before : prior.connected;
  }
  async function baseline(release: string, opened: Date): Promise<{ before: string[]; connected: string[] }> {
    const connected = (await q("select name from core.connections where workspace_id = $1 and status = 'connected' order by name", [d.ws])).map((r) => String(r.name));
    const b = await before(release, opened);
    await q(
      `insert into core.upgrade_baseline (workspace_id, release, connected, before) values ($1, $2, $3, $4)
       on conflict (workspace_id) do update set release = excluded.release, connected = excluded.connected, before = excluded.before, at = now()`,
      [d.ws, release, connected, b],
    );
    return { before: b, connected };
  }
  /** The baseline the release's own problems were recorded with, as name digests; `undefined` for a notice older than this. */
  async function recordedBaseline(release: string): Promise<string[] | undefined> {
    const row = (await q("select body from core.upgrade_problems where workspace_id = $1 and scope = $2 order by at, fingerprint limit 1", [d.ws, release]))[0];
    const parsed = row === undefined ? undefined : Body.safeParse(row.body);
    if (!parsed || !parsed.success) return undefined;
    return parsed.data.baseline;
  }
  /** What a pass reads now, without writing the baseline: the digest revalidates a held notice the same way. */
  async function inputs(release: string): Promise<{ opened: Date; before: string[] } | undefined> {
    const opened = (await q("select at from core_meta.reopened where release = $1", [release]))[0]?.at;
    if (!(opened instanceof Date)) return undefined;
    // The baseline this release recorded with its problems is the one they were found against: another release overwriting
    // core.upgrade_baseline must never widen it to connections that were not connected before this one.
    const recorded = await recordedBaseline(release);
    if (recorded) {
      const keys = new Set(recorded);
      const names = (await q("select name from core.connections where workspace_id = $1 order by name", [d.ws])).map((r) => String(r.name));
      return { opened, before: names.filter((name) => keys.has(nameKey(name))) };
    }
    const prior = await priorBaseline();
    if (prior?.release === release) return { opened, before: prior.before };
    // A notice recorded before problems kept their baseline: rebuild the connections connected before its release from the
    // status events, never every connection there is now.
    return { opened, before: await firstConnected(opened) };
  }
  /** What the filer and the owner's link carry: the release, its product and the modules it ran. */
  async function context(release: string, product: string) {
    const mods = await q("select name, tier, version from core.modules where workspace_id = $1 and enabled and state = 'loaded' order by name", [d.ws]);
    return {
      release,
      product,
      modules: mods.filter((m) => m.tier === "official").map((m) => `${String(m.name)}@${String(m.version ?? "?")}`),
      local: mods.filter((m) => m.tier === "local").length,
      thirdParty: mods.filter((m) => m.tier === "third-party").length,
    };
  }
  /** The owner's text for a set of problems: the count, its cause, and one prefilled link each. */
  function noticeText(release: string, problems: NoticeProblem[]): string {
    const n = problems.length;
    const causes = [...new Set(problems.map((p) => p.cause))];
    const reason = causes.length === 1 ? ` (${causes[0]})` : "";
    const head = `AidenHQ found ${n === 1 ? "a problem" : `${n} problems`} after updating to ${release} and couldn't report ${n === 1 ? "it" : "them"} to the AidenHQ team itself${reason}. Open ${n === 1 ? "this link" : "each link"} to file ${n === 1 ? "it" : "them"}; nothing in it names you or this install:`;
    return problems.reduce((text, problem) => `${text}\n\n- ${causes.length > 1 ? `${problem.cause}: ` : ""}${issueLink(d.repo(), problem.body)}`, head);
  }

  /** A documented live precondition that keeps GitHub from filing at all, or undefined when it could file now. */
  async function missingPrecondition(): Promise<string | undefined> {
    if (!d.repo().trim()) return "no product repo is configured";
    const row = (await q(
      `select m.enabled, m.state, c.status
         from (select 1) one
         left join core.modules m on m.workspace_id = $1 and m.name = 'github'
         left join core.connections c on c.workspace_id = $1 and c.name = 'github'`,
      [d.ws],
    ))[0];
    if (row?.enabled !== true || row?.state !== "loaded") return "the GitHub module is off";
    if (row?.status === "problem") return "the GitHub connection has a problem";
    if (row?.status === "disabled") return "the GitHub connection is disabled";
    if (row?.status !== "connected") return "GitHub isn't connected here";
    return undefined;
  }
  /**
   * Whether GitHub already carries an issue for each fingerprint, on the repository the filing targets: `found` (the
   * open issue, else the latest closed one), `absent` when the read answered and none did, `unknown` when any part of
   * the batch could not be confirmed, `skip` when a documented precondition kept the lookup from running. An unknown is
   * never read as absent.
   */
  async function issueStatuses(fingerprints: string[], timeoutMs: number, skip: boolean): Promise<Map<string, IssueStatus>> {
    const out = new Map<string, IssueStatus>(fingerprints.map((fingerprint) => [fingerprint, { kind: "unknown" }]));
    if (!fingerprints.length) return out;
    if (skip) {
      for (const fingerprint of fingerprints) out.set(fingerprint, { kind: "skip" });
      return out;
    }
    const lookup = d.issueStatus;
    if (!lookup) {
      log("error", "upgrade check", `checking the product repo's issues for ${fingerprints.join(", ")} failed: no issue status read is wired`);
      return out;
    }
    const batches: string[][] = [];
    for (let i = 0; i < fingerprints.length; i += ISSUE_BATCH) batches.push(fingerprints.slice(i, i + ISSUE_BATCH));
    const answers = await Promise.all(batches.map(async (batch) => {
      try {
        return { batch, answer: await lookup(batch, { timeoutMs }) };
      } catch (err) {
        return { batch, err };
      }
    }));
    for (const got of answers) {
      const { batch } = got;
      const who = batch.join(", ");
      if ("err" in got) {
        log("error", "upgrade check", `checking the product repo's issues for ${who} failed`, got.err);
        continue;
      }
      const answer = got.answer;
      if (answer.kind !== "ok") {
        log("error", "upgrade check", `checking the product repo's issues for ${who} failed`, answer);
        continue;
      }
      const parsed = IssueHits.safeParse(answer.result);
      if (!parsed.success) {
        log("error", "upgrade check", `checking the product repo's issues for ${who} returned an unreadable answer`, parsed.error);
        continue;
      }
      const unresolved = new Map((parsed.data.unresolved ?? []).map((row) => [row.fingerprint, row.why]));
      for (const fingerprint of batch) {
        const why = unresolved.get(fingerprint);
        if (why !== undefined) {
          log("error", "upgrade check", `checking the product repo's issues for ${fingerprint} failed: ${why}`);
          continue;
        }
        const hits = parsed.data.issues.filter((issue) => (issue.requested ?? issue.fingerprint) === fingerprint);
        if (!hits.length) {
          out.set(fingerprint, { kind: "absent" });
          continue;
        }
        const issue = hits.find((hit) => hit.state === "open") ?? [...hits].sort((a, b) => b.number - a.number)[0];
        if (issue) out.set(fingerprint, { kind: "found", issue });
      }
    }
    return out;
  }
  /** A problem already carried by an issue upstream is reported there: no link is offered again, and the filing failure is logged with the issue. */
  async function markReported(scope: string, found: { fingerprint: string; issue: IssueHit; cause: string }[]): Promise<void> {
    if (!found.length) return;
    await d.store.pool.query(
      "update core.upgrade_problems set filed = true, told = true where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])",
      [d.ws, scope, found.map((row) => row.fingerprint)],
    );
    for (const row of found) {
      const state = row.issue.state_reason ? `${row.issue.state} (${row.issue.state_reason})` : row.issue.state;
      log("error", "upgrade check", `the product repo already has an issue for ${row.fingerprint} (#${row.issue.number}, ${state}); the filing failed: ${row.cause}`);
    }
  }
  async function githubRunning(): Promise<boolean> {
    return (await q("select 1 from core.modules where workspace_id = $1 and name = 'github' and enabled and state = 'loaded' limit 1", [d.ws])).length === 1;
  }
  async function liveFingerprints(scope: string, now: Date, only?: ReadonlySet<string>): Promise<Set<string> | undefined> {
    const current = await inputs(scope);
    if (!current) return undefined;
    const collected = await collectProblems(d.store, d.ws, { ...current, now, declErrors: d.declErrors?.() ?? [], signinCheck: d.signinCheck, ...(only !== undefined ? { only } : {}) });
    return new Set([...collected.problems.map((p) => p.fingerprint), ...collected.unsettled]);
  }
  async function observe<T extends { scope?: unknown; position?: unknown; fingerprint?: unknown; body?: unknown; filing_digest?: unknown; retry_seen?: unknown; filed?: unknown }>(rows: T[], now: Date) {
    const refs = rows.flatMap((row) => {
      const scope = row.scope == null ? undefined : String(row.scope);
      const position = row.position == null ? undefined : String(row.position);
      const fingerprint = row.fingerprint == null ? undefined : String(row.fingerprint);
      const digest = filingDigest(row.body);
      return scope !== undefined && position !== undefined && fingerprint !== undefined && digest !== undefined
        ? [{ scope, position, fingerprint, digest, stored: typeof row.filing_digest === "string" ? row.filing_digest : undefined }]
        : [];
    });
    const missingDigest = refs.filter((ref) => ref.stored === undefined);
    if (missingDigest.length) {
      await d.store.pool.query(
        `update core.upgrade_problems p set filing_digest = v.digest
           from unnest($2::text[], $3::text[], $4::text[]) v(scope, fingerprint, digest)
          where p.workspace_id = $1 and p.scope = v.scope and p.fingerprint = v.fingerprint and p.filing_digest is null`,
        [d.ws, missingDigest.map((r) => r.scope), missingDigest.map((r) => r.fingerprint), missingDigest.map((r) => r.digest)],
      );
    }
    const outcomes = refs.length
      ? await q(
          `select p.position as problem_position, lo.outcome_position, lo.outcome, lo.any_delivered,
                  (select min(e.at)
                     from events.log e
                    where e.workspace_id = $1 and e.kind = 'github.due'
                      and e.position > p.position::bigint
                      and e.source_id like 'sub:%:' || p.position || ':%') as queued_at
             from unnest($2::text[], $3::text[], $4::text[]) as p(position, fingerprint, digest)
             join lateral (
               select (array_agg(e.position order by e.position desc))[1] as outcome_position,
                      (array_agg(e.body order by e.position desc))[1] as outcome,
                      coalesce(bool_or(e.body->>'outcome' = 'delivered'), false) as any_delivered
                 from events.log e
                where e.workspace_id = $1 and e.kind = 'call.outcome'
                  and e.position > p.position::bigint
                  and e.body->>'ref' = p.fingerprint
                  and e.body->>'connection' = 'github'
                  and e.body->>'tool' = 'github_product_issue'
                  and (e.body->>'args_digest' is null or e.body->>'args_digest' = p.digest)
             ) lo on lo.outcome_position is not null`,
          [d.ws, refs.map((r) => r.position), refs.map((r) => r.fingerprint), refs.map((r) => r.digest)],
        )
      : [];
    const found = new Map(outcomes.map((row) => [String(row.problem_position), { position: String(row.outcome_position), body: row.outcome, queuedAt: row.queued_at, anyDelivered: row.any_delivered === true }]));
    const result = await classify(rows.map((row) => {
      const outcome = found.get(String(row.position));
      return { ...row, outcome_position: outcome?.position ?? null, outcome: outcome?.body ?? null, queued_at: outcome?.queuedAt ?? null, any_delivered: outcome?.anyDelivered ?? false };
    }), now);
    const filed = result.evaluated.filter((row) => row.delivered && row.filed !== true);
    if (filed.length) {
      await d.store.pool.query(
        "update core.upgrade_problems set filed = true where workspace_id = $1 and (scope, fingerprint) in (select * from unnest($2::text[], $3::text[]))",
        [d.ws, filed.map((row) => String(row.scope)), filed.map((row) => String(row.fingerprint))],
      );
    }
    const retry = result.evaluated.filter((row) => row.retry && row.retry_seen !== true);
    if (retry.length) {
      await d.store.pool.query(
        "update core.upgrade_problems set retry_seen = true where workspace_id = $1 and (scope, fingerprint) in (select * from unnest($2::text[], $3::text[]))",
        [d.ws, retry.map((row) => String(row.scope)), retry.map((row) => String(row.fingerprint))],
      );
    }
    return result;
  }
  async function classify<T extends Record<string, unknown>>(rows: T[], now: Date) {
    const evaluated = rows.map((row) => {
      const outcome = parsedOutcome(row.outcome);
      const delivered = row.filed === true || row.any_delivered === true;
      const retry = !delivered && retryPendingOutcome(outcome);
      // The module records the problem when it emits `github.due`; that event starts the module's seven-day queue window.
      return { ...row, outcome, retry, delivered, fresh: retry && retryFresh(row.queued_at ?? row.at, now) };
    });
    const active = evaluated.some((row) => row.retry && row.fresh) ? await githubRunning() : false;
    const pending = evaluated.filter((row) => !row.delivered && !(row.retry && row.fresh && active));
    return { evaluated, pending, active };
  }
  function causeOf(row: { outcome: CallOutcome | undefined; retry: boolean; fresh: boolean }, active: boolean, missing: string | undefined): string {
    if (row.retry && !row.fresh) return cut(`${outcomeCause(row.outcome) ?? "the last filing attempt failed"}; the 7-day retry window has ended`);
    if (row.retry && !active) return missing ?? "the filing cannot be retried";
    return outcomeCause(row.outcome) ?? missing ?? "the filing hasn't reported an outcome yet";
  }
  /** The release and problems a held notice covers; the digest passes them back to `revalidate`. */
  const coverage = (release: string, fingerprints: string[]): string => `${COVERAGE}${JSON.stringify([release, ...fingerprints])}`;
  function covered(subject: string | null): { release: string; fingerprints: string[] } | undefined {
    if (!subject?.startsWith(COVERAGE)) return undefined;
    try {
      const parts = z.array(z.string().min(1)).min(2).safeParse(JSON.parse(subject.slice(COVERAGE.length)));
      const release = parts.success ? parts.data[0] : undefined;
      return parts.success && release !== undefined ? { release, fingerprints: parts.data.slice(1) } : undefined;
    } catch {
      return undefined;
    }
  }
  /** The problems of a held notice that still stand: still seen now, and not filed after they were recorded. */
  async function revalidate(release: string, fingerprints: string[]): Promise<string | undefined> {
    const current = await inputs(release);
    if (!current || !fingerprints.length) return undefined;
    const now = d.now();
    const cover = new Set(fingerprints);
    const collected = await collectProblems(d.store, d.ws, { ...current, now, declErrors: d.declErrors?.() ?? [], signinCheck: d.signinCheck, only: cover, timeoutMs: REVALIDATE_PROBE_MS });
    const live = new Map(collected.problems.map((p) => [p.fingerprint, p]));
    const wanted = [...cover].filter((f) => live.has(f) || collected.unsettled.has(f));
    if (!wanted.length) return undefined;
    const rows = await q(
      `select p.scope, p.fingerprint, p.body, p.at, p.position, p.retry_seen, p.filing_digest, p.filed from core.upgrade_problems p
        where p.workspace_id = $1 and p.scope = $2 and p.fingerprint = any($3::text[]) and ${hasFiling}
        order by p.at, p.fingerprint`,
      [d.ws, release, wanted, new Date(now.getTime() - EVENT_LOG_MS)],
    );
    const { evaluated, pending, active } = await observe(rows, now);
    const dropped = evaluated.filter((row) => row.retry && row.fresh && active).map((row) => String(row.fingerprint));
    if (dropped.length) await d.store.pool.query("update core.upgrade_problems set told = false, notice_revision = notice_revision + 1 where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])", [d.ws, release, dropped]);
    if (!pending.length) return undefined;
    const needsMissing = pending.some((row) => outcomeCause(row.outcome) === undefined || (row.retry && row.fresh && !active));
    const precondition = await missingPrecondition();
    const missing = needsMissing ? (precondition ?? "the filing hasn't reported an outcome yet") : undefined;
    const statuses = await issueStatuses(pending.map((row) => String(row.fingerprint)), REVALIDATE_PROBE_MS, precondition !== undefined);
    const found = pending.flatMap((row) => {
      const status = statuses.get(String(row.fingerprint));
      return status?.kind === "found" ? [{ fingerprint: String(row.fingerprint), issue: status.issue, cause: causeOf(row, active, missing) }] : [];
    });
    await markReported(release, found);
    const unknown = pending.filter((row) => statuses.get(String(row.fingerprint))?.kind === "unknown").map((row) => String(row.fingerprint));
    if (unknown.length) await d.store.pool.query("update core.upgrade_problems set told = false, notice_revision = notice_revision + 1 where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])", [d.ws, release, unknown]);
    const linked = pending.filter((row) => {
      const kind = statuses.get(String(row.fingerprint))?.kind;
      return kind === "absent" || kind === "skip";
    });
    const head = linked[0];
    if (!head) return undefined;
    const loaded = await context(release, Body.parse(head.body).product);
    // The report keeps the environment the release was recorded with (its product commit and module versions), while its lines
    // describe the problem now: a module added or upgraded before the digest must not be attributed to the original release.
    const environment = (stored: z.infer<typeof Body>) => ({
      release,
      product: stored.product,
      modules: stored.modules ?? loaded.modules,
      local: stored.local ?? loaded.local,
      thirdParty: stored.thirdParty ?? loaded.thirdParty,
      baseline: stored.baseline ?? [],
    });
    // The link describes the problem as it is now, not the lines it had when it was recorded.
    return noticeText(release, linked.map((r) => {
      const problem = live.get(String(r.fingerprint));
      const stored = Body.parse(r.body);
      return {
        body: problem ? compose(problem, environment(stored)) : stored,
        cause: causeOf(r, active, missing),
      };
    }));
  }
  /** A notice recorded before the coverage subject existed: its source names the release, its links the problems. */
  function legacyCovered(source: string, text: string): { release: string; fingerprints: string[] } | undefined {
    const head = "core:notice:upgrade-problems:";
    if (!source.startsWith(head)) return undefined;
    const release = source.slice(head.length).split(":")[0];
    const fingerprints = [...text.matchAll(/Fingerprint%3A%20(product-bug%3Aupgrade-[a-z0-9-]+)/g)].map((m) => (m[1] ?? "").replace(/%3A/g, ":"));
    return release && fingerprints.length ? { release, fingerprints } : undefined;
  }
  /** A held notice re-checked where the digest promotes it: its rebuilt text, `drop` when nothing in it stands, or undefined when it is not one. */
  async function revalidateNotice(notice: { subject: string | null; source: string; text: string }): Promise<{ text: string } | { drop: true } | undefined> {
    const cover = covered(notice.subject) ?? (notice.subject === null ? legacyCovered(notice.source, notice.text) : undefined);
    if (!cover) return undefined;
    const text = await revalidate(cover.release, cover.fingerprints);
    return text === undefined ? { drop: true } : { text };
  }
  /** Problems of this release nobody filed within a few minutes: the owner gets each as a link, once. */
  async function tellRelease(scope: string, now: Date): Promise<void> {
    const rows = await q(
      `select p.scope, p.fingerprint, p.body, p.at, p.position, p.notice_revision, p.retry_seen, p.filing_digest, p.filed from core.upgrade_problems p
        where p.workspace_id = $1 and p.scope = $2 and not p.told and p.at <= $3 and ${hasFiling}
       order by p.at, p.fingerprint`,
      [d.ws, scope, new Date(now.getTime() - FILE_WAIT_MS), new Date(now.getTime() - EVENT_LOG_MS)],
    );
    if (!rows.length) return;
    const { evaluated, pending, active } = await observe(rows, now);
    const filed = evaluated.filter((row) => row.delivered).map((row) => String(row.fingerprint));
    if (filed.length) await d.store.pool.query("update core.upgrade_problems set told = true, filed = true where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])", [d.ws, scope, filed]);
    const rechecked = pending.filter((row) => row.retry_seen === true || row.retry);
    const live = rechecked.length ? await liveFingerprints(scope, now, new Set(rechecked.map((row) => String(row.fingerprint)))) : undefined;
    if (rechecked.length && !live) return;
    const retired = live ? rechecked.filter((row) => !live.has(String(row.fingerprint))).map((row) => String(row.fingerprint)) : [];
    if (retired.length) await d.store.pool.query("update core.upgrade_problems set told = true where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])", [d.ws, scope, retired]);
    const visible = live ? pending.filter((row) => !(row.retry_seen === true || row.retry) || live.has(String(row.fingerprint))) : pending;
    if (!visible.length) return;
    const needsMissing = visible.some((row) => outcomeCause(row.outcome) === undefined || (row.retry && row.fresh && !active));
    const precondition = await missingPrecondition();
    const missing = needsMissing ? (precondition ?? "the filing hasn't reported an outcome yet") : undefined;
    const statuses = await issueStatuses(visible.map((row) => String(row.fingerprint)), RECHECK_MS, precondition !== undefined);
    const found = visible.flatMap((row) => {
      const status = statuses.get(String(row.fingerprint));
      return status?.kind === "found" ? [{ fingerprint: String(row.fingerprint), issue: status.issue, cause: causeOf(row, active, missing) }] : [];
    });
    await markReported(scope, found);
    const linked = visible.filter((row) => {
      const kind = statuses.get(String(row.fingerprint))?.kind;
      return kind === "absent" || kind === "skip";
    });
    if (!linked.length) return;
    const items = linked.map((row) => ({
      scope: String(row.scope),
      fingerprint: String(row.fingerprint),
      body: Body.parse(row.body),
      cause: causeOf(row, active, missing),
      noticeKey: `${row.outcome_position == null ? "" : `:${String(row.outcome_position)}`}${Number(row.notice_revision) > 0 ? `:r${String(row.notice_revision)}` : ""}`,
    }));
    // As many links as one notice holds; the rest in the next ones, all in this pass.
    for (let i = 0; i < items.length; ) {
      const shown: typeof items = [];
      for (const r of items.slice(i)) {
        const next = [...shown, r];
        // The subject carries the coverage to the digest, so it is bounded too.
        if (shown.length && (noticeText(scope, next).length > NOTICE_MAX || coverage(scope, next.map((x) => x.fingerprint)).length > 200)) break;
        shown.push(r);
      }
      i += shown.length;
      const id = createHash("sha256").update(shown.map((r) => `${r.scope}:${r.fingerprint}${r.noticeKey}`).join("\n")).digest("hex").slice(0, 16);
      await d.owner.once(`upgrade-problems:${scope}:${id}`, noticeText(scope, shown), undefined, coverage(scope, shown.map((r) => r.fingerprint)));
      await d.store.pool.query("update core.upgrade_problems set told = true where workspace_id = $1 and (scope, fingerprint) in (select * from unnest($2::text[], $3::text[]))", [d.ws, shown.map((r) => r.scope), shown.map((r) => r.fingerprint)]);
    }
  }
  async function tell(release: string, now: Date): Promise<void> {
    const scopes = await q("select distinct scope from core.upgrade_problems where workspace_id = $1 and not told order by scope", [d.ws]);
    for (const scope of new Set([release, ...scopes.map((row) => String(row.scope))])) await tellRelease(scope, now);
  }
  const passing = singleFlight(pass);
  return {
    /** One pass for the running, healthy release; a pass already running is not doubled. */
    async run(release: string, product: string): Promise<void> {
      if (passing.busy || !due()) return;
      await passing.run(release, product).catch((e: unknown) => log("error", "upgrade check", "pass failed", e));
    },
    /** Rebuilds a held notice from the state now, for the digest; `drop` when nothing in it still stands. */
    revalidateNotice,
  };
}
