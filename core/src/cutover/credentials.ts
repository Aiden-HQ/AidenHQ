import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Connection, Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { callbackOrigin, canRefresh, connectionDir, hasSettingRef, pasteableSecrets, SIGNIN_LOOPBACK, StoredToken } from "../modhost/index.ts";
import { ADAPTER_ACCOUNT, BUILTIN_ACCOUNT, CARRIED_ACCOUNT } from "./connections.ts";
import { KIND, listed } from "./idmap.ts";
import { withSqlite } from "./legacy.ts";
import { legacyEnv, saveIfDiffers } from "./settings.ts";
import type { Tx } from "../store/index.ts";
import type { Binding, Counts, CredentialsPort, StepCtx } from "./step.ts";

// The connections' sign-ins and pasted keys (plan Task 9's vault map, per connection). Legacy kept them in its vault: an OAuth
// token file per module (`modules/<module>/token.json`, the connector's `modules/connections/<name>/token.json`), Slack's
// workspaces and Google's accounts in their own files, and each pasted key under its own name. Each goes in through the held
// kernel's own entries (`credentials.put`, `saveSecret`), which bind it to the new connection's destination and record the
// account, under the name the connections map gives its events (`default`; Slack's other workspaces by team id, Google's other
// accounts by address). Nothing is refreshed: the first refresh is the new core's, after the commit point.
// A value never reaches a log, an error or the report: every message names only the file.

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
const SlackWorkspaces = z.object({ primary: z.string().optional(), bot: z.string().optional(), workspaces: z.record(z.string(), LegacyToken) }).loose();
const GoogleAccount = z.object({ refresh_token: z.string().min(1), scopes: z.array(z.string()).default([]), client_id: z.string().optional(), client_secret: z.string().optional() }).loose();
// Legacy's two shapes: one account per address, or (an older install) one account at the top level.
const GoogleAccounts = z
  .object({ client_id: z.string().optional(), client_secret: z.string().optional(), refresh_token: z.string().min(1).optional(), primary: z.string().optional(), accounts: z.record(z.string(), GoogleAccount).optional() })
  .loose();

export const SLACK = "modules/slack/workspaces.json";
export const GOOGLE = "modules/google/google_oauth.json";
export const CONNECTOR = "modules/connections";
/** Code-point order: the same on every host, unlike a locale's. */
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The account names of a connection's several legacy sign-ins (Slack's teams, Google's addresses), by legacy key: the first is
 * `default`, the others in `ACCOUNT`'s letters, made unique, so two keys never share a name.
 */
function accountNames(keys: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const [i, key] of keys.entries()) {
    const base = i === 0 ? CARRIED_ACCOUNT : key.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 60) || "account";
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    out.set(key, name);
  }
  return out;
}

/**
 * Slack's legacy sign-ins, by team, under the account each is carried as: the bot's workspace (whose events carry no team)
 * is `default`, then the primary, then the rest by id. Events name the same accounts (eventsTail).
 */
export function slackAccounts(dir: string | undefined): Map<string, string> {
  if (!dir || !existsSync(join(dir, SLACK))) return new Map();
  const s = readJson(dir, SLACK, SlackWorkspaces);
  if (isBad(s)) return new Map();
  const first = (t: string) => (t === s.bot ? 2 : t === s.primary ? 1 : 0);
  return accountNames(Object.keys(s.workspaces).sort((a, b) => first(b) - first(a) || byCode(a, b)));
}

/** Google's legacy file read with legacy's client precedence (its loadAccounts), and each usable address under its account. */
function googleOf(dir: string) {
  const g = readJson(dir, GOOGLE, GoogleAccounts);
  if (isBad(g)) return g;
  // A pasted client overrides the file's own; an account's own client goes with its own secret.
  const pasted = text(dir, "google_client_id");
  const top = pasted ? { id: pasted, secret: text(dir, "google_client_secret") } : { id: g.client_id, secret: g.client_secret };
  // Legacy reads its top-level sign-in when no account entry is usable.
  const usable = Object.fromEntries(Object.entries(g.accounts ?? {}).filter(([, a]) => a.client_id ?? top.id));
  const accounts = Object.keys(usable).length ? usable : g.refresh_token ? { default: { refresh_token: g.refresh_token, scopes: [] } } : {};
  const emails = Object.keys(accounts).sort((a, b) => Number(b === g.primary) - Number(a === g.primary) || byCode(a, b));
  return { top, accounts, names: accountNames(emails) };
}

