// Linear's tool answers as this service reads them. Linear's docs list no tools or shapes: these come from public repos that call the hosted
// server, so an answer that doesn't have the shape throws ShapeError, which fails the pass loudly (ingest_run.error), never skips.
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

/** A tool answer's JSON (an object, or a bare list as `{ items }`); an error answer or anything else throws. */
export function jsonOf(tool: string, r: ToolResult): Record<string, unknown> {
  const text = (Array.isArray(r.content) ? r.content : []).filter((c: any) => c?.type === "text").map((c: any) => unfence(String(c.text))).join("\n");
  if (r.isError) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
  const v = r.structuredContent ?? (() => { try { return JSON.parse(text); } catch { return undefined; } })();
  if (Array.isArray(v)) return { items: v };
  if (v && typeof v === "object") return v as Record<string, unknown>;
  throw new ShapeError(`${tool}: the answer isn't JSON (${text.slice(0, 120)})`);
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const nameOf = (v: unknown) => str(v) ?? str((v as any)?.name) ?? str((v as any)?.key);
const iso = (tool: string, what: string, v: unknown) => {
  const s = str(v);
  if (!s || !Number.isFinite(Date.parse(s))) throw new ShapeError(`${tool}: ${what} has no usable date (${JSON.stringify(v)})`);
  return new Date(s).toISOString();
};

export type Page<T> = { items: T[]; next?: string };
/** A list answer: the array under `key` (or `nodes`, `items`), and the cursor for the next page when the answer says there is one. */
export function page<T>(tool: string, j: Record<string, unknown>, key: string, one: (x: any, i: number) => T): Page<T> {
  const list = j[key] ?? j.nodes ?? j.items;
  if (!Array.isArray(list)) throw new ShapeError(`${tool}: no ${key} list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const pi = (j.pageInfo ?? {}) as Record<string, unknown>;
  const next = str(j.cursor) ?? str(j.nextCursor) ?? str(j.endCursor) ?? str(pi.endCursor);
  const more = j.hasNextPage ?? pi.hasNextPage ?? Boolean(next);
  if (more && !next) throw new ShapeError(`${tool}: the answer has more pages and no cursor`);
  return { items: list.map(one), ...(more && next ? { next } : {}) };
}

export type Person = { id: string; name: string | null; email: string | null; handle: string | null };
/** A person as an object with an id; a bare string is a name, never an id. */
const person = (x: any): Person | undefined => (x && typeof x === "object" && str(x.id) ? { id: x.id, name: str(x.name) ?? null, email: str(x.email) ?? null, handle: str(x.displayName) ?? null } : undefined);
/** The explicit `<field>Id` wins; else the object's id. The name is the object's, or the field when it is a string. */
const who = (x: any, field: string) => ({ id: str(x?.[`${field}Id`]) ?? person(x?.[field])?.id ?? null, name: typeof x?.[field] === "string" ? (x[field] as string) : person(x?.[field])?.name ?? str(x?.[`${field}Name`]) ?? null });

export function parseMe(j: Record<string, unknown>): Person & { email: string } {
  const me = person(j.user ?? j);
  if (!me || !me.email) throw new ShapeError(`get_user: no id or email for "me" (keys: ${Object.keys(j).join(", ")})`);
  return me as Person & { email: string };
}

export type Issue = { issue_id: string; identifier: string; title: string | null; description: string | null; status: string | null; priority: string | null; assignee_id: string | null; assignee: string | null; creator_id: string | null; team: string | null; project: string | null; labels: string[]; created_at_src: string | null; source_updated_at: string; url: string | null };
export function issue(tool: string, x: any, i: number): Issue {
  // list_issues documents `id` as the issue's ID or identifier (ENG-1) and `uuid` as its own field: the row key is the uuid when asked for, else the id.
  const id = str(x?.uuid) ?? str(x?.id), identifier = str(x?.identifier) ?? str(x?.id);
  if (!id || !identifier) throw new ShapeError(`${tool}: issue ${i} has no id`);
  const a = who(x, "assignee"), cr = x?.createdById || x?.createdBy ? who(x, "createdBy") : who(x, "creator");
  return {
    issue_id: id, identifier, title: str(x.title) ?? null, description: str(x.description) ?? null, status: nameOf(x.status ?? x.state) ?? null,
    priority: nameOf(x.priority) ?? (typeof x.priority === "number" ? String(x.priority) : null), assignee_id: a.id, assignee: a.name,
    creator_id: cr.id, team: nameOf(x.team) ?? str(x.teamKey) ?? null, project: nameOf(x.project) ?? null,
    labels: Array.isArray(x.labels) ? x.labels.map((l: unknown) => nameOf(l)).filter((l: string | undefined): l is string => Boolean(l)) : [],
    created_at_src: str(x.createdAt) ? iso(tool, `issue ${identifier} createdAt`, x.createdAt) : null, source_updated_at: iso(tool, `issue ${identifier} updatedAt`, x.updatedAt), url: str(x.url) ?? null,
  };
}

export type Comment = { comment_id: string; body: string; author_id: string | null; author: string | null; created_at: string; url: string | null };
export function comment(tool: string, x: any, i: number): Comment {
  const id = str(x?.id);
  if (!id) throw new ShapeError(`${tool}: comment ${i} has no id`);
  const a = who(x, "user"), au = who(x, "author");
  return { comment_id: id, body: str(x.body) ?? "", author_id: a.id ?? au.id, author: a.name ?? au.name, created_at: iso(tool, `comment ${id} createdAt`, x.createdAt), url: str(x.url) ?? null };
}

export type Project = { project_id: string; name: string | null; state: string | null; lead: string | null; target_date: string | null; url: string | null; source_updated_at: string | null };
export const project = (tool: string, x: any, i: number): Project => {
  const id = str(x?.id);
  if (!id) throw new ShapeError(`${tool}: project ${i} has no id`);
  return { project_id: id, name: str(x.name) ?? null, state: nameOf(x.state ?? x.status) ?? null, lead: nameOf(x.lead) ?? null, target_date: str(x.targetDate) ?? null, url: str(x.url) ?? null, source_updated_at: str(x.updatedAt) ? iso(tool, `project ${id} updatedAt`, x.updatedAt) : null };
};

export type Cycle = { cycle_id: string; team: string | null; number: number | null; name: string | null; starts_at: string | null; ends_at: string | null };
export const cycle = (tool: string, team: string, x: any, i: number): Cycle => {
  const id = str(x?.id);
  if (!id) throw new ShapeError(`${tool}: cycle ${i} has no id`);
  return { cycle_id: id, team, number: typeof x.number === "number" ? x.number : null, name: str(x.name) ?? null, starts_at: str(x.startsAt) ?? null, ends_at: str(x.endsAt) ?? null };
};

export const teamKey = (tool: string, x: any, i: number) => {
  const id = str(x?.id);
  if (!id) throw new ShapeError(`${tool}: team ${i} has no id`);
  return { id, key: str(x.key) ?? str(x.name) ?? id };
};
export const user = (tool: string, x: any, i: number) => {
  const p = person(x);
  if (!p) throw new ShapeError(`${tool}: user ${i} has no id`);
  return { user_id: p.id, handle: p.handle, display_name: p.name, email: p.email, is_bot: x?.app === true || x?.isBot === true };
};
