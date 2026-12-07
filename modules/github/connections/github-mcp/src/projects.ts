// GitHub as the owner for what github.ts doesn't cover: org Projects (v2) boards (one fixed GraphQL query), the src_github sync and product issues. All calls go through the owner's client (client.ts) so its rate limiter and typed needs apply.
import { createHash } from "node:crypto";
import type { GitHubAccess } from "./client.js";
import { withFooter } from "@aidenhq/sdk/attribution";
import { errorDetail } from "./github.js";
import { cutText, REPORT_MAX, scrubModule, scrubProblems, scrubText } from "./scrub.js";

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** A GraphQL error that refuses one item's content (an issue of an org the sign-in can't read); the client records that need. */
export const isContentRefusal = (e: any): boolean => e?.type === "FORBIDDEN" && Array.isArray(e.path) && e.path.at(-1) === "content";
const fatalErrors = (errors: any): any[] => (Array.isArray(errors) ? errors : []).filter((e) => !isContentRefusal(e));

const QUERY = `query($org:String!,$number:Int!,$first:Int!,$after:String){organization(login:$org){projectV2(number:$number){
  title url closed
  fields(first:50){nodes{... on ProjectV2FieldCommon{name dataType} ... on ProjectV2SingleSelectField{options{name}} ... on ProjectV2IterationField{configuration{iterations{title startDate}}}}}
  items(first:$first,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{
    content{__typename ... on Issue{title url state repository{nameWithOwner} assignees(first:10){nodes{login}} labels(first:20){nodes{name}}}
      ... on PullRequest{title url state repository{nameWithOwner} assignees(first:10){nodes{login}} labels(first:20){nodes{name}}} ... on DraftIssue{title}}
    fieldValues(first:30){nodes{__typename
      ... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}
      ... on ProjectV2ItemFieldIterationValue{title startDate field{... on ProjectV2FieldCommon{name}}}
      ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{name}}}
      ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{name}}}
      ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{name}}}}}}}}}}`;


/** Product issues go only to the configured product repo (no tool input names a repo), and only for a caller holding the product-issues role (chief of staff, Maintainer), whatever its grant says. */
export function productTarget(roles: readonly string[] | undefined, configured: string): [string, string] {
  if (!roles?.includes("product-issues")) throw new Error("product issues need the product-issues role");
  return parseProductRepo(configured);
}

/** `#<n>` (product repo) or `owner/name#<n>`, which must be the product repo: a mistyped repo is refused, not forked. */
/** Whether text carries this fingerprint as the tool's own marker: its last non-empty line, trimmed, is exactly the fingerprint or `Fingerprint: <fingerprint>` (what `issueLink` writes). Every marker the tool appends is last, so a prose mention or a pasted Evidence log quoting another slug can't claim the key, and `product-bug:telegram-typing` can't match `product-bug:telegram-typing-indicator`. */
export function carriesFingerprint(text: unknown, fingerprint: string): boolean {
  const last = String(text ?? "").trim().split("\n").at(-1)!.trim();
  return last === fingerprint || last === `Fingerprint: ${fingerprint}`;
}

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
  const cap = (t: string) => `${t.slice(0, SLUG_MAX - 9).replace(/-+$/, "")}-${createHash("sha256").update(t).digest("hex").slice(0, 8)}`;
  const capped = slug.length > SLUG_MAX ? cap(slug) : slug;
  if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(capped)) throw new Error(`fingerprint: expected product-bug:<slug> (the component and the symptom, a few words), got "${raw}": a slug is at least 3 characters of letters or digits`);
  return MARK + capped;
}

function commentsOnTarget(owner: string, repo: string, raw: string): number {
  const m = raw.trim().match(/^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)$/);
  if (!m) throw new Error("comments_on is #<number> or <owner>/<repo>#<number>");
  if (m[1] && m[1].toLowerCase() !== `${owner}/${repo}`.toLowerCase()) throw new Error(`comments_on names ${m[1]}, not the product repo ${owner}/${repo}: a report is filed only there`);
  return Number(m[2]);
}

export function parseProductRepo(configured: string): [string, string] {
  const m = configured.trim().match(/^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/);
  if (!m) throw new Error("no product repo is configured (setting product_repo)");
  return [m[1]!, m[2]!];
}

type Report = { fingerprint: string; title: string; body: string; evidence: { module: string; version: string; reproduction: string; log: string } };

