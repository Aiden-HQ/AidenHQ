import { MODULE_API, parseManifest, type Connection } from "@aidenhq/core-sdk";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { connectionDir, type CredentialStore } from "./credentials.ts";
import type { Credentials } from "./outbound.ts";
import { createMcp } from "./mcp.ts";
import type { Vault } from "./moddb.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { ADDED_MODULE } from "./module.ts";
import { RAW_TOOL_NAMES, RAW_TOOLS, rawGet } from "./raw-http.ts";
import { tooShort } from "./redact.ts";
import { reportStatus } from "./status.ts";
import { listAll } from "./tools.ts";
import { KERNEL_DIGEST, type LoadedModule } from "./registry.ts";
import { moduleSecretName } from "./module-secrets.ts";

// Connections the owner adds from the Board (an MCP server or an HTTP API): rows in `core.added_connections`, served as
// one kernel-owned module whose manifest is built from them and checked by the same schema as any module's. Publishing
// it is the loader's own publish, so tools, drift, grants, sign-in and status work as they do for a shipped connection.

/** The one path every owner-added sign-in returns to: the single-use state names the connection. */
export const ADDED_CALLBACK = "/connection/callback";
const ADDED_NAME = /^[a-z][a-z0-9_]{1,30}$/;
const WRITE_WHY = "a tool the owner added: no field is known to carry a signature";
const RAW_WHY = "a raw API request the owner added; every one is reviewed";

const Access = z.enum(["read", "write", "destructive"]);
const AddedAuth = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("none") }),
  z.strictObject({ mode: z.literal("header"), header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/) }),
  // `client`: the owner gave a client id (and maybe a secret) the vendor issued; otherwise the client registers itself.
  z.strictObject({ mode: z.literal("oauth"), client: z.boolean().optional() }),
]);
export type AddedAuth = z.infer<typeof AddedAuth>;
const AddedDef = z.strictObject({
  label: z.string().max(60),
  kind: z.enum(["mcp", "http"]),
  url: z.string().max(500),
  auth: AddedAuth,
  tools: z.array(z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/), class: Access, on: z.boolean() })).max(500),
  guide: z.string().max(20_000).optional(),
  // An HTTP API whose every call is reviewed: only `request` is offered.
  reviewAll: z.boolean().optional(),
  // An HTTP API's path a check GETs, so Test proves it answers.
  testPath: z.string().regex(/^\/\S{0,500}$/).optional(),
});
export type AddedDef = z.infer<typeof AddedDef>;
type AddedRow = AddedDef & { name: string; revision: number };
/** What a save may also carry, written to the credential store or the vault and never stored in the row. */
type AddedSecrets = { value?: string; clientId?: string; clientSecret?: string };
export type AddedTool = { name: string; description: string; proposed: z.infer<typeof Access>; known?: boolean };
type DraftTest = { ok: true; signin?: true; tools?: AddedTool[]; status?: number; sample?: string } | { ok: false; error: string };

/** An https address with no user or password in it (plain http only where the net policy allows it: a test's vendor). */
const badUrl = (u: string, allowHttp: boolean): string | undefined => {
  if (!URL.canParse(u)) return "the address is not a URL";
  const url = new URL(u);
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) return "the address is an https URL";
  return url.username || url.password ? "the address carries no user or password" : undefined;
};
const clientId = (name: string) => `${name}_client_id`;
const clientSecret = (name: string) => `${name}_client_secret`;

/** A vendor's hints and the tool's name propose its class; the owner confirms it. No hint is a write. */
export function propose(t: { name: string; annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } | undefined }): z.infer<typeof Access> {
  if (/(^|_|-)(delete|trash|remove|purge|destroy|drop)/i.test(t.name) || t.annotations?.destructiveHint === true) return "destructive";
  return t.annotations?.readOnlyHint === true ? "read" : "write";
}

/** The HTTP API's tool classes are the kernel's: `get` reads, `request` writes and is reviewed. */
const httpClass = (tool: string) => (tool === "get" ? "read" : "destructive");

/** The tools a definition serves and the class each is served as, one entry per listed tool (a name listed twice stays twice, for the manifest check to refuse). */
function served(d: AddedDef): [string, z.infer<typeof Access>][] {
  const http = d.kind === "http";
  const on = d.tools.filter((t) => t.on && (!http || (RAW_TOOL_NAMES.includes(t.name) && !(d.reviewAll && t.name === "get"))));
  return on.map((t) => [t.name, http ? httpClass(t.name) : t.class]);
}

