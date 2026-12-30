import { z } from "zod";

// The source contract (phase 4): a source module declares its tables and maps vendor pages; the kernel owns the
// store, cursors, history and events. Everything a module returns is untrusted and parsed with these schemas before
// the kernel acts on it. This file is types and Zod only.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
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
  // The feature modules whose enablement needs this table written even with bulk ingest off. The reserved entry `@feeds` follows consumers'
  // declared demand instead: written while a loaded module lists `<connection>.<this table>` in its manifest's `feeds`.
  requiredBy: z.array(z.string().min(1)).optional(),
  // A history write never revives a row whose `deleted` column is true, nor overwrites one whose `edited` time is newer.
  deleted: Ident.optional(),
  edited: Ident.optional(),
  // A timestamptz column that takes the written row's value on every write of an existing row, whether or not anything else
  // changed: when the vendor last showed the row. Writing it is never a change (no `seq` move, no change-log entry), so a
  // module can tell what a complete listing did not return.
  seen: Ident.optional(),
  // Readers (agents' warehouse_query, an app's reads) select the table itself, as they do a view: a people table that other
  // tables' rows join (`USERS`).
  open: z.boolean().optional(),
  // The table's plain projection as a view: its columns (less `hide`), then the kernel's own (`baseline`, `first_seen_at`,
  // `ingested_at`, `seq`, and `tsv` when searched), so a column added to `cols` is in the view. Joins and aggregates stay a `ViewDecl`.
  view: z.strictObject({ name: Ident, comment: z.string().min(1), hide: z.array(Ident).optional() }).optional(),
});
export type Table = z.infer<typeof Table>;

export const ViewDecl = z.strictObject({ name: Ident, select: z.string().min(1), comment: z.string().optional() });
export type ViewDecl = z.infer<typeof ViewDecl>;

// A scope's historyDays is its window in days; -1 is the all-history mode, with no date window.
export const HISTORY_ALL_DAYS = -1;

// The static half of a source, fixed at load: what the kernel creates and how it schedules passes.
export const SourceDecl = z.strictObject({
  name: Ident,
  tables: z.array(Table),
  views: z.array(ViewDecl).default([]),
  // The `changes` view over the source's change log (`<schema>.change`): `seq, entity, entity_id, scope, field, old_value, new_value, url,
  // observed_at, baseline`; `scope` names the column `scope` is read as, `url: false` leaves that column out.
  changes: z.strictObject({ comment: z.string().min(1), scope: Ident.optional(), url: z.boolean().optional() }).optional(),
  // Named read-only SQL over the source's own schema, run by `sources.read`.
  reads: z.record(Ident, z.string().min(1)).default({}),
  cursor: z.enum(["time", "token"]),
  overlapMs: z.number().int().min(0).default(0),
  historyDays: z.number().int().min(HISTORY_ALL_DAYS),
  everyMs: z.number().int().min(0),
  // Where an event's id is unique (C2): "account" when the account key is the vendor namespace itself (a verified mailbox, a
  // Telegram account), "event" when each event names it (`SourceEvent.ns`: a Slack team, Drive's global file ids).
  namespace: z.enum(["account", "event"]).default("account"),
  // A fixed limit of what the vendor lets a recovery read, stated once (edits to older messages cannot be listed).
  note: z.string().min(1).max(1000).optional(),
});
export type SourceDecl = z.input<typeof SourceDecl>;
export type ParsedSourceDecl = z.infer<typeof SourceDecl>;

export const Cursor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("time"), high: iso, page: z.string().optional() }),
  z.strictObject({ kind: z.literal("token"), token: z.string(), page: z.string().optional() }),
]);
export type Cursor = z.infer<typeof Cursor>;

export const WindowExpired = z.strictObject({ windowExpired: z.strictObject({ earliest: iso }) });
export type WindowExpired = z.infer<typeof WindowExpired>;

export const ScopeDecl = z.strictObject({
  scope: z.string().min(1).max(500),
  retire: z.enum(["keep", "purge"]),
  historyDays: z.number().int().min(HISTORY_ALL_DAYS).optional(),
  everyMs: z.number().int().min(0).optional(),
  // As a table's `requiredBy`; a scope's own stream is its name before `:`, and `@feeds:<stream>` names another stream.
  requiredBy: z.array(z.string().min(1)).optional(),
  // When the vendor created the conversation, where it says: a scope created after the account's activation (a DM opened
  // during a gap) is read from then; one without it, or older, starts silent at now.
  created: iso.optional(),
});
export type ScopeDecl = z.infer<typeof ScopeDecl>;

