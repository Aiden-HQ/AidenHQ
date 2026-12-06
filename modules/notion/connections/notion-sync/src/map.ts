// Notion's tool answers as this service reads them. Every shape here comes from Notion's docs (developers.notion.com/guides/mcp), not a
// live answer: an answer that doesn't have the shape throws ShapeError, which fails the pass loudly (ingest_run.error), never skips.
import { createHash } from "node:crypto";

import { FENCE_CLOSE, FENCE_OPEN } from "@aidenhq/sdk/fence";

export class ShapeError extends Error {}
/** The kernel's proxy fences an untrusted connection's text for agents (kernel/src/proxy.ts); this service is code, so it reads the body inside the fence (the ops-mcp drive reader does the same). */
export function unfence(s: string): string {
  const open = s.indexOf(FENCE_OPEN);
  const start = open < 0 ? -1 : s.indexOf(">\n", open);
  const end = s.lastIndexOf(`\n${FENCE_CLOSE}`);
  return start >= 0 && end > start ? s.slice(start + 2, end) : s;
}
export type ToolResult = { content?: unknown; structuredContent?: unknown; isError?: boolean };

/** A tool answer's text blocks joined; an error answer or one with no text throws. */
export function textOf(tool: string, r: ToolResult): string {
  const text = (Array.isArray(r.content) ? r.content : []).filter((c: any) => c?.type === "text").map((c: any) => unfence(String(c.text))).join("\n");
  if (r.isError) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
  if (!text) throw new ShapeError(`${tool}: no text in the answer`);
  return text;
}

export function jsonOf(tool: string, r: ToolResult): Record<string, unknown> {
  if (r.structuredContent && typeof r.structuredContent === "object") return r.structuredContent as Record<string, unknown>;
  const text = textOf(tool, r);
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* falls to the error below */ }
  throw new ShapeError(`${tool}: the answer isn't a JSON object (${text.slice(0, 120)})`);
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** An id as Notion writes it with or without dashes, lower case: ids compare equal in either form. */
export const bare = (id: string) => id.replace(/-/g, "").toLowerCase();

/** A Notion page url (`https://app.notion.com/p/<32 hex>?pvs=4`, or `.../Title-<32 hex>`) as the dashed page id. */
export function idOfUrl(url: string | undefined): string | undefined {
  let path: string | undefined;
  try { path = url ? new URL(url).pathname : undefined; } catch { path = undefined; }
  const h = path?.match(/([0-9a-f]{32})$/i)?.[1]?.toLowerCase();
  return h ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : undefined;
}

export type Hit = { id: string; type: string; title: string | null; url: string | null; edited_at: string | null };

/** `notion-search` / `notion-list-recent-pages`: a list under `results` (or `pages`), each with an id; `notices` (a plan that dropped an option) are returned for the caller to report. */
export function parseHits(tool: string, j: Record<string, unknown>): { hits: Hit[]; notices: string[]; next?: string } {
  const list = j.results ?? j.pages;
  if (!Array.isArray(list)) throw new ShapeError(`${tool}: no results list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const hits = list.map((x: any, i) => {
    // notion-list-recent-pages answers `{type, url, title}` with no id (live, 2026-12-06): the page id is the url's 32-hex path segment.
    const id = str(x?.id) ?? idOfUrl(str(x?.url));
    if (!id) throw new ShapeError(`${tool}: result ${i} has no id and no page url`);
    return { id, type: str(x.type) ?? "page", title: str(x.title) ?? null, url: str(x.url) ?? null, edited_at: str(x.last_edited_time) ?? str(x.page_last_edited_at) ?? str(x.timestamp) ?? null };
  });
  const notices = Array.isArray(j.notices) ? j.notices.map((n: any) => String(typeof n === "string" ? n : n?.message ?? JSON.stringify(n)).slice(0, 300)) : [];
  const next = str(j.nextCursor) ?? str(j.next_cursor);
  return { hits, notices, ...(next ? { next } : {}) };
}

export type Self = { workspaceId: string; workspaceName: string | null; userId: string; email: string | null };
/** `notion-get-self`: `workspace.id`, `user.id` and (for a person) `user.email` are the documented stable fields. */
export function parseSelf(j: Record<string, unknown>): Self {
  const w = j.workspace as any, u = j.user as any;
  if (!str(w?.id) || !str(u?.id)) throw new ShapeError(`notion-get-self: no workspace.id or user.id (keys: ${Object.keys(j).join(", ")})`);
  return { workspaceId: w.id, workspaceName: str(w.name) ?? null, userId: u.id, email: str(u.email) ?? null };
}

export type User = { user_id: string; display_name: string | null; email: string | null; is_bot: boolean };
/** `notion-get-users`: people with id, name, email (when available) and type (person or bot), and `next_cursor` (its `start_cursor`) while more follow (documented in the tool's schema). */
export function parseUsers(j: Record<string, unknown>): { users: User[]; next?: string } {
  const list = j.results ?? j.users;
  if (!Array.isArray(list)) throw new ShapeError(`notion-get-users: no users list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const users = list.map((x: any, i) => {
    const id = str(x?.id);
    if (!id) throw new ShapeError(`notion-get-users: user ${i} has no id`);
    return { user_id: id, display_name: str(x.name) ?? null, email: str(x.email) ?? null, is_bot: x.type === "bot" };
  });
  const next = str(j.next_cursor);
  if (j.has_more === true && !next) throw new ShapeError("notion-get-users: more users and no next_cursor");
  return { users, ...(next ? { next } : {}) };
}

/**
 * notion-get-comments answers a JSON object, `{ suggested_edits_status, text }`, whose `text` is the XML of the page's discussions (absent when it has none;
 * live, 2026-12-06). An answer that isn't that object throws.
 */
export function commentsText(raw: string): string {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { throw new ShapeError(`notion-get-comments: the answer isn't JSON (${raw.slice(0, 120)})`); }
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new ShapeError("notion-get-comments: the answer isn't a JSON object");
  const o = j as { text?: unknown; suggested_edits_status?: unknown };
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