function connectionOf(name: string, d: AddedDef): unknown {
  const http = d.kind === "http";
  const on = served(d);
  const by = (k: string) => on.filter(([, c]) => c === k).map(([n]) => n);
  const auth =
    d.auth.mode === "none"
      ? { kind: "none" }
      : d.auth.mode === "header"
        ? { kind: "header", header: d.auth.header, secret: `${name}_key` }
        : { kind: "oauth", register: d.auth.client ? "preregistered" : "dynamic", ...(d.auth.client ? { client: { id_secret: clientId(name), secret_secret: clientSecret(name) } } : {}), scopes: { always: [] } };
  return {
    transport: http ? { kind: "http", base: d.url, auth } : { kind: "mcp", url: d.url, auth },
    ...(d.guide ? { guide: d.guide } : {}),
    ...(http && d.testPath && on.some(([n]) => n === "get") ? { health: { tool: "get", args: { path: d.testPath } } } : {}),
    tools: { read: by("read"), write: by("write"), destructive: by("destructive") },
    sends: Object.fromEntries(on.filter(([, c]) => c !== "read").map(([n]) => [n, http ? { none: RAW_WHY, verify: { format: "json" } } : { none: WRITE_WHY }])),
  };
}

/** The owner's connections as one module, checked by the manifest schema; a row the schema refuses names itself. */
function addedModule(rows: AddedRow[], dir: string): LoadedModule | Refusal {
  const raw = {
    protocol: 2,
    version: "1.0.0",
    core: `^${MODULE_API}`,
    name: ADDED_MODULE,
    title: "Added by you",
    description: "Connections the owner added from the Board.",
    connections: Object.fromEntries(rows.map((r) => [r.name, connectionOf(r.name, r)])),
    signins: rows
      .filter((r) => r.auth.mode === "oauth")
      .map((r) => ({ id: r.name, label: r.label || r.name, connection: r.name, route: {}, callback_path: ADDED_CALLBACK, missing: "Not signed in yet.", stopped: "The sign-in stopped working." })),
  };
  const p = parseManifest(raw, "local");
  if (!p.ok) return refuse("invalid", p.errors.join("; ").slice(0, 1000));
  return { name: ADDED_MODULE, tier: "local", dir, digest: KERNEL_DIGEST, manifest: p.manifest, graphql: new Map() };
}

const Stored = z.object({ name: z.string(), revision: z.coerce.number(), def: z.unknown() });

export type Added = {
  list(): Promise<AddedRow[]>;
  /** Creates (no `revision`) or replaces (the revision it read) a connection, then serves it. */
  save(name: string, def: AddedDef, secrets: AddedSecrets, revision?: number): Promise<{ revision: number } | Refusal>;
  /** Forgets the connection, its accounts, tokens, registered clients and sign-ins in flight. */
  remove(name: string, revision: number): Promise<{ ok: true } | Refusal>;
  /** Tries a draft before it is saved: an MCP server's tools, or an API's answer to a GET; OAuth tests after sign-in. */
  test(draft: { kind: "mcp" | "http"; url: string; auth: AddedAuth; value?: string; testPath?: string }): Promise<DraftTest>;
  /** The vendor's tools now, each marked known when it is on as saved. */
  refresh(name: string): Promise<{ ok: true; tools: AddedTool[]; revision: number } | Refusal>;
  /** The module to publish at start (none when there are no rows). */
  module(): Promise<LoadedModule | Refusal | undefined>;
};

type Deps = {
  store: Store;
  ws: WorkspaceId;
  vault: Vault;
  net: NetPolicy;
  creds: CredentialStore;
  runDir: string;
  publish(m: LoadedModule): Promise<{ ok: true } | { refused: string }>;
  /** One connection's tool list asked for again. */
  refreshTools(connection: string): Promise<void>;
  /** Ends one connection's open MCP sessions, so none outlives the address or sign-in it was opened for. */
  resetSessions(connection: string): void;
  /** Why the module's name can't be the kernel's (a module already holds it); then nothing here is served. */
  unavailable?: string;
};

