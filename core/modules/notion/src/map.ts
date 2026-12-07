// Notion's tool answers as this source reads them. Every shape here comes from Notion's docs (developers.notion.com/guides/mcp), not a
// live answer: an answer that doesn't have the shape throws ShapeError, which fails the pass loudly, never skips.
import { ShapeError } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";

const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** An id as Notion writes it with or without dashes, lower case: ids compare equal in either form. */
export const bare = (id: string) => id.replace(/-/g, "").toLowerCase();

/** A Notion page url (`https://app.notion.com/p/<32 hex>?pvs=4`, or `.../Title-<32 hex>`) as the dashed page id. */
export function idOfUrl(url: string | undefined): string | undefined {
  let path: string | undefined;
  try {
    path = url ? new URL(url).pathname : undefined;
  } catch {
    path = undefined;
  }
  const h = path?.match(/([0-9a-f]{32})$/i)?.[1]?.toLowerCase();
  return h ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : undefined;
}

export type Hit = { id: string; type: string; title: string | null; url: string | null; edited_at: string | null };

/** `notion-search` / `notion-list-recent-pages`: a list under `results` (or `pages`), each with an id; `notices` (a plan that dropped an option) are returned for the caller to report. */
export function parseHits(tool: string, j: Record<string, unknown>): { hits: Hit[]; notices: string[]; next?: string } {
  const list = j.results ?? j.pages;
  if (!Array.isArray(list)) throw new ShapeError(`${tool}: no results list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const hits = list.map((x, i) => {
    const o = obj(x) ?? {};
    // notion-list-recent-pages answers `{type, url, title}` with no id (live, 2026-12-06): the page id is the url's 32-hex path segment.
    const id = str(o.id) ?? idOfUrl(str(o.url));
    if (!id) throw new ShapeError(`${tool}: result ${i} has no id and no page url`);
    return { id, type: str(o.type) ?? "page", title: str(o.title) ?? null, url: str(o.url) ?? null, edited_at: str(o.last_edited_time) ?? str(o.page_last_edited_at) ?? str(o.timestamp) ?? null };
  });
  const notices = Array.isArray(j.notices) ? j.notices.map((n) => String(typeof n === "string" ? n : (obj(n)?.message ?? JSON.stringify(n))).slice(0, 300)) : [];
  const next = str(j.nextCursor) ?? str(j.next_cursor);
  return { hits, notices, ...(next ? { next } : {}) };
}

export type Self = { workspaceId: string; workspaceName: string | null; userId: string; email: string | null };
/** `notion-get-self`: `workspace.id`, `user.id` and (for a person) `user.email` are the documented stable fields. */
export function parseSelf(j: Record<string, unknown>): Self {
  const w = obj(j.workspace);
  const u = obj(j.user);
  const workspaceId = str(w?.id);
  const userId = str(u?.id);
  if (!w || !u || !workspaceId || !userId) throw new ShapeError(`notion-get-self: no workspace.id or user.id (keys: ${Object.keys(j).join(", ")})`);
  return { workspaceId, workspaceName: str(w.name) ?? null, userId, email: str(u.email) ?? null };
}

export type User = { user_id: string; display_name: string | null; email: string | null; is_bot: boolean };
/** `notion-get-users`: people with id, name, email (when available) and type (person or bot), and `next_cursor` (its `start_cursor`) while more follow (documented in the tool's schema). */
export function parseUsers(j: Record<string, unknown>): { users: User[]; next?: string } {
  const list = j.results ?? j.users;
  if (!Array.isArray(list)) throw new ShapeError(`notion-get-users: no users list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const users = list.map((x, i) => {
    const o = obj(x) ?? {};
    const id = str(o.id);
    if (!id) throw new ShapeError(`notion-get-users: user ${i} has no id`);
    return { user_id: id, display_name: str(o.name) ?? null, email: str(o.email) ?? null, is_bot: o.type === "bot" };
  });
  const next = str(j.next_cursor);
  if (j.has_more === true && !next) throw new ShapeError("notion-get-users: more users and no next_cursor");
  return { users, ...(next ? { next } : {}) };
}

/**
 * notion-get-comments answers a JSON object, `{ suggested_edits_status, text }`, whose `text` is the XML of the page's discussions (absent when it has none;
 * live, 2026-12-06). An answer that isn't that object throws.
 */
export function commentsText(result: unknown): string {
  let j: unknown = result;
  if (typeof result === "string") {
    try {
      j = JSON.parse(result);
    } catch {
      throw new ShapeError(`notion-get-comments: the answer isn't JSON (${result.slice(0, 120)})`);
    }
  }
  const o = obj(j);
  if (!o) throw new ShapeError("notion-get-comments: the answer isn't a JSON object");
  // A page with no discussions answers just `{ suggested_edits_status }`; anything else without `text` is not an answer to trust.
  if (o.text === undefined && typeof o.suggested_edits_status !== "string") throw new ShapeError(`notion-get-comments: no text or suggested_edits_status (keys: ${Object.keys(o).join(", ")})`);
  if (o.text !== undefined && typeof o.text !== "string") throw new ShapeError("notion-get-comments: text isn't a string");
  return o.text ?? "";
}

export type CommentSignal = { hash: string; mentionsMe: boolean; ownerIn: boolean };
/**
 * What a page's comments mean to the owner, read from the answer's text without parsing its markup (the markup isn't documented): the owner's
 * id appears when they are mentioned (`user://<id>`), and `by-you="true"` marks a comment the connected user wrote (documented), so a discussion
 * holding one is theirs. The hash names this state of the comments: a new comment changes it. The signal is about the page, not one thread:
 * an event for a page whose older mention is in another thread costs Intake one judgment (it reads the comments), never an owner ping.
 */
export function commentSignal(text: string, ownerId: string): CommentSignal {
  // `user-url="user://<id>/<email>"` names each comment's author, so it is dropped: only a mention in a comment's words is a mention.
  const words = text.replace(/user-url="[^"]*"/g, "");
  return { hash: createHash("sha256").update(text).digest("hex").slice(0, 16), mentionsMe: bare(words).includes(bare(ownerId)), ownerIn: /by-you="true"/.test(text) };
}
