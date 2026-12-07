import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Connection, Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { pasteableSecrets, StoredToken } from "../modhost/index.ts";
import { CARRIED_ACCOUNT } from "./connections.ts";
import { KIND, listed } from "./idmap.ts";
import { withSqlite } from "./legacy.ts";
import { saveIfDiffers } from "./settings.ts";
import type { Counts, StepCtx } from "./step.ts";

// The connections' sign-ins and pasted keys (plan Task 9's vault map, per connection). Legacy kept them in its vault: an OAuth
// token file per module (`modules/<module>/token.json`, the connector's `modules/connections/<name>/token.json`), Slack's
// workspaces and Google's accounts in their own files, and each pasted key under its own name. Each goes in through the held
// kernel's own entries (`credentials.put`, `saveSecret`), which bind it to the new connection's destination and record the
// account, under the name the connections map gives its events (`default`; Slack's other workspaces by team id, Google's other
// accounts by address). Nothing is refreshed: the first refresh is the new core's, after the commit point.
// A value never reaches a log, an error or the report: every message names only the file.

/** What the import needs of the held kernel's module host. */
export type CredentialsPort = {
  /** Every loaded module's manifest, by name. */
  manifests(): Map<string, Manifest>;
  /** The connection as the kernel holds it now (its address with the settings put in), or none when no loaded module serves it. */
  decl(connection: string): Connection | undefined;
  /** The destination a token for this connection is bound to (`credentials.put` stamps it). */
  binding(connection: string): Binding;
  put(connection: string, account: string, token: StoredToken): Promise<boolean>;
  saveSecret(module: string, name: string, value: string): Promise<{ ok: true } | { kind: "refused"; why: string }>;
  /**
   * The connection's declared health read, as the owner's own read; never reached for a token about to expire. `skipped` when
   * the kernel did not send it (the tool not listed yet while held, a transport its client does not read): only a vendor's
   * answer is a failure.
   */
  probe(connection: string, tool: string, args: unknown): Promise<{ kind: "ok" | "skipped" | "failed"; why?: string }>;
};
export type Binding = Pick<StoredToken, "endpoint" | "resource" | "tenant" | "auth">;

const LegacyToken = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    expires_at: z.number().optional(),
    scope: z.string().optional(),
    client_id: z.string().optional(),
    client_secret: z.string().optional(),
    token_endpoint: z.string().optional(),
    issuer: z.string().optional(),
    endpoint: z.string().optional(),
    resource: z.string().optional(),
  })
  .loose();
type LegacyToken = z.infer<typeof LegacyToken>;
const SlackWorkspaces = z.object({ primary: z.string().optional(), workspaces: z.record(z.string(), LegacyToken) }).loose();
const GoogleAccounts = z
  .object({
    client_id: z.string().optional(),
    client_secret: z.string().optional(),
    primary: z.string().optional(),
    accounts: z.record(z.string(), z.object({ refresh_token: z.string().min(1), scopes: z.array(z.string()).default([]), client_id: z.string().optional(), client_secret: z.string().optional() }).loose()),
  })
  .loose();

const SLACK = "modules/slack/workspaces.json";
const GOOGLE = "modules/google/google_oauth.json";
const CONNECTOR = "modules/connections";
/** The account name of a carried sign-in: `ACCOUNT`'s letters, from a team id or an address. */
const accountName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64) || "account";

/** One sign-in found in legacy's vault: the file it came from, the legacy connection name its state was kept under, and the token. */
type Found = { file: string; legacy: string; connection: string; account: string; token: LegacyToken };

/** A file's JSON, or why it can't be read: the message names the file only, never a fragment of what it holds. */
function readJson<T>(dir: string, rel: string, schema: z.ZodType<T>): T | { bad: string } {
  try {
    const p = schema.safeParse(JSON.parse(readFileSync(join(dir, rel), "utf8")));
    return p.success ? p.data : { bad: `${rel} is not the shape legacy writes` };
  } catch {
    return { bad: `${rel} is not JSON` };
  }
}
const isBad = (v: unknown): v is { bad: string } => typeof v === "object" && v !== null && "bad" in v;

