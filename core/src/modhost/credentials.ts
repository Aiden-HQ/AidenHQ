import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, type Connection } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Credentials } from "./host-api.ts";
import type { Vault } from "./moddb.ts";
import { entryField, entryKeys } from "./secret-maps.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { refresh, SignInUnavailable, StoredToken } from "./oauth.ts";
import { tooShort } from "./redact.ts";
import { hasSettingRef, type Registry } from "./registry.ts";
import { reportStatus, StatusRow } from "./status.ts";
import { errText } from "../kinds/index.ts";

// The one credential store (spec 4.13). Tokens are vault files `connections/<connection>/<account>.json` (0600, written
// in place); which accounts exist, and the one default, are `core.connection_accounts` rows. Only the kernel reads them.

export type Credential = { kind: "bearer" | "header" | "path_token"; value: string; expiresAt?: Date; account: string; scopes: string[] };
export type CredentialStore = Credentials & {
  // `account` absent or "default": the connection's default account. A named account uses only its own credential;
  // an unknown one is undefined, never another account's.
  get(connection: string, account?: string): Promise<Credential | undefined>;
  // Saves a sign-in or a pasted key (replacing the account's token) and marks the connection connected.
  // `still`, when given, runs under the account's lock in the same transaction; false saves nothing (a disconnect
  // landed meanwhile).
  put(connection: string, account: string, token: StoredToken, still?: (tx: Tx) => Promise<boolean>): Promise<boolean>;
  // Whether calls naming no account get nothing: no default account, or its token no longer matches the connection's
  // destination. Always false for a connection that holds no credentials.
  unbound(connection: string): Promise<boolean>;
  // After the saved sign-in answers, every row that sends it reads connected again, when an account is still saved.
  // False when nothing changed (already connected, or the sign-in was removed meanwhile).
  resume(connection: string, observedAt?: number): Promise<boolean>;
  // Whether the default account was granted to another sign-in app than the one configured now (a `client_bound` connection after the owner pasted another client id).
  appChanged(connection: string): Promise<boolean>;
  // Deletes the account and returns the token it held, so the caller can revoke it at the vendor.
  remove(connection: string, account: string): Promise<StoredToken | undefined>;
  accounts(connection: string): Promise<{ account: string; isDefault: boolean }[]>;
  // Makes one saved account the default: the one calls naming no account use. False when it is not saved.
  setDefault(connection: string, account: string): Promise<boolean>;
  // The scopes an account's (default: the default account's) saved grant records, read as saved (nothing is refreshed, no status moves); undefined with no grant or none recorded.
  grantedScopes(connection: string, account?: string): Promise<string[] | undefined>;
  // Whether the connection's calls carry a sign-in or key (its own or the one it borrows); false for `auth: none` and
  // pairing, whose callers name no saved account.
  signsIn(connection: string): boolean;
  // The destination a token for this connection is bound to; `put` stamps it on every token.
  binding(connection: string): Binding;
  // The folded binding an older sign-in saved (the borrower fingerprint hashed into the tenant), or undefined when the
  // connection borrows nothing.
  folded(connection: string): Binding | undefined;
  // Whether a binding saved with a sign-in still names this connection's destination: the current shape, or the folded one.
  bindingMatches(connection: string, saved: string): boolean;
  /** The connection's own destination, without what the connections borrowing its sign-in add to the binding. */
  destination(connection: string): Binding;
  setStatus(connection: string, status: "connected" | "needs_connect", tx?: Tx, o?: { observedAt?: number; forget?: true; selfOnly?: true }): Promise<void>;
};

type Binding = Pick<StoredToken, "endpoint" | "resource" | "tenant" | "auth" | "borrowers">;
export const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// A token due within this window is refreshed before use.
const REFRESH_AHEAD_MS = 60_000;

// Under the workspace, so two workspaces on one vault never share a token.
export const connectionDir = (ws: WorkspaceId, connection: string) => `connections/${ws}/${connection}`;
const lockKey = (ws: WorkspaceId, ...parts: string[]) => `core.credentials:${ws}:${parts.join("/")}`;
const lock = (tx: Tx, key: string) => tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
const Row = z.object({ account: z.string(), is_default: z.boolean() });
const ResumedRow = z.object({ name: z.string(), status: StatusRow.shape.status, problem: z.string().nullable(), unbound: z.boolean() });