/** Google's legacy sign-ins, by address, under the account each is carried as (the primary is `default`); events name the same. */
export function googleAccounts(dir: string | undefined): Map<string, string> {
  if (!dir || !existsSync(join(dir, GOOGLE))) return new Map();
  const g = googleOf(dir);
  return isBad(g) ? new Map() : g.names;
}

/** One sign-in found in legacy's vault: its file, the legacy connection and account its state was kept under, and the token. */
type Found = { file: string; legacy: string; legacyAccount: string; connection: string; account: string; token: LegacyToken };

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

/** A connection an official module declares, as the kernel holds it now: legacy's values go only to the release's own modules. */
const officialDecl = (port: CredentialsPort, connection: string): Connection | undefined => ([...port.official().values()].some((m) => m.connections?.[connection]) ? port.decl(connection) : undefined);

/** A legacy vault file's text, or "" when it is absent. */
const text = (dir: string, name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim() : "");

/** The one OAuth connection a module signs in with (a sibling borrowing it does not count), or none. */
export function oauthConnectionOf(m: Manifest | undefined): string | undefined {
  const own = Object.entries(m?.connections ?? {}).filter(([, c]) => (c.transport.kind === "mcp" || c.transport.kind === "http") && typeof c.transport.auth === "object" && "oauth" in c.transport.auth);
  return own.length === 1 ? own[0]?.[0] : undefined;
}
const oauthOf = (c: Connection | undefined) => (c && (c.transport.kind === "mcp" || c.transport.kind === "http") && typeof c.transport.auth === "object" && "oauth" in c.transport.auth ? c.transport.auth.oauth : undefined);

/** Every sign-in legacy's vault holds, and the files that hold one the new core has no connection for. */
function signins(dir: string, port: CredentialsPort, added: string[]): { found: Found[]; unmapped: { file: string; why: string }[] } {
  const found: Found[] = [];
  const unmapped: { file: string; why: string }[] = [];
  const decls = new Map([...port.official().values()].flatMap((m) => Object.keys(m.connections ?? {}).map((c) => [c, m] as const)));
  const token = (file: string, legacy: string, connection: string | undefined, why: string) => {
    if (!connection) return void unmapped.push({ file, why });
    const t = readJson(dir, file, LegacyToken);
    if (isBad(t)) unmapped.push({ file, why: t.bad });
    else found.push({ file, legacy, legacyAccount: "", connection, account: CARRIED_ACCOUNT, token: t });
  };
  // The connector's connections first: a module's own older copy of the same connection is superseded by it.
  const connector = join(dir, CONNECTOR);
  for (const name of existsSync(connector) ? readdirSync(connector).sort() : []) {
    const file = `${CONNECTOR}/${name}/token.json`;
    if (!existsSync(join(dir, file))) continue;
    // An owner-added connection's state folder is `<name>.<since>`: it is named once, from legacy's own list (`addedConnections`).
    if (!decls.has(name) && added.some((a) => name === a || name.startsWith(`${a}.`))) continue;
    token(file, name, decls.has(name) ? name : undefined, "no module of the new core declares this connection");
  }
  const modules = join(dir, "modules");
  for (const name of existsSync(modules) ? readdirSync(modules).sort() : []) {
    const file = `modules/${name}/token.json`;
    if (name === "connections" || !existsSync(join(dir, file))) continue;
    const connection = oauthConnectionOf(port.official().get(name));
    if (found.some((f) => f.legacy === name || f.connection === connection)) continue;
    token(file, name, connection, "no module of the new core signs in for it");
  }
  if (existsSync(join(dir, SLACK))) {
    const s = readJson(dir, SLACK, SlackWorkspaces);
    if (isBad(s)) unmapped.push({ file: SLACK, why: s.bad });
    else for (const [team, account] of slackAccounts(dir)) {
      const t = s.workspaces[team];
      if (t) found.push({ file: SLACK, legacy: "slack", legacyAccount: team, connection: "slack", account, token: t });
    }
  }
  if (existsSync(join(dir, GOOGLE))) {
    const g = googleOf(dir);
    const endpoint = oauthOf(officialDecl(port, "google_workspace"))?.endpoints?.token;
    if (isBad(g)) unmapped.push({ file: GOOGLE, why: g.bad });
    else {
      const { top, accounts } = g;
      for (const [email, account] of g.names) {
        const a = accounts[email];
        const client = a?.client_id ? { id: a.client_id, secret: a.client_secret } : top;
        if (!a || !client.id || !endpoint) {
          unmapped.push({ file: `${GOOGLE} (${email})`, why: "no OAuth client to refresh it with" });
          continue;
        }
        // Legacy keeps no access token: one already expired, so the first use after the commit point refreshes it.
        found.push({ file: GOOGLE, legacy: "google_workspace", legacyAccount: email, connection: "google_workspace", account, token: { access_token: "-", expires_at: 1, refresh_token: a.refresh_token, scope: a.scopes.join(" "), client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), token_endpoint: endpoint } });
      }
    }
  }
  return { found, unmapped };
}

