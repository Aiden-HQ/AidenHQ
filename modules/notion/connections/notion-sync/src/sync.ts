// src_notion writer: reads Notion through the connection's own tools (the kernel's proxy as this module, `calls:` in module.yaml), never the
// vendor's REST API: the connector's OAuth token is bound to the MCP address. No Notion tool lists "changed since", so each pass re-reads the
// pages the owner touches (edited by them, recently viewed) and their comments, and what is unchanged is a no-op row (hash and id dedupe).
// News is only what involves the owner (a comment that mentions them or sits in a discussion they wrote in); the first pass is baseline rows and posts nothing.
import type { Logger } from "pino";
import { capText, SourceStore, tableDdl, USERS, type Row, type Table } from "@aidenhq/sdk/source-store";
import { commentsEvent } from "./events.js";
import { commentSignal, commentsText, jsonOf, parseHits, parseSelf, parseUsers, ShapeError, textOf, type Hit, type Self, type ToolResult } from "./map.js";

export type Call = (tool: string, args: Record<string, unknown>) => Promise<ToolResult>;
export type Post = (event: ReturnType<typeof commentsEvent>) => void;

const PAGE: Table = {
  name: "page",
  key: ["page_id"],
  cols: { page_id: "text", type: "text", title: "text", url: "text", last_edited_at: "timestamptz", workspace: "text" },
  tracked: ["title", "last_edited_at"],
  scope: "workspace",
  url: "url",
  search: ["title"],
};
const COMMENTS: Table = {
  name: "page_comments",
  key: ["page_id"],
  cols: { page_id: "text", title: "text", url: "text", comments_hash: "text", comments_text: "text", mentions_me: "boolean", owner_in: "boolean", workspace: "text" },
  tracked: ["comments_hash"],
  scope: "workspace",
  url: "url",
  search: ["comments_text"],
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const DDL = `${tableDdl("src_notion", PAGE)}
${tableDdl("src_notion", COMMENTS)}
${tableDdl("src_notion", USERS)}
CREATE OR REPLACE VIEW src_notion.pages AS SELECT page_id, type, title, url, last_edited_at, workspace, ${common}, tsv FROM src_notion.page;
COMMENT ON VIEW src_notion.pages IS 'Pages, database rows and databases (type) the owner edited or recently viewed, from notion-search and notion-list-recent-pages; not the whole workspace. last_edited_at is Notion''s; first_seen_at ours; baseline = from the first sync.';
CREATE OR REPLACE VIEW src_notion.comments AS SELECT page_id, title, url, comments_hash, comments_text, mentions_me, owner_in, workspace, ${common}, tsv FROM src_notion.page_comments;
COMMENT ON VIEW src_notion.comments IS 'The latest text of each watched page''s comments as notion-get-comments returned it (one row per page, not per comment); mentions_me = the owner is mentioned, owner_in = the owner wrote in a discussion on it. comments_hash changes with every new comment.';
CREATE OR REPLACE VIEW src_notion.changes AS SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_notion.change;
COMMENT ON VIEW src_notion.changes IS 'Field changes after the baseline: entity page (title, last_edited_at) or page_comments (comments_hash), scope = workspace id.';
COMMENT ON TABLE src_notion.users IS 'Notion people by user id: name and email (when Notion exposes it), from notion-get-users (its first page).';
GRANT SELECT ON src_notion.pages, src_notion.comments, src_notion.changes, src_notion.users TO agents_open;`;

/** Pages watched each pass, at most this many per source list: the owner's edits and their recent views. */
const WATCH = 50;
/** A baseline reads this many comment sets at most per pass; the rest follow on the next passes. */
const COMMENT_READS = 100;

/** How the connector or Notion says a tool isn't in this connection (a workspace admin's selected list, or a grant). */
const UNAVAILABLE = /doesn't offer|does not offer|unknown tool|no such tool|tool .*not (found|available|enabled|listed)|not in this connection|isn't granted|not granted|forbidden/i;
const when = (v: string | null) => (v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

export async function syncNotion(store: SourceStore, call: Call, post: Post, log: Pick<Logger, "warn" | "info">): Promise<number> {
  await store.migrate(DDL);
  const self: Self = parseSelf(jsonOf("notion-get-self", await call("notion-get-self", {})));
  if (!self.email) throw new Error("notion-get-self returned no user email: people are matched by the email the source gives, so the sign-in must be a person's");
  let written = 0;
  const st = await store.scope("pages");
  const baseline = !st.baselined;
  const put = async (t: Table, row: Row) => {
    const r = await store.upsert(t, row, { baseline });
    if (r !== "same") written++;
    return r;
  };

  // The workspace's people, every page of notion-get-users (`start_cursor`, `next_cursor`).
  for (let cursor: string | undefined, n = 0; n < 100; n++) {
    const p = parseUsers(jsonOf("notion-get-users", await call("notion-get-users", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) })));
    for (const u of p.users) await store.upsert(USERS, { ...u, handle: null }, { baseline });
    if (!p.next) break;
    cursor = p.next;
  }

  const watched = new Map<string, Hit>();
  const edited = parseHits("notion-search", jsonOf("notion-search", await call("notion-search", { query: "", filters: { edited_by_user_ids: ["me"] }, sort: "last_edited", page_size: WATCH })));
  // A plan without editor filters or date sorting drops them and answers a notice: not a failure, but visible in the pass record.
  if (edited.notices.length) await store.gap("notion", "pages", `notion-search dropped options: ${edited.notices.join("; ")}`);
  // A workspace-owned connection's admin may leave this tool out (the connector answers an error result saying it doesn't offer it): the edited pages are still
  // watched, and the pass record says what is missing. Any other failure, a timeout included, fails the pass, so a baseline never completes without it.
  let recent: Hit[] = [];
  try {
    // Every page of the list the server gives (`nextCursor`), so the watched set is the whole of it (the server ranks the user's 1,000 top pages).
    for (let cursor: string | undefined, n = 0; n < 20; n++) {
      const p = parseHits("notion-list-recent-pages", jsonOf("notion-list-recent-pages", await call("notion-list-recent-pages", { limit: WATCH, ...(cursor ? { cursor } : {}) })));
      recent.push(...p.hits);
      if (!p.next) break;
      cursor = p.next;
    }
  } catch (e) {
    if (e instanceof ShapeError || !UNAVAILABLE.test(String((e as Error).message))) throw e;
    await store.gap("notion", "pages", `notion-list-recent-pages unavailable: ${String((e as Error).message).slice(0, 200)}`);
  }
  for (const h of [...edited.hits, ...recent]) if (!watched.has(h.id)) watched.set(h.id, h);

  let reads = 0;
  for (const h of watched.values()) {
    await put(PAGE, { page_id: h.id, type: h.type, title: h.title, url: h.url, last_edited_at: when(h.edited_at), workspace: self.workspaceId });
    if (h.type === "database" || reads >= COMMENT_READS) continue;
    reads++;
    const text = commentsText(textOf("notion-get-comments", await call("notion-get-comments", { page_id: h.id })));
    const prior = (await store.pool.query(`SELECT comments_hash FROM src_notion.page_comments WHERE page_id = $1`, [h.id])).rows[0] as { comments_hash: string } | undefined;
    const sig = commentSignal(text, self.userId);
    // News only against a snapshot we already hold: a page first watched after the baseline (opened for the first time) puts its history in the warehouse alone.
    // The event goes first (its id names this state of the comments, so a repeat is a duplicate the kernel drops), then the row that remembers it.
    if (!baseline && prior && prior.comments_hash !== sig.hash && (sig.mentionsMe || sig.ownerIn)) post(commentsEvent(self, h, sig));
    await put(COMMENTS, { page_id: h.id, title: h.title, url: h.url, comments_hash: sig.hash, comments_text: capText(text).text, mentions_me: sig.mentionsMe, owner_in: sig.ownerIn, workspace: self.workspaceId });
  }
  await store.saveScope("pages", new Date().toISOString(), true);
  log.info({ watched: watched.size, written }, "src_notion pass");
  return written;
}