export function credentialStore(d: { store: Store; ws: WorkspaceId; vault: Vault; registry: Registry; net: NetPolicy; held?: () => boolean; wait?: (ms: number) => Promise<void> }): CredentialStore {
  const tokenPath = (connection: string, account: string) => `${connectionDir(d.ws, connection)}/${account}.json`;
  const connOf = (connection: string): Connection | undefined => d.registry.ownerOf(connection)?.manifest.connections?.[connection];
  const authOf = (c: Connection) => (c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none");
  // What an outage is called: the connection's own title, else its module's, else the module's name.
  const vendorOf = (connection: string): string => {
    const m = d.registry.ownerOf(connection);
    return connOf(connection)?.title ?? m?.manifest.title ?? m?.name ?? connection;
  };
  // The connection whose sign-in a connection uses: its own, or the sibling its `auth: { credential }` names.
  const lender = (connection: string): string => {
    const c = connOf(connection);
    const auth = c ? authOf(c) : "none";
    return typeof auth === "object" && "credential" in auth ? auth.credential : connection;
  };
  // The connections that send this one's token: itself and every sibling borrowing it.
  const borrowers = (connection: string): string[] => {
    const all = d.registry.ownerOf(connection)?.manifest.connections ?? {};
    return [connection, ...Object.keys(all).filter((n) => n !== connection && lender(n) === connection)];
  };

  // A sign-in saved or removed, logged for each connection that signs with it: the source runner connects or disconnects
  // that account's sources from it (the status event fires only when the status changes, so a second account's
  // sign-in, or removing one of several, would go unseen).
  const accountEvent = async (tx: Tx, connection: string, account: string, signedIn: boolean) => {
    for (const c of borrowers(connection)) await append(tx, d.ws, { source: "connections", sourceId: `${c}:account:${randomUUID()}`, kind: "connection.account", actor: { kind: "system" }, body: { connection: c, module: d.registry.ownerOf(c)?.name ?? "", account, signedIn } });
  };

  const read = (connection: string, account: string): StoredToken | undefined => {
    const raw = d.vault.get(tokenPath(connection, account));
    if (!raw) return undefined;
    try {
      const t = StoredToken.safeParse(JSON.parse(raw));
      return t.success ? t.data : undefined;
    } catch {
      return undefined;
    }
  };

  // The lending connection's own destination: the MCP address or API base, the RFC 8707 resource, the tenant headers'
  // hash and the auth kind. A token that does not match it is never sent.
  const destination = (connection: string): Binding => {
    const c = connOf(connection);
    if (c?.transport.kind !== "mcp" && c?.transport.kind !== "http") return {};
    const auth = c.transport.auth;
    const kind = typeof auth === "string" ? auth : Object.keys(auth)[0];
    if (c.transport.kind === "http") return { endpoint: c.transport.base, ...(kind ? { auth: kind } : {}) };
    // An address still waiting on its setting binds nothing: no token is for it.
    if (!URL.canParse(c.transport.url) || hasSettingRef(c.transport.url)) return {};
    const u = new URL(c.transport.url);
    const resource = typeof auth === "object" && "oauth" in auth && auth.oauth.resource !== false ? u.origin + u.pathname : undefined;
    const h = c.transport.headers;
    const tenant = h && Object.keys(h).length ? createHash("sha256").update(canonicalJson(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]).sort())).digest("hex") : undefined;
    return { endpoint: c.transport.url, ...(resource ? { resource } : {}), ...(tenant ? { tenant } : {}), ...(kind ? { auth: kind } : {}) };
  };
  // Each borrower's name, address, tenant and declared hosts; undefined when the lender has none.
  const borrowerTuples = (connection: string) => {
    const others = borrowers(connection).slice(1);
    return others.length ? others.map((n) => [n, destination(n).endpoint ?? "", destination(n).tenant ?? "", ...[...(connOf(n)?.hosts ?? [])].sort()]).sort() : undefined;
  };
  // What the borrowing connections add to the lender's destination: their names, addresses, tenant headers and declared
  // hosts. A credentialed read may go to any declared host, so a borrower that moved or widened needs a new sign-in.
  const borrowerFingerprint = (connection: string): string | undefined => {
    const own = destination(connection);
    const where = borrowerTuples(connection);
    if (!where || !own.endpoint) return undefined;
    return createHash("sha256").update(JSON.stringify(where)).digest("hex");
  };
  // What a saved token must match: the lender's own destination and the connection set that sends it.
  const binding = (borrower: string): Binding => {
    const connection = lender(borrower);
    const own = destination(connection);
    const borrowing = borrowerFingerprint(connection);
    return borrowing ? { ...own, borrowers: borrowing } : own;
  };
  // Stamps every field the binding owns, including the ones this destination no longer has: spreading a binding alone
  // would leave an old tenant or borrower fingerprint in place.
  const stamp = (connection: string, t: StoredToken): StoredToken => {
    const b = binding(connection);
    return { ...t, endpoint: b.endpoint, resource: b.resource, tenant: b.tenant, auth: b.auth, borrowers: b.borrowers };
  };
  // A saved token with the borrower fingerprint folded into the lender's tenant fits only while that hash still matches.
  const folded = (connection: string): Binding | undefined => {
    const own = destination(connection);
    const where = borrowerTuples(connection);
    if (!where || !own.endpoint) return undefined;
    return { ...own, tenant: createHash("sha256").update(JSON.stringify([own.tenant ?? "", where])).digest("hex") };
  };
  // A token saved for another destination or auth kind reads as signed out: it never reaches an endpoint it wasn't
  // issued for. So does a pasted key saved before keys had a floor: it could not be redacted from vendors' answers.
  const bindingState = (connection: string, t: StoredToken): "bound" | "legacy" | "miss" => {
    const own = destination(connection);
    const c = connOf(connection);
    const auth = c ? authOf(c) : "none";
    if (typeof auth === "object" && !("oauth" in auth) && tooShort(t.access_token)) return "miss";
    if (t.endpoint !== own.endpoint || t.resource !== own.resource || t.auth !== own.auth || appChanged(connection, t)) return "miss";
    const want = borrowerFingerprint(connection);
    if (want === undefined) return t.tenant === own.tenant && t.borrowers === undefined ? "bound" : "miss";
    if (t.borrowers !== undefined) return t.tenant === own.tenant && t.borrowers === want ? "bound" : "miss";
    // A folded tenant names the same destination when its hash still matches; the read restamps it in the current shape.
    const was = folded(connection);
    if (was && t.tenant === was.tenant) return "legacy";
    // A mismatch cannot prove only hosts moved: a borrower's address or tenant may have, so the grant is not reused.
    return "miss";
  };
  const restamp = async (connection: string, account: string, t: StoredToken): Promise<StoredToken> => {
    const restamped = stamp(connection, t);
    // Awaited: the restamped token is handed out only once its row is stored, so a refused write never leaves a grant in memory.
    await d.vault.put(tokenPath(connection, account), JSON.stringify(restamped));
    return restamped;
  };
  const bindingMatches = (connection: string, saved: string): boolean => {
    if (saved === JSON.stringify(binding(connection))) return true;
    const was = folded(connection);
    return was !== undefined && saved === JSON.stringify(was);
  };
  // A token whose borrower fingerprint moved is restamped under the account lock, so a sign-in that landed meanwhile wins.
  const restampLocked = (connection: string, account: string): Promise<StoredToken | undefined> =>
    d.store.tx(async (tx) => {
      await lock(tx, lockKey(d.ws, connection, account));
      const t = read(connection, account);
      if (!t) return undefined;
      const state = bindingState(connection, t);
      if (state === "miss") return undefined;
      return state === "bound" ? t : await restamp(connection, account, t);
    });
  // A `client_bound` grant made with a client id other than the one configured now. No configured id, or a grant that records none, compares nothing.
  const appChanged = (connection: string, t: StoredToken) => {
    const c = connOf(connection);
    const auth = c ? authOf(c) : "none";
    const spec = typeof auth === "object" && "oauth" in auth && auth.oauth.client_bound ? auth.oauth.client : undefined;
    const now = spec?.id_secret ? d.vault.get(`secrets/${d.registry.ownerOf(connection)?.name ?? ""}/${spec.id_secret}`) : undefined;
    return Boolean(now && t.client_id && now !== t.client_id);
  };

  // Every connection that signs with this one's credentials reports the same status. All their rows are locked first,
  // in `reportModuleStatus`'s order, so no report holds one row while waiting on the event head for another.
  // `selfOnly` writes this row alone: a recheck of one row's problem proves nothing about the rows that borrow its sign-in.
  const setStatusChanged = async (connection: string, status: "connected" | "needs_connect", tx?: Tx, o: { forget?: true; observedAt?: number; selfOnly?: true } = {}): Promise<boolean> => {
    const { selfOnly, ...report } = o;
    const names = selfOnly ? [connection] : borrowers(lender(connection));
    const reportTx = async (t: Tx) => {
      const { rows } = await t.query(`select name from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [d.ws, names]);
      let changed = false;
      for (const r of rows) {
        const x = await reportStatus(t, d.ws, z.string().parse(r.name), { status, ...report });
        if (!("kind" in x) && x.changed) changed = true;
      }
      return changed;
    };
    return tx ? reportTx(tx) : d.store.tx(reportTx);
  };
  const setStatus = async (connection: string, status: "connected" | "needs_connect", tx?: Tx, o: { observedAt?: number; forget?: true; selfOnly?: true } = {}) => void (await setStatusChanged(connection, status, tx, o));

  // A lapsed sign-in: the connection needs connecting when calls naming no account lose their credential; a lapsed
  // second account fails only the calls that name it, so the healthy default keeps serving.
  const lapsed = async (connection: string, account: string, tx: Tx, why: string, observedAt: number) => {
    const { rows } = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 and is_default", [d.ws, connection, account]);
    const changed = rows[0] ? await setStatusChanged(connection, "needs_connect", tx, { observedAt }) : await syncAccounts(connection, tx, { account, expired: true });
    // The status event fires only on a change, so log the transition too (a lapse is otherwise indistinguishable from a token
    // that no longer fits). Not every retry: successive checks keep reading the retained token. Never the vendor's own words:
    // an error text could echo what was sent.
    if (changed) console.error(`credentials: ${connection}/${account} is signed out (${why}): it needs connecting again`);
  };

  // The account list every borrower's status row shows, kept to the saved accounts: a lapsed second account reads
  // "expired" (so the agents' context names it), and a sign-in, a refresh that works or a disconnect brings it back in
  // line. A row that lists no accounts is left alone unless an account just expired. Called with `expired` undefined
  // after an account was added or removed.
  const syncAccounts = async (connection: string, tx: Tx, change?: { account: string; expired: boolean }): Promise<boolean> => {
    const { rows } = await tx.query(`select name, status, problem, accounts, last_ok_at, unbound from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [d.ws, borrowers(lender(connection))]);
    const saved = (await tx.query("select account from core.connection_accounts where workspace_id = $1 and connection = $2 order by account", [d.ws, connection])).rows.map((r) => z.string().parse(r.account));
    let changed = false;
    for (const r of rows) {
      const row = StatusRow.pick({ status: true, problem: true, accounts: true, last_ok_at: true }).extend({ name: z.string(), unbound: z.boolean() }).parse(r);
      if (!row.accounts && !change?.expired) continue;
      const next = saved.map((id) => {
        const was = row.accounts?.find((a) => a.id === id || a.label === id);
        return { ...(was ?? { id, label: id }), state: change?.account === id ? (change.expired ? ("expired" as const) : ("ok" as const)) : (was?.state ?? ("ok" as const)) };
      });
      // The rest of the row stays as it is, `last_ok_at` too: an account lapsing is no sign that the connection answered.
      if (JSON.stringify(next) !== JSON.stringify(row.accounts)) {
        const x = await reportStatus(tx, d.ws, row.name, { status: row.status, accounts: next, ...(row.problem ? { problem: row.problem } : {}), ...(row.unbound ? { unbound: true as const } : {}), keepSuccess: true, ...(row.last_ok_at ? { at: row.last_ok_at } : {}) });
        if (!("kind" in x) && x.changed) changed = true;
      }
    }
    return changed;
  };

  // The account a call means, or undefined when there is none by that name.
  const resolve = async (connection: string, account?: string): Promise<string | undefined> => {
    const { rows } = await d.store.pool.query("select account, is_default from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
    const all = rows.map((r) => Row.parse(r));
    if (account === undefined || account === "default") return all.find((r) => r.is_default)?.account;
    return all.find((r) => r.account === account)?.account;
  };

  // One refresh per (connection, account): one in flight in this process, and across processes the advisory lock with
  // the file re-read under it, so a refresh never races another or overwrites a newer sign-in.
  const flights = new Map<string, Promise<StoredToken | undefined>>();
  const refreshOnce = (connection: string, account: string): Promise<StoredToken | undefined> => {
    const key = lockKey(d.ws, connection, account);
    const running = flights.get(key);
    if (running) return running;
    // The observation is the whole refresh: a refusal that lands after a newer sign-in or check changes nothing.
    const observedAt = Date.now();
    const p = d.store
      .tx(async (tx) => {
        await lock(tx, key);
        const found = read(connection, account);
        if (!found) return undefined;
        const state = bindingState(connection, found);
        if (state === "miss") return undefined;
        const t = state === "legacy" ? await restamp(connection, account, found) : found;
        if (!t.expires_at || t.expires_at - REFRESH_AHEAD_MS > Date.now()) return t;
        // No refresh token: the access token serves until it runs out, then the owner connects again.
        if (!t.refresh_token) {
          if (t.expires_at > Date.now()) return t;
          await lapsed(connection, account, tx, "its token ran out and it has no refresh token", observedAt);
          return undefined;
        }
        let next;
        try {
          const decl = connOf(connection)?.transport;
          const oauth = decl && (decl.kind === "mcp" || decl.kind === "http") && typeof decl.auth === "object" && "oauth" in decl.auth ? decl.auth.oauth : undefined;
          // A token that has not run out keeps serving through an outage: one attempt, so its ~15 s does not turn into the
          // whole retry sequence under a caller's deadline. Only a token that has run out waits out the retries.
          const retry = t.expires_at <= Date.now();
          next = await refresh({ net: d.net, vendor: vendorOf(connection), ...(d.wait ? { wait: d.wait } : {}), retry }, t, oauth?.token_in);
        } catch (err) {
          // Only a refusal ends a sign-in. Any other failure (an outage, a rate limit, an answer that can't be read) leaves
          // it alone: a token not yet expired is used meanwhile, and an expired one is reported as the vendor being
          // unavailable, never as signed out, so no check marks the connection for a reconnect that would not help.
          if (!(err instanceof SignInUnavailable)) console.error(`credentials: refreshing ${connection}/${account} failed: ${errText(err)}`);
          if (t.expires_at > Date.now()) return t;
          throw err instanceof SignInUnavailable ? err : new SignInUnavailable(`${vendorOf(connection)} could not renew its sign-in: ${errText(err)}`);
        }
        if ("refused" in next) {
          // `refresh` refuses locally too (a saved endpoint that isn't https, no refresh grant): name the vendor only when
          // it answered. Its own words are never logged; a local refusal's are AidenHQ's and safe.
          const local = next.refused === "the saved token endpoint isn't https" || next.refused === "the sign-in has no refresh token";
          await lapsed(connection, account, tx, local ? `its saved sign-in can't be renewed (${next.refused})` : `${vendorOf(connection)} refused to renew it`, observedAt);
          return undefined;
        }
        // The answer replaces the expiry too: one it omits is no longer the old token's.
        const { expires_at: _old, ...kept } = t;
        // The answer updates the pair, never the binding: the saved shape stays the one checked before the vendor call.
        const saved: StoredToken = { ...kept, ...next };
        await d.vault.put(tokenPath(connection, account), JSON.stringify(saved));
        await syncAccounts(connection, tx, { account, expired: false });
        return saved;
      })
      .finally(() => flights.delete(key));
    flights.set(key, p);
    return p;
  };

  // A secret-map connection's accounts are its entries (`slack_agent_apps`: one per agent), read from the vault each time.
  const mapFile = (connection: string): { raw: string | undefined; field: string } | undefined => {
    const c = connOf(connection);
    const auth = c ? authOf(c) : "none";
    if (typeof auth !== "object" || !("secret_map" in auth)) return undefined;
    return { raw: d.vault.get(`secrets/${d.registry.ownerOf(connection)?.name ?? ""}/${auth.secret_map}`), field: auth.field };
  };
  const mapValue = (connection: string, account: string): string | undefined => {
    const f = mapFile(connection);
    return f ? entryField(f.raw, account, f.field) : undefined;
  };

  const get = async (borrower: string, account?: string): Promise<Credential | undefined> => {
    const connection = lender(borrower);
    const c = connOf(connection);
    if (!c) return undefined;
    const auth = authOf(c);
    if (auth === "none") return undefined;
    if (typeof auth === "object" && "secret_map" in auth) {
      // The entry is named: there is no default one, and "default" is only an entry if the map has one so called.
      const value = account === undefined ? undefined : mapValue(connection, account);
      return value === undefined || account === undefined ? undefined : { kind: "header", value, account, scopes: [] };
    }
    const name = await resolve(connection, account);
    if (!name) return undefined;
    let t = read(connection, name);
    if (!t) return undefined;
    const state = bindingState(connection, t);
    if (state === "miss") return undefined;
    // A folded token waits for the release to open before restamping, so a rollback still reads the shape it wrote.
    if (state === "legacy" && !d.held?.()) {
      t = await restampLocked(connection, name);
      if (!t) return undefined;
    }
    if ("oauth" in auth && t.expires_at && t.expires_at - REFRESH_AHEAD_MS <= Date.now()) {
      // Held: the token serves until it runs out, and nothing refreshes it until the kernel opens.
      if (d.held?.()) {
        if (t.expires_at <= Date.now()) return undefined;
      } else {
        t = await refreshOnce(connection, name);
        if (!t) return undefined;
      }
    }
    const kind = "oauth" in auth ? "bearer" : "path_token" in auth ? "path_token" : "header";
    return { kind, value: t.access_token, account: name, scopes: t.scope ? t.scope.split(/[\s,]+/).filter(Boolean) : [], ...(t.expires_at ? { expiresAt: new Date(t.expires_at) } : {}) };
  };

  return {
    get,
    binding,
    folded,
    bindingMatches,
    destination,
    setStatus,
    async headers(b) {
      const c = connOf(lender(b.connection));
      const cred = await get(b.connection, b.account);
      if (!c || !cred) return undefined;
      const auth = authOf(c);
      if (cred.kind === "bearer") return { authorization: `Bearer ${cred.value}` };
      if (cred.kind === "header" && typeof auth === "object" && "header" in auth) return { [auth.header]: `${auth.prefix ?? ""}${cred.value}` };
      return undefined;
    },
    async pathToken(b) {
      const cred = await get(b.connection, b.account);
      return cred?.kind === "path_token" ? cred.value : undefined;
    },
    async put(borrower, account, token, still) {
      const connection = lender(borrower);
      if (!ACCOUNT.test(account)) throw new Error(`bad account name ${account}`);
      const c = connOf(connection);
      if (!c) throw new Error(`no loaded module serves ${connection}`);
      return d.store.tx(async (tx) => {
        await lock(tx, lockKey(d.ws, connection));
        await lock(tx, lockKey(d.ws, connection, account));
        if (still && !(await still(tx))) return false;
        const { rows } = await tx.query("select account, is_default from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
        const all = rows.map((r) => Row.parse(r));
        // A connection with one account holds exactly one: a new sign-in replaces it.
        const replaced = c.accounts === "one" ? all.filter((r) => r.account !== account).map((r) => r.account) : [];
        for (const r of replaced) {
          await tx.query("delete from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, r]);
          await d.vault.remove(tokenPath(connection, r));
        }
        const isDefault = c.accounts === "one" || !all.some((r) => r.is_default && r.account !== account);
        await tx.query(
          `insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, $2, $3, $4)
           on conflict (workspace_id, connection, account) do update set connected_at = now(), is_default = excluded.is_default, identity = null`,
          [d.ws, connection, account, isDefault],
        );
        await setStatus(connection, "connected", tx);
        await syncAccounts(connection, tx, { account, expired: false });
        // After the status: the connection rows are locked before the event head, as `reportStatus` takes them.
        for (const r of replaced) await accountEvent(tx, connection, r, false);
        await accountEvent(tx, connection, account, true);
        // The file last, so a refused row leaves no token behind.
        await d.vault.put(tokenPath(connection, account), JSON.stringify(stamp(connection, token)));
        return true;
      });
    },
    async unbound(borrower) {
      const connection = lender(borrower);
      const c = connOf(connection);
      // No loaded module serves it: nothing can use its tokens.
      if (!c) return true;
      const auth = authOf(c);
      if (auth === "none") return false;
      // Entries are read from the vault each time: nothing is bound to a destination.
      if (typeof auth === "object" && "secret_map" in auth) return false;
      const account = await resolve(connection);
      const t = account ? read(connection, account) : undefined;
      return !t || bindingState(connection, t) === "miss";
    },
    async resume(borrower, observedAt) {
      const connection = lender(borrower);
      return d.store.tx(async (tx) => {
        // Every row that sends the sign-in, locked in the order a status report takes them.
        const { rows } = await tx.query(
          `select name, status, problem, unbound from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`,
          [d.ws, borrowers(connection)],
        );
        // Recheck the default account and its binding: a destination that moved during the refresh must not read connected.
        const { rows: defaults } = await tx.query("select account from core.connection_accounts where workspace_id = $1 and connection = $2 and is_default", [d.ws, connection]);
        const account = defaults[0] ? z.string().parse(defaults[0].account) : undefined;
        const checked = account ? read(connection, account) : undefined;
        if (!checked || bindingState(connection, checked) === "miss") return false;
        let changed = false;
        for (const r of rows) {
          const row = ResumedRow.parse(r);
          // Only a row the lapsed sign-in signed out is restored: a legacy sign-out or a moved destination keeps its reason.
          if (row.status !== "needs_connect" || row.problem !== null || row.unbound) continue;
          await reportStatus(tx, d.ws, row.name, { status: "connected", ...(observedAt === undefined ? {} : { observedAt }) });
          changed = true;
        }
        return changed;
      });
    },
    async grantedScopes(borrower, which) {
      const connection = lender(borrower);
      const account = await resolve(connection, which);
      const t = account ? read(connection, account) : undefined;
      const scopes = t?.scope ? t.scope.split(/[\s,]+/).filter(Boolean) : [];
      return scopes.length ? scopes : undefined;
    },
    async appChanged(borrower) {
      const connection = lender(borrower);
      const account = await resolve(connection);
      const t = account ? read(connection, account) : undefined;
      return t !== undefined && appChanged(connection, t);
    },
    async remove(borrower, account) {
      const connection = lender(borrower);
      return d.store.tx(async (tx) => {
        await lock(tx, lockKey(d.ws, connection));
        await lock(tx, lockKey(d.ws, connection, account));
        const held = read(connection, account);
        await tx.query("delete from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
        await d.vault.remove(tokenPath(connection, account));
        const left = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
        // The owner disconnected the last account: the connection reads as never connected.
        if (!left.rowCount) await setStatus(connection, "needs_connect", tx, { forget: true });
        await syncAccounts(connection, tx);
        await accountEvent(tx, connection, account, false);
        return held;
      });
    },
    signsIn(borrower) {
      const c = connOf(lender(borrower));
      if (!c) return false;
      const auth = authOf(c);
      return auth !== "none" && !(typeof auth === "object" && ("pairing" in auth || "secret_map" in auth));
    },
    async setDefault(borrower, account) {
      const connection = lender(borrower);
      return d.store.tx(async (tx) => {
        await lock(tx, lockKey(d.ws, connection));
        const held = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
        if (!held.rowCount) return false;
        // The one-default index is checked per row: the old default is cleared before the new one is set.
        await tx.query("update core.connection_accounts set is_default = false where workspace_id = $1 and connection = $2 and is_default", [d.ws, connection]);
        await tx.query("update core.connection_accounts set is_default = true where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
        return true;
      });
    },
    async accounts(borrower) {
      const connection = lender(borrower);
      const f = mapFile(connection);
      if (f) return entryKeys(f.raw, f.field).map((account) => ({ account, isDefault: false }));
      const { rows } = await d.store.pool.query("select account, is_default from core.connection_accounts where workspace_id = $1 and connection = $2 order by account", [d.ws, connection]);
      return rows.map((r) => Row.parse(r)).map((r) => ({ account: r.account, isDefault: r.is_default }));
    },
  };
}