export function addedConnections(d: Deps): Added {
  // The module's folder: empty, so the loader's skill and file reads find nothing.
  const dir = join(d.runDir, "added");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = async (): Promise<AddedRow[]> => {
    const { rows: got } = await d.store.pool.query("select name, revision, def from core.added_connections where workspace_id = $1 order by name", [d.ws]);
    return got.map((r) => Stored.parse(r)).flatMap((r) => {
      const def = AddedDef.safeParse(r.def);
      return def.success ? [{ ...def.data, name: r.name, revision: r.revision }] : [];
    });
  };
  // `name`: the connection whose address or sign-in may have changed; its open sessions end.
  const publishAll = async (name?: string): Promise<{ ok: true } | Refusal> => {
    const m = addedModule(await rows(), dir);
    if ("kind" in m) return m;
    // A republish resets a failing row to its starting status; the connections this save didn't touch keep theirs.
    // A vendor outage the publish keeps as it is, with when it began.
    const { rows: failing } = await d.store.pool.query("select name, problem from core.connections where workspace_id = $1 and module = $2 and status = 'problem' and outage_since is null and name <> $3", [d.ws, ADDED_MODULE, name ?? ""]);
    const r = await d.publish(m);
    if ("ok" in r) for (const f of failing) await d.store.tx((tx) => reportStatus(tx, d.ws, String(f.name), { status: "problem", problem: String(f.problem) }));
    if (name) d.resetSessions(name);
    return "ok" in r ? r : refuse("refused", r.refused);
  };
  // Saves and removals run one at a time, each with its publish and credential writes, so one never stamps another's.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = chain.then(f);
    chain = run.catch(() => undefined);
    return run;
  };
  // A name already in use elsewhere (another module's connection, a provider, the kernel's own tools) is never taken.
  const takenBy = async (name: string): Promise<string | undefined> => {
    const { rows: got } = await d.store.pool.query(
      `select module as owner from core.connections where workspace_id = $1 and name = $2 and module <> $3
       union all select 'the kernel' from core.tools t where t.workspace_id = $1 and t.connection = $2
         and not exists (select 1 from core.connections c where c.workspace_id = t.workspace_id and c.name = t.connection)
       limit 1`,
      [d.ws, name, ADDED_MODULE],
    );
    return got[0] ? String(got[0].owner) : undefined;
  };
  const vaultSecret = (secret: string) => moduleSecretName(ADDED_MODULE, secret);

  // Everything the kernel holds for a connection besides its row: accounts and tokens, the clients it registered, the
  // owner's client values and its key, and any sign-in still open.
  // `keepClient`: the owner's client values just saved for the new way in stay.
  const forget = async (name: string, o: { keepClient?: boolean } = {}) => {
    for (const a of await d.creds.accounts(name)) await d.creds.remove(name, a.account);
    for (const f of d.vault.list().filter((n) => n.startsWith(`${connectionDir(d.ws, name)}/`))) await d.vault.remove(f);
    if (!o.keepClient) for (const s of [clientId(name), clientSecret(name)]) await d.vault.remove(vaultSecret(s));
    await d.store.pool.query("delete from core.signin_states where workspace_id = $1 and connection = $2", [d.ws, name]);
    await d.store.pool.query("delete from core.signin_redirects where workspace_id = $1 and connection = $2", [d.ws, name]);
  };

  const draftHeaders = (auth: AddedAuth, value?: string): Record<string, string> => (auth.mode === "header" && value ? { [auth.header]: value } : {});

  return {
    list: rows,
    save: (name, def, secrets, revision) =>
      serial(async () => {
        if (d.unavailable) return refuse("not_wired", d.unavailable);
        if (!ADDED_NAME.test(name)) return refuse("invalid", "a name is 2 to 31 lowercase letters, digits and underscores, starting with a letter");
        if (def.kind === "http" && def.auth.mode === "oauth") return refuse("invalid", "an HTTP API signs in with a key header or nothing");
        const short = def.auth.mode === "header" && secrets.value ? tooShort(secrets.value) : undefined;
        if (short) return refuse("invalid", short);
        const bad = badUrl(def.url, d.net.allowHttp);
        if (bad) return refuse("invalid", bad);
        const owner = await takenBy(name);
        if (owner) return refuse("taken", `${name} is already a connection of ${owner}: pick another name`);
        const all = await rows();
        const before = all.find((r) => r.name === name);
        if (revision === undefined ? before : before?.revision !== revision) return refuse("changed_since", before ? `${name} changed since it was read: reload it and save again` : `no connection ${name} to replace`);
        // Checked as a module before anything is written: a definition the schema refuses changes nothing.
        const next = addedModule([...all.filter((r) => r.name !== name), { ...def, name, revision: (before?.revision ?? 0) + 1 }], dir);
        if ("kind" in next) return next;
        const saved = await d.store.tx(async (tx) => {
          const r = revision === undefined
            ? await tx.query("insert into core.added_connections (workspace_id, name, def) values ($1, $2, $3) on conflict do nothing returning revision", [d.ws, name, JSON.stringify(def)])
            : await tx.query("update core.added_connections set def = $3, revision = nextval('core.added_connection_revisions'), updated_at = now() where workspace_id = $1 and name = $2 and revision = $4 returning revision", [d.ws, name, JSON.stringify(def), revision]);
          // A tool the new definition stops serving, or serves in another class, loses its grants in the same transaction: no
          // agent keeps access on terms the owner never chose.
          if (r.rows[0] && before) {
            const now = new Map(served(def));
            const gone = served(before).filter(([tool, access]) => now.get(tool) !== access).map(([tool]) => tool);
            if (gone.length) {
              // The counters first, in sorted order (as a settings save takes them), then the grant rows.
              const holders = await tx.query("select distinct agent_id from core.grants where workspace_id = $1 and connection = $2 and tool = any($3::text[])", [d.ws, name, gone]);
              const keys = holders.rows.map((x) => `grant:${z.string().parse(x.agent_id)}:${name}`).sort();
              await tx.query("insert into core.subject_revs (workspace_id, subject_key) select $1, k from unnest($2::text[]) k on conflict do nothing", [d.ws, keys]);
              await tx.query("select 1 from core.subject_revs where workspace_id = $1 and subject_key = any($2::text[]) order by subject_key for update", [d.ws, keys]);
              await tx.query("delete from core.grants where workspace_id = $1 and connection = $2 and tool = any($3::text[])", [d.ws, name, gone]);
              await tx.query("update core.subject_revs set rev = rev + 1 where workspace_id = $1 and subject_key = any($2::text[])", [d.ws, keys]);
            }
          }
          return r.rows[0] ? z.coerce.number().parse(r.rows[0].revision) : undefined;
        });
        if (saved === undefined) return refuse("changed_since", `${name} changed since it was read: reload it and save again`);
        // A different way in leaves nothing of the old one behind.
        const moved = before !== undefined && JSON.stringify({ k: before.kind, u: before.url, a: before.auth }) !== JSON.stringify({ k: def.kind, u: def.url, a: def.auth });
        // The client values as they were, put back if the module is refused.
        const kept = [clientId(name), clientSecret(name)].map((x) => ({ x, v: d.vault.get(vaultSecret(x)) }));
        if (def.auth.mode === "oauth" && def.auth.client) {
          if (secrets.clientId) await d.vault.put(vaultSecret(clientId(name)), secrets.clientId);
          if (secrets.clientSecret) await d.vault.put(vaultSecret(clientSecret(name)), secrets.clientSecret);
        }
        const pub = await publishAll(name);
        if ("kind" in pub) {
          // The schema or the loader refused the module: the row goes back to what it was.
          await d.store.tx(async (tx) => {
            if (before) await tx.query("update core.added_connections set def = $3, revision = $4 where workspace_id = $1 and name = $2", [d.ws, name, JSON.stringify(stripRow(before)), before.revision]);
            else await tx.query("delete from core.added_connections where workspace_id = $1 and name = $2", [d.ws, name]);
          });
          for (const { x, v } of kept) {
            if (v === undefined) await d.vault.remove(vaultSecret(x));
            else await d.vault.put(vaultSecret(x), v);
          }
          return pub;
        }
        // Moved to another address or sign-in (and only once that is served): nothing of the old way in stays, and it
        // reads as a new connection would, connected when it needs no sign-in, otherwise waiting on one.
        if (moved) await forget(name, { keepClient: def.auth.mode === "oauth" && def.auth.client === true });
        if (moved) await d.store.tx((tx) => reportStatus(tx, d.ws, name, def.auth.mode === "none" ? { status: "connected", forget: true } : { status: "needs_connect", forget: true }));
        // A pasted key is the connection's credential, bound to its address like any sign-in.
        if (def.auth.mode === "header" && secrets.value) await d.creds.put(name, "default", { access_token: secrets.value });
        // Its tools' descriptions, schemas and drift, read in the background so the save never waits on other vendors.
        void d.refreshTools(name);
        return { revision: saved };
      }),
    remove: (name, revision) =>
      serial(async () => {
        if (d.unavailable) return refuse("not_wired", d.unavailable);
        const gone = await d.store.tx(async (tx) => {
          const r = await tx.query("delete from core.added_connections where workspace_id = $1 and name = $2 and revision = $3 returning name", [d.ws, name, revision]);
          if (!r.rowCount) return false;
          // Its grants go with it, so an agent holds nothing on a name another connection may take later.
          await tx.query("delete from core.grants where workspace_id = $1 and connection = $2", [d.ws, name]);
          await tx.query("delete from core.grant_seeds where workspace_id = $1 and connection = $2", [d.ws, name]);
          return true;
        });
        if (!gone) return refuse("changed_since", `no connection ${name} at revision ${revision}: reload it`);
        await forget(name);
        const pub = await publishAll(name);
        return "kind" in pub ? pub : { ok: true as const };
      }),
    async test(draft) {
      const bad = badUrl(draft.url, d.net.allowHttp);
      if (bad) return { ok: false, error: bad };
      if (draft.auth.mode === "oauth") return { ok: true, signin: true };
      const short = draft.auth.mode === "header" && draft.value ? tooShort(draft.value) : undefined;
      if (short) return { ok: false, error: short };
      const timeoutMs = 20_000;
      if (draft.kind === "http") {
        const c: Connection = { transport: { kind: "http", base: draft.url, auth: { kind: "none" } }, accounts: "one", returns: "untrusted", read_hint: "trust", tools: { read: ["get"], write: [], destructive: [] }, sends: {} };
        const r = await rawGet(c, { path: draft.testPath ?? "/" }, { net: d.net, headers: draftHeaders(draft.auth, draft.value), timeoutMs });
        if (r.kind === "ok") return { ok: true, tools: RAW_TOOLS.map((t) => ({ name: t.name, description: t.description, proposed: httpClass(t.name) })), sample: JSON.stringify(r.result).slice(0, 2000) };
        return { ok: false, error: r.kind === "failed" ? r.error : r.kind === "refused" ? r.why : "no answer" };
      }
      const headers = draftHeaders(draft.auth, draft.value);
      const creds: Credentials = { headers: async (c) => ({ headers, account: c.account, value: draft.value ?? "" }) };
      const mcp = createMcp({ net: d.net, credentials: creds, target: () => ({ url: draft.url, headers: {}, credential: Object.keys(headers).length > 0, timeoutMs }) });
      try {
        const tools = await listAll(mcp, "draft");
        if (!tools) return { ok: false, error: "the server didn't answer with a complete tool list" };
        return { ok: true, tools: tools.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 600), proposed: propose(t) })) };
      } finally {
        mcp.reset();
      }
    },
    async refresh(name) {
      const row = (await rows()).find((r) => r.name === name);
      if (!row) return refuse("unknown_connection", `no connection ${name}`);
      const checked = async () => (await d.store.pool.query("select tools_seen, checked_at from core.connections where workspace_id = $1 and name = $2", [d.ws, name])).rows[0];
      const was = await checked();
      await d.refreshTools(name);
      const got = await checked();
      // Only a list read now counts: an old one is not passed off as the vendor's current tools.
      const at = (r: Record<string, unknown> | undefined) => (r?.checked_at instanceof Date ? r.checked_at.getTime() : undefined);
      if (row.kind === "mcp" && (at(got) === undefined || at(got) === at(was))) return refuse("not_connected", "it didn't answer: connect it, then refresh");
      const seen = row.kind === "http" ? RAW_TOOLS : ListedTools.shape.tools.catch([]).parse(got?.tools_seen);
      const on = new Set(row.tools.filter((t) => t.on).map((t) => t.name));
      return { ok: true, revision: row.revision, tools: seen.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 600), proposed: row.kind === "http" ? httpClass(t.name) : propose(t), known: on.has(t.name) })) };
    },
    async module() {
      const all = await rows();
      return all.length ? addedModule(all, dir) : undefined;
    },
  };
}

const ListedTools = z.object({ tools: z.array(z.object({ name: z.string(), description: z.string().optional(), annotations: z.object({ readOnlyHint: z.unknown().optional(), destructiveHint: z.unknown().optional() }).loose().optional() }).loose()) });
const stripRow = ({ name: _n, revision: _r, ...def }: AddedRow): AddedDef => def;