/** The one OAuth connection a module signs in with (a sibling borrowing it does not count), or none. */
function oauthConnectionOf(m: Manifest | undefined): string | undefined {
  const own = Object.entries(m?.connections ?? {}).filter(([, c]) => (c.transport.kind === "mcp" || c.transport.kind === "http") && typeof c.transport.auth === "object" && "oauth" in c.transport.auth);
  return own.length === 1 ? own[0]?.[0] : undefined;
}
const oauthOf = (c: Connection | undefined) => (c && (c.transport.kind === "mcp" || c.transport.kind === "http") && typeof c.transport.auth === "object" && "oauth" in c.transport.auth ? c.transport.auth.oauth : undefined);

/** Every sign-in legacy's vault holds, and the files that hold one the new core has no connection for. */
function signins(dir: string, port: CredentialsPort): { found: Found[]; unmapped: { file: string; why: string }[] } {
  const found: Found[] = [];
  const unmapped: { file: string; why: string }[] = [];
  const decls = new Map([...port.manifests().values()].flatMap((m) => Object.keys(m.connections ?? {}).map((c) => [c, m] as const)));
  const token = (file: string, legacy: string, connection: string | undefined, why: string) => {
    if (!connection) return void unmapped.push({ file, why });
    const t = readJson(dir, file, LegacyToken);
    if (isBad(t)) unmapped.push({ file, why: t.bad });
    else found.push({ file, legacy, connection, account: CARRIED_ACCOUNT, token: t });
  };
  // The connector's connections first: a module's own older copy of the same connection is superseded by it.
  const connector = join(dir, CONNECTOR);
  for (const name of existsSync(connector) ? readdirSync(connector).sort() : []) {
    const file = `${CONNECTOR}/${name}/token.json`;
    if (!existsSync(join(dir, file))) continue;
    token(file, name, decls.has(name) ? name : undefined, "a connection you added yourself in legacy: add it again in Settings → Connections");
  }
  const modules = join(dir, "modules");
  for (const name of existsSync(modules) ? readdirSync(modules).sort() : []) {
    const file = `modules/${name}/token.json`;
    if (name === "connections" || !existsSync(join(dir, file))) continue;
    const connection = oauthConnectionOf(port.manifests().get(name));
    if (found.some((f) => f.legacy === name || f.connection === connection)) continue;
    token(file, name, connection, "no module of the new core signs in for it");
  }
  if (existsSync(join(dir, SLACK))) {
    const s = readJson(dir, SLACK, SlackWorkspaces);
    if (isBad(s)) unmapped.push({ file: SLACK, why: s.bad });
    else {
      const teams = Object.keys(s.workspaces).sort((a, b) => Number(b === s.primary) - Number(a === s.primary) || a.localeCompare(b));
      teams.forEach((team, i) => {
        const t = s.workspaces[team];
        if (t) found.push({ file: SLACK, legacy: "slack", connection: "slack", account: i === 0 ? CARRIED_ACCOUNT : accountName(team), token: t });
      });
    }
  }
  if (existsSync(join(dir, GOOGLE))) {
    const g = readJson(dir, GOOGLE, GoogleAccounts);
    const endpoint = oauthOf(port.decl("google_workspace"))?.endpoints?.token;
    if (isBad(g)) unmapped.push({ file: GOOGLE, why: g.bad });
    else {
      const emails = Object.keys(g.accounts).sort((a, b) => Number(b === g.primary) - Number(a === g.primary) || a.localeCompare(b));
      emails.forEach((email, i) => {
        const a = g.accounts[email];
        const client = a?.client_id ?? g.client_id;
        if (!a || !client || !endpoint) return void unmapped.push({ file: `${GOOGLE} (${email})`, why: "no OAuth client to refresh it with" });
        const secret = a.client_secret ?? g.client_secret;
        // Legacy keeps no access token: an expired placeholder, so the first use after the commit point refreshes it.
        found.push({ file: GOOGLE, legacy: "google_workspace", connection: "google_workspace", account: i === 0 ? CARRIED_ACCOUNT : accountName(email), token: { access_token: "-", expires_at: 0, refresh_token: a.refresh_token, scope: a.scopes.join(" "), client_id: client, ...(secret ? { client_secret: secret } : {}), token_endpoint: endpoint } });
      });
    }
  }
  return { found, unmapped };
}

