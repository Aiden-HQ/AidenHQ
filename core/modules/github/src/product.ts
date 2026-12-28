import { createHash, createHmac, randomBytes } from "node:crypto";
import { isMap, numberedRef, z, type HostApi } from "@aidenhq/core-sdk";
import { noInstanceDetails, withoutInstanceDetails } from "@aidenhq/core-sdk/official";
import { HttpError, ISSUE_STATUS, isReopenBody, isReopenPatch, isReopenRequest, NAME, rawOf, Refused, reopenFor, reopenMatches, reopenPlan, request, type GitHub, type IssueStatus, type Reopen } from "./client.ts";
import { cutText, noSecrets, ownerTerms, productPublic, REPORT_MAX, scrubModule, scrubProblems, scrubText, withoutSecrets } from "./scrub.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// The product-bug pipeline: a report goes only to the owner's product repo (the
// github_product_repo setting), deduped by its normalised fingerprint, with owner data rewritten out (and anything the
// rewrite can't reach refused) before anything is sent. Who may file is the tool's grant.

const FINGERPRINT = z.string().min(1).max(299).describe("product-bug:<slug>: the component and the symptom, a few lowercase words. Lowercased and hyphenated before it is filed, so `product-bug:Runner_Rebase` is `product-bug:runner-rebase`");
/** `product-bug:` and the longest slug a fingerprint holds (the tool's schema). */
const MARK = "product-bug:";
const SLUG_MAX = 80;

/** The schema the tool accepted before this change: a slug that already matches it is left verbatim (a trailing hyphen
 *  included), so an issue filed under it still dedupes instead of opening a duplicate. */
const LEGACY = /^product-bug:[a-z0-9][a-z0-9-]{2,79}$/;
/** The fingerprint as the tool files it: lowercased, every run outside `[a-z0-9-]` one hyphen, ends trimmed. A report written
 *  as the fleet naturally writes one (`product-bug:Runner Rebase`, `product bug:Runner_Rebase asks`) normalises to the issue
 *  its lowercase-hyphenated form files; a report that already is one is left as it is, so a slug with two hyphens in a row
 *  keeps them, and one the old schema already accepted keeps its exact form (a trailing hyphen included). A slug longer than
 *  the schema's length is cut with a hash of its full form, so two long slugs that share their first `SLUG_MAX` characters
 *  stay distinct issues; one that cannot be normalised is refused. */
export function normaliseFingerprint(raw: string): string {
  const trimmed = raw.trim();
  if (LEGACY.test(trimmed)) return trimmed;
  const slug = trimmed.replace(/^product[ _-]*bug[ _-]*:?[ _-]*/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const capped = slug.length > SLUG_MAX ? `${slug.slice(0, SLUG_MAX - 9).replace(/-+$/, "")}-${createHash("sha256").update(slug).digest("hex").slice(0, 8)}` : slug;
  if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(capped)) throw new Refused(`fingerprint: expected product-bug:<slug> (the component and the symptom, a few words), got "${raw}": a slug is at least 3 characters of letters or digits`);
  return MARK + capped;
}

const COMMENTS_ON = z
  .string()
  .max(500)
  .describe("post this report as a comment on an existing issue instead of deduping or opening one: #600 for an issue on the product repo, owner/name#600 naming the product repo, or the issue's full address. The issue must be open on the product repo; its fingerprint is recorded in the comment so a later report with it dedupes here");
export const EVIDENCE = z
  .object({
    module: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).describe("the module the defect is in (kernel for the kernel)"),
    version: z.string().regex(/^(?:[0-9a-f]{7,40}|v?\d+(?:\.\d+){1,3})$/).describe("the product sha (instance.yaml product:, a bare 7-40 lowercase hex string) or the release tag it was seen at (such as v1.2.3), and nothing else: generation, pin date or other context goes in evidence.reproduction or the report body, not here"),
    reproduction: z.string().min(1).max(4000).describe("numbered steps, expected and actual"),
    log: z.string().min(1).max(8000).describe("the failing check, error text or log lines, trimmed to what matters"),
  })
  .strict();
const UPSTREAM = z.literal(true).describe("file on the repository this install's release came from (the product's own), whatever github_product_repo names: for a defect of the released product itself, such as the kernel's own upgrade check");
const REPORT = { fingerprint: FINGERPRINT, title: z.string().min(1).max(256), body: z.string().min(1).max(20_000), comments_on: COMMENTS_ON.optional(), upstream: UPSTREAM.optional(), evidence: EVIDENCE };
type Report = { fingerprint: string; title: string; body: string; comments_on?: string | undefined; upstream?: true | undefined; evidence: z.infer<typeof EVIDENCE> };

const Value = <S extends z.ZodType>(v: S) => z.object({ value: v.optional().catch(undefined) }).optional().catch(undefined);
const Settings = z.object({ github_product_repo: Value(z.string()), github_owner_terms: Value(z.array(z.string())), owner_name: Value(z.string()), owner_email: Value(z.string()) });

/** The product repo (owner/repo, when set and well formed) and the owner's terms the public-text scrub refuses, from the
 *  module's settings and the owner's core settings. */
async function settingsOf(ctx: HostApi): Promise<{ repo?: [string, string]; terms: string[] }> {
  const got = Settings.parse(await ctx.host("settings.read", { keys: ["github_product_repo", "github_owner_terms", "owner_name", "owner_email"] }));
  const configured = got.github_product_repo?.value?.trim() ?? "";
  const m = configured.match(new RegExp(`^(${NAME})/(${NAME})$`));
  const own = [got.owner_name?.value, got.owner_email?.value].filter((t): t is string => Boolean(t));
  const repo: [string, string] | undefined = m ? [m[1] ?? "", m[2] ?? ""] : undefined;
  return { ...(repo ? { repo } : {}), terms: ownerTerms([...(got.github_owner_terms?.value ?? []), ...own], configured) };
}

/** Where a report goes: the product repo setting, or with `upstream` the repository the running release came from (the
 *  kernel's `deploy.settled`, remembered in live_deploy). */
async function product(ctx: HostApi, upstream = false): Promise<{ repo: [string, string]; terms: string[] }> {
  const s = await settingsOf(ctx);
  if (upstream) {
    const live = String((await ctx.db.query("select repo from live_deploy order by at desc limit 1", [])).rows[0]?.repo ?? "");
    const m = live.match(new RegExp(`^(${NAME})/(${NAME})$`));
    if (!m) throw new Refused("no release has settled on this install yet, so the repository it came from is not known: nothing is filed");
    return { repo: [m[1] ?? "", m[2] ?? ""], terms: s.terms };
  }
  if (!s.repo) throw new Refused("no product repo is set (the GitHub module's github_product_repo setting): nothing is filed");
  return { repo: s.repo, terms: s.terms };
}