// What a source op answers for `scopes`: the declarations now, or the declarations beside `preserve`, the scope names or
// scope prefixes ending in `:`, `/` or `@` whose listing was incomplete (a network error, a 5xx, a refused read), with the
// `requiredBy` policy that would apply if the listing succeeded (when known): existing scopes matching one keep their state
// while the policy still needs them, and are left untouched when the policy is unknown. A successful listing (a confirmed
// 404, an empty result) is complete.
export const PreservedScope = z.strictObject({
  scope: z.string().min(1).max(500),
  requiredBy: z.array(z.string().min(1)).optional(),
});
export type PreservedScope = { scope: string; requiredBy?: string[] | undefined };

export const ScopesResult = z.union([
  z.array(ScopeDecl),
  z.strictObject({
    scopes: z.array(ScopeDecl),
    preserve: z.array(PreservedScope).optional(),
  }),
]);
export type ScopesResult = ScopeDecl[] | { scopes: ScopeDecl[]; preserve?: PreservedScope[] | undefined };

// Who a message is addressed to, as its connection knows it: routing facts in code, each `null` when the source cannot say
// (never guessed). `conversation`: a one-to-one DM, a group chat, or a channel; `conversation_size`: its members when known;
// `mentions_owner`: names the owner by user id; `group_mention`: a group handle (`@here`, a user group); `reply_to_owner`:
// answers the owner's own message; `owner_in_thread`: the owner started the thread or wrote in it earlier;
// `owner_active_recent`: the owner wrote in the conversation in the 24 hours before it; `external`: the author is outside
// the owner's workspace or organisation.
export const Addressing = z.strictObject({
  conversation: z.enum(["direct", "group", "channel"]).nullable(),
  conversation_size: z.number().int().min(1).nullable(),
  mentions_owner: z.boolean().nullable(),
  mentions_others: z.boolean().nullable(),
  group_mention: z.boolean().nullable(),
  reply_to_owner: z.boolean().nullable(),
  owner_in_thread: z.boolean().nullable(),
  owner_active_recent: z.boolean().nullable(),
  external: z.boolean().nullable(),
});
export type Addressing = z.infer<typeof Addressing>;

// A channel or group conversation of this many members or more is wide: a message in it that reaches nobody is nobody's ask of the owner.
export const GROUP_GATE = 6;

export const SourceEvent = z.strictObject({
  connection: z.string().optional(),
  // The vendor namespace the id is unique in, for a source that declares `namespace: "event"`.
  ns: z.string().min(1).max(500).optional(),
  // Routing facts: the vendor ids of the other parties (recipients, the DM peer, mentioned users).
  parties: z.array(z.string().min(1).max(500)).max(200).optional(),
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
  addressing: Addressing.optional(),
  // Who sent it, as the vendor says; the kernel honours it only from an attesting connection.
  principal: z.strictObject({ subject: z.string(), member: z.boolean(), guest: z.boolean(), org: z.string().nullable(), verified: z.literal("vendor").nullable() }).optional(),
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
  // The module has just read this object at the vendor, available to the account (a listing page, a read of the one object): the
  // row revives a deleted one without a newer edit (a file shared again, restored), but never replaces a newer edit it holds.
  present: z.literal(true).optional(),
  events: z.array(SourceEvent).optional(),
  // The features that need this item with bulk ingest off; it replaces its table's `requiredBy` for the row and its events.
  // `[]`: only with bulk ingest on.
  requiredBy: z.array(z.string().min(1)).optional(),
  // After a complete refresh: delete rows of `table` matching `where` whose key is not in `keys`.
  replace: z.strictObject({ table: Ident, where: RowSchema, keys: z.array(RowSchema) }).optional(),
});
export type Item = z.infer<typeof Item>;

