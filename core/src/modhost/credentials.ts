import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, type Connection } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { lockCredentials, type Store, type Tx } from "../store/index.ts";
import type { Credentials, Renewal, Sent } from "./outbound.ts";
import type { Vault } from "./moddb.ts";
import { entryField, entryKeys, readModuleSecret } from "./module-secrets.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { APP_CODES, refresh, SignInUnavailable, StoredToken } from "./oauth.ts";
import { tooShort } from "./redact.ts";
import { hasSettingRef, signsIn, type ConnectionAuth } from "./connection.ts";
import type { Registry } from "./registry.ts";
import { RefreshRefusal, type Reason } from "../kinds/telemetry.ts";
import { reportHealth, reportStatus, StatusRow, type Health, type SigninMark } from "./status.ts";
import { ACCOUNT, errText, log, reportRefresh } from "../kinds/index.ts";

// The one credential store (spec 4.13). Tokens are vault files `connections/<connection>/<account>.json` (0600, written
// in place); which accounts exist, and the one default, are `core.connection_accounts` rows. Only the kernel reads them.

export type Credential = { kind: "bearer" | "header" | "path_token"; value: string; expiresAt?: Date; account: string; scopes: string[] };
export type CredentialStore = Credentials & {
  // `account` absent or "default": the connection's default account. A named account uses only its own credential;
  // an unknown one is undefined, never another account's.
  get(connection: string, account?: string): Promise<Credential | undefined>;
  // Saves a sign-in or a pasted key (replacing the account's token) and marks the connection connected.
  // `still`, when given, runs under the account's lock in the same transaction; false saves nothing (a disconnect
  // landed meanwhile). `by`: a person's sign-in, as every caller's is unless it says null (a value the install carried or shared).
  put(connection: string, account: string, token: StoredToken, still?: (tx: Tx) => Promise<boolean>, by?: SigninMark | null): Promise<boolean>;
  // Whether calls naming no account get nothing: no default account, or its token no longer matches the connection's
  // destination. Always false for a connection that holds no credentials.
  /** `account`: the same of that account, which also reads unbound once its sign-in expired. */
  unbound(connection: string, account?: string): Promise<boolean>;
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
  // Whether the connection's calls carry a sign-in or key (its own or the one it borrows); false for an `auth` of kind none and
  // pairing, whose callers name no saved account.
  signsIn(connection: string): boolean;
  // The destination a token for this connection is bound to; `put` stamps it on every token.
  binding(connection: string): Binding;
  // The folded binding an older sign-in saved (the borrower fingerprint hashed into the tenant), or undefined when the
  // connection borrows nothing.
  folded(connection: string): Binding | undefined;
  // Whether a binding saved with a sign-in still names this connection's destination: the current shape, or the folded one.
  bindingMatches(connection: string, saved: string): boolean;
  /** The checkpoint's settle (K96): every saved token of a loaded connection still in the folded shape is stored in today's. */
  restampAll(): Promise<number>;
  /** The connection's own destination, without what the connections borrowing its sign-in add to the binding. */
  destination(connection: string): Binding;
  setStatus(connection: string, status: "connected" | "needs_connect", tx?: Tx, o?: { observedAt?: number; forget?: true; selfOnly?: true; keepOutages?: true; reason?: Reason }): Promise<void>;
  renew: NonNullable<Credentials["renew"]>;
  observe: NonNullable<Credentials["observe"]>;
};

type Binding = Pick<StoredToken, "endpoint" | "resource" | "tenant" | "auth" | "borrowers">;
// A token due within this window is refreshed before use.
const REFRESH_AHEAD_MS = 60_000;

// Under the workspace, so two workspaces on one vault never share a token.
export const connectionDir = (ws: WorkspaceId, connection: string) => `connections/${ws}/${connection}`;
const flightKey = (ws: WorkspaceId, ...parts: string[]) => `${ws}:${parts.join("/")}`;
const Row = z.object({ account: z.string(), is_default: z.boolean() });
const ResumedRow = z.object({ name: z.string(), status: StatusRow.shape.status, problem: z.string().nullable(), unbound: z.boolean() });