function reportBody(a: Report): string {
  const e = a.evidence;
  const fence = "`".repeat(Math.max(3, ...[...e.log.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${a.body}\n\n**Module:** ${e.module}@${e.version}\n\n**Reproduction**\n\n${e.reproduction}\n\n**Evidence**\n\n${fence}text\n${e.log}\n${fence}`;
}

/** GitHub refuses a "new issue" URL much past 8 KB; leave headroom. */
const MAX_LINK = 7000;
const TRIM_NOTE = "\n\n[trimmed to fit a link]";

/** For installs without GitHub connected: the owner's one-click "new issue" link on the product repo, prefilled. Scrubbed as upstreamReport does, body cut (with a note) to fit the URL limit; nothing is filed. */
export function issueLink(repo: string, a: Report & { comments_on?: string }, terms: string[]): { url: string; trimmed: boolean } {
  // A link can only ever open a new issue: prefilling one for a comments_on report would fork the follow-up it names.
  if (a.comments_on) throw new Error("comments_on needs GitHub connected: a prefilled link can only open a new issue, never comment on an existing one; with GitHub connected, github_product_issue files it there");
  const title = cutText(scrubText(a.title, terms), REPORT_MAX.title);
  const marker = `\n\nFingerprint: ${normaliseFingerprint(a.fingerprint)}`;
  const report = scrubText(reportBody(a), terms);
  const full = report + marker;
  const hits = scrubProblems(`${a.fingerprint}\n${title}\n${full}`, terms);
  if (hits.length) throw new Error(`owner data can't go into a public issue; redact these and try again: ${hits.join("; ")}`);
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

/** The report as it is filed: the fingerprint normalised, owner data rewritten out of the title and the text, and the
 *  privacy check run on the scrubbed result, so a name, host, email, IP or credential it rewrites files and one it cannot
 *  reach still refuses (naming the matches; nothing is sent). */
export function upstreamReport(
  a: Report,
  origin: { instance: string; agent: string },
  terms: string[],
): { fingerprint: string; title: string; body: string } {
  const hex = (s: string) => (/^[0-9a-f]{12}$/.test(s) ? s : "unknown");
  const fingerprint = normaliseFingerprint(a.fingerprint);
  // Each field is scrubbed on its own: a key block the rewrite misses runs to the end of the text it is given, so scrubbing
  // the report whole would take the other evidence with it.
  // A rewrite can grow a field past the limit its schema sets (`Ada` -> `[redacted]`): cut each back within it, or the
  // approved call is refused by the tool's own schema instead of filed. The body is left whole: it arrives signed by the
  // kernel, so cutting it could drop the footer (and hide a signature that carries owner data from the check below).
  const title = cutText(scrubText(a.title, terms), REPORT_MAX.title);
  const text = scrubText(a.body, terms);
  // `module` is a slug, not prose: a rewrite to `[redacted]` would fail its schema, so it gets a schema-valid stand-in.
  const evidence = { ...a.evidence, module: scrubModule(a.evidence.module, terms), reproduction: cutText(scrubText(a.evidence.reproduction, terms), REPORT_MAX.reproduction), log: cutText(scrubText(a.evidence.log, terms), REPORT_MAX.log) };
  const body = `${reportBody({ ...a, title, body: text, evidence })}\n\nOrigin: instance=${hex(origin.instance)} agent=${hex(origin.agent)}`;
  // The raw fingerprint too: normalising `product-bug:192.168.1.10-unreachable` would hide the address from the IP check.
  const hits = scrubProblems([a.fingerprint, fingerprint, title, body].join("\n"), terms);
  if (hits.length) throw new Error(`owner data can't go into a public issue; redact these and file again: ${hits.join("; ")}`);
  return { fingerprint, title, body };
}

export class Projects {
  private accounts = new Map<string, { user: boolean; projects: boolean }>();
  constructor(private readonly access: Pick<GitHubAccess, "rest" | "graphql" | "actorFor">) {}

  /** Issues whose body or comments carry the fingerprint (GitHub search is fuzzy: each hit is verified, comment-only hits by reading them). */
  private async byFingerprint(owner: string, repo: string, fingerprint: string, open: boolean) {
    const q = `repo:${owner}/${repo} is:issue${open ? " is:open" : ""} in:body,comments "${fingerprint}"`;
    const r = await this.access.rest("GET", `/search/issues?q=${encodeURIComponent(q)}&per_page=20`);
    if (r.status !== 200) throw new Error(`GitHub search failed (${r.status} ${r.body?.message ?? ""})`.trim());
    type Item = { number: number; html_url: string; state: string; state_reason?: string | null; body?: string | null };
    const out: Item[] = [];
    for (const i of ((r.body.items ?? []) as Item[])) {
      if (carriesFingerprint(i.body, fingerprint)) { out.push(i); continue; }
      // Every page of its comments (the fingerprint may be on any of them); a failed read fails the file rather than reopen.
      let found = false;
      let complete = false;
      for (let page = 1; page <= 20 && !found; page++) {
        const c = await this.access.rest("GET", `/repos/${owner}/${repo}/issues/${i.number}/comments?per_page=100&page=${page}`);
        if (c.status !== 200 || !Array.isArray(c.body)) throw new Error(`GitHub couldn't read #${i.number}'s comments (${c.status})`);
        const comments = c.body as { body?: string | null }[];
        found = comments.some((x) => carriesFingerprint(x?.body, fingerprint));
        if (comments.length < 100) { complete = true; break; }
      }
      // Past the cap with no match the scan may just have stopped short: fail rather than open a duplicate.
      if (!found && !complete) throw new Error(`#${i.number}: more than ${20 * 100} comments to check; cannot tell whether it carries ${fingerprint}`);
      if (found) out.push(i);
    }
    return out;
  }

  /** A product-bug report as the owner, signed by the agent. `commentsOn` (product repo only) posts a comment on that issue whatever its fingerprint, ending it with the fingerprint so later reports dedupe here. Otherwise the issue carrying the fingerprint (open first, else latest closed: a verification or recurrence) gets a comment; only an unseen fingerprint opens an issue, fingerprint on its last line. No label: the Maintainer triages it (an outside reporter may not be allowed to label). */
  async reportIssue(owner: string, repo: string, input: { fingerprint: string; title: string; body: string; commentsOn?: string }, agent: string) {
    if (!NAME.test(owner) || !NAME.test(repo)) throw new Error("the repo isn't owner/repo");
    const signed = withFooter(input.body, agent);
    const actor = await this.access.actorFor({ repo: `${owner}/${repo}` }, "issue");
    if (input.commentsOn !== undefined) {
      const number = commentsOnTarget(owner, repo, input.commentsOn);
      const t = await this.access.rest("GET", `/repos/${owner}/${repo}/issues/${number}`);
      if (t.status === 404) throw new Error(`comments_on #${number} names no issue on ${owner}/${repo}`);
      if (t.status !== 200) throw new Error(`comments_on #${number}: GitHub couldn't read it (${t.status} ${t.body?.message ?? ""})`.trim());
      if (t.body?.pull_request) throw new Error(`comments_on #${number} is a pull request, not an issue`);
      if (t.body?.state !== "open") throw new Error(`comments_on #${number} is ${t.body?.state ?? "not open"}: a report goes to an open issue`);
      const r = await actor.rest("POST", `/repos/${owner}/${repo}/issues/${number}/comments`, { body: `${signed}\n\n${input.fingerprint}` });
      if (r.status !== 201) throw new Error(`GitHub refused it (${r.status} ${r.body?.message ?? ""})`.trim());
      return { deduplicated: false, via: "comments_on", number, state: "open", url: (t.body.html_url as string) ?? r.body.html_url, comment: r.body.id as number };
    }
    const all = await this.byFingerprint(owner, repo, input.fingerprint, false);
    const hit = all.find((i) => i.state === "open") ?? all.sort((a, b) => b.number - a.number)[0];
    // A deduplicated comment carries the fingerprint too, so it stays the issue a later report finds (body or comments).
    const r = hit
      ? await actor.rest("POST", `/repos/${owner}/${repo}/issues/${hit.number}/comments`, { body: `${signed}\n\n${input.fingerprint}` })
      : await actor.rest("POST", `/repos/${owner}/${repo}/issues`, { title: input.title, body: `${signed}\n\n${input.fingerprint}` });
    if (r.status !== 201) throw new Error(`GitHub refused it (${r.status} ${r.body?.message ?? ""})`.trim());
    return { deduplicated: Boolean(hit), number: hit?.number ?? (r.body.number as number), state: hit?.state ?? "open", url: r.body.html_url as string, ...(hit ? { comment: r.body.id as number } : {}) };
  }

  async issueStatus(owner: string, repo: string, fingerprints: string[]) {
    if (!NAME.test(owner) || !NAME.test(repo)) throw new Error("the repo isn't owner/repo");
    const out = [];
    for (const raw of fingerprints) {
      const fingerprint = normaliseFingerprint(raw);
      for (const i of await this.byFingerprint(owner, repo, fingerprint, false)) {
        let fixed_in: string | undefined;
        if (i.state === "closed") {
          const ev = await this.access.rest("GET", `/repos/${owner}/${repo}/issues/${i.number}/events?per_page=100`);
          fixed_in = ((ev.body ?? []) as { event: string; commit_id?: string | null }[]).filter((e) => e.event === "closed").at(-1)?.commit_id ?? undefined;
        }
        out.push({ fingerprint, number: i.number, url: i.html_url, state: i.state, state_reason: i.state_reason ?? null, ...(fixed_in ? { fixed_in } : {}) });
      }
    }
    return out;
  }

  async account(org: string): Promise<{ user: boolean; projects: boolean }> {
    if (!NAME.test(org)) throw new Error("invalid org");
    const hit = this.accounts.get(org.toLowerCase());
    if (hit) return hit;
    const r = await this.access.rest("GET", `/users/${org}`, undefined, { background: true });
    if (r.status !== 200) throw new Error(`couldn't read the GitHub account ${org} (GitHub said ${r.status})`);
    const user = r.body.type === "User";
    const out = { user, projects: !user };
    this.accounts.set(org.toLowerCase(), out);
    return out;
  }

  /** A REST or GraphQL call for the src_github sync, as background work; throws on any failure (a `partial` GraphQL call returns its data with its errors beside it). `deadline`: the latest it may wait out a rate limit before refusing as a rate_limited need, so a time-bounded pass yields instead of sleeping to the hourly reset. */
  async request(org: string, method: string, path: string, body?: unknown, o: { deadline?: number; partial?: boolean } = {}): Promise<any> {
    if (!NAME.test(org)) throw new Error("invalid org");
    if (path === "/graphql") {
      const b = body as { query: string; variables?: Record<string, unknown> };
      const json = await this.access.graphql(b.query, b.variables ?? {}, { background: true, ...(o.deadline !== undefined ? { deadline: o.deadline } : {}) });
      const bad = fatalErrors(json?.errors);
      // `partial`: errors on single items (a repo the sign-in can't read) leave `data` usable; the caller reads `errors` and skips the nulls.
      if (bad.length && !(o.partial && json?.data)) throw new Error(`GitHub GraphQL failed: ${JSON.stringify(bad).slice(0, 500)}`);
      return json;
    }
    const r = await this.access.rest(method, path, body, { background: true, ...(o.deadline !== undefined ? { deadline: o.deadline } : {}) });
    if (r.status >= 300) throw new Error(`GitHub ${method} ${path.split("?")[0]} failed (${r.status}): ${errorDetail(r.body)}`);
    return r.body;
  }

  async read(a: { org: string; number: number; query?: string; limit: number; cursor?: string }) {
    if (!NAME.test(a.org)) throw new Error("invalid org");
    const gql = async (after: string | null, first: number) => {
      const r = await this.access.graphql(QUERY, { org: a.org, number: a.number, first, after });
      const bad = fatalErrors(r?.errors);
      if (bad.length) throw new Error(`GitHub GraphQL failed: ${JSON.stringify(bad).slice(0, 500)}`);
      const p = r?.data?.organization?.projectV2;
      if (!p) throw new Error(`project ${a.number} not found in ${a.org} (or your account can't read it)`);
      return p;
    };
    // GraphQL pages hold at most 100 items: ask for exactly what is left of `limit` (at least 1, so a cursor still advances),
    // so the reply holds no more items than were asked for and its cursor points just past the last one delivered.
    const p = await gql(a.cursor ?? null, Math.min(100, a.limit));
    const nodes: any[] = [...p.items.nodes];
    let page = p;
    while (page.items.pageInfo.hasNextPage && nodes.length < a.limit) {
      page = await gql(page.items.pageInfo.endCursor, Math.min(100, Math.max(1, a.limit - nodes.length)));
      nodes.push(...page.items.nodes);
    }
    const fields = p.fields.nodes.filter((f: any) => f?.name).map((f: any) => ({
      name: f.name, type: f.dataType, ...(f.options ? { options: f.options.map((o: any) => o.name) } : {}),
      ...(f.configuration ? { iterations: f.configuration.iterations.map((i: any) => `${i.title} (${i.startDate})`) } : {}),
    }));
    let items = nodes.map((n: any) => {
      const c = n.content ?? {};
      const values: Record<string, unknown> = {};
      for (const v of n.fieldValues.nodes) {
        const name = v?.field?.name;
        if (!name) continue;
        values[name] = v.__typename.includes("Iteration") ? { title: v.title, start: v.startDate } : (v.name ?? v.date ?? v.text ?? v.number);
      }
      return {
        type: c.__typename ?? null, title: c.title ?? null, url: c.url ?? null, repo: c.repository?.nameWithOwner ?? null, state: c.state ?? null,
        assignees: c.assignees?.nodes.map((u: any) => u.login) ?? [], labels: c.labels?.nodes.map((l: any) => l.name) ?? [], fields: values,
      };
    });
    const q = a.query?.toLowerCase();
    if (q) items = items.filter((i: any) => `${i.title} ${Object.values(i.fields).map((v) => (typeof v === "object" ? JSON.stringify(v) : v)).join(" ")}`.toLowerCase().includes(q));
    return { project: { title: p.title, url: p.url, closed: p.closed, total_items: p.items.totalCount }, fields, items, next_cursor: page.items.pageInfo.hasNextPage ? page.items.pageInfo.endCursor : null };
  }
}