export const Page = z.strictObject({
  // Items are parsed one by one by the kernel, so one malformed item never fails its page.
  items: z.array(z.unknown()),
  // Records of the vendor's feed the module could not read as an item (a malformed or corrupt one): each becomes a visible
  // `invalid_item` disposition naming `ref` (its place in the feed) and `why`, never the record, and the cursor moves past it.
  invalid: z.array(z.strictObject({ ref: z.string().max(500), why: z.string().max(1000) })).optional(),
  next: Cursor.optional(),
  done: z.boolean(),
  // The vendor asked for a pause on a good page (a limit it paces by): the whole account waits it.
  retryAfterMs: z.number().int().min(0).optional(),
  // The module holds this scope back (a budget it keeps for live reads, a search to read again): nothing was refused, so only
  // this scope waits.
  yieldMs: z.number().int().min(0).optional(),
  // Nothing was read from the vendor (the module held its own read back): the page only waits, so it proves nothing about
  // the vendor, such as an authorization the scope is waiting on.
  unread: z.literal(true).optional(),
  state: z.strictObject({ set: z.record(z.string(), Json).optional(), del: z.array(z.string()).optional() }).optional(),
  // Ranges the vendor can no longer serve: each a `window_expired` with exact bounds.
  lost: z.array(z.strictObject({ from: iso, to: iso, why: z.string().max(1000).optional() })).optional(),
  measured: z.strictObject({ total: z.number().int().min(0).optional(), fetched: z.number().int().min(0).optional() }).optional(),
});
export type Page = Omit<z.infer<typeof Page>, "items"> & { items: Item[] };

// Where the kernel asks a fetch to read from (decided in the kernel, never by the module).
export type FetchFrom =
  | { since: string; page?: string }
  | { token: string; page?: string }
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
  z.strictObject({ rateLimited: z.strictObject({ retryAfterMs: z.number().int().min(0).optional(), /** Who spent the budget, in the vendor's words and the module's: shown as the scope's error. */ why: z.string().max(500).optional() }) }),
  z.strictObject({ needsAuthorization: AuthNeed }),
]);
export type FetchResult = { page: Page } | { cursorInvalid: true } | { rateLimited: { retryAfterMs?: number; why?: string } } | { needsAuthorization: AuthNeed };

// A `start` answers its first cursor, a window the vendor cannot list, or the same authorization refusal a fetch can answer.
export const StartResult = z.union([Cursor, WindowExpired, z.strictObject({ needsAuthorization: AuthNeed })]);
export type StartResult = Cursor | WindowExpired | { needsAuthorization: AuthNeed };

// One pushed delivery, as the kernel hands it to `webhook`: a verified HTTP request or a held connection's frame (Socket
// Mode pushes the same shape through `sources.push`), so one mapping serves both transports.
export const Envelope = z.strictObject({
  type: z.string().min(1),
  payload: Json,
  headers: z.record(z.string(), z.string()).optional(),
});
export type Envelope = z.infer<typeof Envelope>;

// What `webhook` answers: the account and scope the delivery belongs to (checked by the kernel), its items, for a held connection the
// resume point, and the scope's module state to change with the last of them (the state a push keeps current, as a fetch does); or a
// refusal of a payload for an installation this instance does not hold. `defer`: read these scopes back from `from` (the vendor's
// delivery cannot stage a file yet): the kernel owes the gap before acknowledging and commits no item.
export const WebhookResult = z.union([
  z.strictObject({ reject: z.literal("foreign_installation") }),
  z.strictObject({ account: z.string().min(1), scope: z.string().min(1), items: z.array(z.unknown()), position: z.string().optional(), state: z.strictObject({ set: z.record(z.string(), Json).optional(), del: z.array(z.string()).optional() }).optional(), defer: z.strictObject({ scopes: z.array(z.string().min(1)).min(1).max(1000), from: iso.optional() }).optional() }),
]);
export type WebhookResult = { reject: "foreign_installation" } | { account: string; scope: string; items: Item[]; position?: string; state?: { set?: Record<string, Json>; del?: string[] }; defer?: { scopes: string[]; from?: string } };

// What the `decl` op answers: the source's declaration and whether the module holds a vendor connection (`listen`).
export const DeclResult = z.strictObject({ decl: z.unknown(), listen: z.boolean().default(false) });
export type DeclResult = { decl: SourceDecl; listen?: boolean };