export function credentialStore(d: { store: Store; ws: WorkspaceId; vault: Vault; registry: Registry; net: NetPolicy; held?: () => boolean; wait?: (ms: number) => Promise<void> }): CredentialStore {
  const tokenPath = (connection: string, account: string) => `${connectionDir(d.ws, connection)}/${account}.json`;
  const connOf = (connection: string) => d.registry.connection(connection);
  const NONE: ConnectionAuth = { kind: "none" };
  const authOf = (connection: string): ConnectionAuth => connOf(connection)?.auth ?? NONE;
  // What an outage is called: the connection's own title, else its module's, else the module's name.
  const vendorOf = (connection: string): string => {
    const c = connOf(connection);
    return c?.decl.title ?? c?.module.manifest.title ?? c?.module.name ?? connection;
  };
  // The connection whose sign-in a connection uses: its own, or the sibling its `auth: { credential }` names.
  const lender = (connection: string): string => {
    const auth = authOf(connection);
    return auth.kind === "credential" ? auth.credential : connection;
  };
  // The connections that send this one's token: itself and every sibling borrowing it.
  const borrowers = (connection: string): string[] => {
    const all = connOf(connection)?.module.manifest.connections ?? {};
    return [connection, ...Object.keys(all).filter((n) => n !== connection && lender(n) === connection)];
  };

  // A sign-in saved or removed, logged for each connection that signs with it: the source runner connects or disconnects
  // that account's sources from it (the status event fires only when the status changes, so a second account's
  // sign-in, or removing one of several, would go unseen).
  const accountEvent = async (tx: Tx, connection: string, account: string, signedIn: boolean) => {
    for (const c of borrowers(connection)) await append(tx, d.ws, { source: "connections", sourceId: `${c}:account:${randomUUID()}`, kind: "connection.account", actor: { kind: "system" }, body: { connection: c, module: d.registry.connection(c)?.module.name ?? "", account, signedIn } });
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
    if ((c?.transport !== "mcp" && c?.transport !== "http") || c.endpoint === undefined) return {};
    // The stored binding names a secret map's auth "header", as it always has.
    const kind = c.auth.kind === "secret_map" ? "header" : c.auth.kind;
    if (c.transport === "http") return { endpoint: c.endpoint, auth: kind };
    // An address still waiting on its setting binds nothing: no token is for it.
    if (!URL.canParse(c.endpoint) || hasSettingRef(c.endpoint)) return {};
    const u = new URL(c.endpoint);
    const resource = c.auth.kind === "oauth" && c.auth.resource !== false ? u.origin + u.pathname : undefined;
    const h = c.headers;
    const tenant = Object.keys(h).length ? createHash("sha256").update(canonicalJson(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]).sort())).digest("hex") : undefined;
    return { endpoint: c.endpoint, ...(resource ? { resource } : {}), ...(tenant ? { tenant } : {}), auth: kind };
  };
  // Each borrower's name, address, tenant and declared hosts; undefined when the lender has none. An official module's borrowers
  // ship in the release that makes this check, so its update never asks for a new sign-in: only one whose address or headers a
  // setting can move counts (`all`: every one, as a sign-in saved before this holds them).
  const movable = (c: Connection | undefined) => hasSettingRef(JSON.stringify([c?.transport, c?.hosts]));
  const borrowerTuples = (connection: string, all = false) => {
    const shipped = (n: string) => connOf(n)?.module.tier === "official" && !movable(connOf(n)?.module.manifest.connections?.[n]);
    const others = borrowers(connection).slice(1).filter((n) => all || !shipped(n));
    return others.length ? others.map((n) => [n, destination(n).endpoint ?? "", destination(n).tenant ?? "", ...[...(connOf(n)?.hosts ?? [])].sort()]).sort() : undefined;
  };
  // What the borrowing connections add to the lender's destination: their names, addresses, tenant headers and declared
  // hosts. A credentialed read may go to any declared host, so a borrower that moved or widened needs a new sign-in.
  const borrowerFingerprint = (connection: string, all = false): string | undefined => {
    const own = destination(connection);
    const where = borrowerTuples(connection, all);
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
    const where = borrowerTuples(connection, true);
    if (!where || !own.endpoint) return undefined;
    return { ...own, tenant: createHash("sha256").update(JSON.stringify([own.tenant ?? "", where])).digest("hex") };
  };
  // A token saved for another destination or auth kind reads as signed out: it never reaches an endpoint it wasn't
  // issued for. So does a pasted key saved before keys had a floor: it could not be redacted from vendors' answers.
  const bindingState = (connection: string, t: StoredToken): "bound" | "legacy" | "miss" => {
    const own = destination(connection);
    const auth = authOf(connection);
    if (auth.kind !== "none" && auth.kind !== "pairing" && auth.kind !== "oauth" && tooShort(t.access_token)) return "miss";
    if (t.endpoint !== own.endpoint || t.resource !== own.resource || t.auth !== own.auth || appChanged(connection, t)) return "miss";
    const want = borrowerFingerprint(connection);
    if (t.tenant === own.tenant && (want === undefined || t.borrowers === want)) return "bound";
    if (t.tenant === own.tenant && t.borrowers === borrowerFingerprint(connection, true)) return "legacy";
    if (t.borrowers !== undefined) return "miss";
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
      await lockCredentials(tx, d.ws, connection, account);
      const t = read(connection, account);
      if (!t) return undefined;
      const state = bindingState(connection, t);
      if (state === "miss") return undefined;
      return state === "bound" ? t : await restamp(connection, account, t);
    });
  // A `client_bound` grant made with a client id other than the one configured now. No configured id, or a grant that records none, compares nothing.
  const appChanged = (connection: string, t: StoredToken) => {
    const auth = authOf(connection);
    const spec = auth.kind === "oauth" && auth.client_bound ? auth.client : undefined;
    const now = spec?.id_secret ? readModuleSecret(d.vault, connOf(connection)?.module.name ?? "", spec.id_secret) : undefined;
    return Boolean(now && t.client_id && now !== t.client_id);
  };

  // Whether a new grant brings a scope every sign-in of this release asks for that the one it replaces lacked: the release's doing.
  const scopesGained = (connection: string, was: StoredToken | undefined, now: StoredToken): boolean => {
    const auth = authOf(connection);
    if (auth.kind !== "oauth" || !was?.scope || !now.scope) return false;
    const [had, has] = [was.scope, now.scope].map((s) => s.split(/[\s,]+/));
    const grants = (list: string[] | undefined, x: string) => (list ?? []).some((s) => s === x || s.endsWith(`/${x}`));
    return auth.scopes.always.some((x) => !grants(had, x) && grants(has, x));
  };

  // Every connection that signs with this one's credentials reports the same status. All their rows are locked first,
  // in `reportModuleStatus`'s order, so no report holds one row while waiting on the event head for another.
  // `selfOnly` writes this row alone: a recheck of one row's problem proves nothing about the rows that borrow its sign-in.
  // `keepOutages`: a check that proved this row healthy proves nothing of another row's own endpoint: a sibling whose vendor is
  // not answering keeps its outage.
  const setStatusChanged = async (connection: string, status: "connected" | "needs_connect", tx?: Tx, o: { forget?: true; observedAt?: number; selfOnly?: true; keepOutages?: true; appRefused?: true; problem?: string; reason?: Reason; signin?: SigninMark } = {}): Promise<boolean> => {
    const { selfOnly, keepOutages, signin, ...report } = o;
    const names = selfOnly ? [connection] : borrowers(lender(connection));
    const reportTx = async (t: Tx) => {
      const { rows } = await t.query(`select name, outage_since is not null as outage from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [d.ws, names]);
      let changed = false;
      for (const r of rows) {
        if (keepOutages && r.outage === true && r.name !== connection) continue;
        const x = await reportStatus(t, d.ws, z.string().parse(r.name), { status, ...report, ...(signin ? { signin: r.name === lender(connection) ? signin : { ...signin, borrowed: true } } : {}) });
        if (!("kind" in x) && x.changed) changed = true;
      }
      return changed;
    };
    return tx ? reportTx(tx) : d.store.tx(reportTx);
  };
  const setStatus = async (connection: string, status: "connected" | "needs_connect", tx?: Tx, o: { observedAt?: number; forget?: true; selfOnly?: true; keepOutages?: true; reason?: Reason; signin?: SigninMark } = {}) => void (await setStatusChanged(connection, status, tx, o));

  // A lapsed sign-in: the connection needs connecting when calls naming no account lose their credential; a lapsed
  // second account fails only the calls that name it, so the healthy default keeps serving.
  // `app`: the vendor refused the sign-in app itself (its client id or secret): the tile asks for the app's settings. `refused`:
  // the vendor refused a credential that has not run out (a 401), so the saved one would read as fine. Either carries a problem,
  // which keeps the open-time resume from restoring the row from the same saved credential.
  const lapsed = async (connection: string, account: string, tx: Tx, why: string, o: { observedAt: number; app?: string; refused?: true; reason: Reason }) => {
    const { rows } = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 and is_default", [d.ws, connection, account]);
    const reason = o.app ? { appRefused: true as const, problem: `${vendorOf(connection)} refused the sign-in app (${o.app}): check its client id and secret` } : o.refused ? { problem: `${vendorOf(connection)} refused the sign-in: connect it again` } : {};
    const changed = rows[0] ? await setStatusChanged(connection, "needs_connect", tx, { observedAt: o.observedAt, reason: o.reason, ...reason }) : await markAccount(connection, tx, account, true, o.reason);
    // The status event fires only on a change, so log the transition too (a lapse is otherwise indistinguishable from a token
    // that no longer fits). Not every retry: successive checks keep reading the retained token. Never the vendor's own words:
    // an error text could echo what was sent.
    if (changed) log("error", "credentials", `${connection}/${account} is signed out (${why}): it needs connecting again`);
  };

  // A lapsed second account reads "expired" in the status every borrower shows (so the agents' context names it); a sign-in or a
  // refresh that works clears it. The mark is the account's own row: the list is derived from it (`core.connection_account_list`).
  // Every borrower's row is locked first, in `reportStatus`'s order (module publication holds a connection row and cascades to its accounts, so
  // this is the order every writer takes); a change is logged as a status event for each of them.
  const markAccount = async (connection: string, tx: Tx, account: string, expired: boolean, why?: Reason): Promise<boolean> => {
    const { rows } = await tx.query(`select name, module, status from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [d.ws, borrowers(connection)]);
    const moved = await tx.query(
      "update core.connection_accounts set expired_at = case when $4 then now() end where workspace_id = $1 and connection = $2 and account = $3 and (expired_at is not null) is distinct from $4",
      [d.ws, connection, account, expired],
    );
    if (!moved.rowCount) return false;
    for (const r of rows) await append(tx, d.ws, { source: "connections", sourceId: `${z.string().parse(r.name)}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: r.name, module: r.module, status: r.status, scope: "account", account, expired, reason: expired ? (why ?? "unknown") : null } });
    return true;
  };

  // The account a call means, or undefined when there is none by that name.
  const resolve = async (connection: string, account?: string): Promise<string | undefined> => {
    const { rows } = await d.store.pool.query("select account, is_default from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
    const all = rows.map((r) => Row.parse(r));
    if (account === undefined || account === "default") return all.find((r) => r.is_default)?.account;
    return all.find((r) => r.account === account)?.account;
  };

  // What a vendor exchange showed of a connection's health, in its own transaction. Never throws: a status that could not be
  // recorded is logged, and the call it was observed on keeps its own outcome.
  // `account`, when given, must be the default: a second account's trouble fails only the calls that name it.
  const observe = async (connection: string, health: Health, observedAt: number, why: string, account?: string): Promise<void> => {
    await d.store
      .tx(async (tx) => {
        if (account !== undefined) {
          const { rows } = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 and is_default", [d.ws, lender(connection), account]);
          if (!rows.length) return;
        }
        await reportHealth(tx, d.ws, connection, { health, observedAt, why });
      })
      .catch((err: unknown) => log("error", "credentials", `recording ${connection}'s health failed`, err));
  };

  // One refresh per (connection, account): one in flight in this process, and across processes the advisory lock with
  // the token read again from the database under it, so a refresh never races another or overwrites a newer sign-in.
  // `force`: the vendor answered 401 to `rejected`; a token other than it under the lock is the replacement, and otherwise it is
  // refreshed whatever its expiry (with no refresh token it comes back as it is, and a `confirmed` refusal is the sign-in's end). "refused": the sign-in lapsed now;
  // "missing": nothing usable is saved (or the kernel is held), which says nothing of the vendor.
  type Flight = StoredToken | "refused" | "missing";
  const flights = new Map<string, Promise<Flight>>();
  const refreshOnce = async (connection: string, account: string, force?: { rejected: string; confirmed?: true | undefined }): Promise<Flight> => {
    const key = flightKey(d.ws, connection, account);
    if (!force) {
      const running = flights.get(key);
      if (running) return running;
    }
    // A forced refresh waits out whatever runs for this account (it may be the refresh that replaced the rejected token), then
    // starts its own, which reads the token again under the lock: concurrent 401s make one vendor refresh.
    // ignore: a flight that failed is the next one's to retry; only that it ended matters here.
    else while (flights.has(key)) await flights.get(key)?.catch(() => undefined);
    // The observation is the whole refresh: a refusal that lands after a newer sign-in or check changes nothing.
    const observedAt = Date.now();
    const p = d.store
      .tx(async (tx): Promise<Flight> => {
        await lockCredentials(tx, d.ws, connection, account);
        await d.vault.reread?.(tokenPath(connection, account), tx);
        const found = read(connection, account);
        if (!found) return "missing";
        const state = bindingState(connection, found);
        if (state === "miss") return "missing";
        if (force && found.access_token !== force.rejected) return found;
        if (force && d.held?.()) return "missing";
        const t = state === "legacy" ? await restamp(connection, account, found) : found;
        if (!force && (!t.expires_at || t.expires_at - REFRESH_AHEAD_MS > Date.now())) return t;
        // No refresh token: the access token serves until it runs out (or the vendor refuses it), then the owner connects again.
        if (!t.refresh_token) {
          if (force ? !force.confirmed : t.expires_at && t.expires_at > Date.now()) return t;
          await lapsed(connection, account, tx, force ? "the vendor refused its key or token (401)" : "its token ran out and it has no refresh token", { observedAt, reason: force ? "unauthorized" : "no_refresh_token", ...(force ? { refused: true as const } : {}) });
          return "refused";
        }
        let next;
        try {
          const auth = authOf(connection);
          const oauth = auth.kind === "oauth" ? auth : undefined;
          // A token that has not run out keeps serving through an outage: one attempt, so its ~15 s does not turn into the
          // whole retry sequence under a caller's deadline. Only a token that has run out waits out the retries.
          // A forced refresh needs a new token now, so it waits out the retries too.
          const retry = force !== undefined || (t.expires_at ?? 0) <= Date.now();
          next = await refresh({ net: d.net, vendor: vendorOf(connection), ...(d.wait ? { wait: d.wait } : {}), retry }, t, oauth?.token_in);
        } catch (err) {
          // Only a refusal ends a sign-in. Any other failure (an outage, a rate limit, an answer that can't be read) leaves
          // it alone: a token not yet expired is used meanwhile, and an expired one (or one the vendor just refused) is
          // reported as the vendor being unavailable, never as signed out, so no check asks for a reconnect that would not help.
          reportRefresh(connection, "no_answer");
          if (!(err instanceof SignInUnavailable)) log("error", "credentials", `refreshing ${connection}/${account} failed`, err);
          // A rotating vendor spent the refresh token sent: the new one it carried is kept, or the next refresh would be refused.
          if (err instanceof SignInUnavailable && err.rotated) await d.vault.put(tokenPath(connection, account), JSON.stringify({ ...t, refresh_token: err.rotated }));
          if (!force && t.expires_at && t.expires_at > Date.now()) return err instanceof SignInUnavailable && err.rotated ? { ...t, refresh_token: err.rotated } : t;
          throw err instanceof SignInUnavailable ? err : new SignInUnavailable(`${vendorOf(connection)} could not renew its sign-in: ${errText(err)}`);
        }
        if ("refused" in next) {
          // `refresh` refuses locally too (a saved endpoint that isn't https, no refresh grant): name the vendor only when
          // it answered. Its own words are never logged; a local refusal's are AidenHQ's and safe.
          const local = next.refused === "the saved token endpoint isn't https" || next.refused === "the sign-in has no refresh token";
          if (!local) reportRefresh(connection, { refused: RefreshRefusal.safeParse(next.code).data ?? "other" });
          const app = next.code !== undefined && APP_CODES.has(next.code) ? next.code : undefined;
          await lapsed(connection, account, tx, local ? `its saved sign-in can't be renewed (${next.refused})` : `${vendorOf(connection)} refused to renew it`, { observedAt, reason: app ? "module_refused" : next.refused === "the sign-in has no refresh token" ? "no_refresh_token" : local ? "unknown" : "refresh_refused", ...(app ? { app } : {}), ...(force ? { refused: true as const } : {}) });
          return "refused";
        }
        reportRefresh(connection, { ok: true });
        // The answer replaces the expiry too: one it omits is no longer the old token's.
        const { expires_at: _old, ...kept } = t;
        // The answer updates the pair, never the binding: the saved shape stays the one checked before the vendor call.
        const saved: StoredToken = { ...kept, ...next };
        await d.vault.put(tokenPath(connection, account), JSON.stringify(saved));
        await markAccount(connection, tx, account, false);
        return saved;
      })
      .catch(async (err: unknown) => {
        // The vendor's token endpoint did not answer: once per flight, every row that sends this sign-in reads as retrying. A
        // second account's outage fails only the calls that name it, so the connection keeps the default's health.
        const main = await d.store.pool.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 and is_default", [d.ws, connection, account]).then((r) => r.rows.length > 0, () => false);
        if (err instanceof SignInUnavailable && main) for (const b of borrowers(connection)) await observe(b, "unavailable", observedAt, err.message);
        throw err;
      })
      .finally(() => flights.delete(key));
    flights.set(key, p);
    return p;
  };

  // A secret-map connection's accounts are its entries (`slack_agent_apps`: one per agent), read from the vault each time.
  const mapFile = (connection: string): { raw: string | undefined; field: string } | undefined => {
    const auth = authOf(connection);
    if (auth.kind !== "secret_map") return undefined;
    return { raw: readModuleSecret(d.vault, connOf(connection)?.module.name ?? "", auth.secret_map), field: auth.field };
  };
  const mapValue = (connection: string, account: string): string | undefined => {
    const f = mapFile(connection);
    return f ? entryField(f.raw, account, f.field) : undefined;
  };

  const get = async (borrower: string, account?: string): Promise<Credential | undefined> => {
    const connection = lender(borrower);
    const c = connOf(connection);
    if (!c) return undefined;
    const auth = c.auth;
    if (auth.kind === "none" || auth.kind === "pairing") return undefined;
    if (auth.kind === "secret_map") {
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
    if (auth.kind === "oauth" && t.expires_at && t.expires_at - REFRESH_AHEAD_MS <= Date.now()) {
      // Held: the token serves until it runs out, and nothing refreshes it until the kernel opens.
      if (d.held?.()) {
        if (t.expires_at <= Date.now()) return undefined;
      } else {
        const got = await refreshOnce(connection, name);
        if (typeof got === "string") return undefined;
        t = got;
      }
    }
    return credentialOf(connection, name, t);
  };
  const credentialOf = (connection: string, account: string, t: StoredToken): Credential => {
    const auth = authOf(connection);
    const kind = auth.kind === "oauth" ? "bearer" : auth.kind === "path_token" ? "path_token" : "header";
    return { kind, value: t.access_token, account, scopes: t.scope ? t.scope.split(/[\s,]+/).filter(Boolean) : [], ...(t.expires_at ? { expiresAt: new Date(t.expires_at) } : {}) };
  };
  // The headers a credential is sent in, with the account and the value they carry; a path token is sent in no header.
  const sentOf = (connection: string, cred: Credential): Sent | undefined => {
    const auth = authOf(lender(connection));
    if (cred.kind === "bearer") return { headers: { authorization: `Bearer ${cred.value}` }, account: cred.account, value: cred.value };
    if (cred.kind === "header" && (auth.kind === "header" || auth.kind === "secret_map")) return { headers: { [auth.header]: `${auth.prefix ?? ""}${cred.value}` }, account: cred.account, value: cred.value };
    return undefined;
  };

  return {
    get,
    binding,
    folded,
    bindingMatches,
    async restampAll() {
      const { rows } = await d.store.pool.query("select connection, account from core.connection_accounts where workspace_id = $1", [d.ws]);
      let n = 0;
      for (const r of rows) {
        const connection = z.string().parse(r.connection);
        const account = z.string().parse(r.account);
        const t = connOf(connection) ? read(connection, account) : undefined;
        if (t && bindingState(connection, t) === "legacy" && (await restampLocked(connection, account))) n++;
      }
      return n;
    },
    destination,
    setStatus,
    async headers(b) {
      const cred = await get(b.connection, b.account);
      return cred && sentOf(b.connection, cred);
    },
    observe,
    // The vendor answered 401 to the credential `rejected` of this exact account. A secret map's entries are the module's to
    // keep, and a connection that signs in to nothing has nothing to renew: neither says anything of the vendor.
    async renew(b): Promise<Renewal> {
      const connection = lender(b.connection);
      const kind = authOf(connection).kind;
      if (kind === "none" || kind === "pairing" || kind === "secret_map") return { local: true };
      let got: Flight;
      try {
        got = await refreshOnce(connection, b.account, { rejected: b.rejected, confirmed: b.confirmed });
      } catch (err) {
        if (err instanceof SignInUnavailable) return { outage: err.message };
        throw err;
      }
      if (got === "refused") return { refused: true };
      if (got === "missing") return { local: true };
      const cred = credentialOf(connection, b.account, got);
      const sent = kind === "path_token" ? { headers: {}, account: b.account, value: cred.value } : sentOf(b.connection, cred);
      return sent ? { sent, ...(got.access_token === b.rejected && !got.refresh_token ? { same: true as const } : {}) } : { local: true };
    },
    async pathToken(b) {
      const cred = await get(b.connection, b.account);
      return cred?.kind === "path_token" ? { headers: {}, account: cred.account, value: cred.value } : undefined;
    },
    async put(borrower, account, token, still, by = {}) {
      const connection = lender(borrower);
      if (!ACCOUNT.test(account)) throw new Error(`bad account name ${account}`);
      const c = connOf(connection)?.decl;
      if (!c) throw new Error(`no loaded module serves ${connection}`);
      return d.store.tx(async (tx) => {
        await lockCredentials(tx, d.ws, connection);
        await lockCredentials(tx, d.ws, connection, account);
        if (still && !(await still(tx))) return false;
        const { rows } = await tx.query("select account, is_default, expired_at is not null as expired from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
        const all = rows.map((r) => Row.extend({ expired: z.boolean() }).parse(r));
        const prior = all.find((r) => r.account === account);
        const cause = prior && scopesGained(connection, read(connection, account), token) ? { cause: "scopes_added" as const } : {};
        // A connection with one account holds exactly one: a new sign-in replaces it.
        const replaced = c.accounts === "one" ? all.filter((r) => r.account !== account).map((r) => r.account) : [];
        for (const r of replaced) {
          await tx.query("delete from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, r]);
          await d.vault.remove(tokenPath(connection, r));
        }
        const isDefault = c.accounts === "one" || !all.some((r) => r.is_default && r.account !== account);
        await tx.query(
          `insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, $2, $3, $4)
           on conflict (workspace_id, connection, account) do update set connected_at = now(), is_default = excluded.is_default, identity = null, expired_at = null`,
          [d.ws, connection, account, isDefault],
        );
        // The sign-in is the connection's when it is its default account's; another account's signed in again is that account's own.
        await setStatus(connection, "connected", tx, isDefault && by ? { signin: { ...by, ...(all.length ? { again: true } : {}), ...cause } } : {});
        if (by && prior && !isDefault) await append(tx, d.ws, { source: "connections", sourceId: `${connection}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: connOf(connection)?.module.name ?? "", status: "connected", scope: "account", account, expired: false, was: prior.expired ? "needs_connect" : "connected", by: "person", signin: "again", ...cause } });
        // After the status: the connection rows are locked before the event head, as `reportStatus` takes them.
        for (const r of replaced) await accountEvent(tx, connection, r, false);
        await accountEvent(tx, connection, account, true);
        // The file last, so a refused row leaves no token behind.
        await d.vault.put(tokenPath(connection, account), JSON.stringify(stamp(connection, token)));
        return true;
      });
    },
    async unbound(borrower, which) {
      const connection = lender(borrower);
      const c = connOf(connection);
      // No loaded module serves it: nothing can use its tokens.
      if (!c) return true;
      // Entries are read from the vault each time: nothing is bound to a destination.
      if (c.auth.kind === "none" || c.auth.kind === "pairing" || c.auth.kind === "secret_map") return false;
      const account = await resolve(connection, which);
      const t = account ? read(connection, account) : undefined;
      if (!t || bindingState(connection, t) === "miss") return true;
      if (which === undefined) return false;
      return (await d.store.pool.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 and expired_at is not null", [d.ws, connection, account])).rows.length > 0;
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
          // Only a row the lapsed sign-in signed out is restored: an earlier sign-out or a moved destination keeps its reason.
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
        await lockCredentials(tx, d.ws, connection);
        await lockCredentials(tx, d.ws, connection, account);
        const held = read(connection, account);
        await tx.query("delete from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
        await d.vault.remove(tokenPath(connection, account));
        const left = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2", [d.ws, connection]);
        // The owner disconnected the last account: the connection reads as never connected.
        if (!left.rowCount) await setStatus(connection, "needs_connect", tx, { forget: true });
        await accountEvent(tx, connection, account, false);
        return held;
      });
    },
    signsIn(borrower) {
      return signsIn(authOf(lender(borrower)));
    },
    async setDefault(borrower, account) {
      const connection = lender(borrower);
      return d.store.tx(async (tx) => {
        await lockCredentials(tx, d.ws, connection);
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
