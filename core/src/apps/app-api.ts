// The rules for an agent's calls into an app's own API (pure): which callers, which paths, which
// methods. `app_api` is an agent's narrow, audited way in: the app lists `api.callers` and `api.paths`; only those agents, and
// as admin only under those paths. A caller's entry may instead name one exact route (`POST /api/x/{id}/y`: the method, then
// `{name}` for one segment), holding it to the routes it uses. `role: member` is the signed-in test-user identity: the same
// caller gate, with the caller's own grant kept. `app_query` is the read path: GET only, under `api.reads`, for any agent
// granted it, as a read-only identity.

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];
const isMethod = (m: string): m is Method => METHODS.some((x) => x === m);

type ApiDecl = {
  name: string;
  api?: { callers: (string | { agent: string; paths: string[] })[]; paths: string[]; member_paths?: string[] | undefined; reads?: string[] | undefined };
};

/** An exact route entry: `METHOD /path`, `{name}` standing for exactly one segment. undefined in `segments`: a {name}. */
type Route = { method: Method; segments: (string | undefined)[] };
const badSegment = (s: string) => s.startsWith(";") || /^(\.|\.\.)(;|$)/.test(s);
const SEGMENT = /^(?:([A-Za-z0-9._~!$&'()*+,;=:@-]+)|\{([A-Za-z0-9_]+)\})$/;
const segmentsOf = (p: string) => p.slice(1).split("/");

/** A caller's `api.paths` entry read as one exact route, or undefined for a bare path, which stays a prefix. */
export function parseRoute(entry: string): Route | undefined {
  const [method = "", path, ...rest] = entry.split(" ");
  if (!path || !path.startsWith("/") || rest.length || !isMethod(method)) return undefined;
  const parts = segmentsOf(path).map((s) => SEGMENT.exec(s));
  const segments: (string | undefined)[] = [];
  for (const m of parts) {
    if (!m || (m[1] !== undefined && badSegment(m[1]))) return undefined;
    segments.push(m[2] !== undefined ? undefined : m[1]);
  }
  return { method, segments };
}

/** A plain absolute path with an optional plain query string (no traversal, no escapes); returns the path part. */
export function plainPath(path: string): string {
  const [p = "", ...q] = path.split("?");
  const query = q.join("?");
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/.test(p) || p.includes("//") || p.split("/").some(badSegment)) throw new Error(`bad path ${JSON.stringify(path)}: a plain absolute path, only A-Z a-z 0-9 . _ ~ ! $ & ' ( ) * + , ; = : @ - / in the path (no '..', '//' or % escapes)`);
  if (q.length > 1 || !/^[A-Za-z0-9._~=&%+,:-]*$/.test(query)) throw new Error(`bad query string in ${JSON.stringify(path)}`);
  return p;
}

const under = (p: string, pre: string) => p === pre || p.startsWith(pre.endsWith("/") ? pre : `${pre}/`);

function checkPath(app: ApiDecl & { api: NonNullable<ApiDecl["api"]> }, path: string, paths: string[], method: string | undefined, member: boolean): void {
  const p = plainPath(path);
  const roots = member ? [...app.api.paths, ...(app.api.member_paths ?? [])] : app.api.paths;
  const seg = segmentsOf(p);
  const ok = (entry: string) => {
    const r = parseRoute(entry);
    if (!roots.some((root) => under(p, root))) return false;
    if (!r) return under(p, entry);
    return r.method === method && r.segments.length === seg.length && r.segments.every((s, i) => (s === undefined ? seg[i] !== "" : s === seg[i]));
  };
  if (paths.some(ok)) return;
  const appPaths = app.api.paths.join(", ") || "none";
  const memberPaths = (app.api.member_paths ?? []).join(", ") || "none";
  const grant = `the app grants api.paths (${appPaths})${member ? `, member_paths (${memberPaths})` : ""}`;
  const sameAsApp = paths.length === roots.length && paths.every((g, i) => g === roots[i]);
  const own = sameAsApp ? "" : `, and a call must also be under the caller's own paths (${paths.join(", ")})`;
  const reads = app.api.reads ?? [];
  const readNote = reads.some((r) => under(p, r)) ? `; GET reads under api.reads use app_query (${reads.join(", ")})` : "";
  throw new Error(`${path} isn't under ${app.name}'s agent API paths for this caller: ${grant}${own}${readNote}`);
}

/** Refuses an `app_api` call unless `callerKey` is a listed caller and the path (and method) is in its grant. */
export function authorize(app: ApiDecl, callerKey: string, path: string, method: string, role: "admin" | "member" = "admin"): void {
  const api = app.api;
  if (!api) throw new Error(`${app.name} has no agent API (no api: block in its declaration)`);
  const keyOf = (c: string | { agent: string }) => (typeof c === "string" ? c : c.agent);
  const c = callerKey ? api.callers.find((x) => keyOf(x) === callerKey) : undefined;
  if (!c) throw new Error(`${callerKey || "this agent"} may not call ${app.name}'s API (callers: ${api.callers.map(keyOf).join(", ")})`);
  const decl = { ...app, api };
  // A member request is a signed-in test-user request to the app's own public route: the caller gate stays, and a caller held
  // to its own routes (the object form) keeps that narrower grant; a plain-string caller is granted any route.
  if (role === "member") {
    plainPath(path);
    if (typeof c !== "string") checkPath(decl, path, c.paths, method, true);
    return;
  }
  checkPath(decl, path, typeof c === "string" ? api.paths : c.paths, method, false);
}

/** Refuses an `app_query` path unless it sits under one of the app's `api.reads` prefixes (on a segment boundary). */
export function checkRead(app: ApiDecl, path: string): void {
  const reads = app.api?.reads;
  if (!reads?.length) throw new Error(`${app.name} serves no read API (no api.reads in its declaration)`);
  const only = plainPath(path);
  if (!reads.some((r) => under(only, r))) throw new Error(`${path} isn't under ${app.name}'s read paths (${reads.join(", ")})`);
}

/**
 * app_check's agent probe: the app's declared `checks.agent` paths, or the
 * guessed `<first api path>/schema`, each under the app's agent API paths. The paths come from the declaration, never a caller.
 */
export function agentProbes(app: ApiDecl & { checks?: { agent?: string[] | undefined } | undefined }): { path: string; declared: boolean }[] {
  const api = app.api;
  if (!api) return [];
  const declared = app.checks?.agent;
  const list = declared ? declared.map((path) => ({ path, declared: true })) : [{ path: `${(api.paths[0] ?? "").replace(/\/$/, "")}/schema`, declared: false }];
  for (const p of list) if (!api.paths.some((root) => under(plainPath(p.path), root))) throw new Error(`${p.path} isn't under ${app.name}'s agent API paths (${api.paths.join(", ")})`);
  return list;
}
