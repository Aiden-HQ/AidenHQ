import { createHash, createHmac, createSign, randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";
import type pg from "pg";
import { HostFns, opParts } from "@aidenhq/core-sdk";
import { hostMatches } from "../../sdk/src/setting-checks.ts";
import { STAGED_MAX } from "./staged.ts";
import { z } from "zod";
import { AgentNotice, append, NOTICE_EVENT, type OwnerNotice } from "../events/index.ts";
import type { AttemptRef, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { appNeed, appOf, type AppMints } from "./app-account.ts";
import { reportNeed, type Health } from "./status.ts";
import type { ModDb, Vault } from "./moddb.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { entryField, readModuleSecret } from "./module-secrets.ts";
import { TOOL_MS, type ResolvedConnection } from "./connection.ts";
import { TIER } from "./module.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { appToken, credentialFor, fairTimeout, healthOf, refusedAgain, renewOn401, type Credentials, type Sent } from "./outbound.ts";
import { redactor, secretsOf } from "./redact.ts";
import { HostRefused, HostUnauthorized, type HostFn, type LiveCall } from "./workers.ts";
import { errText } from "../kinds/index.ts";
import { firstPersonProblem } from "../text/index.ts";

// The kernel's side of a connection credential (Task 6 binds the store): the headers to send for one account.
// Where a `path_token` connection's token goes in a path (`/bot<token>/getUpdates`, URL-encoded): the kernel fills it, for a
// planned write (the executor) and a module's read alike, so the worker never holds the token.
export const TOKEN_SLOT = "%3Ctoken%3E";
type HostDeps = {
  store: Store;
  ws: WorkspaceId;
  registry: Registry;
  db: ModDb;
  vault: Vault;
  net: NetPolicy;
  credentials: Credentials;
  // The install's Apps: a credentialed read of a connection that declares `app` goes as its identity's App where it covers the read.
  mints?: AppMints;
  // Records the owner notice under the module's key, as the attempt when there is one and as the module itself from a source run (which has no
  // attempt); the notice intake delivers it.
  notify(ref: AttemptRef | undefined, n: { key: string; notice: OwnerNotice; module: string }): Promise<void>;
  // A tool call module code makes, already checked against the module's `calls`.
  callTool(call: LiveCall, c: { connection: string; tool: string; args: unknown }): Promise<unknown>;
};

// A response body fits one protocol frame with room for JSON escaping.
const MAX_BODY = 6 * 1024 * 1024;
const StreamName = z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,63}$/i);
const MAX_STREAMS = 64;
// A file answered in bytes: what a staged file holds.
const FILE_MAX = STAGED_MAX;
// Headers a credentialed read may carry: content negotiation (OData's `prefer` too: Graph's id type, body format and
// time zone), caching, a stream's resume point (`last-event-id`) and API versions, never routing or method overrides a
// vendor might act on.
const READ_HEADERS = new Set(["accept", "accept-language", "content-type", "user-agent", "if-none-match", "if-modified-since", "range", "prefer", "last-event-id"]);
const MAX_EVENT = 1024 * 1024;
const STREAM_MS = 24 * 3_600_000;
const readHeader = (h: string) => READ_HEADERS.has(h.toLowerCase()) || /^[a-z0-9-]*-version$/i.test(h);
const FORBIDDEN_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "host", "content-length", "transfer-encoding", "connection"]);
const refuse = (why: string): never => {
  throw new HostRefused(why);
};
// A source's own invocation reading its own module's connection: the module acting as itself, on a read tool it
// declares, with no attempt and so no agent grants. Only the connection and account the invocation is bound to: a pass
// for one account never reads another's records under its own cursor.
export function ownSourceRead(registry: Registry, call: LiveCall, c: { connection: string; tool: string }): boolean {
  if (call.ref || opParts(call.op)?.ns !== "source" || call.bound?.connection !== c.connection) return false;
  const owner = registry.connection(c.connection);
  return owner?.module.name === call.module.name && owner.decl.tools.read.includes(c.tool);
}
// The one read a source run may make outside its own connection: a read tool its `calls.tools` list, on a connection that
// declares `compute` (its tools only compute on their input, here, and keep nothing: a voice note's audio becomes text),
// on a module with no http hosts, secrets or calls. Undefined when the target connection is not loaded (the caller hears "unavailable").
export function localComputeRead(registry: Registry, call: LiveCall, c: { connection: string; tool: string }): boolean | undefined {
  if (call.ref || opParts(call.op)?.ns !== "source" || !call.bound) return false;
  const tools = call.module.manifest.calls?.tools ?? {};
  if (!Object.hasOwn(tools, c.connection) || !tools[c.connection]?.includes(c.tool)) return false;
  const resolved = registry.connection(c.connection);
  if (!resolved) return undefined;
  const { module: target, decl: conn } = resolved;
  // A module that could pass what it is given on (http hosts, secrets, calls of its own) never qualifies, whatever it declares.
  const sealed = !target.manifest.http && !Object.keys(target.manifest.secrets ?? {}).length && !target.manifest.calls;
  return target.name !== call.module.name && sealed && conn.compute === true && conn.tools.read.includes(c.tool);
}
const remaining = (c: LiveCall) => Math.max(1, c.deadline - Date.now());

// A 403 GitHub sends for its rate limit (a spent budget, a Retry-After, a secondary-limit or abuse answer) is not a
// permission refusal an identity switch would answer; the code host's own reader applies the same test (github/src/api.ts).
const rateLimited = (r: { status: number; headers: Record<string, string>; body: string }) =>
  r.status === 403 && (r.headers["x-ratelimit-remaining"] === "0" || r.headers["retry-after"] !== undefined || /rate limit|abuse/i.test(r.body));

