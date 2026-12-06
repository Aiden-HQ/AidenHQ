// Jira's and Confluence's tool answers as the source reads them: the pure mappers, ported from the legacy writer. Vendor
// shapes are parsed at this boundary; a field of an unexpected shape reads as absent, as the legacy optional chaining did.
import { capText, type Row, z } from "@aidenhq/core-sdk";

export const DAY = 86_400_000;
export const MINUTE = 60_000;

/** A vendor time as the kernel takes it (`+0000` offsets are Jira's): undefined when it is not a time. */
export const iso = (v: string | null | undefined): string | undefined => (v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined);

const lenient = <T extends z.ZodType>(t: T) => t.nullish().catch(undefined);
const text = lenient(z.string());
const named = lenient(z.looseObject({ name: text }));

const Person = lenient(z.looseObject({ accountId: text, displayName: text, emailAddress: text, accountType: text }));
type Person = z.infer<typeof Person>;
const SprintObject = z.looseObject({ id: z.unknown().optional(), boardId: z.unknown().optional(), state: z.unknown().optional() });
const Fields = z
  .looseObject({
    summary: text, description: z.unknown().optional(), status: lenient(z.looseObject({ name: text, statusCategory: named })), project: lenient(z.looseObject({ key: text })),
    issuetype: named, assignee: Person, reporter: Person, creator: Person, priority: named, labels: lenient(z.array(z.string())), fixVersions: lenient(z.array(z.looseObject({ name: z.string() }))),
    parent: lenient(z.looseObject({ key: text })), duedate: text, resolution: named, resolutiondate: text, created: text, updated: text,
    customFields: lenient(z.record(z.string(), z.looseObject({ id: text, value: z.unknown().optional() }))),
  })
  .catch({});
export const Issue = z.looseObject({ key: z.string(), fields: Fields.default({}) });
export type Issue = z.infer<typeof Issue>;

/** A tool answer's data: the answer itself, or the `data` Atlassian wraps it in (JSON text or structured content). */
export function toolData(tool: string, result: unknown): unknown {
  let v: unknown = result;
  if (typeof result === "string") {
    try {
      v = JSON.parse(result);
    } catch {
      throw new Error(`unexpected ${tool} response: ${result.slice(0, 200)}`);
    }
  }
  const wrapped = z.object({ data: z.unknown().refine((d) => d != null) }).safeParse(v);
  if (v === null || v === undefined) throw new Error(`unexpected ${tool} response: empty`);
  return wrapped.success ? wrapped.data.data : v;
}

const SearchAnswer = z.looseObject({ issues: z.array(z.unknown()), nextPageToken: z.string().nullish(), isLast: z.boolean().nullish() });
/** The search result as {issues, next}; an issue without a key is dropped by the caller's parse. */
export function searchPage(result: unknown): { issues: Issue[]; next?: string } {
  const o = toolData("Jira search", result);
  const a = SearchAnswer.safeParse(o);
  if (!a.success) throw new Error(`unexpected Jira search response: ${JSON.stringify(o).slice(0, 200)}`);
  const issues = a.data.issues.flatMap((i) => {
    const p = Issue.safeParse(i);
    return p.success ? [p.data] : [];
  });
  return { issues, ...(a.data.nextPageToken && !a.data.isLast ? { next: a.data.nextPageToken } : {}) };
}

/** A search answer's issue keys, strictly: an entry without a key fails the pass, so a record that cannot be read is never taken for one Jira no longer returns. */
export function searchKeys(result: unknown): { keys: string[]; next?: string } {
  const a = SearchAnswer.safeParse(toolData("Jira search", result));
  if (!a.success) throw new Error(`unexpected Jira search response: ${JSON.stringify(result).slice(0, 200)}`);
  const keys = a.data.issues.map((i) => {
    const k = z.looseObject({ key: z.string() }).safeParse(i);
    if (!k.success) throw new Error("a Jira search result has no issue key");
    return k.data.key;
  });
  return { keys, ...(a.data.nextPageToken && !a.data.isLast ? { next: a.data.nextPageToken } : {}) };
}