/**
 * Why a token legacy holds cannot be sent where the new connection points, or none: an MCP connection's address, its RFC 8707
 * audience and the tenant headers it was signed in under must all be the ones legacy used. An API base (`http`) is the
 * vendor's own, so a token for it is the same token wherever legacy routed it.
 */
function mismatch(t: LegacyToken, decl: Connection, b: Binding, own: Binding): string | undefined {
  if (decl.transport.kind !== "mcp") return undefined;
  if (t.endpoint && t.endpoint !== b.endpoint) return `its sign-in is for ${t.endpoint}; the new connection reads ${b.endpoint ?? "no address"}`;
  const was = t.resource ?? (t.endpoint && URL.canParse(t.endpoint) ? new URL(t.endpoint).origin + new URL(t.endpoint).pathname : undefined);
  if (oauthOf(decl)?.resource !== false && was && b.resource && was !== b.resource) return `its sign-in is for ${was}; the new connection reads ${b.resource}`;
  // Legacy hashed only the connection's own headers; the binding's tenant also names the connections that borrow it.
  if ((t.tenant ?? "") !== (own.tenant ?? "")) return "its sign-in was made under other tenant headers than the new connection sends";
  return undefined;
}

/** The port's own wait, or real time. */
const pause = (port: CredentialsPort, ms: number) => (port.pause ? port.pause(ms) : Bun.sleep(ms));

const SETTING = /\$\{settings\.([A-Za-z0-9_.-]+)\}/g;
/** The settings a connection's address and headers still wait on, as the kernel holds it now. */
const waitingOn = (decl: Connection | undefined): string[] => {
  const t = decl?.transport;
  const texts = t?.kind === "mcp" ? [t.url, ...Object.values(t.headers ?? {})] : t?.kind === "http" ? [t.base] : [];
  return [...new Set(texts.flatMap((x) => [...x.matchAll(SETTING)].map((m) => m[1] ?? "")))];
};

/**
 * A connection whose address or tenant header is a setting the install has not set: legacy kept that value in its vault
 * under the setting's own name (`glean_mcp_url`, `grafana_url`), which becomes the setting. Returns the settings still unset.
 */
async function fillSettings(ctx: StepCtx, port: CredentialsPort, dir: string, connection: string): Promise<string[]> {
  for (const key of waitingOn(port.decl(connection))) {
    const value = text(dir, key);
    if (value) await saveIfDiffers(ctx, { kind: "setting", key }, value);
  }
  // The kernel's view of its settings follows a saved row a moment later.
  for (let i = 0; i < 100 && waitingOn(port.decl(connection)).length; i++) await pause(port, 100);
  return waitingOn(port.decl(connection));
}

/**
 * The settings a key-signed connection's address and headers name, read from the module's own declaration (the kernel's view
 * already holds each unset one's default there). Each still empty that legacy kept in its vault under its own name is saved, and
 * the kernel's view is waited for until it shows every value set. Returns those still empty, and those whose value the
 * connection does not show (a refused save, or a view that never caught up): a key saved then would be bound to no address.
 */
