import { z } from "zod";
import type { Json } from "./module.ts";

// The source contract (phase 4): a source module declares its tables and maps vendor pages; the kernel owns the
// store, cursors, history and events. Everything a module returns is untrusted and parsed with these schemas before
// the kernel acts on it. This file is types and Zod only.

const Json: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(Json), z.record(z.string(), Json)]));

// The one JSON schema modules parse untrusted values with.
export const JsonSchema = Json;

const iso = z.iso.datetime({ offset: true });
// Identifiers the kernel puts into generated SQL: lowercase, short, never quoted.
export const Ident = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/, "use lowercase letters, digits and _ (at most 63)");

// Every column type a source table may use: the types today's source tables use, nothing that can carry a default,
// a constraint or a second statement.
export const COLUMN_TYPES = ["text", "boolean", "integer", "bigint", "numeric", "real", "double precision", "date", "timestamptz", "jsonb", "text[]", "integer[]"] as const;

// The columns the kernel adds to every table (and the two tables it adds to every schema): a module may not declare them.
export const HOST_COLUMNS = ["workspace_id", "baseline", "first_seen_at", "ingested_at", "seq", "tsv"] as const;
export const HOST_TABLES = ["change"] as const;

export const Table = z.strictObject({
  name: Ident,
  key: z.array(Ident).min(1),
  // Each written column and its type, keys included; the type is checked against COLUMN_TYPES by the kernel, which
  // names the table and column it refuses.
  cols: z.record(z.string(), z.string()),
  // Columns whose changes on an existing row go to `<schema>.change`.
  tracked: z.array(Ident).default([]),
  scope: Ident.optional(),
  url: Ident.optional(),
  search: z.array(Ident).optional(),
  // One derived event per news row: `kind`, and the column whose value names the event's resource.
  announce: z.strictObject({ kind: z.string().min(1), resource: Ident }).optional(),
  // The feature modules whose enablement needs this table written even with bulk ingest off.
  requiredBy: z.array(z.string().min(1)).optional(),
  // A history write never revives a row whose `deleted` column is true, nor overwrites one whose `edited` time is newer.
  deleted: Ident.optional(),
  edited: Ident.optional(),
});
export type Table = z.infer<typeof Table>;

// A view is its own `select`, or `table`: one view over that table's columns, in their declared order, then the host's
// columns (and `tsv` when the table is searchable). Only a view that joins, filters, renames or reorders writes a select.
export const ViewDecl = z.union([
  z.strictObject({ name: Ident, select: z.string().min(1), comment: z.string().optional() }),
  z.strictObject({ name: Ident, table: Ident, comment: z.string().optional() }),
]);
export type ViewDecl = z.input<typeof ViewDecl>;
export type ResolvedView = { name: string; select: string; comment?: string | undefined };

const HOST_VIEW_COLUMNS = ["baseline", "first_seen_at", "ingested_at", "seq"];

/** The `select` of the default view over a table. */
export function tableViewSelect(source: string, t: Table): string {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const cols = [...Object.keys(t.cols).map(quote), ...HOST_VIEW_COLUMNS, ...(t.search?.length ? ["tsv"] : [])];
  return `SELECT ${cols.join(", ")} FROM ${quote(`src_${source}`)}.${quote(t.name)}`;
}

// The static half of a source, fixed at load: what the kernel creates and how it schedules passes.
export const SourceDecl = z.strictObject({
  name: Ident,
  tables: z.array(Table),
  views: z.array(ViewDecl).default([]),
  // Named read-only SQL over the source's own schema, run by `sources.read`.
  reads: z.record(Ident, z.string().min(1)).default({}),
  cursor: z.enum(["time", "token"]),
  overlapMs: z.number().int().min(0).default(0),
  historyDays: z.number().int().min(0),
  everyMs: z.number().int().min(0),
}).transform((d, ctx): Omit<typeof d, "views"> & { views: ResolvedView[] } => {
  const views = d.views.map((v, i): ResolvedView => {
    if ("select" in v) return v;
    const t = d.tables.find((x) => x.name === v.table);
    if (!t) {
      ctx.addIssue({ code: "custom", path: ["views", i, "table"], message: `view ${v.name}: table ${v.table} is not declared` });
      return { name: v.name, select: "" };
    }
    return { name: v.name, select: tableViewSelect(d.name, t), comment: v.comment };
  });
  return { ...d, views };
});
export type SourceDecl = z.input<typeof SourceDecl>;
export type ParsedSourceDecl = z.infer<typeof SourceDecl>;

export const Cursor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("time"), high: iso, page: z.string().optional() }),
  z.strictObject({
    kind: z.literal("token"),
    token: z.string(),
    page: z.string().optional(),
    // A repair listing since `since` runs before `token` is read (S4).
    repair: z.strictObject({ since: iso, page: z.string().optional() }).optional(),
  }),
]);
export type Cursor = z.infer<typeof Cursor>;

export const WindowExpired = z.strictObject({ windowExpired: z.strictObject({ earliest: iso }) });
export type WindowExpired = z.infer<typeof WindowExpired>;

export const ScopeDecl = z.strictObject({
  scope: z.string().min(1).max(500),
  retire: z.enum(["keep", "purge"]),
  historyDays: z.number().int().min(0).optional(),
  everyMs: z.number().int().min(0).optional(),
  requiredBy: z.array(z.string().min(1)).optional(),
});
export type ScopeDecl = z.infer<typeof ScopeDecl>;

