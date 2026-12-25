// Linear's tool answers as this source reads them. Linear's docs list no tools or shapes: these come from public repos that call the hosted
// server, so an answer that doesn't have the shape throws ShapeError, which fails the pass loudly, never skips.
import { ShapeError, str, obj } from "@aidenhq/core-sdk";

const nameOf = (v: unknown) => str(v) ?? str(obj(v)?.name) ?? str(obj(v)?.key);
const iso = (tool: string, what: string, v: unknown) => {
  const s = str(v);
  if (!s || !Number.isFinite(Date.parse(s))) throw new ShapeError(`${tool}: ${what} has no usable date (${JSON.stringify(v)})`);
  return new Date(s).toISOString();
};

export type Page<T> = { items: T[]; next?: string };
/** A list answer: the array under `key` (or `nodes`, `items`), and the cursor for the next page when the answer says there is one. */
export function page<T>(tool: string, j: Record<string, unknown>, key: string, one: (x: unknown, i: number) => T): Page<T> {
  const pg = obj(j.page) ?? {};
  const list = j[key] ?? j.nodes ?? j.items ?? pg[key] ?? pg.nodes ?? pg.items;
  if (!Array.isArray(list)) throw new ShapeError(`${tool}: no ${key} list in the answer (keys: ${Object.keys(j).join(", ")})`);
  const pi = { ...(obj(pg.pageInfo) ?? {}), ...(obj(j.pageInfo) ?? {}) };
  const next = str(j.cursor) ?? str(j.nextCursor) ?? str(j.endCursor) ?? str(j.after) ?? str(pi.endCursor) ?? str(pi.nextCursor) ?? str(pi.cursor) ?? str(pg.cursor) ?? str(pg.nextCursor) ?? str(pg.endCursor) ?? str(pg.after);
  const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
  const more = bool(j.hasNextPage) ?? bool(pi.hasNextPage) ?? bool(j.hasMore) ?? bool(pi.hasMore) ?? bool(pg.hasNextPage) ?? bool(pg.hasMore) ?? bool(pg.has_more) ?? Boolean(next);
  if (more && !next) throw new ShapeError(`${tool}: the answer has more pages and no cursor`);
  return { items: list.map(one), ...(more && next ? { next } : {}) };
}

export type Person = { id: string; name: string | null; email: string | null; handle: string | null };
/** A person as an object with an id; a bare string is a name, never an id. */
const person = (x: unknown): Person | undefined => {
  const o = obj(x);
  const id = str(o?.id);
  return o && id ? { id, name: str(o.name) ?? null, email: str(o.email) ?? null, handle: str(o.displayName) ?? null } : undefined;
};
/** The explicit `<field>Id` wins; else the object's id. The name is the object's, or the field when it is a string. */
const who = (x: unknown, field: string) => {
  const o = obj(x);
  const f = o?.[field];
  return { id: str(o?.[`${field}Id`]) ?? person(f)?.id ?? null, name: typeof f === "string" ? f : (person(f)?.name ?? str(o?.[`${field}Name`]) ?? null) };
};

export function parseMe(j: Record<string, unknown>): Person & { email: string } {
  const me = person(j.user ?? j);
  if (!me || !me.email) throw new ShapeError(`get_user: no id or email for "me" (keys: ${Object.keys(j).join(", ")})`);
  return { ...me, email: me.email };
}