async function keySettings(ctx: StepCtx, dir: string, m: Manifest, connection: string, port: CredentialsPort): Promise<{ empty: string[]; unresolved: string[] }> {
  const want = new Map<string, string>();
  const empty: string[] = [];
  const unresolved: string[] = [];
  for (const key of waitingOn(m.connections?.[connection])) {
    const [cur] = await ctx.settings.read(ctx.ws, [{ kind: "setting", key }]);
    if (typeof cur?.value === "string" && cur.value !== "") {
      want.set(key, cur.value);
      continue;
    }
    if (cur && cur.value !== "" && cur.value !== null && cur.value !== undefined) continue;
    const value = text(dir, key);
    if (!value) {
      empty.push(key);
      continue;
    }
    const r = await saveIfDiffers(ctx, { kind: "setting", key }, value);
    if (r === "saved" || r === "same") want.set(key, value);
    else unresolved.push(key);
  }
  // The kernel's view of its settings follows a saved row a moment later: each address and header field the declaration builds from
  // these settings then reads as the declaration with their values put in.
  const fields = (t: Connection["transport"] | undefined): Record<string, string> =>
    t?.kind === "mcp" ? { url: t.url, ...Object.fromEntries(Object.entries(t.headers ?? {}).map(([h, v]) => [`header:${h}`, v])) } : t?.kind === "http" ? { url: t.base } : {};
  const declared = fields(m.connections?.[connection]?.transport);
  const missing = () => {
    const live = fields(port.decl(connection)?.transport);
    return [...want].filter(([key]) =>
      Object.entries(declared).some(([f, text]) => {
        if (!text.includes(`\${settings.${key}}`)) return false;
        const names = [...text.matchAll(SETTING)].map((x) => x[1] ?? "");
        // A field that also names a setting not set here is the kernel's to fill: only the fields this step decides are compared.
        if (!names.every((n) => want.has(n))) return false;
        return live[f] !== text.replace(SETTING, (_, n: string) => want.get(n) ?? "");
      }),
    ).map(([key]) => key);
  };
  for (let i = 0; i < 100 && missing().length; i++) await pause(port, 100);
  return { empty, unresolved: [...unresolved, ...missing()] };
}

/**
 * The settings of a module whose value legacy kept in its vault under the setting's own name (`jira_url`, `primer_mcp_url`): an
 * address-like setting (declared `type: url`, or named `*_url`). The dry run's plan and the tail read the same list.
 */
export const vaultSettingKeys = (m: Manifest): string[] => Object.entries(m.settings ?? {}).filter(([k, d]) => d.type === "url" || k.endsWith("_url")).map(([k]) => k);

/** Each such setting that has a legacy vault file and no value yet (an owner's own value stands) is saved from it, whether or not a sign-in came with it. */
async function carrySettings(ctx: StepCtx, port: CredentialsPort, dir: string): Promise<void> {
  for (const m of port.official().values()) {
    for (const key of vaultSettingKeys(m)) {
      const value = text(dir, key);
      if (!value) continue;
      const [cur] = await ctx.settings.read(ctx.ws, [{ kind: "setting", key }]);
      if (cur && (cur.value === "" || cur.value === null || cur.value === undefined)) await saveIfDiffers(ctx, { kind: "setting", key }, value);
    }
  }
}

const ADDRESS_SETTING = /^\$\{settings\.([A-Za-z0-9_.-]+)\}$/;
/** The one setting a connection's address is (`url: ${settings.<key>}`), as the release's own manifest declares it. */
const addressSetting = (port: CredentialsPort, connection: string): string | undefined => {
  for (const m of port.official().values()) {
    const t = m.connections?.[connection]?.transport;
    if (t?.kind === "mcp") return ADDRESS_SETTING.exec(t.url)?.[1];
    if (t?.kind === "http") return ADDRESS_SETTING.exec(t.base)?.[1];
  }
  return undefined;
};

