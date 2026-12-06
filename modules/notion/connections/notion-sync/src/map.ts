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

export type Hit = { id: string; type: string; title: string | null; url: string | null; edited_at: string | null };

/** `notion-search` / `notion-list-recent-pages`: a list under `results` (or `pages`), each with an id; `notices` (a plan that dropped an option) are returned for the caller to report. */
export function parseHits(tool: string, j: Record<string, unknown>): { hits: Hit[]; notices: string[] } {
  const list = j.results ?? j.pages;
  if (!Array.isArray(list)) throw new ShapeError(`${tool}: no results list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const hits = list.map((x: any, i) => {
    const id = str(x?.id);
    if (!id) throw new ShapeError(`${tool}: result ${i} has no id`);
    return { id, type: str(x.type) ?? "page", title: str(x.title) ?? null, url: str(x.url) ?? null, edited_at: str(x.last_edited_time) ?? str(x.page_last_edited_at) ?? str(x.timestamp) ?? null };
  });
  const notices = Array.isArray(j.notices) ? j.notices.map((n: any) => String(typeof n === "string" ? n : n?.message ?? JSON.stringify(n)).slice(0, 300)) : [];
  return { hits, notices };
}

export type Self = { workspaceId: string; workspaceName: string | null; userId: string; email: string | null };
/** `notion-get-self`: `workspace.id`, `user.id` and (for a person) `user.email` are the documented stable fields. */
export function parseSelf(j: Record<string, unknown>): Self {
  const w = j.workspace as any, u = j.user as any;
  if (!str(w?.id) || !str(u?.id)) throw new ShapeError(`notion-get-self: no workspace.id or user.id (keys: ${Object.keys(j).join(", ")})`);
  return { workspaceId: w.id, workspaceName: str(w.name) ?? null, userId: u.id, email: str(u.email) ?? null };
}

export type User = { user_id: string; display_name: string | null; email: string | null; is_bot: boolean };
/** `notion-get-users`: people with id, name, email (when available) and type (person or bot). */
export function parseUsers(j: Record<string, unknown>): User[] {
  const list = j.results ?? j.users;
  if (!Array.isArray(list)) throw new ShapeError(`notion-get-users: no users list in the answer (keys: ${Object.keys(j).join(", ")})`);
  return list.map((x: any, i) => {
    const id = str(x?.id);
    if (!id) throw new ShapeError(`notion-get-users: user ${i} has no id`);
    return { user_id: id, display_name: str(x.name) ?? null, email: str(x.email) ?? null, is_bot: x.type === "bot" };
  });
}

export type CommentSignal = { hash: string; mentionsMe: boolean; ownerIn: boolean; fresh: boolean };
/**
 * What a page's comments now mean to the owner, read from the answer's text without parsing its markup. The owner's id appears when they
 * are mentioned (`user://<id>`); `by-you="true"` marks a comment the connected user wrote (documented), so a discussion holding one is theirs.
 * `fresh`: lines the previous snapshot didn't have; a mention counts only in those, so an old mention in one discussion never makes another
 * discussion's new comment a mention. The hash names this state of the comments.
 */
export function commentSignal(text: string, ownerId: string, previous?: string): CommentSignal {
  const before = new Set((previous ?? "").split("\n"));
  const added = text.split("\n").filter((l) => !before.has(l)).join("\n");
  const ownerWrote = /by-you="true"/.test(added);
  return {
    hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
    mentionsMe: Boolean(added) && bare(added).includes(bare(ownerId)),
    // New words from others in a discussion the owner wrote in; the owner's own new comment is not news to them.
    ownerIn: Boolean(added) && !ownerWrote && /by-you="true"/.test(text),
    fresh: Boolean(added),
  };
}