function reportBody(a: Report): string {
  const e = a.evidence;
  const fence = "`".repeat(Math.max(3, ...[...e.log.matchAll(/`+/g)].map((x) => x[0].length + 1)));
  return `${a.body}\n\n**Module:** ${e.module}@${e.version}\n\n**Reproduction**\n\n${e.reproduction}\n\n**Evidence**\n\n${fence}text\n${e.log}\n${fence}`;
}

const ORIGIN = /^Origin: instance=(?:[0-9a-f]{12}|unknown) agent=(?:[0-9a-f]{12}|unknown)$/;

/** Whether text carries this fingerprint as the tool's own marker. A report this module writes ends `Origin: …`, then the
 *  fingerprint as its own paragraph, then the agent signature (whatever its wording), or the
 *  fingerprint (or `Fingerprint: <fingerprint>`, from a link) as the last line. A prose mention or a quoted log line never
 *  claims it, and `product-bug:a` never matches `product-bug:a-b`. */
export function carriesFingerprint(text: unknown, fingerprint: string): boolean {
  const full = String(text ?? "").trim();
  const last = (full.split("\n").at(-1) ?? "").trim();
  if (last === fingerprint || last === `Fingerprint: ${fingerprint}`) return true;
  const paragraphs = full.split(/\n[ \t]*\n/).map((p) => p.trim());
  const at = paragraphs.length - 2;
  return at >= 1 && paragraphs[at] === fingerprint && ORIGIN.test((paragraphs[at - 1]?.split("\n").at(-1) ?? "").trim());
}

/** Whether an issue body is a report `github_product_issue` filed from `instance` (`instance=<id>`): its Origin line names that
 *  instance and its fingerprint is the tool's own marker. Another install's report, or a pasted copy of one, never matches. */
export function filedReport(text: unknown, instance: string): boolean {
  const paragraphs = String(text ?? "").trim().split(/\n[ \t]*\n/).map((p) => p.trim());
  const at = paragraphs.length - 2;
  const origin = (paragraphs[at - 1]?.split("\n").at(-1) ?? "").trim();
  return at >= 1 && origin.startsWith(`Origin: ${instance} `) && carriesFingerprint(text, paragraphs[at] ?? "");
}

/** This install's `instance=<id>` as its reports' Origin line names it, or undefined before it has filed one since it was kept. */
export async function instanceOrigin(ctx: HostApi): Promise<string | undefined> {
  const instance = (await ctx.db.query("select instance from origin")).rows[0]?.instance;
  return typeof instance === "string" ? instance : undefined;
}

type Hit = { number: number; html_url: string; state: string; state_reason?: string | null | undefined; body?: string | null | undefined };

const SEARCH_PAGE = 100;
const SEARCH_MAX = 200;
const STATUS_CONCURRENCY = 4;
const EVENTS_LOOKUP_MS = 2_000;
const EVENTS_MARGIN_MS = 50;

async function searchByFingerprint(gh: GitHub, owner: string, repo: string, fingerprint: string): Promise<Hit[]> {
  const items: Hit[] = [];
  for (let page = 1; ; page++) {
    const r = await gh.get<{ total_count?: number; incomplete_results?: boolean; items?: Hit[] }>("/search/issues", {
      q: `repo:${owner}/${repo} is:issue in:body,comments "${fingerprint}"`,
      per_page: SEARCH_PAGE,
      page,
    });
    if (r.incomplete_results === true) throw new Error(`GitHub's search for ${fingerprint} was incomplete; cannot tell whether an issue carries it`);
    const got = r.items ?? [];
    items.push(...got);
    if (r.total_count === undefined || items.length >= r.total_count) return items;
    if (!got.length) throw new Error(`GitHub's search for ${fingerprint} returned ${items.length} of ${r.total_count} results; cannot tell whether an issue carries it`);
    if (items.length >= SEARCH_MAX) throw new Refused(`GitHub's search for ${fingerprint} matched more than ${SEARCH_MAX} issues; cannot tell whether one carries it`);
  }
}

/** `work` within `ms`, or undefined when it outlives its own deadline. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((ok) => {
      timer = setTimeout(() => ok(undefined), Math.max(1, ms));
      timer.unref?.();
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type CommentHit = { matched: false } | { matched: true; created_at: string | null | undefined };

/** Whether any page of the issue's comments matches; undefined when the scan reaches its 2,000-comment cap with no match. */
async function commentsMatch(gh: GitHub, owner: string, repo: string, number: number, matches: (text: unknown) => boolean): Promise<CommentHit | undefined> {
  for (let page = 1; page <= 20; page++) {
    const comments = await gh.get<{ body?: string | null; created_at?: string | null }[]>(`/repos/${owner}/${repo}/issues/${number}/comments`, { per_page: 100, page });
    const hit = comments.find((x) => matches(x.body));
    if (hit) return { matched: true, created_at: hit.created_at };
    if (comments.length < 100) return { matched: false };
  }
  return undefined;
}

/** Issues whose body or comments carry the fingerprint as its marker. GitHub search is fuzzy: each hit is verified. */
async function byFingerprint(gh: GitHub, owner: string, repo: string, fingerprint: string): Promise<Hit[]> {
  const carries = (text: unknown) => carriesFingerprint(text, fingerprint);
  const out: Hit[] = [];
  for (const i of await searchByFingerprint(gh, owner, repo, fingerprint)) {
    if (carries(i.body)) {
      out.push(i);
      continue;
    }
    const found = await commentsMatch(gh, owner, repo, i.number, carries);
    if (found === undefined) throw new Refused(`#${i.number}: more than 2000 comments to check; cannot tell whether it carries ${fingerprint}`);
    if (found.matched) out.push(i);
  }
  return out;
}

const ProofReport = z.looseObject({
  deduplicated: z.boolean(),
  number: z.number().int().positive().optional(),
  url: z.string().optional(),
  state: z.string().optional(),
  reopened: z.boolean().optional(),
  successor_of: z.number().int().positive().optional(),
  via: z.literal("comments_on").optional(),
});
const ProofPlan = z.looseObject({
  requests: z.array(z.looseObject({ method: z.string().optional(), path: z.union([z.string(), z.array(z.unknown())]).optional(), body: z.unknown().optional() })).optional(),
  report: ProofReport.optional(),
});
const ProofArgs = z.looseObject({ fingerprint: z.string().min(1), body: z.string().min(1) });
const ProofIssue = z.looseObject({ number: z.number().int().positive(), node_id: z.string().optional(), html_url: z.string(), state: z.string(), state_reason: z.string().nullable().optional(), status: ISSUE_STATUS, closed_at: z.string().nullable().optional(), body: z.string().nullable().optional() });
type ProofHit = z.infer<typeof ProofIssue>;

const plainText = (text: string): string => text.replace(/\r\n?/g, "\n").trim();
// An unrendered HTML comment naming this write, derived from its effect key: a replay keeps the same mark, while a later
// report with identical text gets a different one and can never prove an earlier one's delivery.
const REPORT_MARK = /^<!-- (Report-Mark: [0-9a-f]{32}) -->$/;
const reportMark = (effect: string): string => `<!-- Report-Mark: ${createHash("sha256").update(`aidenhq-product-report:${effect}`).digest("hex").slice(0, 32)} -->`;

function pathOf(path: unknown): string | undefined {
  if (typeof path === "string") {
    try {
      return new URL(path).pathname;
    } catch {
      return path;
    }
  }
  if (!Array.isArray(path)) return undefined;
  const joined = path.map((part) => (typeof part === "string" ? part : "")).join("");
  try {
    return new URL(joined).pathname;
  } catch {
    return joined;
  }
}

function planTarget(plan: z.infer<typeof ProofPlan>): { owner: string; name: string; number?: number } | undefined {
  for (const req of plan.requests ?? []) {
    const m = pathOf(req.path)?.match(/\/repos\/([^/]+)\/([^/]+)\/issues(?:\/(\d+))?/);
    if (m) return { owner: m[1] ?? "", name: m[2] ?? "", ...(m[3] ? { number: Number(m[3]) } : {}) };
  }
  return undefined;
}

/** The closed issue a plan opens a successor for, or undefined for every other plan (a comment on an open issue, a reopen, a new issue). */
function successorTargetOf(rendered: unknown): number | undefined {
  const p = ProofPlan.safeParse(rendered);
  if (!p.success || p.data.report?.successor_of === undefined) return undefined;
  const requests = p.data.requests ?? [];
  if (requests.length !== 1) return undefined;
  const req = requests[0];
  if (!req || req.method !== "POST" || !/^\/repos\/[^/]+\/[^/]+\/issues$/.test(pathOf(req.path) ?? "")) return undefined;
  return p.data.report.successor_of;
}

/** The remaining reopen request in an approved comment-then-reopen plan: its issue number and body, or undefined for any other shape. */
function reopenFrom(plan: z.infer<typeof ProofPlan>, owner: string, name: string): { number: number; body: unknown } | undefined {
  const requests = plan.requests ?? [];
  if (plan.report?.reopened !== true || requests.length !== 2) return undefined;
  const [comment, reopen] = requests;
  if (!comment || !reopen || comment.method !== "POST") return undefined;
  const base = `/repos/${owner}/${name}/issues/`;
  const commentPath = pathOf(comment.path);
  if (!commentPath || !commentPath.startsWith(base) || !commentPath.endsWith("/comments")) return undefined;
  const issue = commentPath.slice(base.length, -"/comments".length);
  if (!/^\d+$/.test(issue) || commentPath !== `${base}${issue}/comments`) return undefined;
  const reopenPath = pathOf(reopen.path);
  if (!reopenPath || !isReopenBody(reopen.body)) return undefined;
  if (reopenPath === `${base}${issue}` && reopen.method === "PATCH" && isReopenPatch(reopen.body)) return { number: Number(issue), body: reopen.body };
  if (reopenPath === "/graphql" && reopen.method === "POST" && isReopenRequest(reopen.body)) return { number: Number(issue), body: reopen.body };
  return undefined;
}

/** An issue as proof reads it: the REST answer and the App that sent it. */
async function proofIssue(gh: GitHub, owner: string, name: string, number: number): Promise<{ issue: ProofHit; app?: string } | undefined> {
  const got = await rawOf(gh, `/repos/${owner}/${name}/issues/${number}`);
  const issue = ProofIssue.safeParse(got.body);
  return issue.success ? { issue: issue.data, ...(got.app !== undefined ? { app: got.app } : {}) } : undefined;
}

// A successor issue opens with this visible link to the closed issue it replaces, and a hidden marker so a prepared body is
// recognised as carrying it (and a report that merely quotes the wording is not). The link also names the repository the
// successor is filed in, so delivery records the claim against the repository actually written, not a setting changed later.
const recurrenceHeader = (repo: string, number: number): string => `**Recurrence of closed ${repo}#${number}** <!-- aidenhq:recurrence -->\n\n`;
const RECURRENCE = /^\*\*Recurrence of closed ([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#(\d+)\*\* <!-- aidenhq:recurrence -->\n\n/;
const recurrenceOf = (body: string): { repo: string; number: number } | undefined => {
  const m = RECURRENCE.exec(body);
  return m && m[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : undefined;
};

// How a report is placed for its fingerprint: a new issue, a comment on a match, a comment then reopen of a closed-completed
// match, or (when this account can neither choose an open status nor reopen it) one linked successor.
type Placement =
  | { kind: "new" }
  | { kind: "comment"; hit: Hit }
  | { kind: "reopen"; hit: Hit; reopen: Exclude<Reopen, { rule: "none" }> }
  | { kind: "successor"; hit: Hit };

/** Successors this install already filed for the fingerprint, read directly so retries and concurrent calls dedupe to them
 *  even before GitHub's search indexes them. */
async function claimedIssues(ctx: HostApi, gh: GitHub, owner: string, name: string, fingerprint: string): Promise<Hit[]> {
  const { rows } = await ctx.db.query("select issue from product_successors where repo = $1 and fingerprint = $2 and issue is not null order by issue", [`${owner}/${name}`.toLowerCase(), fingerprint]);
  const out: Hit[] = [];
  const carries = (text: unknown) => carriesFingerprint(text, fingerprint);
  for (const row of rows) {
    const number = Number(row.issue);
    if (!Number.isInteger(number) || number <= 0) continue;
    let got: { body: unknown };
    try {
      got = await rawOf(gh, `/repos/${owner}/${name}/issues/${number}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) continue;
      throw err;
    }
    const issue = ProofIssue.safeParse(got.body);
    if (!issue.success) continue;
    if (carries(issue.data.body)) {
      out.push(issue.data);
      continue;
    }
    const found = await commentsMatch(gh, owner, name, number, carries);
    if (found === undefined) throw new Refused(`#${number}: more than 2000 comments to check; cannot tell whether it carries ${fingerprint}`);
    if (found.matched) out.push(issue.data);
  }
  return out;
}

/** Where a report with this fingerprint goes, from the issue carrying it and this account's reopen permissions. */
async function placementOf(gh: GitHub, ctx: HostApi, owner: string, name: string, fingerprint: string): Promise<Placement> {
  const all = await byFingerprint(gh, owner, name, fingerprint);
  // A recorded successor read directly is fresher than GitHub's search copy of the same issue.
  for (const known of await claimedIssues(ctx, gh, owner, name, fingerprint)) {
    const at = all.findIndex((i) => i.number === known.number);
    if (at >= 0) all[at] = known;
    else all.push(known);
  }
  const hit = all.find((i) => i.state === "open") ?? [...all].sort((x, y) => y.number - x.number)[0];
  if (!hit) return { kind: "new" };
  if (hit.state !== "closed" || hit.state_reason !== "completed") return { kind: "comment", hit };
  const base = `/repos/${owner}/${name}/issues/${hit.number}`;
  const read = await rawOf(gh, base);
  // A direct read is fresher than search: a reopened issue takes the comment path rather than a successor.
  const got = ProofIssue.safeParse(read.body);
  const live: Hit = got.success ? got.data : hit;
  if (live.state !== "closed" || live.state_reason !== "completed") return { kind: "comment", hit: live };
  const current = z.object({ status: ISSUE_STATUS, node_id: z.string().optional() }).safeParse(read.body);
  const reopen = await reopenFor(gh, ctx, { owner, name, number: live.number, status: got.success ? got.data.status : current.data?.status, nodeId: got.success ? got.data.node_id : current.data?.node_id, app: read.app });
  return reopen.rule === "none" ? { kind: "successor", hit: live } : { kind: "reopen", hit: live, reopen };
}

/** Claims the right to open the one successor for a closed target. A claim another call is still filing (`issue` unset and
 *  younger than the claim lease, or a write with its mark still sending or delivered) makes this call wait; only a stale
 *  claim with no such write is taken over. A recorded successor is cleared only after reading it again and finding it no
 *  longer carries the fingerprint. */
async function claimSuccessor(gh: GitHub, ctx: HostApi, owner: string, name: string, fingerprint: string, target: number, mark: string): Promise<"claimed" | "wait"> {
  const repo = `${owner}/${name}`.toLowerCase();
  for (let tries = 0; tries < 2; tries++) {
    const existing = (await ctx.db.query("select issue, mark, claimed_at > now() - interval '15 minutes' as fresh from product_successors where repo = $1 and fingerprint = $2 and target = $3", [repo, fingerprint, target])).rows[0];
    if (existing) {
      if (existing.issue != null) {
        const number = Number(existing.issue);
        let carries = false;
        try {
          const got = await rawOf(gh, `/repos/${owner}/${name}/issues/${number}`);
          const issue = ProofIssue.safeParse(got.body);
          const has = (text: unknown) => carriesFingerprint(text, fingerprint);
          if (issue.success) {
            carries = has(issue.data.body);
            if (!carries) {
              const found = await commentsMatch(gh, owner, name, number, has);
              // More than 2,000 comments without a match does not prove the fingerprint is absent: keep the claim.
              if (found === undefined) return "wait";
              carries = found.matched;
            }
          }
        } catch (err) {
          if (!(err instanceof HttpError && (err.status === 404 || err.status === 410))) throw err;
        }
        // A successor that landed after placement was read is used, not replaced: a retry finds it.
        if (carries) return "wait";
        const freed = await ctx.db.query("update product_successors set issue = null, mark = $4, claimed_at = now() where repo = $1 and fingerprint = $2 and target = $3 and issue = $5 returning target", [repo, fingerprint, target, mark, existing.issue]);
        return freed.rowCount ? "claimed" : "wait";
      }
      // This exact write already holds the claim (a repeated check before the same send).
      if (existing.mark === mark) return "claimed";
      if (existing.fresh === true) return "wait";
      // A write with this claim's mark still sending, its delivery unknown, or already delivered without its issue recorded
      // is not abandoned: retain the claim until that write is proven delivered or not applied.
      if (typeof existing.mark === "string" && existing.mark !== "") {
        const contains = /[0-9a-f]{32}/.exec(existing.mark)?.[0] ?? existing.mark;
        const found = { tools: ["github_product_issue"], contains };
        if (await ctx.host("writes.pending", found)) return "wait";
        if (await ctx.host("writes.unknown", found)) return "wait";
        if (await ctx.host("writes.found", found)) return "wait";
      }
      const taken = await ctx.db.query("update product_successors set mark = $4, claimed_at = now() where repo = $1 and fingerprint = $2 and target = $3 and issue is null and mark is not distinct from $5 and claimed_at <= now() - interval '15 minutes' returning target", [repo, fingerprint, target, mark, existing.mark]);
      return taken.rowCount ? "claimed" : "wait";
    }
    const inserted = await ctx.db.query("insert into product_successors (repo, fingerprint, target, mark) values ($1, $2, $3, $4) on conflict (repo, fingerprint, target) do nothing returning target", [repo, fingerprint, target, mark]);
    if (inserted.rowCount) return "claimed";
  }
  return "wait";
}

const SuccessorArgs = z.looseObject({ fingerprint: z.string().min(1), body: z.string().min(1) });
const SuccessorResult = z.looseObject({ successor_of: z.number().int().positive(), number: z.number().int().positive(), state: z.string().optional() });

/** `hook:delivered`: a successor GitHub confirmed is recorded with its number, so retries and concurrent calls dedupe to it
 *  before GitHub's search catches up. */
export async function recordProductSuccessor(args: unknown, result: unknown, ctx: HostApi): Promise<void> {
  const a = SuccessorArgs.safeParse(args);
  const r = SuccessorResult.safeParse(result);
  if (!a.success || !r.success || r.data.state !== "open") return;
  const linked = recurrenceOf(a.data.body);
  if (!linked || linked.number !== r.data.successor_of) return;
  let fingerprint: string;
  try {
    fingerprint = normaliseFingerprint(a.data.fingerprint);
  } catch {
    return;
  }
  await ctx.db.query("update product_successors set issue = $4 where repo = $1 and fingerprint = $2 and target = $3 and issue is null", [linked.repo.toLowerCase(), fingerprint, r.data.successor_of, r.data.number]);
}

/** `hook:answered`: a definite 4xx answer to a create-issue request made no issue. Release only the claim belonging to
 *  that write, named by its fingerprint and proof mark, so a corrected retry need not wait out the claim lease and another
 *  in-flight successor in the same repository keeps its claim. */
export async function releaseProductSuccessor(ctx: HostApi, owner: string, name: string, args: unknown): Promise<void> {
  const a = z.looseObject({ fingerprint: z.string().min(1), body: z.string().min(1) }).safeParse(args);
  if (!a.success) return;
  let fingerprint: string;
  try {
    fingerprint = normaliseFingerprint(a.data.fingerprint);
  } catch {
    return;
  }
  const linked = recurrenceOf(a.data.body);
  if (!linked || linked.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase()) return;
  const mark = reportMarkOf(a.data.body, fingerprint);
  if (!mark) return;
  await ctx.db.query("delete from product_successors where repo = $1 and fingerprint = $2 and target = $3 and mark = $4 and issue is null", [linked.repo.toLowerCase(), fingerprint, linked.number, mark]);
}

/** This write's mark from the paragraph just above the composed origin and fingerprint (never from text inside the report). */
function reportMarkOf(body: string, fingerprint: string): string | undefined {
  const paragraphs = plainText(body).split(/\n[ \t]*\n/).map((p) => p.trim());
  const at = paragraphs.lastIndexOf(fingerprint);
  if (at < 1) return undefined;
  const lines = (paragraphs[at - 1] ?? "").split("\n").map((l) => l.trim());
  if (lines.length !== 2 || !ORIGIN.test(lines[1] ?? "")) return undefined;
  return lines[0]?.match(REPORT_MARK)?.[1];
}

/** Whether text is exactly this write's signed report, apart from transport line endings and edge whitespace, and carries
 *  this write's own mark. */
function reportMatcher(body: string, mark: string): (text: unknown) => boolean {
  const expected = plainText(body);
  const marked = `<!-- ${mark} -->`;
  return (text) => {
    if (typeof text !== "string") return false;
    const actual = plainText(text);
    return actual === expected && actual.includes(marked);
  };
}

type ProductResult = { deduplicated: boolean; number: number; url: string; state: string; reopened?: true; successor_of?: number; via?: "comments_on" };
type ProductProof = { state: "delivered"; result: ProductResult } | { state: "resume"; from: number };

/** What a `github_product_issue` write whose answer was lost did: this write's signed report is on the resulting issue or
 *  comment (the issue its plan names, or one carrying the report found by fingerprint). A report another install filed
 *  under the same fingerprint is not this write's. When a comment landed on a closed-completed issue and the planned
 *  reopen did not apply, the proof names the approved reopen to resume; any other partial or ambiguous state proves nothing. */
export async function proveProductIssue(args: unknown, rendered: unknown, c: Ctx): Promise<ProductProof | undefined> {
  const a = ProofArgs.safeParse(args);
  const p = ProofPlan.safeParse(rendered);
  if (!a.success || !p.success || !p.data.report) return undefined;
  let fingerprint: string;
  try {
    fingerprint = normaliseFingerprint(a.data.fingerprint);
  } catch {
    return undefined;
  }
  if (!carriesFingerprint(a.data.body, fingerprint)) return undefined;
  const mark = reportMarkOf(a.data.body, fingerprint);
  if (!mark) return undefined;
  const matches = reportMatcher(a.data.body, mark);
  const target = planTarget(p.data);
  if (!target) return undefined;
  const { owner, name } = target;
  const report = p.data.report;
  const result = (issue: ProofHit): ProductResult => ({
    deduplicated: report.deduplicated,
    number: report.number ?? issue.number,
    url: report.url ?? issue.html_url,
    state: report.state ?? issue.state,
    ...(report.reopened === true ? { reopened: true as const } : {}),
    ...(report.successor_of !== undefined ? { successor_of: report.successor_of } : {}),
    ...(report.via === "comments_on" ? { via: "comments_on" as const } : {}),
  });
  const proven = async (issue: ProofHit, app: string | undefined, number: number): Promise<ProductProof | undefined> => {
    if (report.reopened === true) {
      const comments = await commentsMatch(c.gh, owner, name, number, matches);
      if (comments?.matched !== true) return undefined;
      if (issue.state === "open") return { state: "delivered", result: result(issue) };
      const reopen = reopenFrom(p.data, owner, name);
      if (issue.state !== "closed" || issue.state_reason !== "completed" || reopen === undefined || reopen.number !== number) return undefined;
      // A stored state-only PATCH for a closed-category status would replay the 422; resume only the reopen this actor may send.
      if (!reopenMatches(reopen.body, await reopenFor(c.gh, c.ctx, { owner, name, number, status: issue.status, nodeId: issue.node_id, app }))) return undefined;
      // An issue closed at or after this comment may have been reopened by our PATCH and closed again.
      const commentAt = typeof comments.created_at === "string" ? Date.parse(comments.created_at) : NaN;
      const closedAt = typeof issue.closed_at === "string" ? Date.parse(issue.closed_at) : NaN;
      return !Number.isNaN(commentAt) && !Number.isNaN(closedAt) && closedAt < commentAt ? { state: "resume", from: 1 } : undefined;
    }
    if (report.successor_of !== undefined) {
      const linked = recurrenceOf(a.data.body);
      return linked?.number === report.successor_of && linked.repo.toLowerCase() === `${owner}/${name}`.toLowerCase() && issue.state === "open" && matches(issue.body)
        ? { state: "delivered", result: result(issue) }
        : undefined;
    }
    const there = matches(issue.body) || (await commentsMatch(c.gh, owner, name, number, matches))?.matched === true;
    return there ? { state: "delivered", result: result(issue) } : undefined;
  };
  const number = report.number ?? target.number;
  if (number !== undefined) {
    const got = await proofIssue(c.gh, owner, name, number);
    return got ? proven(got.issue, got.app, number) : undefined;
  }
  for (const hit of await searchByFingerprint(c.gh, owner, name, fingerprint)) {
    const got = await proofIssue(c.gh, owner, name, hit.number);
    if (!got) continue;
    const proof = await proven(got.issue, got.app, hit.number);
    if (proof) return proof;
  }
  return undefined;
}

function commentsOnTarget(owner: string, repo: string, raw: string): number {
  const bare = raw.trim().match(/^#(\d+)$/);
  if (bare) return Number(bare[1]);
  const m = numberedRef(raw);
  if (!m) throw new Refused("comments_on is #<number>, <owner>/<repo>#<number> or the issue's full address");
  if (m.repo.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) throw new Refused(`comments_on names ${m.repo}, not the product repo ${owner}/${repo}: a report is filed only there`);
  return m.number;
}

/** Opaque, stable ids for the instance and agent: HMACs of the workspace and agent ids under the module's own random salt
 *  (made once, on first use), so a public report can't be linked to the workspace id an instance serves. */
async function originOf(ctx: HostApi): Promise<string> {
  const r = ctx.call.ref;
  if (!r) return "instance=unknown agent=unknown";
  await ctx.db.query("insert into origin (salt) values ($1) on conflict (id) do nothing", [randomBytes(32).toString("hex")]);
  const salt = String((await ctx.db.query("select salt from origin")).rows[0]?.salt ?? "");
  if (!salt) throw new Error("the origin salt could not be read: nothing is filed");
  const id = (s: string) => createHmac("sha256", salt).update(s).digest("hex").slice(0, 12);
  const instance = `instance=${id(`aidenhq-instance:${r.ws}`)}`;
  await ctx.db.query("update origin set instance = $1 where instance is distinct from $1", [instance]);
  return `${instance} agent=${id(`aidenhq-agent:${r.agent}`)}`;
}

// Room for the link and a line about it inside one owner notice (core notices hold 4,000 characters).
const MAX_LINK = 3500;
const TRIM_NOTE = "\n\n[trimmed to fit a link]";

function issueLink(repo: string, a: Report, terms: string[]): { url: string; trimmed: boolean } {
  if (a.comments_on) throw new Refused("comments_on needs GitHub connected: a prefilled link can only open a new issue, never comment on an existing one; with GitHub connected, github_product_issue files it there");
  const title = cutText(scrubText(a.title, terms), REPORT_MAX.title);
  const marker = `\n\nFingerprint: ${normaliseFingerprint(a.fingerprint)}`;
  const report = scrubText(reportBody(a), terms);
  const full = report + marker;
  const hits = scrubProblems(`${a.fingerprint}\n${title}\n${full}`, terms);
  if (hits.length) throw new Refused(`owner data can't go into a public issue; redact these and try again: ${hits.join("; ")}`);
  const link = (body: string) => `https://github.com/${repo}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
  if (link(full).length <= MAX_LINK) return { url: link(full), trimmed: false };
  // A cut shortens the report, never the fingerprint marker that closes it (a later report dedupes on it).
  const cut = (n: number) => report.slice(0, n).replace(/[\ud800-\udbff]$/, "") + TRIM_NOTE + marker;
  let lo = 0;
  for (let hi = report.length; lo < hi; ) {
    const mid = Math.ceil((lo + hi) / 2);
    if (link(cut(mid)).length <= MAX_LINK) lo = mid;
    else hi = mid - 1;
  }
  return { url: link(cut(lo)), trimmed: true };
}

// The plan reads the report as composed before signing (body, evidence, origin, fingerprint): longer than the agent's body.
const COMPOSED = z.object({ ...REPORT, body: z.string().min(1).max(60_000) });

export const productWrites: Record<string, Write> = {
  github_product_issue: write(
    "Report a product defect on the product repo, the one way to report one (the github_product_repo setting; with `upstream`, the repository this install's release came from), signed by you. Deduped by `fingerprint`: the issue carrying it (an open one first, else the latest closed one) gets the report as a comment (deduplicated: true, with its state); an issue closed as completed is reopened after the comment when this account can choose an open status or reopen it (state: open, reopened: true); when it can neither, the module opens one open successor issue linked to the closed issue and carrying the same report and fingerprint (deduplicated: true, state: open, successor_of: the closed issue's number), so a recurrence always ends with an open issue; a not_planned or duplicate closure is left closed. Only a new fingerprint opens an issue with `title` (no label: the Maintainer triages it like any issue). Dedupe is the only limiter: every new defect is filed. A defect is AidenHQ itself misbehaving, with evidence: a tool that keeps failing (fingerprint `<connection>-<tool>-<code>`), a step only this server's host can run (host Docker, `sudo`, a root unit: where it is and why a sandbox cannot run it), a wake that was missed, or two failed attempts at one repair whose cause is AidenHQ. Where GitHub is not connected, `github_issue_link` makes the prefilled link instead. `comments_on` (`#600`, or `owner/name#600` naming the product repo) targets an existing open issue: the report is posted there whatever its fingerprint, and the fingerprint recorded so a later report with it dedupes to the same issue; a closed, missing or other-repo target is refused. The result says where it went: `deduplicated` (true, with the issue's `state`, when the report went to an existing issue as a comment or to a linked successor), the issue's `number` (and its `url` when it was an existing one), `successor_of` when a successor was opened for a closed issue, and for `comments_on`, `via: \"comments_on\"`; beside them GitHub's own answer for the last write: a new, reopened or successor issue's `html_url`, or a comment's `id` and `html_url` when the issue was only commented on. The report is `body` plus `evidence` (module, product version, reproduction, log lines), then opaque instance and agent ids and the fingerprint. The fingerprint is normalised before it is filed (lowercased, each run outside \`[a-z0-9-]\` one hyphen, cut past the schema's length with a hash so two long slugs stay distinct). Public to the product repo's readers and can't be edited or deleted from here, so this instance's own names and hosts, and emails, IPs, account and chat ids, uuids and credentials, are rewritten out of the title, body and evidence before it is sent; anything the rewrite cannot reach (a credential) is still refused: redact and file again.",
    COMPOSED,
    async (a, { gh, ctx }) => {
      const { repo, terms } = await product(ctx, a.upstream === true);
      const [owner, name] = repo;
      signedClean(a.body, terms, "issue");
      const deny = (why: string): never => {
        throw new Refused(why);
      };
      noInstanceDetails(`${a.title}\n${a.body}`, "issue", deny, productPublic);
      noSecrets(`${a.title}\n${a.body}`, "issue");
      if (a.comments_on !== undefined) {
        const number = commentsOnTarget(owner, name, a.comments_on);
        const t = await gh.get<{ state?: string; pull_request?: unknown; html_url?: string }>(`/repos/${owner}/${name}/issues/${number}`);
        if (t.pull_request) throw new Refused(`comments_on #${number} is a pull request, not an issue`);
        if (t.state !== "open") throw new Refused(`comments_on #${number} is ${t.state ?? "not open"}: a report goes to an open issue`);
        return { requests: [request("POST", `/repos/${owner}/${name}/issues/${number}/comments`, { body: a.body })], report: { deduplicated: false, via: "comments_on", number, state: "open", ...(t.html_url ? { url: t.html_url } : {}) } };
      }
      const placement = await placementOf(gh, ctx, owner, name, a.fingerprint);
      const linked = recurrenceOf(a.body);
      if (linked !== undefined && linked.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase()) throw new Refused("the product repository changed while this report was prepared: call github_product_issue again");
      if (placement.kind === "successor") {
        const target = placement.hit.number;
        if (linked?.number !== target) throw new Refused(`#${target} is closed as completed and cannot be reopened; this report was prepared without a successor link for it, so call github_product_issue again to file the linked successor`);
        return {
          requests: [request("POST", `/repos/${owner}/${name}/issues`, { title: a.title, body: a.body })],
          report: { deduplicated: true, state: "open", successor_of: target },
        };
      }
      if (linked !== undefined && (placement.kind === "new" || placement.hit.number === linked.number)) throw new Refused(`#${linked.number} changed while this report was prepared: call github_product_issue again`);
      if (placement.kind === "new") return { requests: [request("POST", `/repos/${owner}/${name}/issues`, { title: a.title, body: a.body })], report: { deduplicated: false } };
      const base = `/repos/${owner}/${name}/issues/${placement.hit.number}`;
      if (placement.kind === "comment") {
        return {
          requests: [request("POST", `${base}/comments`, { body: a.body })],
          report: { deduplicated: true, number: placement.hit.number, state: placement.hit.state, url: placement.hit.html_url },
        };
      }
      const reopen = reopenPlan(placement.reopen, base);
      if (!reopen) throw new Refused(`#${placement.hit.number}: no reopen request could be planned`);
      // Reopen a completed closure after its comment (a failed reopen leaves the write unknown, never recorded as open).
      return {
        requests: [request("POST", `${base}/comments`, { body: a.body }), reopen],
        report: { deduplicated: true, number: placement.hit.number, state: "open", reopened: true, url: placement.hit.html_url },
      };
    },
    // What the reviewer approves and the kernel signs is the report as it will be posted: the fingerprint normalised, the
    // title and text with this instance's names and hosts rewritten out, and the privacy check on the scrubbed result (an
    // email, IP, id or credential the scrub cannot rewrite still refuses).
    async (a, { gh, ctx }, recheck, rendered) => {
      // Right before sending, a planned successor claims its target and rechecks that the target still cannot be reopened;
      // nothing was claimed while the write was only prepared, so a refused or cancelled write blocks no later one.
      if (recheck) {
        const linked = recurrenceOf(a.body);
        if (!linked) return a;
        // Only a plan that opens a successor claims the target. A report prepared as a successor whose plan switched to
        // commenting on an already-open successor (another call filed it after preparation) is sent as that comment.
        // Without its stored plan the report cannot be told from a comment, so refuse rather than claim or send blindly.
        if (rendered === undefined) throw new Refused("the plan for this report is missing, so its successor cannot be checked: call github_product_issue again");
        if (successorTargetOf(rendered) !== linked.number) return a;
        const slash = linked.repo.indexOf("/");
        const owner = linked.repo.slice(0, slash);
        const name = linked.repo.slice(slash + 1);
        const read = await rawOf(gh, `/repos/${owner}/${name}/issues/${linked.number}`);
        const got = ProofIssue.safeParse(read.body);
        if (!got.success || got.data.state !== "closed" || got.data.state_reason !== "completed") throw new Refused(`#${linked.number} is no longer closed as completed: call github_product_issue again`);
        const reopen = await reopenFor(gh, ctx, { owner, name, number: linked.number, status: got.data.status, nodeId: got.data.node_id, app: read.app });
        if (reopen.rule !== "none") throw new Refused(`#${linked.number} can now be reopened: call github_product_issue again`);
        const mark = reportMarkOf(a.body, a.fingerprint);
        if (!mark) throw new Refused("the report's proof mark is missing, so its successor cannot be deduplicated: nothing was filed");
        if ((await claimSuccessor(gh, ctx, owner, name, a.fingerprint, linked.number, mark)) === "wait") throw new Refused(`a successor issue for #${linked.number} is already being filed; retry shortly`);
        return a;
      }
      const { repo, terms } = await product(ctx, a.upstream === true);
      const fingerprint = normaliseFingerprint(a.fingerprint);
      const effect = ctx.call.effectKey;
      if (!effect) throw new Refused("the write's effect key is missing, so its report cannot carry a proof mark: nothing was filed");
      // Each field is scrubbed on its own: a key block the rewrite misses runs to the end of the text it is given, so
      // scrubbing the report whole would take the other evidence with it. What is returned is what the reviewer reads. A
      // rewrite can grow a field past the limit its schema sets (`Ada` -> `[redacted]`), so each is cut back within it: a
      // field over its limit is refused when `plan()` re-parses the arguments.
      // The report goes with no AI review, so the public posts' credential list (header values, the core's tokens) runs too.
      const clean = (t: string) => withoutSecrets(scrubText(t, terms));
      const title = cutText(clean(a.title), REPORT_MAX.title);
      const text = cutText(clean(a.body), REPORT_MAX.body);
      // `module` is a slug, not prose: a rewrite to `[redacted]` would fail its schema, so it gets a schema-valid stand-in.
      const evidence = { ...a.evidence, module: scrubModule(a.evidence.module, terms), reproduction: cutText(clean(a.evidence.reproduction), REPORT_MAX.reproduction), log: cutText(clean(a.evidence.log), REPORT_MAX.log) };
      const report = reportBody({ ...a, title, body: text, evidence });
      const reportOnly = `${report}\n\n${reportMark(effect)}\nOrigin: ${await originOf(ctx)}\n\n${fingerprint}`;
      // The raw fingerprint too: normalising `product-bug:192.168.1.10-unreachable` would hide the address from the IP check.
      const hits = scrubProblems([a.fingerprint, fingerprint, title, reportOnly].join("\n"), terms);
      if (hits.length) throw new Refused(`owner data can't go into a public issue; redact these and file again: ${hits.join("; ")}`);
      // The composed report, evidence included, as written and as GitHub shows it.
      noSecrets(`${title}\n${reportOnly}`, "issue");
      if (a.comments_on !== undefined) commentsOnTarget(repo[0], repo[1], a.comments_on);
      // A recurrence of a closed-completed issue this account cannot reopen opens a linked successor, so the signed report
      // itself opens with the link to the closed issue.
      const placement = a.comments_on === undefined ? await placementOf(gh, ctx, repo[0], repo[1], fingerprint) : undefined;
      const head = placement?.kind === "successor" ? recurrenceHeader(repo.join("/"), placement.hit.number) : "";
      const body = `${head}${reportOnly}`;
      // The product repo's threads are public: the instance's hosts and home paths in a log are taken out too (the same
      // rewrite the connector makes), so a report naming one files with it redacted rather than being refused. The scrubbed
      // fields are what the reviewer reads and the kernel signs, so the reviewer, the signature and the connector see one text.
      return {
        ...a,
        fingerprint,
        title: withoutInstanceDetails(title, productPublic),
        body: withoutInstanceDetails(body, productPublic),
        evidence: { ...evidence, reproduction: withoutInstanceDetails(evidence.reproduction, productPublic), log: withoutInstanceDetails(evidence.log, productPublic) },
      };
    },
  ),
};

export const linkReads: Record<string, Read> = {
  github_issue_link: read(
    "For an install where GitHub isn't connected (nothing can be filed): a report of a product bug as a one-click \"new issue\" link on the product repo (the github_product_repo setting), title and body prefilled, for the owner to open and submit. Takes what github_product_issue takes, except `comments_on`: a link can only open a new issue, so a report that names an existing one is refused here rather than prefilled to fork it. Owner data is rewritten out of it here, and a body too long for a link is cut with a note. Nothing is filed: the issue exists only once the owner submits it, so send them the `url` (notify) and don't call it filed.",
    z.object(REPORT),
    async (a, { ctx }) => {
      const { repo, terms } = await product(ctx, a.upstream === true);
      return issueLink(repo.join("/"), a, terms);
    },
  ),
};

export const productReads: Record<string, Read> = {
  github_product_issue_status: read(
    "The product repo's issues carrying each `product-bug:<slug>` fingerprint: number, url, state, state_reason, and for a closed one `fixed_in`, the commit that closed it (open or closed: every issue the filer would dedupe to). The product repo is the github_product_repo setting; with `upstream`, the repository this install's release came from (the product's own), exactly as `github_product_issue` resolves it. Each issue names the requested fingerprint when normalizing it changed the marker. `unresolved` lists fingerprints whose search failed or was incomplete: their state is unknown, never absent. Issue text is not returned.",
    z.object({ fingerprints: z.array(FINGERPRINT).min(1).max(20), upstream: UPSTREAM.optional() }),
    async (a, { gh, ctx }) => {
      const [owner, name] = (await product(ctx, a.upstream === true)).repo;
      type StatusIssue = { fingerprint: string; requested?: string; number: number; url: string; state: string; state_reason: string | null; fixed_in?: string };
      const out: StatusIssue[] = [];
      const unresolved: { fingerprint: string; why: string }[] = [];
      const requested = a.fingerprints.map((raw) => ({ raw, fingerprint: normaliseFingerprint(raw) }));
      // Each fingerprint is searched and bounded on its own: one slow or failing search never holds up or decides another.
      const now = Date.now();
      const left = ctx.call.deadline() - now;
      const hard = now + left - Math.min(500, Math.floor(Math.max(0, left) / 4));
      // One slice per wave: a slow fingerprint cannot spend the time the fingerprints queued behind it need.
      const waves = Math.max(1, Math.ceil(requested.length / STATUS_CONCURRENCY));
      const slice = Math.max(0, Math.floor((hard - now) / waves));
      const checked: ({ raw: string; rows: StatusIssue[] } | { raw: string; why: string })[] = Array.from({ length: requested.length });
      const checkOne = async (raw: string, fingerprint: string, endsAt: number) => {
        try {
          const rows: StatusIssue[] = [];
          const hits = await within(
            (async () => {
              const found = await byFingerprint(gh, owner, name, fingerprint);
              for (const known of await claimedIssues(ctx, gh, owner, name, fingerprint)) {
                const at = found.findIndex((i) => i.number === known.number);
                if (at >= 0) found[at] = known;
                else found.push(known);
              }
              return found;
            })(),
            endsAt - Date.now(),
          );
          if (hits === undefined) return { raw, why: "GitHub did not answer before the lookup's deadline" };
          for (const i of hits) {
            let fixed_in: string | undefined;
            if (i.state === "closed") {
              // fixed_in is optional: bound it inside the item's own time so a slow event read never drops a known issue
              const eventsBudget = Math.min(EVENTS_LOOKUP_MS, endsAt - Date.now() - EVENTS_MARGIN_MS);
              if (eventsBudget > 0) {
                try {
                  const ev = await within(gh.get<{ event: string; commit_id?: string | null }[]>(`/repos/${owner}/${name}/issues/${i.number}/events`, { per_page: 100 }), eventsBudget);
                  fixed_in = ev?.filter((e) => e.event === "closed").at(-1)?.commit_id ?? undefined;
                } catch {
                  // the issue's number and state still answer the lookup without fixed_in
                }
              }
            }
            rows.push({ fingerprint, ...(fingerprint !== raw ? { requested: raw } : {}), number: i.number, url: i.html_url, state: i.state, state_reason: i.state_reason ?? null, ...(fixed_in ? { fixed_in } : {}) });
          }
          return { raw, rows };
        } catch (err) {
          return { raw, why: err instanceof Error ? err.message : String(err) };
        }
      };
      let next = 0;
      const worker = async () => {
        while (next < requested.length) {
          const at = next++;
          const item = requested[at];
          if (!item) continue;
          const budget = Math.min(slice, Math.max(0, hard - Date.now()));
          const value = budget <= 0 ? undefined : await checkOne(item.raw, item.fingerprint, Date.now() + budget);
          checked[at] = value ?? { raw: item.raw, why: "GitHub did not answer before the lookup's deadline" };
        }
      };
      await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, requested.length) }, worker));
      for (const got of checked) {
        if ("why" in got) {
          unresolved.push({ fingerprint: got.raw, why: got.why });
          continue;
        }
        out.push(...got.rows);
      }
      return { issues: out, ...(unresolved.length ? { unresolved } : {}) };
    },
  ),
};

/** The signed text as it will be posted (the agent signature included) holds no owner data; refused, never rewritten. */
export function signedClean(body: string, terms: string[], what: string): void {
  const hits = scrubProblems(body, terms);
  if (hits.length) throw new Refused(`owner data would go into a public ${what} with the agent signature: ${[...new Set(hits.map((h) => h.split(":")[0]))].join(", ")}; change the signature setting or the text`);
}

/** The owner's terms and product repo for the comment scrub (github_issue_comment on the product repo, github_pr_thread_reply). */
export async function publicTerms(ctx: HostApi): Promise<{ repo?: string; terms: string[] }> {
  const s = await settingsOf(ctx);
  return { ...(s.repo ? { repo: s.repo.join("/").toLowerCase() } : {}), terms: s.terms };
}
