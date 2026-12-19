// Reads of Intake's own schema (mod_intake) and its points, shared by the subscriber and the tools. Writes from the
// subscriber are returned as upsert effects; the tools write directly inside their own call.
import type { HostApi } from "@aidenhq/core-sdk";
import { BUILTIN, type Ctx, type Ev, type Marker, type Match, type Origin, type Rule, type SourceDecl } from "./rules.ts";
import { Addressing, isMap } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export type Row = Record<string, unknown>;

const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

function asMatch(v: unknown): Match {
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

/** A logged item's source-event fields; anything without a connection, resource, id and kind is not an item. */
export function asEv(v: unknown): Ev | undefined {
  if (!isMap(v)) return undefined;
  const connection = s(v.connection), resource = s(v.resource), id = s(v.id), kind = s(v.kind);
  if (!connection || resource === undefined || !id || !kind) return undefined;
  const ev: Ev = { connection, resource, id, kind };
  for (const k of ["at", "account", "object", "author", "author_name", "text", "url", "thread"] as const) {
    const x = s(v[k]);
    if (x !== undefined) ev[k] = x;
  }
  const labels = strs(v.labels);
  if (labels) ev.labels = labels;
  const parties = strs(v.parties);
  if (parties) ev.parties = parties;
  if (typeof v.bot === "boolean") ev.bot = v.bot;
  if (v.truncated === true) ev.truncated = true;
  if (v.from_owner === true) ev.from_owner = true;
  if (v.held === true) ev.held = true;
  if (v.day0 === true) ev.day0 = true;
  if (v.deleted === true) ev.deleted = true;
  const revision = s(v.revision);
  if (revision !== undefined) ev.revision = revision;
  if (isMap(v.data)) ev.data = v.data;
  const addressing = Addressing.safeParse(v.addressing);
  if (addressing.success) ev.addressing = addressing.data;
  return ev;
}

export async function storedRules(q: Query): Promise<Rule[]> {
  const { rows } = await q("select id, match, action, key, name, source from rules where origin = 'owner' order by id");
  return rows.map((r) => ({ id: Number(r.id), origin: "owner" as const, match: asMatch(r.match), action: String(r.action), key: s(r.key) ?? null, name: s(r.name) ?? null, source: String(r.source) }));
}

type Entry = { contributor: string; id: string; entry: unknown };
const entries = (v: unknown): Entry[] => (Array.isArray(v) ? v.filter((e): e is Entry => isMap(e) && typeof e.contributor === "string" && typeof e.id === "string") : []);

/** Other modules' rules for their own items, in contribution order. */
async function moduleRules(host: HostApi["host"]): Promise<Rule[]> {
  return entries(await host("points.read", { point: "rules" })).flatMap((e) => {
    if (!isMap(e.entry) || typeof e.entry.action !== "string") return [];
    return [{ origin: "module" as const, match: asMatch(e.entry.match), action: e.entry.action, source: `module:${e.contributor}:${e.id}` }];
  });
}

export async function sourceDecls(host: HostApi["host"]): Promise<SourceDecl[]> {
  return entries(await host("points.read", { point: "sources" })).flatMap((e) => {
    if (!isMap(e.entry)) return [];
    const connection = s(e.entry.connection), prefix = s(e.entry.prefix), label = s(e.entry.label);
    if (!connection || !prefix || !label) return [];
    const conv = s(e.entry.conv);
    const clear = isMap(e.entry.clear) && s(e.entry.clear.tool) && isMap(e.entry.clear.args) ? { tool: String(e.entry.clear.tool), args: { ...e.entry.clear.args } } : undefined;
    return [{ connection, prefix, label, ...(e.entry.channels === false ? { channels: false } : {}), ...(conv ? { conv } : {}), ...(clear ? { clear } : {}) }];
  });
}

/** The labels Intake acts on, lower case (its `signals` point: the manifest's own contribution). */
async function signalLabels(host: HostApi["host"]): Promise<string[]> {
  return entries(await host("points.read", { point: "signals" })).flatMap((e) => (isMap(e.entry) && s(e.entry.label) ? [String(e.entry.label).toLowerCase()] : []));
}

/** A core task as `tasks.find` tells it: its filings carry the producer's key and (for Intake's own) evidence. */
export type Found = { task: string; number: number; title: string; created_at: string | null; status: string; assignee: string | null; labels: string[]; filings: { key: string; filer: string; role: string; evidence?: Record<string, unknown> | null }[] };
const asFound = (v: unknown): Found[] =>
  isMap(v) && Array.isArray(v.tasks)
    ? v.tasks.flatMap((t) => (isMap(t) && typeof t.task === "string" && typeof t.status === "string" ? [{ task: t.task, number: Number(t.number), title: s(t.title) ?? "", created_at: s(t.created_at) ?? null, status: t.status, assignee: s(t.assignee) ?? null, labels: strs(t.labels) ?? [], filings: Array.isArray(t.filings) ? t.filings.filter(isMap).map((f) => ({ key: String(f.key), filer: String(f.filer), role: String(f.role), evidence: isMap(f.evidence) ? f.evidence : null })) : [] }] : []))
    : [];

/** The core's tasks carrying any of `markers` (conversation markers), or of the filing `keys`, or the one task `task`, newest first. */
export async function find(host: HostApi["host"], by: { markers: string[] } | { keys: string[] } | { task: string } | { label: string } | { counterparty: string }, o: { since?: number } = {}): Promise<Found[]> {
  if ("markers" in by && !by.markers.length) return [];
  if ("keys" in by && !by.keys.length) return [];
  const out: Found[] = [];
  let after: string | undefined;
  do {
    const r = await host("tasks.find", { ...by, ...(after ? { after } : {}) });
    out.push(...asFound(r));
    after = isMap(r) && typeof r.next === "string" ? r.next : undefined;
    // Newest first: a page ending before `since` holds nothing newer on the pages after it.
    const last = out.at(-1);
    if (o.since !== undefined && last && Date.parse(last.created_at ?? "") < o.since) break;
  } while (after);
  return out;
}

export const isOpen = (t: Pick<Found, "status">) => t.status === "open" || t.status === "waiting_owner";
/** Intake's own filings on a task (its route, judged, or carried conversation keys), with their evidence. */
export const ownFilings = (t: Found) => t.filings.filter((f) => f.filer === "intake" && f.role === "owner");

/**
 * The conversation markers of these conversations, as the rules read them: the conversation's task (the open one first, then the
 * newest), the sender key and asker Intake's filing on it recorded, and the keys Intake may close it by. The core is the one truth.
 */
export async function markers(host: HostApi["host"], convs: string[]): Promise<Map<string, Marker>> {
  const out = new Map<string, Marker>();
  for (const conv of [...new Set(convs)]) {
    const found = await find(host, { markers: [`source:${conv}`] });
    const t = found.find(isOpen) ?? found[0];
    if (!t) continue;
    const own = ownFilings(t);
    const ev = own.map((f) => f.evidence).find((e) => e && (typeof e.author === "string" || typeof e.key === "string"));
    out.set(conv, { conv, task: t.task, number: t.number, key: s(ev?.key) ?? null, author: s(ev?.author) ?? null, open: isOpen(t), keys: own.map((f) => f.key) });
  }
  return out;
}

type Member = { key: string; enabled: boolean; reads: string[] };
/** The team directory (the module host's `agents.directory`), with the connections each agent may read among those asked. */
async function directory(host: HostApi["host"], connections: string[]): Promise<Member[]> {
  const raw = await host("agents.directory", { connections: [...new Set(connections)] });
  return (Array.isArray(raw) ? raw : []).flatMap((m) => (isMap(m) && typeof m.key === "string" ? [{ key: m.key, enabled: m.enabled === true, reads: strs(m.reads) ?? [] }] : []));
}

/** Why a teammate can't take an item from a connection now, or undefined when it can: one directory read per call. */
async function refuser(host: HostApi["host"], connections: string[]): Promise<Ctx["refuse"]> {
  const team = await directory(host, connections);
  return (agent, connection) => {
    const m = team.find((x) => x.key === agent);
    if (!m) return "it is not on the team";
    if (!m.enabled) return "it is disabled";
    return m.reads.includes(connection) ? undefined : `it can't read ${connection}`;
  };
}

/** Why the agent's chosen teammate can't be filed a task now (not on the team, or disabled), or undefined when it can. */
export async function teammateGap(host: HostApi["host"]): Promise<(agent: string) => string | undefined> {
  const team = await directory(host, []);
  return (agent) => {
    const m = team.find((x) => x.key === agent);
    return !m ? `${agent} is not on the team (team lists who is)` : !m.enabled ? `${agent} is disabled` : undefined;
  };
}

export type Base = Omit<Ctx, "marker">;
/** The rules in their order (owner, module, builtin), the source names and the directory for the connections. */
export async function base(ctx: HostApi, q: Query, connections: string[] = []): Promise<Base> {
  const [stored, mod, sources, refuse, labels] = await Promise.all([storedRules(q), moduleRules(ctx.host), sourceDecls(ctx.host), refuser(ctx.host, connections), signalLabels(ctx.host)]);
  return { rules: [...stored, ...mod, ...BUILTIN], refuse, sources, labels };
}