/** Why a token legacy holds cannot be sent where the new connection points, or none. Only an RFC 8707 audience binds it. */
function mismatch(t: LegacyToken, decl: Connection, b: Binding): string | undefined {
  const oauth = oauthOf(decl);
  if (!oauth || oauth.resource === false) return undefined;
  const was = t.resource ?? (t.endpoint && URL.canParse(t.endpoint) ? new URL(t.endpoint).origin + new URL(t.endpoint).pathname : undefined);
  if (!was || !b.resource) return undefined;
  return was === b.resource ? undefined : `its sign-in is for ${was}; the new connection reads ${b.resource}`;
}

const SETTING = /^\$\{settings\.([A-Za-z0-9_.-]+)\}$/;
/**
 * A connection whose address is one setting the install has not set: legacy kept that address in its vault under the
 * setting's own name (`glean_mcp_url`), which becomes the setting. Returns the setting's name when it is still unset.
 */
async function fillAddress(ctx: StepCtx, port: CredentialsPort, dir: string, connection: string): Promise<string | undefined> {
  const raw = [...port.manifests().values()].map((m) => m.connections?.[connection]).find(Boolean);
  const key = raw?.transport.kind === "mcp" ? SETTING.exec(raw.transport.url)?.[1] : undefined;
  if (!key || port.binding(connection).endpoint) return undefined;
  const file = join(dir, key);
  const value = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (!URL.canParse(value)) return key;
  if ((await saveIfDiffers(ctx, { kind: "setting", key }, value)) !== "saved") return key;
  // The kernel's view of its settings follows the saved row a moment later.
  for (let i = 0; i < 100 && !port.binding(connection).endpoint; i++) await Bun.sleep(100);
  return port.binding(connection).endpoint ? undefined : key;
}

/** Legacy connections whose own last state was signed out (`connection_state`, `<connection>:<cause>`): carried, and named to connect again. */
async function signedOut(root: string): Promise<Map<string, string>> {
  const rows = await withSqlite(root, ["data/kernel/kernel.db"], async (dbs) => dbs.get("data/kernel/kernel.db")?.rows(z.object({ key: z.string(), cause: z.string() }), "select key, cause from connection_state") ?? []);
  return new Map(rows.map((r) => [r.key.slice(0, r.key.indexOf(":") < 0 ? undefined : r.key.indexOf(":")), r.cause]));
}

/** The connections of a module that sign with one of its keys (a key header or a path token). */
const signingWith = (m: Manifest, name: string): string[] =>
  Object.entries(m.connections ?? {})
    .filter(([, c]) => {
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      return typeof auth === "object" && (("path_token" in auth && auth.path_token === name) || ("header" in auth && auth.secret === name));
    })
    .map(([c]) => c);

/** Records a carried sign-in (`<connection>/<account>`) by the legacy file it came from, for verification. */
const carried = (ctx: StepCtx, legacy: string, ref: string) =>
  ctx.owner.tx((tx) => tx.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, $2, $3, $4) on conflict (workspace_id, kind, legacy_id) do update set new_id = excluded.new_id", [ctx.ws, KIND.credential, legacy, ref]));

