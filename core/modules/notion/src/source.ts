// src_notion: reads Notion through the connection's own tools (the module's own connection, read tools only), never the vendor's REST API: the
// connector's OAuth token is bound to the MCP address. No Notion tool lists "changed since", so each pass re-reads the pages the owner touches
// (edited by them, recently viewed) and their comments, and what is unchanged is a no-op row. News is only what involves the owner: a comment
// that mentions them or sits in a discussion they wrote in, against a comments snapshot we already hold.
import { capText, readOwn, readTool, ShapeError, toolObject, USERS, z, type HostApi, type Item, type Page, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
import { commentSignal, commentsText, parseHits, parseSelf, parseUsers, type CommentSignal, type Hit, type Self } from "./map.ts";

const CONNECTION = "notion";
const FEATURE = ["intake"];
const PEOPLE = ["apps-platform"];
// Pages watched each pass, at most this many per source list: the owner's edits and their recent views.
const WATCH = 50;
// A pass reads this many comment sets at most; the rest follow on the next passes.
const COMMENT_READS = 100;
// How the connector or Notion says a tool isn't in this connection (a workspace admin's selected list, or a grant).
const UNAVAILABLE = /doesn't offer|does not offer|unknown tool|no such tool|tool .*not (found|available|enabled|listed)|not in this connection|isn't granted|not granted|is not offered|gone upstream|forbidden/i;

// A page the connection can no longer read: not an outage, and not coming back by itself.
const PERMANENT = /object_not_found|could not find|not found|no access|forbidden|restricted|archived/i;

const PAGE: Table = {
  name: "page", key: ["page_id"],
  cols: { page_id: "text", type: "text", title: "text", url: "text", last_edited_at: "timestamptz", workspace: "text" },
  tracked: ["title", "last_edited_at"], scope: "workspace", url: "url", search: ["title"],
};
const COMMENTS: Table = {
  name: "page_comments", key: ["page_id"],
  cols: { page_id: "text", title: "text", url: "text", comments_hash: "text", comments_text: "text", mentions_me: "boolean", owner_in: "boolean", workspace: "text" },
  tracked: ["comments_hash"], scope: "workspace", url: "url", search: ["comments_text"], requiredBy: FEATURE,
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const decl: SourceDecl = {
  name: "notion",
  // People are read by the apps platform's people matching; the pages themselves are the bulk-ingest toggle's.
  tables: [PAGE, COMMENTS, { ...USERS, requiredBy: PEOPLE }],
  views: [
    { name: "pages", select: `SELECT page_id, type, title, url, last_edited_at, workspace, ${common}, tsv FROM src_notion.page`, comment: "Pages, database rows and databases (type) the owner edited or recently viewed, from notion-search and notion-list-recent-pages; not the whole workspace. last_edited_at is Notion's; first_seen_at ours; baseline = from the first sync." },
    { name: "comments", select: `SELECT page_id, title, url, comments_hash, comments_text, mentions_me, owner_in, workspace, ${common}, tsv FROM src_notion.page_comments`, comment: "The latest text of each watched page's comments as notion-get-comments returned it (one row per page, not per comment); mentions_me = the owner is mentioned, owner_in = the owner wrote in a discussion on it. comments_hash changes with every new comment." },
    { name: "changes", select: "SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_notion.change", comment: "Field changes after the baseline: entity page (title, last_edited_at) or page_comments (comments_hash), scope = workspace id." },
  ],
  reads: { comments_hash_of: "SELECT page_id, comments_hash FROM src_notion.page_comments WHERE workspace_id = $1 AND page_id = ANY($2::text[])" },
  cursor: "token",
  overlapMs: 0,
  historyDays: 0,
  everyMs: 5 * 60_000,
};

export function commentsEvent(self: Self, page: { id: string; title: string | null; url: string | null }, s: CommentSignal) {
  return {
    resource: self.workspaceId,
    id: `comments:${page.id}:${s.hash}`,
    object: `page:${page.id}`,
    kind: "comments",
    thread: page.id,
    text: `New activity in the comments on "${page.title ?? "an untitled page"}"${s.mentionsMe ? ", mentioning you" : ", in a discussion you are in"}. Read them with notion-get-comments.`,
    labels: s.mentionsMe ? ["mentions_me"] : ["replies_to_me"],
    ...(page.url ? { url: page.url } : {}),
    data: { page_id: page.id, title: (page.title ?? "").slice(0, 200), workspace: self.workspaceName ?? self.workspaceId },
  };
}

const when = (v: string | null) => (v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const call = (ctx: HostApi, tool: string, args: Record<string, unknown>) => readTool(ctx, CONNECTION, tool, args);

export function notion(now: () => Date = () => new Date()): SourceImpl {
  return {
    decl,
    async scopes() {
      return [{ scope: "pages", retire: "keep", requiredBy: [...FEATURE, ...PEOPLE] }];
    },
    // No cursor moves: every pass re-reads the watched set.
    async start() {
      return { kind: "token", token: "watched" };
    },
    async fetch(_at, _from, _mode, state, ctx): Promise<Page> {
      const stamp = now().toISOString();
      const self = parseSelf(toolObject("notion-get-self", await call(ctx, "notion-get-self", {})));
      if (!self.email) throw new Error("notion-get-self returned no user email: people are matched by the email the source gives, so the sign-in must be a person's");
      const items: Item[] = [];

      // The workspace's people, every page of notion-get-users (`start_cursor`, `next_cursor`).
      for (let cursor: string | undefined, n = 0; n < 100; n++) {
        const p = parseUsers(toolObject("notion-get-users", await call(ctx, "notion-get-users", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) })));
        for (const u of p.users) items.push({ at: stamp, table: "users", row: { ...u, handle: null } });
        if (!p.next) break;
        cursor = p.next;
      }

      const watched = new Map<string, Hit>();
      const edited = parseHits("notion-search", toolObject("notion-search", await call(ctx, "notion-search", { query: "", filters: { edited_by_user_ids: ["me"] }, sort: "last_edited", page_size: WATCH })));
      const recent: Hit[] = [];
      try {
        // Every page of the list the server gives (`nextCursor`), so the watched set is the whole of it (the server ranks the user's 1,000 top pages).
        // A workspace-owned connection's admin may leave this tool out: the edited pages are still watched. Any other failure fails the pass.
        for (let cursor: string | undefined, n = 0; n < 20; n++) {
          const p = parseHits("notion-list-recent-pages", toolObject("notion-list-recent-pages", await call(ctx, "notion-list-recent-pages", { limit: WATCH, ...(cursor ? { cursor } : {}) })));
          recent.push(...p.hits);
          if (!p.next) break;
          cursor = p.next;
        }
      } catch (e) {
        if (e instanceof ShapeError || !UNAVAILABLE.test(String(e instanceof Error ? e.message : e))) throw e;
      }
      for (const h of [...edited.hits, ...recent]) if (!watched.has(h.id)) watched.set(h.id, h);

      // At most COMMENT_READS comment sets a pass: a longer watched set is read in turns, each pass from where the last stopped.
      const pages = [...watched.values()].filter((h) => h.type !== "database");
      const start = pages.length > COMMENT_READS ? z.number().int().min(0).catch(0).parse(state.next_read) % pages.length : 0;
      const reading = [...pages.slice(start), ...pages.slice(0, start)].slice(0, COMMENT_READS);
      const reads = new Set(reading.map((h) => h.id));
      const prior = new Map((await readOwn(ctx, "comments_hash_of", [reading.map((h) => h.id)])).map((r) => [String(r.page_id), String(r.comments_hash)]));
      for (const h of watched.values()) {
        items.push({ at: when(h.edited_at) ?? stamp, table: "page", row: { page_id: h.id, type: h.type, title: h.title, url: h.url, last_edited_at: when(h.edited_at), workspace: self.workspaceId } });
        if (!reads.has(h.id)) continue;
        // A page whose comments are permanently out of reach (gone, or no longer shared) is skipped; any other failure fails the pass.
        const read = await call(ctx, "notion-get-comments", { page_id: h.id }).then(
          (r) => ({ r }),
          (e: unknown) => {
            if (e instanceof Error && PERMANENT.test(e.message)) return undefined;
            throw e;
          },
        );
        if (!read) continue;
        const text = commentsText(read.r);
        const sig = commentSignal(text, self.userId);
        // News only against a snapshot we already hold: a page first watched (opened for the first time) puts its history in the warehouse alone.
        // The event's id names this state of the comments, so a repeat is a duplicate the log drops.
        const before = prior.get(h.id);
        items.push({
          at: stamp,
          table: "page_comments",
          row: { page_id: h.id, title: h.title, url: h.url, comments_hash: sig.hash, comments_text: capText(text).text, mentions_me: sig.mentionsMe, owner_in: sig.ownerIn, workspace: self.workspaceId },
          ...(before !== undefined && before !== sig.hash && (sig.mentionsMe || sig.ownerIn) ? { events: [commentsEvent(self, h, sig)] } : {}),
        });
      }
      return { items, done: true, next: { kind: "token", token: "watched" }, ...(pages.length > COMMENT_READS ? { state: { set: { next_read: (start + COMMENT_READS) % pages.length } } } : {}) };
    },
  };
}
