// Reads of Intake's own schema (mod_intake) and its points, shared by the subscriber and the tools. Writes from the
// subscriber are returned as upsert effects; the tools write directly inside their own call.
import type { HostApi } from "@aidenhq/core-sdk";
import { BUILTIN, type Ctx, type Ev, type Marker, type Match, type Origin, type Rule, type SourceDecl } from "./rules.ts";

type Query = HostApi["db"]["query"];
export type Row = Record<string, unknown>;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

export function asMatch(v: unknown): Match {
  if (!isMap(v)) return {};
  const m: Match = {};
  const conn = s(v.connection);
  if (conn) m.connection = conn;
  if (v.resource === "*") m.resource = "*";
  for (const k of ["resource", "kind", "author", "label", "contains", "present"] as const) {
    const l = strs(v[k]);
    if (l && !(k === "resource" && v.resource === "*")) m[k] = l;
  }
  if (typeof v.bot === "boolean") m.bot = v.bot;
  if (v.held === true) m.held = true;
  if (isMap(v.data)) {
    const data: NonNullable<Match["data"]> = {};
    for (const [k, x] of Object.entries(v.data)) if (x === null || ["string", "number", "boolean"].includes(typeof x)) data[k] = typeof x === "string" || typeof x === "number" || typeof x === "boolean" ? x : null;
    m.data = data;
  }
  return m;
}

/** A logged item's legacy source-event fields; anything without a connection, resource, id and kind is not an item. */
export function asEv(v: unknown): Ev | undefined {
  if (!isMap(v)) return undefined;
  const connection = s(v.connection), resource = s(v.resource), id = s(v.id), kind = s(v.kind);
  if (!connection || resource === undefined || !id || !kind) return undefined;
  const ev: Ev = { connection, resource, id, kind };
  for (const k of ["at", "object", "author", "author_name", "text", "url", "thread"] as const) {
    const x = s(v[k]);
    if (x !== undefined) ev[k] = x;
  }
  const labels = strs(v.labels);
  if (labels) ev.labels = labels;
  if (typeof v.bot === "boolean") ev.bot = v.bot;
  if (v.truncated === true) ev.truncated = true;
  if (v.from_owner === true) ev.from_owner = true;
  if (v.held === true) ev.held = true;
  if (isMap(v.data)) ev.data = v.data;
  return ev;
}

const origin = (v: unknown): Origin => (v === "owner" || v === "learned" ? v : "learned");

export async function storedRules(q: Query): Promise<Rule[]> {
  const { rows } = await q("select id, origin, match, action, key, name, source from rules order by case origin when 'owner' then 0 else 1 end, id");
  return rows.map((r) => ({ id: Number(r.id), origin: origin(r.origin), match: asMatch(r.match), action: String(r.action), key: s(r.key) ?? null, name: s(r.name) ?? null, source: String(r.source) }));
}

type Entry = { contributor: string; id: string; entry: unknown };
const entries = (v: unknown): Entry[] => (Array.isArray(v) ? v.filter((e): e is Entry => isMap(e) && typeof e.contributor === "string" && typeof e.id === "string") : []);

/** Other modules' rules for their own items, in contribution order. */
export async function moduleRules(host: HostApi["host"]): Promise<Rule[]> {
  return entries(await host("points.read", { point: "rules" })).flatMap((e) => {
    if (!isMap(e.entry) || typeof e.entry.action !== "string") return [];
    return [{ origin: "module" as const, match: asMatch(e.entry.match), action: e.entry.action, source: `module:${e.contributor}:${e.id}` }];
  });
}

export async function sourceDecls(host: HostApi["host"]): Promise<SourceDecl[]> {
  return entries(await host("points.read", { point: "sources" })).flatMap((e) => {
    if (!isMap(e.entry)) return [];
    const connection = s(e.entry.connection), prefix = s(e.entry.prefix), label = s(e.entry.label);
    return connection && prefix && label ? [{ connection, prefix, label, ...(e.entry.channels === false ? { channels: false } : {}) }] : [];
  });
}

export async function markers(q: Query, convs: string[]): Promise<Map<string, Marker>> {
  if (!convs.length) return new Map();
  const { rows } = await q("select conv, task, key, author, open from markers where conv = any($1)", [convs]);
  return new Map(rows.map((r) => [String(r.conv), { conv: String(r.conv), task: String(r.task), key: s(r.key) ?? null, author: s(r.author) ?? null, open: r.open === true }]));
}

/** The rule context for a set of conversations, in the rules' order: owner, module, learned, builtin. */
export async function context(ctx: HostApi, q: Query, convs: (sources: SourceDecl[]) => string[]): Promise<Ctx> {
  const [stored, mod, sources] = await Promise.all([storedRules(q), moduleRules(ctx.host), sourceDecls(ctx.host)]);
  const known = await markers(q, convs(sources));
  return {
    rules: [...stored.filter((r) => r.origin === "owner"), ...mod, ...stored.filter((r) => r.origin === "learned"), ...BUILTIN],
    marker: (c) => known.get(c),
    // Routing to a teammate in code needs the agent directory, which no host function serves yet: such a rule falls to judgment.
    canRoute: () => false,
    sources,
  };
}