function plain(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  const out: string[] = [];
  const walk = (n: unknown) => {
    const o = z.looseObject({ text: z.unknown().optional(), content: z.unknown().optional(), type: z.unknown().optional() }).safeParse(n);
    if (!o.success) return;
    if (typeof o.data.text === "string") out.push(o.data.text);
    for (const c of Array.isArray(o.data.content) ? o.data.content : []) walk(c);
    if (typeof o.data.type === "string" && ["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(o.data.type)) out.push("\n");
  };
  walk(v);
  return out.join("").trim();
}

/** The custom fields (view full): the first value present among the field ids given. */
function customOf(f: Issue["fields"], ...ids: (string | undefined)[]): unknown {
  for (const c of Object.values(f.customFields ?? {})) if (c.id && ids.includes(c.id) && c.value != null) return c.value;
  return undefined;
}

const isPoints = (label: string) => /^story points?( estimate)?$/i.test(label.trim());
const sprintsOf = (v: unknown) => (Array.isArray(v) && v.length > 0 && v.every((s) => SprintObject.safeParse(s).success) ? v.map((s) => SprintObject.parse(s)) : []);

/** The ids of this site's sprint and story-point custom fields (they differ per site); absent when the site has none. */
export type FieldIds = { sprint?: string; points: string[]; failed?: boolean };
/** Bump when the fields or view the issue read uses change: the changelog queue reads every stored issue again (fieldsKey). */
const ISSUE_READ_REV = 2;
const ISSUE_FIELDS = ["summary", "description", "status", "assignee", "reporter", "creator", "priority", "issuetype", "created", "updated", "labels", "fixVersions", "project", "duedate", "parent", "resolution", "resolutiondate"];
export const fieldsKey = (ids: FieldIds) => [`rev${ISSUE_READ_REV}`, ids.sprint ?? "", ...[...ids.points].sort()].join(",");
export const fieldsFor = (ids: FieldIds) => [...ISSUE_FIELDS, ...(ids.sprint ? [ids.sprint] : []), ...ids.points];

/** What the field samples taught: the sprint field is the custom field holding sprint objects, the story-point field the one labelled "Story Points" or "Story point estimate". */
export function learnFields(ids: FieldIds, issues: Issue[]): void {
  for (const i of issues)
    for (const [label, c] of Object.entries(i.fields.customFields ?? {})) {
      if (typeof c.id !== "string") continue;
      if (!ids.sprint && sprintsOf(c.value).length) ids.sprint = c.id;
      if (isPoints(label) && !ids.points.includes(c.id)) ids.points.push(c.id); // company- and team-managed projects can use different fields
    }
}

export function issueRow(i: Issue, site: string, ids: FieldIds): Row {
  const f = i.fields;
  const sprints = sprintsOf(customOf(f, ids.sprint));
  const current = sprints.find((s) => s.state === "active") ?? sprints.at(-1);
  const d = capText(plain(f.description));
  const points = customOf(f, ...ids.points);
  return {
    key: i.key, project: f.project?.key ?? i.key.split("-")[0] ?? null, issue_type: f.issuetype?.name ?? null, summary: capText(f.summary ?? null).text,
    description: d.text, description_truncated: d.truncated, status: f.status?.name ?? null, status_category: f.status?.statusCategory?.name ?? null,
    assignee_id: f.assignee?.accountId ?? null, assignee: f.assignee?.displayName ?? null, reporter_id: f.reporter?.accountId ?? null, priority: f.priority?.name ?? null,
    labels: [...(f.labels ?? [])].sort(), fix_versions: (f.fixVersions ?? []).map((v) => v.name).sort(), parent_key: f.parent?.key ?? null,
    // Field ids unknown because discovery failed: leave the stored sprint and points alone rather than clear them.
    ...(ids.failed ? {} : { sprint: typeof current?.state === "string" ? sprintName(current) : null, sprint_ids: sprints.map((s) => Number(s.id)).filter(Number.isFinite), story_points: Number.isFinite(Number(points)) && points != null ? Number(points) : null }),
    due_date: f.duedate ?? null,
    resolution: f.resolution?.name ?? null, resolved_at: f.resolutiondate ?? null, created_at_src: f.created ?? null, source_updated_at: f.updated ?? null,
    url: `${site.replace(/\/$/, "")}/browse/${i.key}`, deleted: false,
  };
}
const sprintName = (s: Record<string, unknown>) => (typeof s.name === "string" ? s.name : null);

/** The people on an issue, for src_jira.users (Jira hides emailAddress in issue payloads unless it shows). */
export function peopleOf(i: Issue): Row[] {
  const f = i.fields;
  return [f.assignee, f.reporter, f.creator]
    .filter((u): u is NonNullable<Person> & { accountId: string } => typeof u?.accountId === "string")
    .map((u) => ({ user_id: u.accountId, display_name: u.displayName ?? null, ...(u.emailAddress ? { email: u.emailAddress } : {}), is_bot: u.accountType === "app" }));
}

/** The list a board tool answers: a bare list, or under `name` or `values`. */
export function listOf(o: unknown, name: string): unknown[] {
  if (Array.isArray(o)) return o;
  const r = z.looseObject({}).safeParse(o);
  const v: unknown = r.success ? (Object.hasOwn(r.data, name) ? r.data[name] : r.data.values) : undefined;
  return Array.isArray(v) ? v : [];
}

const Change = z.looseObject({ field: z.unknown().optional(), fieldId: z.unknown().optional(), from: z.unknown().optional(), fromString: z.unknown().optional(), to: z.unknown().optional(), toString: z.unknown().optional() });
const Entry = z.looseObject({ created: text, author: Person, items: lenient(z.array(z.unknown())) });
export const ChangelogPage = z.looseObject({ values: z.array(z.unknown()), isLast: z.boolean().optional(), total: z.unknown().optional() });

const SIMPLE_FIELDS = new Set(["status", "resolution", "assignee"]);
const str = (v: unknown) => (typeof v === "string" ? v : null);

/** The changelog rows worth keeping from entry number `entryNo`: status, resolution, assignee, and the sprint and story-point fields by their ids. */
export function changeRows(key: string, entryNo: number, entry: unknown, ids: FieldIds): { row: Row; at: string | null }[] {
  const e = Entry.safeParse(entry);
  if (!e.success) return [];
  return (e.data.items ?? []).flatMap((raw, k) => {
    const it = Change.safeParse(raw);
    if (!it.success) return [];
    const c = it.data;
    const kept = (ids.sprint != null && c.fieldId === ids.sprint) || ids.points.includes(String(c.fieldId)) || SIMPLE_FIELDS.has(String(c.field).toLowerCase());
    if (!kept) return [];
    return [{
      at: e.data.created ?? null,
      row: {
        issue_key: key, entry_no: entryNo, item_no: k, project: key.split("-")[0] ?? null, changed_at: e.data.created ?? null, author_id: e.data.author?.accountId ?? null, author: e.data.author?.displayName ?? null,
        field: str(c.field), field_id: str(c.fieldId), from_id: str(c.from), from_value: capText(str(c.fromString), 1024).text, to_id: str(c.to),
        // an own key: a missing one reads Object.prototype.toString
        to_value: capText(Object.hasOwn(c, "toString") ? str(c.toString) : null, 1024).text,
      },
    }];
  });
}

// Confluence: pages by CQL, metadata only.
const CqlAnswer = z.union([
  z.array(z.unknown()).transform((items): { items: unknown[]; next: string | undefined } => ({ items, next: undefined })),
  z
    .looseObject({ results: z.array(z.unknown()).optional(), pages: z.array(z.unknown()).optional(), nextCursor: z.unknown().optional(), next_cursor: z.unknown().optional(), cursor: z.unknown().optional(), _links: z.looseObject({ next: z.unknown().optional() }).optional() })
    .transform((o) => {
      const link = o._links?.next;
      const next = [o.nextCursor, o.next_cursor, o.cursor].find((v) => v != null) ?? (typeof link === "string" ? (new URLSearchParams(link.split("?")[1] ?? "").get("cursor") ?? undefined) : undefined);
      return { items: o.results ?? o.pages, next: typeof next === "string" || typeof next === "number" ? String(next) : undefined };
    }),
]);
export function confluencePage(result: unknown): { items: unknown[]; next?: string } {
  const raw = toolData("searchConfluence", result);
  const o = z.object({ data: z.unknown().optional() }).safeParse(raw);
  const a = CqlAnswer.safeParse(o.success && o.data.data != null ? o.data.data : raw);
  if (!a.success || !a.data.items) throw new Error(`unexpected searchConfluence response: ${JSON.stringify(raw).slice(0, 200)}`);
  return { items: a.data.items, ...(a.data.next && a.data.items.length ? { next: a.data.next } : {}) };
}

function pageUrl(site: string, id: string, ...links: unknown[]): string {
  const base = site.replace(/\/$/, "");
  for (const l of links) {
    if (typeof l !== "string" || !l) continue;
    if (/^https?:/.test(l)) return l;
    const path = l.startsWith("/") ? l : `/${l}`;
    return `${base}${path.startsWith("/wiki") ? "" : "/wiki"}${path}`;
  }
  return `${base}/wiki/pages/viewpage.action?pageId=${id}`;
}

const stripHtml = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const Links = lenient(z.looseObject({ webui: z.unknown().optional() }));
const Who = lenient(z.looseObject({ accountId: text, displayName: text, publicName: text }));
const Content = z.looseObject({
  id: z.unknown().optional(), contentId: z.unknown().optional(), title: text, excerpt: z.unknown().optional(), url: z.unknown().optional(), lastModified: text, updatedAt: text, spaceKey: text, _links: Links, createdAt: text,
  space: lenient(z.looseObject({ key: text })), version: lenient(z.looseObject({ number: z.unknown().optional(), when: text, by: Who })), history: lenient(z.looseObject({ createdBy: Who, createdDate: text })),
  createdBy: Who, author: Who, lastModifiedBy: Who,
});

/** One page row from a CQL result: the result wraps the content (`content`) or is it. */
export function pageRow(r: unknown, site: string): Row | undefined {
  const outer = Content.safeParse(r);
  if (!outer.success) return undefined;
  const inner = z.looseObject({ content: z.unknown().optional() }).safeParse(r);
  const c = Content.safeParse(inner.success && typeof inner.data.content === "object" && inner.data.content !== null ? inner.data.content : r);
  if (!c.success) return undefined;
  const [o, x] = [outer.data, c.data];
  const id = x.id ?? o.id ?? o.contentId;
  if (id == null) return undefined;
  const v = x.version ?? o.version;
  const created = x.history?.createdBy ?? x.createdBy ?? x.author;
  const by = v?.by ?? x.lastModifiedBy;
  const updated = v?.when ?? o.lastModified ?? x.lastModified ?? x.updatedAt ?? null;
  const excerpt = String(o.excerpt ?? x.excerpt ?? "");
  return {
    page_id: String(id), space: x.space?.key ?? x.spaceKey ?? o.space?.key ?? o.spaceKey ?? null, title: capText(x.title ?? o.title ?? null).text,
    url: pageUrl(site, String(id), o.url, x._links?.webui, o._links?.webui), owner_id: created?.accountId ?? null, owner_name: created?.displayName ?? created?.publicName ?? null,
    last_modified_by: by?.displayName ?? by?.publicName ?? by?.accountId ?? null, created_at_src: x.history?.createdDate ?? x.createdAt ?? null,
    source_updated_at: updated, version: v?.number != null ? String(v.number) : updated, body_excerpt: capText(stripHtml(excerpt) || null, 1000).text,
  };
}

const Resource = z.looseObject({ id: z.unknown().optional(), cloudId: z.unknown().optional(), url: z.unknown().optional() });
/** The configured site's cloudId from getAccessibleAtlassianResources' answer (a bare list, `{ resources }` or `{ data: { resources } }`); undefined when the account can't reach that site. */
export function siteCloudId(result: unknown, siteUrl: string): string | undefined {
  const want = new URL(siteUrl).host.toLowerCase();
  const v = toolData("getAccessibleAtlassianResources", result);
  const list = z.array(z.unknown()).safeParse(v).data ?? z.looseObject({ resources: z.array(z.unknown()).optional() }).safeParse(v).data?.resources ?? [];
  for (const raw of list) {
    const s = Resource.safeParse(raw);
    if (!s.success) continue;
    const id = typeof s.data.id === "string" ? s.data.id : s.data.cloudId;
    if (typeof id === "string" && typeof s.data.url === "string" && URL.canParse(s.data.url) && new URL(s.data.url).host.toLowerCase() === want) return id;
  }
  return undefined;
}