/**
 * A sign-in made at an address other than the one the connection reads now (a legacy install pointed at its own ClickHouse, Jira or
 * Primer server): the address legacy used becomes the connection's address setting, so the token goes where it was made. The
 * setting's own rules (its host, https) still decide: an address it refuses stays unsaved and the sign-in is named to connect again.
 * Returns what the connection now reads and the setting's refusal, if any.
 */
async function carryAddress(ctx: StepCtx, port: CredentialsPort, connection: string, was: string | undefined, now: Binding): Promise<{ binding: Binding; refused?: string }> {
  const key = addressSetting(port, connection);
  if (!key || !was || now.endpoint === was) return { binding: now };
  const saved = await saveIfDiffers(ctx, { kind: "setting", key }, was);
  if (typeof saved === "object") return { binding: now, refused: "refused" in saved ? `setting ${key} would not take it: ${saved.refused}` : `no setting ${key}` };
  // The kernel's view of its settings follows a saved row a moment later.
  for (let i = 0; i < 100 && port.binding(connection).endpoint !== was; i++) await pause(port, 100);
  return { binding: port.binding(connection) };
}

/** The connections the owner added in legacy, by name. */
async function addedConnections(root: string): Promise<string[]> {
  return withSqlite(root, ["data/kernel/kernel.db"], async (dbs) => {
    const db = dbs.get("data/kernel/kernel.db");
    return db?.tables().includes("listed_connections") ? db.rows(z.object({ name: z.string() }), "select name from listed_connections order by name").map((r) => r.name) : [];
  });
}

/** Legacy's own sign-out causes (`connection_state`, keyed `<connection>:<cause>[:…]`); its other causes (a scope, SSO) leave the sign-in standing. */
const SIGNED_OUT = ["expired", "not_connected"];
/** The sign-outs legacy itself recorded, per connection and account (`""`: every account of it). */
async function signedOut(root: string): Promise<{ connection: string; account: string; cause: string }[]> {
  const rows = await withSqlite(root, ["data/kernel/kernel.db"], async (dbs) => dbs.get("data/kernel/kernel.db")?.rows(z.object({ key: z.string(), cause: z.string(), account: z.string() }), "select key, cause, account from connection_state") ?? []);
  return rows.filter((r) => SIGNED_OUT.includes(r.cause)).map((r) => ({ connection: r.key.split(":")[0] ?? "", account: r.account, cause: r.cause }));
}

/** Whether the vault and the account row already hold exactly this token for the account (an earlier run of this stage saved it). */
export async function saved(ctx: StepCtx, connection: string, account: string, want: StoredToken): Promise<boolean> {
  const raw = ctx.vault?.get(`${connectionDir(ctx.ws, connection)}/${account}.json`);
  let have: unknown;
  try {
    have = raw ? JSON.parse(raw) : undefined;
  } catch {
    return false;
  }
  const row = await ctx.store.pool.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [ctx.ws, connection, account]);
  return Boolean(row.rowCount) && isDeepStrictEqual(have, JSON.parse(JSON.stringify(want)));
}
/** Whether each connection signing with a key holds it, bound as now, as its `default` sign-in. */
async function everySaved(ctx: StepCtx, port: CredentialsPort, connections: string[], token: StoredToken): Promise<boolean> {
  for (const c of connections) if (!(await saved(ctx, c, CARRIED_ACCOUNT, { ...token, ...port.binding(c) }))) return false;
  return true;
}

/** The connections of a module that sign with one of its keys (a key header or a path token). */
export const signingWith = (m: Manifest, name: string): string[] =>
  Object.entries(m.connections ?? {})
    .filter(([, c]) => {
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      return typeof auth === "object" && (("path_token" in auth && auth.path_token === name) || ("secret" in auth && auth.secret === name));
    })
    .map(([c]) => c);