/** The tail step: every legacy sign-in and pasted key the new core reads, carried into its vault through the module host. */
export async function importCredentials(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const dir = ctx.legacyVault;
  if (!dir) return counts;
  const port = ctx.credentials;
  if (!port) throw new Error("credentials: the tail stage needs the module host to carry legacy's sign-ins");
  const drop = (why: string) => void (counts.dropped[why] = (counts.dropped[why] ?? 0) + 1);
  const list = (kind: string, ref: string, why: string) => ctx.store.tx((tx) => listed(tx, ctx.ws, "tail", { kind, ref, why }));

  // Pasted keys and clients, by the names the new manifests declare (a header or path key is the connection's sign-in too).
  for (const [module, m] of port.manifests()) {
    for (const name of pasteableSecrets({ manifest: m })) {
      const path = join(dir, name);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const value = readFileSync(path, "utf8").trim();
      if (!value) continue;
      counts.legacy++;
      const r = await port.saveSecret(module, name, value);
      if (!("ok" in r)) {
        drop("refused");
        await list("secret", `${module}/${name}`, `not carried: ${r.why}; paste it again`);
        continue;
      }
      counts.imported++;
      // A key a connection signs with is that connection's `default` sign-in: verified like any carried one.
      for (const c of signingWith(m, name)) await carried(ctx, name, `${c}/${CARRIED_ACCOUNT}`);
    }
  }

  const { found, unmapped } = signins(dir, port);
  for (const u of unmapped) (counts.legacy++, drop("no connection"), await list("connection", u.file, u.why));
  const out = await signedOut(ctx.src.root);
  for (const f of found) {
    counts.legacy++;
    const ref = `${f.connection}/${f.account}`;
    const decl = port.decl(f.connection);
    if (!decl) {
      drop("not loaded");
      await list("connection", ref, "its module is not enabled in the new core: enable it and connect it");
      continue;
    }
    const unset = await fillAddress(ctx, port, dir, f.connection);
    const b = port.binding(f.connection);
    if (unset || !b.endpoint) {
      drop("no address");
      await list("connection", ref, `legacy kept no address for it, and the new connection reads one from the setting ${unset ?? "its address"}: set it and connect again`);
      continue;
    }
    const wrong = mismatch(f.token, decl, b);
    if (wrong) {
      drop("other address");
      await list("connection", ref, `${wrong}: connect it again`);
      continue;
    }
    const t = f.token;
    const token: StoredToken = {
      access_token: t.access_token,
      ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
      ...(t.expires_at !== undefined ? { expires_at: t.expires_at } : {}),
      ...(t.scope ? { scope: t.scope } : {}),
      ...(t.client_id ? { client_id: t.client_id } : {}),
      ...(t.client_secret ? { client_secret: t.client_secret } : {}),
      ...(t.token_endpoint ? { token_endpoint: t.token_endpoint } : {}),
      ...(t.issuer ? { issuer: t.issuer } : {}),
    };
    if (!(await port.put(f.connection, f.account, token))) {
      drop("refused");
      await list("connection", ref, "the new core did not take its sign-in: connect it again");
      continue;
    }
    counts.imported++;
    await carried(ctx, `${f.file}#${f.account}`, ref);
    const cause = out.get(f.legacy);
    if (cause) await list("connection", ref, `legacy itself had it signed out (${cause}): carried as it was; connect it again`);
  }
  return counts;
}

// ---- verification

const Stored = StoredToken.pick({ access_token: true, expires_at: true, endpoint: true, resource: true, tenant: true, auth: true });
/** A carried token due within this long is not probed: the probe's own read would refresh it, and a vendor that rotates would sign legacy out. */
const PROBE_AHEAD_MS = 10 * 60_000;
/** One carried sign-in as the kernel holds it: what is wrong with it, and its probe (`ok`, `skipped`, or why it failed). */
const CarriedState = z.object({ connection: z.string(), account: z.string(), problem: z.string().exactOptional(), probe: z.string() });
export type CarriedState = z.infer<typeof CarriedState>;
/** What a carried-sign-in check answers over the control socket. */
export const CarriedStates = z.object({ carried: z.array(CarriedState) });

/**
 * Each carried sign-in as the kernel holds it now: its account row, its token bound to the connection's destination, and the
 * connection's declared health read where the token is good beyond the refresh window (the read sends it as it is).
 */