// The hosts a connection's credential may go to: its transport's own host and the hosts it declares. An address still
// waiting on its setting names no host yet.
const connectionHosts = (c: ResolvedConnection): string[] => [...(c.endpoint !== undefined && URL.canParse(c.endpoint) ? [new URL(c.endpoint).host] : []), ...c.hosts];

const Fetch = z.strictObject({
  url: z.string(),
  method: z.string().regex(/^[A-Z]+$/).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  body_base64: z.string().optional(),
  credential: z.literal(true).optional(),
  secret: z.string().optional(),
  // One entry of a JSON-map secret (an agent's own app tokens): `secret` names the map, these the entry and the field to send.
  secret_key: z.string().optional(),
  secret_field: z.string().optional(),
  // `base64`: a 2xx answer's body as bytes (`body_base64`, up to FILE_MAX), for a file; anything else is text.
  answer: z.enum(["text", "base64"]).optional(),
  // A per-request bound in milliseconds, never beyond the call's own deadline.
  timeout_ms: z.number().int().min(1).max(TOOL_MS).optional(),
  graphql: z.object({ document: z.string(), variables: z.record(z.string(), z.unknown()).optional() }).optional(),
});
type FetchArgs = z.infer<typeof Fetch>;

// Builds the request a module asked for, with the injection the live invoke allows and nothing more. Credentials come
// only from the kernel's record of the call (its bound connection and account), never from the worker's arguments;
// a request carrying one may read (GET, HEAD, a declared read POST or a named query), never write. `owner` skips the App
// mint so a refused App read can be retried once as the connection's sign-in, under the same checks.
// `signIn`: the connection's own sign-in credential the request carries (never the App's, never a module secret): what the
// vendor's answer says of that connection's health, and what a 401 renews.
async function prepared(d: HostDeps, call: LiveCall, a: FetchArgs, o: { owner?: true } = {}): Promise<{ url: URL; method: string; headers: Record<string, string>; body?: Buffer; token?: string; redact?: string[]; download?: true; app?: { id: string; target: string; identity: "install" | "checker"; only?: true }; signIn?: { connection: string; sent: Sent } }> {
  const m = call.module.manifest;
  // The module's own connection with its settings resolved: the worker's copy of the manifest still holds placeholders.
  const ownConnection = (name: string) => {
    const owner = d.registry.connection(name);
    return owner?.module.name === call.module.name ? owner : undefined;
  };
  let url: URL;
  try {
    url = new URL(a.url);
  } catch {
    return refuse("the url is not valid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") refuse("only http and https are reachable");
  if (url.username || url.password) refuse("credentials in the url are not allowed");
  const host = url.hostname;
  const port = url.port;
  const at = (hosts: string[]) => hosts.some((p) => hostMatches(p, host, port));
  // A credential goes only over https to the default port or one the host entry names (tests may allow plain http).
  const secureAt = (hosts: string[]) => {
    if (d.net.allowHttp) return at(hosts);
    if (url.protocol !== "https:") return false;
    return hosts.some((p) => hostMatches(p, host, port) && (port === "" || p.includes(":")));
  };
  if (a.credential && a.secret) refuse("a request carries a connection credential or a secret, not both");
  for (const k of Object.keys(a.headers ?? {})) if (FORBIDDEN_HEADERS.has(k.toLowerCase())) refuse(`header ${k} is the kernel's to set`);
  const headers: Record<string, string> = { ...a.headers };
  const method = a.graphql ? "POST" : (a.method ?? "GET");
  let injected = false;
  // A value the kernel put in a header for the module's own secret: what a vendor's answer or error echoes of it is cut out.
  let redact: string[] = [];
  let token: string | undefined;
  let download = false;
  let asApp: { id: string; target: string; identity: "install" | "checker" } | undefined;
  let signIn: { connection: string; sent: Sent } | undefined;
  if (a.credential) {
    if (!call.bound) refuse("this call is bound to no connection, so it carries no credential");
    const bound = call.bound ?? refuse("unreachable");
    const conn = ownConnection(bound.connection) ?? refuse(`connection ${bound.connection} is not this module's`);
    if (!secureAt(connectionHosts(conn))) refuse(`${url.origin} is not an https origin of connection ${bound.connection}`);
    const missing = (): never => {
      throw new HostUnauthorized(`connection ${bound.connection} has no credential for account ${bound.account}: connect it`);
    };
    const auth = conn.auth;
    if (conn.transport === "http" && auth.kind === "path_token") {
      // The token goes only into the path's `<token>` slot (`/bot<token>/getUpdates`), filled after every check, never
      // seen by the worker, and only for a method the connection declares a read.
      const [before, after, ...more] = url.pathname.split(TOKEN_SLOT);
      if (after === undefined || more.length) refuse(`a request on ${bound.connection} names its token once, as <token> in the path`);
      // Exactly `/bot<token>/<declared read>`, or, where the connection declares `files`, `/file/bot<token>/<file path>`
      // (a file path the vendor gave, in plain segments).
      if (before === "/file/bot") {
        if (auth.files !== true) refuse(`${bound.connection} declares no file downloads`);
        if (!/^(\/[A-Za-z0-9_.-]{1,200}){1,4}$/.test(after ?? "") || (after ?? "").split("/").some((x) => x === "." || x === "..")) refuse(`${after ?? ""} is not a plain file path`);
        download = true;
      } else if (before !== "/bot" || !(auth.reads ?? []).includes((after ?? "").replace(/^\//, ""))) {
        refuse(`${bound.connection} declares no read ${after ?? ""}: a token call that is not a declared read is a planned write`);
      }
      // A read that has a short list of query parameters sends no others (a bare acknowledgement carries no words to anyone).
      const only = auth.read_queries?.[(after ?? "").replace(/^\//, "")];
      if (only && [...url.searchParams.keys()].some((k) => !only.includes(k))) refuse(`a read of ${(after ?? "").replace(/^\//, "")} on ${bound.connection} sends only ${only.join(", ")}`);
      if ((a.method !== undefined && a.method !== "GET") || a.graphql || a.body !== undefined || a.body_base64 !== undefined) refuse(`a read on ${bound.connection} is a GET`);
      // A part of an answer could carry part of the token past the redaction: a token request is answered whole.
      if (Object.keys(a.headers ?? {}).some((h) => h.toLowerCase() === "range")) refuse(`a read on ${bound.connection} asks for the whole answer`);
      // A third-party module's own word that a token call only reads isn't enough to send it with the token.
      if (TIER[call.module.tier].plannedCredentialedCalls) refuse(`a third-party module's token calls are planned, so the kernel sends them`);
      const sent = (await d.credentials.pathToken?.(bound)) ?? missing();
      token = sent.value;
      signIn = { connection: bound.connection, sent };
    } else {
      // The App where it covers this read (a REST read of one repository it is installed on with the permission), else
      // the connection's own sign-in; a broken App fails the read rather than switch identity. A call bound to the App
      // (a write's recheck) reads as the owner where the App can't; an `owner` retry goes straight to the sign-in.
      const need = !o.owner && conn.decl.app && !a.graphql && (method === "GET" || method === "HEAD") ? appNeed(conn.decl, method, url, d.mints) : undefined;
      const got = need ? await appToken(d.mints, need) : undefined;
      if (got && "broken" in got) refuse(`${bound.connection}'s App can't be used: ${got.broken}`);
      const minted = got && "token" in got ? got : undefined;
      // An App-only connection has no sign-in to fall back on: a read its App can't send is refused.
      if (conn.decl.app?.only && !minted) refuse(need ? `app_required: the ${need.identity} App is not installed on ${need.target}, or is not set up` : `app_required: ${bound.connection} is the ${conn.decl.app.identity ?? "install"} App's alone, and this request is not a repository read it can send`);
      if (minted && need) asApp = { id: minted.app, target: need.target, identity: need.identity, ...(conn.decl.app?.only ? { only: true as const } : {}) };
      const cred = minted ? { headers: { authorization: `Bearer ${minted.token}` } } : await credentialFor(d.credentials, appOf(bound.account) !== undefined ? { connection: bound.connection, account: "default" } : bound);
      // An outage, or a lookup that failed, is a failure the module may retry, never a missing sign-in.
      if ("outage" in cred) throw new Error(cred.outage);
      if ("error" in cred) throw cred.error;
      if ("missing" in cred) missing();
      const creds: Record<string, string> = "headers" in cred ? cred.headers : {};
      if ("account" in cred) signIn = { connection: bound.connection, sent: cred };
      for (const k of Object.keys(creds)) if (Object.keys(headers).some((h) => h.toLowerCase() === k.toLowerCase())) refuse(`header ${k} is the kernel's to set`);
      Object.assign(headers, creds);
      // What the vendor echoes of the credential sent is cut out of its answer, as the executor cuts it; the App's token and
      // a secret map's entry whatever their length.
      const entry = auth.kind === "secret_map" ? creds[auth.header]?.split(" ").at(-1) : undefined;
      redact = [...secretsOf(creds), ...[minted?.token, entry].filter((v): v is string => Boolean(v))];
    }
    injected = true;
  } else if (a.secret) {
    const name = a.secret.replace(/^secret:/, "");
    const decl = (m.secrets && Object.hasOwn(m.secrets, name) ? m.secrets[name] : undefined) ?? refuse(`secret ${name} is not declared by this module`);
    if (!secureAt(decl.hosts)) refuse(`secret ${name} goes only to its declared hosts, over https`);
    const raw = readModuleSecret(d.vault, call.module.name, name) ?? refuse(`secret ${name} is not set`);
    const value = decl.shape?.fields === undefined ? plainSecret(a, name, raw) : mapSecret(a, name, raw, decl.shape.fields.map((f) => f.name));
    if (Object.keys(headers).some((h) => h.toLowerCase() === decl.header.toLowerCase())) refuse(`header ${decl.header} is the kernel's to set`);
    headers[decl.header] = `${decl.prefix ?? ""}${value}`;
    redact = [value];
    injected = true;
  } else {
    const bound = call.bound ? ownConnection(call.bound.connection) : undefined;
    if (!at([...(m.http?.hosts ?? []), ...(bound ? connectionHosts(bound) : [])])) refuse(`${host} is not a declared host of module ${call.module.name}`);
  }
  if (injected) for (const k of Object.keys(a.headers ?? {})) if (!readHeader(k)) refuse(`header ${k} may not ride on a credentialed request`);
  const post = (m.http?.read_posts ?? []).find((p) => hostMatches(p.host, host, port) && p.path === url.pathname);
  if (a.graphql) {
    const doc = post?.graphql?.includes(a.graphql.document) ? call.module.graphql.get(a.graphql.document) : undefined;
    if (!doc) refuse(`graphql document ${a.graphql.document} is not declared for ${host}${url.pathname}`);
    if (a.body !== undefined || a.body_base64 !== undefined) refuse("a graphql request's body is built by the kernel");
    return { url, method, headers: { ...headers, "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ query: doc, variables: a.graphql.variables ?? {} })), ...(redact.length ? { redact } : {}), ...(signIn ? { signIn } : {}) };
  }
  if (injected && method !== "GET" && method !== "HEAD") {
    // A declared graphql endpoint takes only named documents; any other declared read POST takes its body.
    if (method !== "POST" || !post || post.graphql) refuse(`${method} ${url.pathname} with a credential is a write: plan it, so the kernel sends it`);
    // A third-party module's own word that a POST only reads isn't enough to send it with a credential.
    if (TIER[call.module.tier].plannedCredentialedCalls) refuse(`a third-party module's credentialed POST is planned, so the kernel sends it`);
  }
  const body = a.body_base64 !== undefined ? Buffer.from(a.body_base64, "base64") : a.body !== undefined ? Buffer.from(a.body) : undefined;
  // The same spelling the executor sends: the token's `:` stays literal, as Telegram expects.
  if (token) url.pathname = url.pathname.split(TOKEN_SLOT).join(encodeURIComponent(token).replace(/%3A/gi, ":"));
  // A token request answers in bytes only from a file download: any other answer is text, redacted of the token.
  if (token && a.answer === "base64" && !download) refuse("only a file download answers in bytes on a path-token connection");
  return { url, method, headers, ...(body ? { body } : {}), ...(token ? { token } : {}), ...(redact.length ? { redact } : {}), ...(download ? { download: true as const } : {}), ...(asApp ? { app: asApp } : {}), ...(signIn ? { signIn } : {}) };
}

// The value a secret sends: a plain secret as it is, a map's entry field (named by the request, never guessed).
function plainSecret(a: FetchArgs, name: string, raw: string): string {
  if (a.secret_key !== undefined || a.secret_field !== undefined) refuse(`secret ${name} is not a map: it has no entries`);
  return raw;
}
function mapSecret(a: FetchArgs, name: string, raw: string, fields: string[]): string {
  if (a.secret_key === undefined || a.secret_field === undefined) refuse(`secret ${name} is a map: name its entry (secret_key) and field (secret_field)`);
  if (!fields.includes(a.secret_field ?? "")) refuse(`secret ${name} has no field ${a.secret_field ?? ""}`);
  return entryField(raw, a.secret_key ?? "", a.secret_field ?? "") ?? refuse(`secret ${name} has no ${a.secret_field ?? ""} for ${a.secret_key ?? ""}`);
}

export function hostFns(d: HostDeps): Map<string, HostFn> {
  // `last`: the transaction's newest statement. One client runs one statement at a time, whatever a module sends at once.
  const txs = new Map<string, { call: LiveCall; client: pg.PoolClient; last: Promise<unknown> }>();
  // A call holds up to MAX_STREAMS streams, each under its own name (the unnamed one is the call's default): the frames of a named
  // stream come back tagged with its name, so one listen can hold several vendor connections (Slack's app-level tokens, one each).
  const streams = new WeakMap<LiveCall, Map<string, { close(): void; send?(text: string): Promise<void> }>>();
  const slotsOf = (call: LiveCall) => streams.get(call) ?? streams.set(call, new Map()).get(call) ?? new Map();
  const fns = new Map<string, HostFn>();
  const add = <S extends z.ZodType>(name: string, args: S, declared: (m: LoadedModule) => boolean, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>, db?: true) =>
    fns.set(name, { args, declared, run: (call, a) => run(call, args.parse(a)), ...(db ? { db } : {}) });
  const hasDb = (m: LoadedModule) => m.manifest.migrations === true;
  const hasHttp = (m: LoadedModule) => Boolean(m.manifest.http) || Object.values(m.manifest.connections ?? {}).some((c) => c.transport.kind !== "worker");

  add("db.query", z.strictObject({ sql: z.string().min(1), params: z.array(z.unknown()).default([]), tx: z.string().optional() }), hasDb, async (call, a) => {
    const t = a.tx ? txs.get(a.tx) : undefined;
    if (a.tx && t?.call !== call) refuse("no open transaction with that id on this call");
    const alive = () => !call.ended && Date.now() < call.deadline;
    if (!a.tx || !t) return d.db.query(call.module.name, a.sql, a.params, call.deadline, { alive });
    const id = a.tx;
    const run = t.last.then(() => (txs.has(id) ? d.db.query(call.module.name, a.sql, a.params, call.deadline, { tx: t.client, alive }) : refuse("the transaction ended")));
    t.last = run.catch(() => undefined);
    return run;
  }, true);
  add("db.tx", z.strictObject({ op: z.enum(["begin", "commit", "rollback"]), tx: z.string().optional() }), hasDb, async (call, a) => {
    if (a.op === "begin") {
      const client = await d.db.begin(call.module.name, call.deadline);
      // The call may have ended while the client was being found: then nothing would ever roll it back.
      if (call.ended) {
        await client.query("rollback").catch(() => undefined);
        client.release();
        return refuse("the call ended");
      }
      const id = randomUUID();
      const open = { call, client, last: Promise.resolve<unknown>(undefined) };
      txs.set(id, open);
      // A transaction the module leaves open rolls back when its call ends.
      call.cleanup.push(() => {
        if (!txs.delete(id)) return;
        void open.last.then(() => client.query("rollback")).catch(() => undefined).finally(() => client.release());
      });
      return id;
    }
    const t = a.tx ? txs.get(a.tx) : undefined;
    if (!t || t.call !== call || !a.tx) return refuse("no open transaction with that id on this call");
    await t.last;
    if (!txs.delete(a.tx)) return refuse("the call ended");
    try {
      await t.client.query(a.op);
    } finally {
      t.client.release();
    }
    return null;
  }, true);

  // The App a connection writes as, for module code to recognise its own bot's label events: the id and bot login, one
  // cached read. No App set up answers null; a failed read throws, so a caller never treats an unreadable identity as trust.
  add(
    "app.identity",
    HostFns["app.identity"].args,
    (m) => Object.values(m.manifest.connections ?? {}).some((c) => c.app !== undefined),
    async (call) => {
      const bound = call.bound ?? refuse("app.identity reads the App a call is bound to, and this call has none");
      const conn = call.module.manifest.connections?.[bound.connection];
      const app = conn?.app;
      if (!app) return refuse(`${bound.connection} declares no App`);
      const mint = d.mints?.[app.identity ?? "install"];
      return mint?.identity ? ((await mint.identity()) ?? null) : null;
    },
  );

  add(
    "events.append",
    z.strictObject({ kind: z.string().min(1), sourceId: z.string().min(1).max(512), body: z.unknown(), externalId: z.string().max(512).optional(), attestedOwner: z.boolean().optional(), connection: z.string().optional() }),
    (m) => (m.manifest.events?.kinds.length ?? 0) > 0,
    async (call, a) => {
      if (!call.bound) refuse("events come only from a call bound to one of the module's connections");
      const bound = call.bound ?? refuse("unreachable");
      if (a.connection !== undefined && a.connection !== bound.connection) refuse("an event names only the call's bound connection");
      if (!call.module.manifest.events?.kinds.includes(a.kind)) refuse(`event kind ${a.kind} is not declared by module ${call.module.name}`);
      if (a.kind === NOTICE_EVENT) refuse(`${NOTICE_EVENT} is the kernel's: a module tells the owner something with notify`);
      const attestedOwner = a.attestedOwner === true && d.registry.attests(bound.connection);
      const r = await d.store.tx((tx) =>
        append(tx, d.ws, { source: call.module.name, sourceId: a.sourceId, kind: a.kind, actor: { kind: "connector", connection: bound.connection, externalId: a.externalId ?? "", attestedOwner }, body: a.body }),
      );
      return "position" in r ? { position: r.position.toString() } : r;
    },
  );

  // A request lives no longer than its call: it never starts once the call ended (preparing it may have awaited a
  // credential), it aborts when the call ends, and its hook comes off the call when it settles.
  const ending = (call: LiveCall) => {
    if (call.ended || Date.now() >= call.deadline) return refuse("the call ended");
    const ctrl = new AbortController();
    const hook = () => ctrl.abort();
    call.cleanup.push(hook);
    const done = () => {
      const i = call.cleanup.indexOf(hook);
      if (i >= 0) call.cleanup.splice(i, 1);
    };
    return { ctrl, done };
  };

  add("http.fetch", Fetch, hasHttp, async (call, a) => {
    const e = ending(call);
    const startedAt = Date.now();
    // What a request carrying the connection's own sign-in shows of that connection's health; never the App's or a secret's.
    const seen = async (r: Awaited<ReturnType<typeof prepared>>, health: Health, why: string) => {
      if (r.signIn) await d.credentials.observe?.(r.signIn.connection, health, startedAt, why, r.signIn.sent.account);
    };
    try {
      // One request with the prepared identity, its credential cut out of the answer and of any failure.
      const send = async (r: Awaited<ReturnType<typeof prepared>>) => {
        // Preparing may have awaited a credential or an App mint: a request never starts once the call has ended.
        if (call.ended || Date.now() >= call.deadline || e.ctrl.signal.aborted) refuse("the call ended");
        // A vendor's answer, or a failure, may echo the path, and with it a path token.
        const token = r.token;
        const cut = [token, ...(r.redact ?? [])].filter((v): v is string => v !== undefined && v !== "");
        const clean = redactor(cut).text;
        const bytes = a.answer === "base64";
        const left = remaining(call);
        const budget = a.timeout_ms === undefined ? left : Math.min(left, a.timeout_ms);
        let status: number | undefined;
        const res = await d.net.request(r.url, { method: r.method, headers: r.headers, ...(r.body ? { body: r.body } : {}), timeoutMs: budget, maxBytes: bytes ? FILE_MAX : MAX_BODY, signal: e.ctrl.signal, onResponse: (st) => void (status = st) }).catch(async (err: unknown) => {
          const why = clean(errText(err));
          // An answer that could not be read (too large) is still the vendor answering. No answer is the vendor unavailable,
          // unless the call ended or its own short remainder ran out.
          const timedOut = Date.now() >= call.deadline;
          const own = r.signIn ? (d.registry.connection(r.signIn.connection)?.timeoutMs ?? TOOL_MS) : TOOL_MS;
          const health = status === undefined ? "unavailable" : healthOf(status);
          if (health !== "rejected" && !call.ended && !e.ctrl.signal.aborted && (status !== undefined || !timedOut || fairTimeout(budget, own))) await seen(r, health, why);
          throw new Error(why);
        });
        if (token && res.status === 206) refuse("a token request is answered whole");
        // Bytes can't be redacted: a file answer that carries the token is refused whole.
        if (bytes && res.status >= 200 && res.status < 300 && cut.some((v) => res.body.includes(v) || res.body.includes(encodeURIComponent(v)))) refuse("the file answer carries the connection's token");
        const headers = cut.length ? Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, clean(v)])) : res.headers;
        if (bytes && res.status >= 200 && res.status < 300) return { status: res.status, headers, body: "", body_base64: res.body.toString("base64"), ...(r.app ? { app: r.app.id } : {}) };
        const text = res.body.toString("utf8");
        return { status: res.status, headers, body: clean(text), ...(r.app ? { app: r.app.id } : {}) };
      };
      let r = await prepared(d, call, a);
      let answer = await send(r);
      // A refused App token is dropped, so the next read mints a fresh one. A 403 that is not the rate limit falls back
      // once to the connection's sign-in; an App-only connection has none, so it keeps today's refusal.
      const owner = r.app && answer.status === 403 && !r.app.only && !rateLimited(answer) ? { owner: true as const } : {};
      if (r.app && (answer.status === 401 || answer.status === 403)) d.mints?.[r.app.identity]?.forget(r.app.target);
      if ("owner" in owner) {
        r = await prepared(d, call, a, owner);
        answer = await send(r);
      }
      // A credentialed request here only reads, so one refused by the vendor is sent once more with the renewed sign-in (or the
      // same one, when it can't be renewed: refused twice, it is dead); a renewed one refused again is the vendor failing.
      const renewal = r.signIn && healthOf(answer.status) === "rejected" ? await renewOn401(d.credentials, r.signIn.connection, r.signIn.sent, startedAt) : undefined;
      // Not renewed for an outage of the token endpoint: a failure the module retries, never a sign-in it must ask for.
      if (renewal && "outage" in renewal) throw new Error(`the vendor refused the sign-in and it can't be renewed now: ${renewal.outage}`);
      // A refused renewal proves the sign-in is dead: the module still gets its 401, and a failed probe reports the refusal.
      if (renewal && "refused" in renewal) call.unauthorized = true;
      if (r.signIn && renewal && "sent" in renewal) {
        const { connection } = r.signIn;
        const renewed = renewal.sent;
        // The replacement for the same account the request went as; a path token sits in the path, so that request is made again.
        r = r.token !== undefined ? await prepared(d, call, a, owner) : { ...r, headers: { ...r.headers, ...renewed.headers }, redact: [...(r.redact ?? []), ...secretsOf(renewed.headers)], signIn: { connection, sent: renewed } };
        answer = await send(r);
        if (healthOf(answer.status) === "rejected") {
          if (await refusedAgain(d.credentials, connection, renewal, startedAt)) {
            call.unauthorized = true;
            return answer;
          }
          throw new Error(`the vendor refused a sign-in it had just renewed (${answer.status}): try again later`);
        }
      }
      const health = healthOf(answer.status);
      if (health !== "rejected") await seen(r, health, `the vendor answered ${answer.status}`);
      return answer;
    } finally {
      e.done();
    }
  });

  // A long-lived SSE GET held by the kernel under the same host, network and credential rules. It opens only once the
  // vendor answered 2xx; its events go back on the call that opened it, which must be renewable; when the stream ends,
  // a `{ closed }` frame says why and the call may open another. A websocket (`kind: "websocket"`, a ws or wss url) is the
  // same stream with frames going both ways: text frames arrive as strings, `stream.send` writes one (a string as it is,
  // anything else as JSON), but only on a socket opened without a credential: an authenticated session stays receive-only,
  // since its frames could be vendor writes. The host never reconnects: a vendor's socket address is often single-use, so the worker opens
  // a fresh one (asking the vendor for its address again) when it hears `{ closed }`.
  add("stream.open", Fetch.extend({ kind: z.enum(["sse", "websocket"]), name: StreamName.optional() }), hasHttp, async (call, a) => {
    if (!call.renewable) refuse("only a renewable call may open a stream");
    const { kind, name, ...req } = a;
    const held = slotsOf(call);
    const key = name ?? "";
    if (held.has(key)) refuse(name === undefined ? "this call already holds a stream" : `this call already holds a stream named ${name}`);
    if (held.size >= MAX_STREAMS) refuse(`a call holds at most ${MAX_STREAMS} streams`);
    // What a frame of this stream is told as: the unnamed stream's frames come as they always did.
    // The secret the kernel sent with this stream is cut out of what the vendor sends back (a frame, a close reason).
    let hide = (t: string) => t;
    const tell = (frame: unknown) =>
      call.data(
        typeof frame === "string" ? hide(frame) : typeof frame === "object" && frame !== null ? Object.fromEntries(Object.entries(frame).map(([k, v]) => [k, typeof v === "string" ? hide(v) : v])) : frame,
        name,
      );
    // The slot is taken before anything is awaited, so a second open on this call is refused, never doubled.
    const slot: { close(): void; send?(text: string): Promise<void> } = { close: () => undefined };
    held.set(key, slot);
    let r: Awaited<ReturnType<typeof prepared>>;
    let e: ReturnType<typeof ending>;
    try {
      // The checks are the http ones: a ws url is its http twin.
      r = await prepared(d, call, { ...req, url: kind === "websocket" ? req.url.replace(/^ws(s?):/i, "http$1:") : req.url, method: "GET" });
      // A stream's frames can't be redacted as they arrive, so a path token never opens one.
      if (r.token) refuse("a path-token connection streams nothing");
      const secrets = r.redact ?? [];
      if (secrets.length) hide = redactor(secrets).text;
      e = ending(call);
    } catch (err) {
      held.delete(key);
      throw err;
    }
    const ctrl = e.ctrl;
    slot.close = () => ctrl.abort();
    const release = () => {
      if (held.get(key) === slot) held.delete(key);
      e.done();
    };
    if (kind === "websocket") {
      // A socket that carries a credential is receive-only: frames sent on an authenticated session could be vendor
      // writes, and writes go through the executor. A credential-free socket (Slack Socket Mode) takes its acks.
      const credentialed = req.credential === true || req.secret !== undefined;
      // Settled by the first of: the socket opening, or it ending before it did (then the open is refused with why).
      return new Promise<null>((resolve, reject) => {
        let open = false;
        const sock = d.net.websocket(r.url, {
          headers: r.headers,
          maxBytes: MAX_EVENT,
          onOpen: () => {
            open = true;
            resolve(null);
          },
          onMessage: (text) => {
            if (!call.ended && !ctrl.signal.aborted) tell(text);
          },
          onClose: (why) => {
            release();
            if (open) {
              if (!call.ended) tell({ closed: why });
            } else reject(new HostRefused(`the websocket did not open: ${why}`));
          },
        });
        slot.close = () => sock.close();
        if (!credentialed) slot.send = (text) => sock.send(text);
        ctrl.signal.addEventListener("abort", () => sock.close(), { once: true });
      });
    }
    // The cap is on one event: the parser counts what it holds since the last blank line, so keepalives never add up.
    const parser = createParser({
      maxBufferSize: MAX_EVENT,
      // The parser checks its buffer after each chunk, so an event finished in the chunk that overflowed is checked here.
      onEvent: (m) => {
        if (ctrl.signal.aborted) return;
        if (m.data.length > MAX_EVENT) ctrl.abort();
        else if (m.data) tell({ data: m.data, ...(m.event ? { event: m.event } : {}), ...(m.id ? { id: m.id } : {}) });
      },
      onError: (e) => {
        if (e.type === "max-buffer-size-exceeded") ctrl.abort();
      },
    });
    const sse = (chunk: string) => {
      if (!call.ended && !ctrl.signal.aborted) parser.feed(chunk);
    };
    const status = await new Promise<number>((resolve, reject) => {
      d.net
        .request(r.url, { method: "GET", headers: { ...r.headers, accept: "text/event-stream" }, timeoutMs: STREAM_MS, maxBytes: MAX_BODY, onResponse: resolve, onData: sse, signal: ctrl.signal })
        .then(
          () => {
            release();
            if (!call.ended) tell({ closed: "the stream ended" });
          },
          (err: unknown) => {
            release();
            if (!call.ended) tell({ closed: errText(err) });
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
    });
    if (status < 200 || status > 299) {
      ctrl.abort();
      return refuse(`the stream answered ${status}`);
    }
    return null;
  });
  // Ends a stream the call holds: its socket closes, the worker hears `{ closed }`, and the name is free to open again.
  add("stream.close", z.strictObject({ name: StreamName.optional() }), hasHttp, async (call, a) => {
    streams.get(call)?.get(a.name ?? "")?.close();
    return null;
  });
  add("stream.send", z.strictObject({ frame: z.unknown(), name: StreamName.optional() }), hasHttp, async (call, a) => {
    const slot = streams.get(call)?.get(a.name ?? "") ?? refuse(a.name === undefined ? "this call holds no stream" : `this call holds no stream named ${a.name}`);
    if (!slot.send) return refuse("this stream takes no frames back (an SSE stream, or a socket opened with a credential)");
    const text = typeof a.frame === "string" ? a.frame : JSON.stringify(a.frame);
    if (text === undefined || Buffer.byteLength(text) > MAX_EVENT) refuse("a frame is text or JSON, up to 1 MiB");
    try {
      await slot.send(text);
    } catch (err) {
      refuse(`the websocket is not open: ${errText(err)}`);
    }
    return null;
  });

  // The key and name of the agent a call runs as: a module that keeps something per agent (its own Slack app) knows who is asking, never
  // from the call's arguments. Only the attempt's own agent, and only a module that declares nothing it could not already see.
  add("agent.key", HostFns["agent.key"].args, () => true, async (call) => {
    const id = call.ref?.agent ?? refuse("only an agent's own call asks who it runs as");
    const { rows } = await d.store.pool.query("select key, name from core.agents where workspace_id = $1 and id = $2", [d.ws, id]);
    return { key: z.string().parse(rows[0]?.key), name: z.string().parse(rows[0]?.name) };
  });
  // The source conversation (a Slack thread) the call's own task is for: a chat's channel and thread root (null for a task that is not one), and the keys of
  // the conversations an ordinary task was summoned from.
  // A module that writes only from a conversation of its own (a channel's note) checks it here, never from the call's arguments.
  add("task.conversation", HostFns["task.conversation"].args, () => true, async (call) => {
    const id = call.ref?.task ?? refuse("only a task's own call asks which conversation it is for");
    const { rows } = await d.store.pool.query("select conversation_channel, conversation_thread from core.tasks where workspace_id = $1 and id = $2", [d.ws, id]);
    // A colleague's mention is an ordinary task marked `summon:<connection>:<conversation key>:<agent key>`: the keys it came in by.
    const marked = await d.store.pool.query("select marker from core.task_markers where workspace_id = $1 and task_id = $2 and marker like 'summon:%'", [d.ws, id]);
    const conversations = marked.rows.flatMap((m) => {
      const rest = String(m.marker).slice("summon:".length);
      const [from, to] = [rest.indexOf(":"), rest.lastIndexOf(":")];
      return from >= 0 && to > from ? [rest.slice(from + 1, to)] : [];
    });
    // The conversations of the claims this task answers for (the one chat of an agent's timeline answers in each DM it was summoned in).
    const claimed = await d.store.pool.query("select distinct conversation from core.summon_claims where workspace_id = $1 and task_id = $2 and state = 'filed'", [d.ws, id]);
    return { channel: rows[0]?.conversation_channel ?? null, thread: rows[0]?.conversation_thread ?? null, conversations, claimed: claimed.rows.map((r) => String(r.conversation)) };
  });
  // A short hash of one entry of a map secret (tokens, which are long and random): a module notices that a pasted value changed
  // without ever holding it. null while there is none.
  add("secret.fingerprint", HostFns["secret.fingerprint"].args, (m) => Boolean(m.manifest.secrets), async (call, a) => {
    const declared = call.module.manifest.secrets;
    if (!declared || !Object.hasOwn(declared, a.name)) refuse(`secret ${a.name} is not declared by this module`);
    const decl = declared?.[a.name];
    const raw = readModuleSecret(d.vault, call.module.name, a.name);
    const fields = decl?.shape?.fields;
    if (!fields) refuse(`secret ${a.name} is not a map`);
    const value = (fields ?? []).map((f) => entryField(raw, a.key, f.name) ?? "").join("\n");
    return { fingerprint: value.replace(/\n/g, "") === "" ? null : createHash("sha256").update(`${a.name}\n${a.key}\n${value}`).digest("hex").slice(0, 16) };
  });
  add("secret.header", z.strictObject({ name: z.string() }), (m) => Boolean(m.manifest.secrets), async (call, a) => {
    if (!call.module.manifest.secrets || !Object.hasOwn(call.module.manifest.secrets, a.name)) refuse(`secret ${a.name} is not declared by this module`);
    return { handle: `secret:${a.name}` };
  });
  add("secret.sign", z.strictObject({ name: z.string(), alg: z.enum(["hs256", "es256"]), payload: z.string() }), (m) => Boolean(m.manifest.secrets), async (call, a) => {
    if (!call.module.manifest.secrets || !Object.hasOwn(call.module.manifest.secrets, a.name)) refuse(`secret ${a.name} is not declared by this module`);
    const key = readModuleSecret(d.vault, call.module.name, a.name) ?? refuse(`secret ${a.name} is not set`);
    if (a.alg === "hs256") return createHmac("sha256", key).update(a.payload).digest("hex");
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    const input = `${b64(JSON.stringify({ alg: "ES256", typ: "JWT" }))}.${b64(a.payload)}`;
    return `${input}.${createSign("SHA256").update(input).sign({ key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  });

  add("notify.send", AgentNotice.extend({ kind: AgentNotice.shape.kind.default("info"), key: z.string().min(1).max(200) }), () => true, async (call, a) => {
    // A source run tells the owner too (an adapter's session ended), once the kernel has bound it to a connection; any other call without an attempt has no task to tell it on.
    if (!call.ref && !(opParts(call.op)?.ns === "source" && call.bound)) refuse("notify runs only as an attempt or a bound source run: this call is neither");
    const fields: [string, string | undefined][] = [["text", a.text]];
    (a.questions ?? []).forEach((question, i) => fields.push([`questions[${i}]`, question]));
    const problem = firstPersonProblem(fields);
    if (problem) refuse(problem);
    await d.notify(call.ref, { key: a.key, notice: { kind: a.kind, text: a.text, ...(a.dedupe_key ? { dedupe_key: a.dedupe_key } : {}), ...(a.questions ? { questions: a.questions } : {}) }, module: call.module.name });
    return null;
  });

  // A need of one part of the call's bound connection (one organization's single sign-on), shown as a warning line and
  // told to the owner once; `clear` removes it. No `key`: only the keys raised now, read without a lock, so a module asks
  // before clearing instead of paying a locked write on every success.
  add(
    "connection.need",
    HostFns["connection.need"].args,
    // Its words become a kernel notice to the owner: never a third-party module's.
    (m) => TIER[m.tier].ownerNotices && hasHttp(m),
    async (call, a) => {
      const bound = call.bound ?? refuse("a need is raised only from a call bound to one of the module's connections");
      if (d.registry.connection(bound.connection)?.module.name !== call.module.name) refuse(`connection ${bound.connection} is not this module's`);
      if (a.key === undefined) {
        const { rows } = await d.store.pool.query("select lines from core.connections where workspace_id = $1 and name = $2", [d.ws, bound.connection]);
        return { keys: z.array(z.object({ key: z.string().optional() }).loose()).nullable().parse(rows[0]?.lines ?? null)?.flatMap((l) => (l.key ? [l.key] : [])) ?? [] };
      }
      const key = a.key;
      if (!a.clear && (!a.label || !a.value)) refuse("a need names its label and what the owner should do (value), or says clear");
      const need = a.clear ? null : { label: a.label ?? "", value: a.value ?? "", ...(a.hint ? { hint: a.hint } : {}) };
      const r = await d.store.tx((tx) => reportNeed(tx, d.ws, bound.connection, key, need));
      return "kind" in r ? refuse(r.why) : r;
    },
  );

  add("tools.call", HostFns["tools.call"].args, (m) => Boolean(m.manifest.calls) || Object.keys(m.manifest.sources ?? {}).length > 0, async (call, a) => {
    if (call.preReview) refuse("a hook that runs before review may not call tools");
    if (opParts(call.op)?.ns === "source" && !call.ref) {
      const local = localComputeRead(d.registry, call, a);
      if (local === undefined) return { kind: "refused", code: "unavailable", why: `no loaded module serves ${a.connection}` };
      if (!ownSourceRead(d.registry, call, a) && !local) refuse(`a source reads only the connection its invocation is bound to (and a local tool its calls list): ${a.connection} ${a.tool} is not one`);
      // No usable credential for the account (never connected, a lapsed sign-in, an adapter signed out): only the owner's
      // reconnect fixes it, so the source's read waits on authorization instead of retrying. An agent's read keeps the refusal.
      const r = await d.callTool(call, a);
      const refused = z.object({ kind: z.literal("refused"), code: z.enum(["not_connected", "unknown_account"]), why: z.string() }).safeParse(r);
      return refused.success ? { kind: "failed", error: refused.data.why, unauthorized: true } : r;
    }
    const tools = call.module.manifest.calls?.tools ?? {};
    if (!Object.hasOwn(tools, a.connection) || !tools[a.connection]?.includes(a.tool)) refuse(`${a.connection} ${a.tool} is not in module ${call.module.name}'s calls.tools`);
    return d.callTool(call, a);
  });
  return fns;
}