export type Issue = { issue_id: string; identifier: string; title: string | null; description: string | null; status: string | null; priority: string | null; assignee_id: string | null; assignee: string | null; creator_id: string | null; team: string | null; project: string | null; labels: string[]; created_at_src: string | null; source_updated_at: string; url: string | null };
export function issue(tool: string, x: unknown, i: number): Issue {
  const o = obj(x) ?? {};
  // list_issues documents `id` as the issue's ID or identifier (ENG-1) and `uuid` as its own field: the row key is the uuid when asked for, else the id.
  const id = str(o.uuid) ?? str(o.id);
  const identifier = str(o.identifier) ?? str(o.id);
  if (!id || !identifier) throw new ShapeError(`${tool}: issue ${i} has no id`);
  const a = who(x, "assignee");
  const cr = o.createdById || o.createdBy ? who(x, "createdBy") : who(x, "creator");
  const team = str(o.teamKey) ?? str(obj(o.team)?.key) ?? nameOf(o.team) ?? null;
  return {
    issue_id: id, identifier, title: str(o.title) ?? null, description: str(o.description) ?? null, status: nameOf(o.status ?? o.state) ?? null,
    priority: nameOf(o.priority) ?? (typeof o.priority === "number" ? String(o.priority) : null), assignee_id: a.id, assignee: a.name,
    creator_id: cr.id, team, project: nameOf(o.project) ?? null,
    labels: Array.isArray(o.labels) ? o.labels.map((l) => nameOf(l)).filter((l): l is string => Boolean(l)) : [],
    created_at_src: str(o.createdAt) ? iso(tool, `issue ${identifier} createdAt`, o.createdAt) : null, source_updated_at: iso(tool, `issue ${identifier} updatedAt`, o.updatedAt), url: str(o.url) ?? null,
  };
}

export type Comment = { comment_id: string; body: string; author_id: string | null; author: string | null; created_at: string; url: string | null };
export function comment(tool: string, x: unknown, i: number): Comment {
  const o = obj(x) ?? {};
  const id = str(o.id);
  if (!id) throw new ShapeError(`${tool}: comment ${i} has no id`);
  const a = who(x, "user");
  const au = who(x, "author");
  return { comment_id: id, body: str(o.body) ?? "", author_id: a.id ?? au.id, author: a.name ?? au.name, created_at: iso(tool, `comment ${id} createdAt`, o.createdAt), url: str(o.url) ?? null };
}

export type Project = { project_id: string; name: string | null; state: string | null; lead: string | null; target_date: string | null; url: string | null; source_updated_at: string | null };
export const project = (tool: string, x: unknown, i: number): Project => {
  const o = obj(x) ?? {};
  const id = str(o.id);
  if (!id) throw new ShapeError(`${tool}: project ${i} has no id`);
  return { project_id: id, name: str(o.name) ?? null, state: nameOf(o.state ?? o.status) ?? null, lead: nameOf(o.lead) ?? null, target_date: str(o.targetDate) ?? null, url: str(o.url) ?? null, source_updated_at: str(o.updatedAt) ? iso(tool, `project ${id} updatedAt`, o.updatedAt) : null };
};

export type Cycle = { cycle_id: string; team: string | null; number: number | null; name: string | null; starts_at: string | null; ends_at: string | null };
export const cycle = (tool: string, team: string, x: unknown, i: number): Cycle => {
  const o = obj(x) ?? {};
  const id = str(o.id);
  if (!id) throw new ShapeError(`${tool}: cycle ${i} has no id`);
  return { cycle_id: id, team: str(o.teamKey) ?? str(obj(o.team)?.key) ?? str(o.team) ?? team, number: typeof o.number === "number" ? o.number : null, name: str(o.name) ?? null, starts_at: str(o.startsAt) ?? null, ends_at: str(o.endsAt) ?? null };
};

export const teamKey = (tool: string, x: unknown, i: number) => {
  const o = obj(x) ?? {};
  const id = str(o.id);
  if (!id) throw new ShapeError(`${tool}: team ${i} has no id`);
  return { id, key: str(o.key) ?? str(o.name) ?? id };
};
export const user = (tool: string, x: unknown, i: number) => {
  const p = person(x);
  if (!p) throw new ShapeError(`${tool}: user ${i} has no id`);
  const o = obj(x);
  return { user_id: p.id, handle: p.handle, display_name: p.name, email: p.email, is_bot: o?.app === true || o?.isBot === true };
};