export async function carriedStates(d: { store: StepCtx["store"]; ws: StepCtx["ws"]; vault: { get(name: string): string | undefined }; port: CredentialsPort; tokenPath(connection: string, account: string): string; now(): Date }): Promise<CarriedState[]> {
  const { rows } = await d.store.pool.query("select new_id from cutover.idmap where workspace_id = $1 and kind = $2 order by new_id", [d.ws, KIND.credential]);
  const out: CarriedState[] = [];
  for (const ref of new Set(rows.map((r) => String(r.new_id)))) {
    const [connection = "", account = ""] = ref.split("/");
    const state = (problem: string | undefined, probe: CarriedState["probe"]): CarriedState => ({ connection, account, ...(problem ? { problem } : {}), probe });
    const row = await d.store.pool.query("select is_default from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
    if (!row.rowCount) {
      out.push(state("no account row", "skipped"));
      continue;
    }
    const raw = d.vault.get(d.tokenPath(connection, account));
    let stored: z.infer<typeof Stored> | undefined;
    try {
      const p = Stored.safeParse(raw ? JSON.parse(raw) : undefined);
      stored = p.success ? p.data : undefined;
    } catch {
      stored = undefined;
    }
    if (!stored) {
      out.push(state(raw ? "its token does not parse" : "no token in the vault", "skipped"));
      continue;
    }
    const b = d.port.binding(connection);
    if (stored.endpoint !== b.endpoint || stored.resource !== b.resource || stored.tenant !== b.tenant || stored.auth !== b.auth) {
      out.push(state("its token is not bound to the connection's destination", "skipped"));
      continue;
    }
    const health = d.port.decl(connection)?.health;
    const fresh = stored.expires_at === undefined || stored.expires_at - PROBE_AHEAD_MS > d.now().getTime();
    // Only the default account is what a call naming no account reads.
    if (!health || !fresh || row.rows[0]?.is_default !== true) {
      out.push(state(undefined, "skipped"));
      continue;
    }
    let r = await d.port.probe(connection, health.tool, health.args ?? {});
    // One retry: a vendor's passing blip is not the carried token's fault.
    if (r.kind === "failed") r = await Bun.sleep(2000).then(() => d.port.probe(connection, health.tool, health.args ?? {}));
    out.push(state(undefined, r.kind === "failed" ? `${health.tool} failed: ${(r.why ?? "").slice(0, 200)}` : r.kind));
  }
  return out;
}

/** The module host as the credentials step uses it. */
export function hostCredentials(host: {
  registry: { modules: Map<string, { manifest: Manifest }>; ownerOf(connection: string): { manifest: Manifest } | undefined };
  credentials: { put(connection: string, account: string, token: StoredToken): Promise<boolean>; binding(connection: string): Binding };
  saveSecret(module: string, name: string, value: string): Promise<{ ok: true } | { kind: "refused"; why: string }>;
  readOwner(c: { connection: string; tool: string; args: unknown }): Promise<{ kind: string; error?: string; why?: string; code?: string }>;
}): CredentialsPort {
  return {
    manifests: () => new Map([...host.registry.modules].map(([name, m]) => [name, m.manifest])),
    decl: (connection) => host.registry.ownerOf(connection)?.manifest.connections?.[connection],
    binding: (connection) => host.credentials.binding(connection),
    put: (connection, account, token) => host.credentials.put(connection, account, token),
    saveSecret: (module, name, value) => host.saveSecret(module, name, value),
    // Only a call that reached the vendor answers for the token: a refusal before it (a tool not listed while held, a transport
    // the client does not read) leaves the bound token standing.
    probe: async (connection, tool, args) => {
      const r = await host.readOwner({ connection, tool, args });
      if (r.kind === "ok") return { kind: "ok" };
      if (r.kind === "failed") return { kind: "failed", why: r.error ?? "" };
      return { kind: "skipped", why: r.why ?? r.kind };
    },
  };
}