/** Records a carried sign-in (`<connection>/<account>`) by the legacy file it came from, for verification. */
export const carried = (ctx: StepCtx, legacy: string, ref: string) =>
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

  await carrySettings(ctx, port, dir);

  // Pasted keys and clients, by the names the new manifests declare (a header or path key is the connection's sign-in too).
  for (const [module, m] of port.official()) {
    for (const name of pasteableSecrets({ manifest: m })) {
      const path = join(dir, name);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const value = readFileSync(path, "utf8").trim();
      if (!value) continue;
      counts.legacy++;
      const signs = signingWith(m, name);
      // A key is bound to its connection's destination when it is saved: the address and header settings legacy kept in its vault
      // go in first, and the kernel's view follows them, or the key is bound to no address and reads signed out once they do.
      let bound = true;
      for (const c of signs) {
        const { empty, unresolved } = await keySettings(ctx, dir, m, c, port);
        const ref = `${c}/${CARRIED_ACCOUNT}`;
        const why = [
          empty.length ? `${NO_VALUE} ${empty.join(", ")}, which the new connection reads: set it, then paste its key again` : "",
          unresolved.length ? `${NOT_READ} ${unresolved.join(", ")} yet: its key is not carried (a key saved now would be bound to no address); check the setting, then paste the key again` : "",
        ].filter(Boolean).join("; ");
        if (why) await list("connection", ref, why);
        // An earlier run's line for this connection is settled once its settings read through.
        else await ctx.store.pool.query("delete from cutover.report where workspace_id = $1 and kind = 'connection' and ref = $2 and (starts_with(why, $3) or starts_with(why, $4))", [ctx.ws, ref, NO_VALUE, NOT_READ]);
        bound &&= !unresolved.length;
      }
      if (!bound) {
        drop("unresolved");
        continue;
      }
      // Saved whole by an earlier run of this stage (the key, and each connection's sign-in from it): saving again would log
      // the sign-in a second time.
      const done = ctx.vault?.get(`secrets/${module}/${name}`) === value && (await everySaved(ctx, port, signs, { access_token: value }));
      const r = done ? ({ ok: true } as const) : await port.saveSecret(module, name, value);
      if (!("ok" in r)) {
        drop("refused");
        await list("secret", `${module}/${name}`, `not carried: ${r.why}; paste it again`);
        continue;
      }
      counts.imported++;
      // A key a connection signs with is that connection's `default` sign-in: verified like any carried one.
      for (const c of signs) await carried(ctx, name, `${c}/${CARRIED_ACCOUNT}`);
    }
  }

  // The connections the owner added in legacy (`listed_connections`) are its own definitions, which the new core does not read:
  // each is named to add again, whatever it signed in with.
  const added = await addedConnections(ctx.src.root);
  for (const a of added) await list("connection", a, "a connection you added yourself in legacy: add it again in Settings → Connections");
  const { found, unmapped } = signins(dir, port, added);
  for (const u of unmapped) (counts.legacy++, drop("no connection"), await list("connection", u.file, u.why));
  const out = await signedOut(ctx.src.root);
  // The operator's own account for a connection (`--connections`) names its default sign-in too, so events and token agree.
  const own = (c: string) => {
    const a = ctx.connections?.[c]?.account;
    return a && a !== CARRIED_ACCOUNT && a !== BUILTIN_ACCOUNT && a !== ADAPTER_ACCOUNT ? a : undefined;
  };
  const kept: Found[] = [];
  for (const legacyFound of found) {
    const f = legacyFound.account === CARRIED_ACCOUNT ? { ...legacyFound, account: own(legacyFound.connection) ?? CARRIED_ACCOUNT } : legacyFound;
    counts.legacy++;
    const ref = `${f.connection}/${f.account}`;
    const decl = officialDecl(port, f.connection);
    if (!decl) {
      drop("not loaded");
      await list("connection", ref, "its module is not enabled in the new core: enable it and connect it");
      continue;
    }
    // The address first: legacy's vault file named for the setting, else the address the sign-in was made at.
    let unset = await fillSettings(ctx, port, dir, f.connection);
    const address = await carryAddress(ctx, port, f.connection, f.token.endpoint, port.binding(f.connection));
    if (address.binding.endpoint !== port.binding(f.connection).endpoint || unset.length) unset = waitingOn(port.decl(f.connection));
    const b = address.binding;
    if (unset.length || !b.endpoint) {
      drop("no address");
      await list("connection", ref, `legacy kept no value for the setting ${unset.join(", ") || "of its address"}, which the new connection reads: set it and connect again`);
      continue;
    }
    const wrong = mismatch(f.token, decl, b, port.destination(f.connection));
    if (wrong) {
      drop("other address");
      await list("connection", ref, `${wrong}${address.refused ? ` (${address.refused})` : ""}: connect it again`);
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
    // A sign-in legacy let expire with nothing to refresh it is no sign-in: it is named, never made a connected account.
    if (token.expires_at !== undefined && token.expires_at <= ctx.now().getTime() && !canRefresh(token)) {
      drop("expired");
      await list("connection", ref, "its sign-in expired in legacy and cannot be refreshed: connect it again");
      continue;
    }
    // Saved by an earlier run of this stage (the same token, bound as now): saving again would log a second sign-in.
    const same = await saved(ctx, f.connection, f.account, { ...token, ...b });
    if (!same && !(await port.put(f.connection, f.account, token))) {
      drop("refused");
      await list("connection", ref, "the new core did not take its sign-in: connect it again");
      continue;
    }
    counts.imported++;
    kept.push(f);
    await carried(ctx, `${f.file}#${f.account}`, ref);
    const cause = out.find((o) => o.connection === f.legacy && (o.account === "" || o.account === f.legacyAccount))?.cause;
    if (cause) await list("connection", ref, `${LEGACY_SIGNED_OUT} (${cause}): carried as it was; connect it again`);
  }
  await seedRedirects(ctx, port, kept);
  return counts;
}