export const SourceEvent = z.strictObject({
  connection: z.string().optional(),
  resource: z.string().optional(),
  id: z.string().min(1),
  kind: z.string().min(1),
  object: z.string().optional(),
  revision: z.string().optional(),
  deleted: z.boolean().optional(),
  author: z.string().optional(),
  author_name: z.string().optional(),
  text: z.string().optional(),
  labels: z.array(z.string()).optional(),
  bot: z.boolean().optional(),
  url: z.string().optional(),
  thread: z.string().optional(),
  truncated: z.boolean().optional(),
  data: z.record(z.string(), Json).optional(),
  from_owner: z.boolean().optional(),
  to_agent: z.string().optional(),
  entry: z.string().optional(),
});
export type SourceEvent = z.infer<typeof SourceEvent>;

export type Row = Record<string, Json>;
const RowSchema = z.record(z.string(), Json);

export const Item = z.strictObject({
  at: iso,
  table: Ident.optional(),
  row: RowSchema.optional(),
  // Blank text, keep no copy: earlier text revisions in the change log are blanked too.
  tombstone: z.literal(true).optional(),
  events: z.array(SourceEvent).optional(),
  // After a complete refresh: delete rows of `table` matching `where` whose key is not in `keys`.
  replace: z.strictObject({ table: Ident, where: RowSchema, keys: z.array(RowSchema) }).optional(),
});
export type Item = z.infer<typeof Item>;

export const Page = z.strictObject({
  // Items are parsed one by one by the kernel, so one malformed item never fails its page.
  items: z.array(z.unknown()),
  next: Cursor.optional(),
  done: z.boolean(),
  retryAfterMs: z.number().int().min(0).optional(),
  // Nothing was read from the vendor (the module held its own read back): the page only waits, so it proves nothing about
  // the vendor, such as an authorization the scope is waiting on.
  unread: z.literal(true).optional(),
  state: z.strictObject({ set: z.record(z.string(), Json).optional(), del: z.array(z.string()).optional() }).optional(),
  lost: z.strictObject({ from: iso, to: iso }).optional(),
  measured: z.strictObject({ total: z.number().int().min(0).optional(), fetched: z.number().int().min(0).optional() }).optional(),
});
export type Page = Omit<z.infer<typeof Page>, "items"> & { items: Item[] };

// Where the kernel asks a fetch to read from (decided in the kernel, never by the module).
export type FetchFrom =
  | { since: string; page?: string }
  | { token: string; page?: string }
  | { token: string; repair: { since: string; page?: string } }
  | { since: string; until: string; page?: string };

// An authorization refusal only the owner can clear (a sign-in that expired or was revoked, an org's SAML SSO, an OAuth app an
// org restricts, a GitHub App not installed). `message` is the provider's own words and `url` where the owner fixes it (the
// SSO or grant page, or the board's connect page). A transient refusal (a timeout, a 5xx, a rate limit) is never this.
export const AuthNeed = z.strictObject({
  cause: z.enum(["expired", "forbidden", "sso", "restricted", "app_not_installed"]),
  message: z.string().min(1).max(1000),
  url: z.string().min(1).max(1000).optional(),
});
export type AuthNeed = z.infer<typeof AuthNeed>;

// What a fetch answers across the worker boundary: a page, or one of the signals the kernel acts on. `needsAuthorization`: the
// vendor refused for authorization only, so the kernel counts it and backs the scope off instead of retrying every pass.
export const FetchResult = z.union([
  z.strictObject({ page: Page }),
  z.strictObject({ cursorInvalid: z.literal(true) }),
  z.strictObject({ rateLimited: z.strictObject({ retryAfterMs: z.number().int().min(0).optional() }) }),
  z.strictObject({ needsAuthorization: AuthNeed }),
]);
export type FetchResult = { page: Page } | { cursorInvalid: true } | { rateLimited: { retryAfterMs?: number } } | { needsAuthorization: AuthNeed };

export const StartResult = z.union([Cursor, WindowExpired]);
export type StartResult = Cursor | WindowExpired;

// One pushed delivery, as the kernel hands it to `webhook`: a verified HTTP request or a held connection's frame (Socket
// Mode pushes the same shape through `sources.push`), so one mapping serves both transports.
export const Envelope = z.strictObject({
  type: z.string().min(1),
  payload: Json,
  headers: z.record(z.string(), z.string()).optional(),
});
export type Envelope = z.infer<typeof Envelope>;

// What `webhook` answers: the account and scope the delivery belongs to (checked by the kernel), its items, and for a
// held connection the resume point; or a refusal of a payload for an installation this instance does not hold.
export const WebhookResult = z.union([
  z.strictObject({ reject: z.literal("foreign_installation") }),
  z.strictObject({ account: z.string().min(1), scope: z.string().min(1), items: z.array(z.unknown()), position: z.string().optional() }),
]);
export type WebhookResult = { reject: "foreign_installation" } | { account: string; scope: string; items: Item[]; position?: string };

// What the `decl` op answers: the source's declaration and whether the module holds a vendor connection (`listen`).
export const DeclResult = z.strictObject({ decl: z.unknown(), listen: z.boolean().default(false) });
export type DeclResult = { decl: SourceDecl; listen?: boolean };