const BOARD = "data/board/board.sqlite";
/** Legacy's board meta rows that remember a sign-in's redirect: `signin_redirect:<id>[:<client>]` and Google's `google_client:<address>`. */
async function redirectMeta(root: string): Promise<Map<string, string>> {
  const rows = await withSqlite(root, [BOARD], async (dbs) => {
    const db = dbs.get(BOARD);
    return db?.tables().includes("meta") ? db.rows(z.object({ key: z.string(), value: z.string() }), "select key, value from meta where key like 'signin_redirect:%' or key like 'google_client:%'") : [];
  });
  return new Map(rows.map((r) => [r.key, r.value]));
}

/**
 * Each carried sign-in whose client the owner made (`preregistered`) gets the redirect that client lists, keyed by the client id the
 * core's sign-in will use, so a reconnect lands on the same callback the vendor already holds instead of the paste way. The origin
 * is legacy's own memory for that client; else, for a single carried account, the sign-in's unkeyed memory; else a Google
 * account's Desktop client takes loopback; else the callback legacy's https board (`BOARD_LAN_URL`) built. A board with no https
 * address leaves none: legacy signed in on loopback, which the core picks by itself. A row already there (a landing since) stands.
 */
async function seedRedirects(ctx: StepCtx, port: CredentialsPort, kept: Found[]): Promise<void> {
  const meta = await redirectMeta(ctx.src.root);
  const lan = legacyEnv(ctx.src.root, "BOARD_LAN_URL");
  const board = lan && URL.canParse(lan) && new URL(lan).protocol === "https:" ? new URL(lan) : undefined;
  for (const connection of new Set(kept.map((f) => f.connection))) {
    const [module, m] = [...port.official()].find(([, x]) => x.connections?.[connection]) ?? [];
    const decl = m?.signins?.find((s) => s.connection === connection);
    const oauth = oauthOf(port.decl(connection));
    if (!module || !decl || oauth?.register !== "preregistered" || oauth.device || decl.route.https_only || decl.route.loopback_only) continue;
    // The client the sign-in will start with (signin.ts `preregistered`): a pasted id, else the module's public one.
    const spec = oauth.client;
    const id = (spec?.id_secret ? ctx.vault?.get(`secrets/${module}/${spec.id_secret}`) : undefined) || (spec?.id && !hasSettingRef(spec.id) ? spec.id : undefined);
    if (!id) continue;
    const accounts = kept.filter((f) => f.connection === connection);
    // Only legacy's memory for this very client is taken as is: the sign-in's unkeyed memory and the board's callback are this
    // client's only when a carried grant was made with it (or no grant names its client). A replacement client not yet signed in
    // with may list other redirects.
    const ours = accounts.some((f) => f.token.client_id === id) || accounts.every((f) => !f.token.client_id);
    const desktop = accounts.some((f) => f.legacy === "google_workspace" && f.token.client_id === id && meta.get(`google_client:${f.legacyAccount}`) === "desktop");
    const origin =
      meta.get(`signin_redirect:${decl.id}:${id}`) ??
      (!ours ? undefined : (accounts.length === 1 ? meta.get(`signin_redirect:${decl.id}`) : undefined) ?? (desktop ? SIGNIN_LOOPBACK : board && callbackOrigin(board, decl.route.named_host)));
    if (!origin) continue;
    await ctx.store.pool.query("insert into core.signin_redirects (workspace_id, connection, client_id, origin) values ($1, $2, $3, $4) on conflict do nothing", [ctx.ws, connection, id, origin]);
  }
}

// ---- verification

/** The import report's words for a carried key whose connection lacks a setting it reads, or does not read it yet. */
const NO_VALUE = "legacy kept no value for the setting";
const NOT_READ = "the connection does not read the setting";
/** The import report's words for a sign-in legacy itself had signed out (its row: kind `connection`, ref `<connection>/<account>`). */
const LEGACY_SIGNED_OUT = "legacy itself had it signed out";
/**
 * The `<connection>/<account>` refs the import named as signed out in legacy, still holding the sign-in it carried: probing them only
 * asks the vendor what legacy knew. An account the owner connected again since (its sign-in saved after the report named it) is not one.
 */
export async function legacySignedOut(db: Pick<Tx, "query">, ws: StepCtx["ws"]): Promise<Set<string>> {
  const { rows } = await db.query(
    `select r.ref from cutover.report r where r.workspace_id = $1 and r.kind = 'connection' and starts_with(r.why, $2)
       and not exists (select 1 from core.connection_accounts a where a.workspace_id = r.workspace_id and a.connection || '/' || a.account = r.ref and a.connected_at > r.at)`,
    [ws, LEGACY_SIGNED_OUT],
  );
  return new Set(rows.map((r) => String(r.ref)));
}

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
  const signedOut = await legacySignedOut(d.store.pool, d.ws);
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
    if (!health || !fresh || row.rows[0]?.is_default !== true || signedOut.has(ref)) {
      out.push(state(undefined, "skipped"));
      continue;
    }
    let r = await d.port.probe(connection, health.tool, health.args ?? {});
    // One retry: a vendor's passing blip is not the carried token's fault.
    if (r.kind === "failed") r = await pause(d.port, 2000).then(() => d.port.probe(connection, health.tool, health.args ?? {}));
    out.push(state(undefined, r.kind === "failed" ? `${health.tool} failed: ${(r.why ?? "").slice(0, 200)}` : r.kind));
  }
  return out;
}

/** The module host as the credentials step uses it. */
export function hostCredentials(host: {
  registry: { modules: Map<string, { manifest: Manifest; tier: string }>; ownerOf(connection: string): { manifest: Manifest; tier: string } | undefined };
  credentials: { put(connection: string, account: string, token: StoredToken): Promise<boolean>; binding(connection: string): Binding; destination(connection: string): Binding };
  saveSecret(module: string, name: string, value: string): Promise<{ ok: true } | { kind: "refused"; why: string }>;
  readOwner(c: { connection: string; tool: string; args: unknown }): Promise<{ kind: string; error?: string; why?: string; code?: string }>;
}): CredentialsPort {
  // Legacy's values go only to the release's own modules: its vault names are flat, and a local or third-party module
  // declaring the same name never gets the value legacy kept for its own connection.
  const official = <M extends { tier: string }>(m: M | undefined): M | undefined => (m?.tier === "official" ? m : undefined);
  return {
    manifests: () => new Map([...host.registry.modules].map(([name, m]) => [name, m.manifest])),
    official: () => new Map([...host.registry.modules].filter(([, m]) => official(m)).map(([name, m]) => [name, m.manifest])),
    decl: (connection) => host.registry.ownerOf(connection)?.manifest.connections?.[connection],
    binding: (connection) => host.credentials.binding(connection),
    destination: (connection) => host.credentials.destination(connection),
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
