import type { Connection } from "@aidenhq/core-sdk";
import type { PairStarted, PairStatus } from "@aidenhq/core-sdk/adapter";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { append } from "../events/index.ts";
import { signinFailed } from "../work/index.ts";
import { z } from "zod";
import { readJson, type Handler, type Http } from "../http/index.ts";
import type { Session } from "../identity/index.ts";
import type { Reason } from "../kinds/telemetry.ts";
import { ACCOUNT, errText, type ConnectOffer, type Holding, type Refusal, refuse, type WorkspaceId, log } from "../kinds/index.ts";
import { within } from "../proc/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { ADDED_CALLBACK } from "./added.ts";
import { connectionDir, type CredentialStore } from "./credentials.ts";
import { pointerGet } from "./plan-check.ts";
import type { AdapterPairing } from "./adapter-client.ts";
import type { Vault } from "./moddb.ts";
import { onDemandServices } from "./services.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { authorize, deviceStart, devicePoll, discover, exchange, register, revoke, sameIssuer, SignInError, SignInUnavailable, type Client, type Pair, type StoredToken } from "./oauth.ts";
import { CONNECTIONS_PAGE, hasSettingRef, type ResolvedConnection } from "./connection.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { healthOf } from "./outbound.ts";
import { hostMatches } from "../../sdk/src/setting-checks.ts";
import { redirectOf, resolveRoute, type Route } from "./route.ts";
import { asCheck, hasUnavailableBlip, reportOutages, reportStatus } from "./status.ts";
import { readModuleSecret } from "./module-secrets.ts";

// Sign-ins for a module's connections, held by the kernel: the browser flow (PKCE state single use, 10 minutes, bound
// to its callback path and redirect), the device flow, and the live check. The owner's routes call these; the
// callback needs no session because the vendor sends no cookie, and the state it carries is the binding.

const STATE_MS = 10 * 60_000;
const MAX_DEVICE_MS = 30 * 60_000;
type Decl = NonNullable<LoadedModule["manifest"]["signins"]>[number];
type OAuthDecl = Extract<Extract<Connection["transport"], { kind: "mcp" }>["auth"], { kind: "oauth" }>;
type Shared = { read_only: boolean; desktop: boolean } | undefined;
type Target = { m: LoadedModule; decl: Decl; oauth: OAuthDecl; mcpUrl?: string; headers?: Record<string, string> };

type DeviceState = { state: "pending" | "ok" | "ended"; code?: string; verifyUrl?: string; why?: string; endedAt?: number };
type StartResult = { url: string; route: Route } | { device: { code: string; verifyUrl: string } } | { pair: PairStarted } | { starting: true };
/** An adapter's pairing, or how its on-demand service's start is going: it is not answering yet, or never did. */
type PairState = PairStatus | { state: "starting" | "start_failed"; step?: undefined; account?: undefined; why?: string };
/** A live sign-in check: `waiting` means a carried session is reconnecting or the service is still starting, so retry it. */
type SigninCheck = { ok: true } | { ok: false; problem: string; fix: string; outage?: true; waiting?: true };
export type Signin = {
  // `phone`, for an adapter that links by a code typed in the vendor's app: the number to link.
  start(connection: string, o: { host: string; account?: string; returnTo?: string; paste?: boolean; groups?: string[]; phone?: string }): Promise<StartResult | Refusal>;
  // An adapter's pairing in progress: where it stands (recording the account once it is linked), the two-step password, and abandoning it.
  pairStatus(connection: string): Promise<PairState | Refusal>;
  submit(connection: string, value: string): Promise<{ ok: true } | Refusal>;
  cancel(connection: string): Promise<{ ok: true } | Refusal>;
  // `connection`, when given (the paste way), must be the sign-in's own: a state for another is left unspent.
  // A refusal after the state was found names its `connection`, so the tab can return to that connection's Connect with the reason.
  callback(path: string, query: URLSearchParams, connection?: string): Promise<{ ok: true; connection: string; account: string; returnTo?: string } | (Refusal & { connection?: string; account?: string; returnTo?: string })>;
  // `outage`: the vendor's token endpoint is down; the grant is fine, so no reconnect is asked for. `selfOnly` writes this
  // row alone (a problem recheck proves nothing about borrowers); `timeoutMs` bounds the probe and cuts it off at the deadline.
  check(connection: string, o?: { selfOnly?: true; timeoutMs?: number }): Promise<SigninCheck>;
  status(connection: string, host: string): Promise<Record<string, unknown> | Refusal>;
  // The device sign-in attempt on one account of a connection ("default" is its default account): an ended one stays readable for ENDED_KEPT_MS, so every dialog on that account sees it, then a later Test reads the connection itself.
  device(connection: string, account: string): Promise<{ state: DeviceState["state"]; why?: string } | undefined>;
  // `revoked`: whether the vendor took the revoke (absent when it names no revocation endpoint). The disconnect completes either way.
  /** `account` absent: the main account; "default" is the account so named when one is saved, else the main one. */
  disconnect(connection: string, account?: string): Promise<{ ok: true; revoked?: boolean } | Refusal>;
  /** Makes `account` the connection's main one (calls naming none use it). */
  primary(connection: string, account: string): Promise<{ ok: true } | Refusal>;
  // Every path a vendor may return to: each sign-in's `callback_path`, default `/<id>/callback`.
  callbackPaths(): string[];
  /** Every declared browser sign-in, as a chat may ask the owner to connect one (`connect_request`). */
  offers(): ConnectOffer[];
  /** Whether the connection holds a usable sign-in now (the named account, when one was asked for) with any of `scopes` among its grant; a vendor that records no scopes is taken at its word. */
  holds(connection: string, o?: { account?: string; scopes?: readonly string[] }): Promise<Holding>;
  // What Connect may ask for this connection: `readOnly`, the organisation's read-only shared app is its client in place (no optional scope group is asked), and
  // `granted`, per account, the optional groups its grant already holds (the picker starts from the account being connected), for the grants that record their scopes.
  access(connection: string): Promise<{ readOnly: boolean; granted?: Record<string, string[]>; defaultAccount?: string; /** The saved accounts: what the tile lists when no module reported its own. */ accounts?: string[] }>;
  /**
   * Re-checks every connection that reads signed out but still has a saved account: one that was only expired while the
   * kernel was held refreshes now and reads connected again. A vendor outage is returned in `retry`, for a later pass; a
   * refusal is left for the owner.
   */
  resumeSignins(o?: { only?: string[]; /** Names already checked this pass; added to as each is checked. */ checked?: Set<string> }): Promise<{ resumed: string[]; retry: string[] }>;
  /** Asks each adapter connection still `needs_connect` whether its adapter is signed in already (a carried session): those that are read connected. Returns them. */
  attestAdapters(o?: { checked?: Set<string> }): Promise<string[]>;
  /** The minute pass's recovery: problem rows that worked once, or whose vendor stopped answering, and sign-ins a vendor refused
   *  (it may take them again: an incident of its own refuses good ones) get the normal check again, at most `RECHECK_POOL` at a time,
   *  each within `RECHECK_MS`, backing off while it keeps failing. Returns the names checked. */
  recheckProblems(o?: { skip?: ReadonlySet<string>; now?: number }): Promise<string[]>;
  /** Tells the owner of each vendor that has not answered for a day, once a day. Returns the connections asked about. */
  reportOutages(o: { now: number }): Promise<string[]>;
  stop(): void;
};

// How long an ended device attempt stays readable to the dialogs waiting on it.
const ENDED_KEPT_MS = 10 * 60_000;
// A recheck's own deadline, how many run at once, and the minutes between rechecks of a row that keeps failing.
export const RECHECK_MS = 30_000;
const RECHECK_POOL = 4;
const BACKOFF_MIN = [1, 2, 4, 8, 16, 30];
// What a check says of a vendor that is not answering: AidenHQ retries it, and a reconnect would not help.
const RETRYING = "it is retried by itself; no need to reconnect";
type Bounds = { timeoutMs?: number; signal?: AbortSignal; observedAt?: number; probe?: true };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const words = (err: unknown) => errText(err).slice(0, 300);
const pathOf = (d: Decl) => d.callback_path ?? `/${d.id}/callback`;
// A same-origin path only, so a finished sign-in never sends the browser to another site.
const RETURN_TO = /^\/(?![/\\])[^\s\\]*$/;
const StateRow = z.object({ connection: z.string(), account: z.string(), callback_path: z.string(), redirect_uri: z.string(), verifier: z.string(), client_id: z.string(), token_endpoint: z.string(), issuer: z.string(), binding: z.string(), return_to: z.string().nullable(), live: z.boolean() });
const SavedClient = z.object({ client_id: z.string(), client_secret: z.string().optional(), redirect_uri: z.string(), issuer: z.string() });

export function signins(d: { store: Store; ws: WorkspaceId; vault: Vault; registry: Registry; net: NetPolicy; creds: CredentialStore; board?: URL; pair?: AdapterPairing; probe(connection: string, tool: string, args: unknown, o?: Bounds): Promise<ToolResult>; /** An MCP connection with no probe: whether its server answers its tool list, refused its credential, or did not answer. */ ping?(connection: string, o?: Bounds): Promise<"ok" | "refused" | "unavailable">; shared?(module: string, idSecret: string): Promise<{ read_only: boolean; desktop: boolean } | undefined>; deviceWaitMs?(interval: number): number; /** A module's setting as saved, else its default (an `install`'s `when`). */ setting?(module: string, key: string): unknown; /** Saves a vendor-issued value as the module's secret (an `install`'s `save`). */ saveSecret?(module: string, name: string, value: string): Promise<{ ok: true } | Refusal> }): Signin {
  const net = { net: d.net };
  const devices = new Map<string, DeviceState & { cancel(): void }>();

  const target = (connection: string): Target | Refusal => {
    const r = d.registry.connection(connection);
    if (!r) return refuse("unknown_connection", `no loaded module serves ${connection}`);
    const { module: m, auth } = r;
    const decl = m.manifest.signins?.find((s) => s.connection === connection);
    if (auth.kind === "none" || auth.kind === "pairing") return refuse("no_signin", `${connection} signs in to nothing`);
    if (auth.kind === "credential") return refuse("no_signin", `${connection} signs in through ${auth.credential}: connect that one`);
    if (auth.kind !== "oauth") return refuse("paste", `${connection} connects with a pasted key, not a browser sign-in`);
    if (!decl) return refuse("no_signin", `module ${m.name} declares no sign-in for ${connection}`);
    const mcpUrl = r.transport === "mcp" ? r.endpoint : undefined;
    if (mcpUrl !== undefined && (!URL.canParse(mcpUrl) || hasSettingRef(mcpUrl) || Object.values(r.headers).some(hasSettingRef))) return refuse("not_ready", `${connection} has a setting still to fill in: set it in Settings first`);
    // A host-bound module secret (`secrets:`) goes only to its hosts: it is never a sign-in client's id or secret.
    const spec = auth.client;
    for (const name of spec ? [spec.id_secret, spec.secret_secret] : []) if (name && m.manifest.secrets && Object.hasOwn(m.manifest.secrets, name)) return refuse("bad_client", `${name} is a host-bound secret, not a sign-in client`);
    return { m, decl, oauth: auth, ...(mcpUrl !== undefined ? { mcpUrl, ...(r.decl.transport.kind === "mcp" && r.decl.transport.headers ? { headers: r.headers } : {}) } : {}) };
  };
  const preregistered = (t: Target): Client | undefined => {
    const spec = t.oauth.client;
    // A pasted id overrides the module's public one; a public id still waiting on its setting is no client yet.
    const pasted = spec?.id_secret ? readModuleSecret(d.vault, t.m.name, spec.id_secret) : undefined;
    const id = pasted || (spec?.id && !hasSettingRef(spec.id) ? spec.id : undefined);
    if (!spec || !id) return undefined;
    const secret = spec.secret_secret ? readModuleSecret(d.vault, t.m.name, spec.secret_secret) : undefined;
    return { id, ...(secret ? { secret } : {}) };
  };
  // A registered client per redirect and issuer, so a sign-in in flight keeps its own client's secret.
  const clientPath = (connection: string, redirectUri: string, issuer: string) => `${connectionDir(d.ws, connection)}/_client_${sha256(`${redirectUri} ${issuer}`).slice(0, 16)}.json`;
  const savedClient = (connection: string, redirectUri: string, issuer: string) => {
    const raw = d.vault.get(clientPath(connection, redirectUri, issuer));
    try {
      const r = raw ? SavedClient.safeParse(JSON.parse(raw)) : undefined;
      return r?.success ? r.data : undefined;
    } catch {
      return undefined;
    }
  };
  // No account, or "default", means the connection's default account (or "default" for the first sign-in).
  const accountFor = async (connection: string, account?: string): Promise<string | Refusal> => {
    const c = d.registry.connection(connection)?.decl;
    if (c?.accounts !== "many" && account !== undefined && account !== "default") return refuse("one_account", `${connection} holds one account`);
    const saved = await d.creds.accounts(connection);
    // A saved account literally named "default" (the first sign-in's) is that account even once another is main.
    const name = account === "default" && saved.some((a) => a.account === "default") ? "default" : c?.accounts === "many" && account !== undefined && account !== "default" ? account : (saved.find((a) => a.isDefault)?.account ?? "default");
    return ACCOUNT.test(name) ? name : refuse("bad_account", "an account name is letters, digits, '.', '_' and '-'");
  };
  // The bot install belongs to the main account: a second workspace signs in as the user only, asking no admin to approve the bot.
  // `first`: the sign-in about to save the first account counts as the main one.
  const isDefaultAccount = async (connection: string, account: string, first: boolean) => {
    const saved = await d.creds.accounts(connection);
    return (first && saved.length === 0) || saved.some((a) => a.account === account && a.isDefault);
  };
  // The organisation's shared app, while it is this sign-in's client: a Desktop one takes loopback only, a read-only one asks no optional scopes.
  const sharedOf = async (t: Target) => (t.oauth.client?.id_secret ? d.shared?.(t.m.name, t.oauth.client.id_secret) : undefined);
  // The install rides along only for an https redirect, the module's own client and its `when` setting (Slack refuses bot scopes on localhost).
  const installs = (t: Target, redirectUri: string, shared: Shared) => {
    const when = t.oauth.install?.when;
    return when !== undefined && redirectUri.startsWith("https:") && !shared && Boolean(d.setting?.(t.m.name, when));
  };
  const routeFor = async (t: Target, account: string, host: string, paste: boolean, shared: Shared): Promise<Route> => {
    const client = t.oauth.register === "preregistered" ? preregistered(t) : undefined;
    const { rows } = client
      ? await d.store.pool.query("select origin from core.signin_redirects where workspace_id = $1 and connection = $2 and client_id = $3", [d.ws, t.decl.connection, client.id])
      : { rows: [] };
    const remembered = z.string().optional().parse(rows[0]?.origin);
    const signedBefore = (await d.creds.accounts(t.decl.connection)).some((a) => a.account === account);
    return resolveRoute({
      redirect: shared?.desktop ? "loopback" : redirectOf(t.decl.route, t.oauth.register, d.board, (key) => d.setting?.(t.m.name, key)),
      ...(t.decl.route.named_host ? { namedHost: true } : {}),
      ...(t.decl.route.also_loopback ? { alsoLoopback: true } : {}),
      ...(d.board ? { board: d.board } : {}),
      host,
      ...(remembered ? { remembered } : {}),
      signedBefore,
      paste,
    });
  };
  const tokenFor = (pair: Pair, client: Client, ep: { token: string; issuer: string }) => ({
    ...pair,
    client_id: client.id,
    ...(client.secret ? { client_secret: client.secret } : {}),
    token_endpoint: ep.token,
    issuer: ep.issuer,
  });
  // The endpoint the manifest declares, else the one the vendor's metadata names (RFC 8414); none when it names neither
  // or discovery doesn't answer in time. A client secret goes only where it may go for a token request.
  const revokeAtVendor = async (connection: string, held: StoredToken): Promise<boolean | undefined> => {
    const t = target(connection);
    if ("kind" in t) return undefined;
    // One end-to-end deadline, under the listener's 10 s idle timeout: discovery and the revoke share it.
    const until = Date.now() + 7000;
    const declared = t.oauth.endpoints?.revoke;
    // A declared endpoint serves only a grant issued by the host of the manifest's current token endpoint (Slack's grants from
    // before its move to oauth.v2.access too); a discovered one must be on the issuer the token came from. A grant from another
    // provider's configuration is never sent anywhere.
    const sameHost = (a?: string, b?: string) => !!a && !!b && URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;
    if (declared && !sameHost(held.token_endpoint, t.oauth.endpoints?.token)) return undefined;
    const found = declared ?? (await within(discoverFor(t).then((e) => e.revoke), 7000).catch(() => undefined));
    if (!found || (!declared && (!held.issuer || !URL.canParse(held.issuer) || new URL(found).origin !== new URL(held.issuer).origin))) return undefined;
    const { client_secret: secret, ...bare } = held;
    const sendSecret = secret !== undefined && (declared !== undefined || secretMayGo(t, { id: held.client_id ?? "", secret }, found));
    return revoke(net, sendSecret ? held : bare, found, Math.max(1000, until - Date.now()));
  };
  const scopesOf = (t: Target, groups: string[] | undefined, shared: Shared) => {
    const optional = t.oauth.scopes.optional ?? {};
    // Optional scopes are opt-in: a Connect that names no group asks for the always scopes and each group named for a module that is
    // on and requires this connection's module (github's `ci: [admin:org]` while the ci module runs its runners), and
    // a read-only shared app gets no group.
    const on = (g: string) => d.registry.modules.get(g)?.manifest.requires?.includes(t.m.name) === true;
    const picked = shared?.read_only ? [] : (groups ?? Object.keys(optional).filter(on));
    return [...new Set([...t.oauth.scopes.always, ...picked.flatMap((g) => optional[g] ?? [])])];
  };
  const discoverFor = (t: Target) => discover(net, { ...(t.mcpUrl ? { mcpUrl: t.mcpUrl } : {}), ...(t.headers ? { headers: t.headers } : {}), resource: t.oauth.resource !== false, ...(t.oauth.endpoints ? { endpoints: t.oauth.endpoints } : {}) });
  // The owner's client secret goes only to a token endpoint the manifest names: its fixed endpoint, or a discovered
  // one on the MCP server's host or a host the connection declares, never wherever remote metadata points.
  const secretMayGo = (t: Target, client: Client, tokenEndpoint: string) => {
    // A dynamically registered client's secret came from that same authorization server, so it goes back there.
    if (!client.secret || t.oauth.register !== "preregistered") return true;
    // A fixed endpoint is the only one: a sign-in started before it changed never sends the secret to the old one.
    if (t.oauth.endpoints) return tokenEndpoint === t.oauth.endpoints.token;
    const u = new URL(tokenEndpoint);
    const hosts = [...(t.mcpUrl ? [new URL(t.mcpUrl).host] : []), ...(t.m.manifest.connections?.[t.decl.connection]?.hosts ?? [])];
    return hosts.some((h) => hostMatches(h, u.hostname, u.port));
  };
  // An adapter connection links by its adapter's pairing (`aidenhq_pair_*`): the kernel relays, the adapter holds the vendor's session.
  const adapterPair = (connection: string): { decl: Decl; pair: AdapterPairing } | Refusal => {
    const r = d.registry.connection(connection);
    if (r?.transport !== "adapter") return refuse("no_pairing", `${connection} is not linked by pairing`);
    const m = r.module;
    const decl = m.manifest.signins?.find((s) => s.connection === connection);
    if (!decl) return refuse("no_signin", `module ${m.name} declares no sign-in for ${connection}`);
    return d.pair ? { decl, pair: d.pair } : refuse("not_wired", `${connection}'s adapter isn't placed on this install`);
  };
  const isAdapter = (connection: string) => d.registry.connection(connection)?.transport === "adapter";
  // The adapter connections the owner is pairing now: the link that lands is their sign-in, never an adapter back by itself.
  const pairing = new Set<string>();
  const linkedBy = (connection: string) => (pairing.delete(connection) ? { signin: {} } : {});
  const setProblem = (connection: string, problem: string, observedAt: number) => d.store.tx((tx) => reportStatus(tx, d.ws, connection, { status: "problem", problem, observedAt }));
  // Whether anything here can prove a row healthy again: its probe, an MCP server's tool list, an adapter's pairing, or (for
  // a problem that is not an outage) a sign-in's saved credential, as before. A worker with no probe, an unprobed route with
  // no sign-in (the App-only github_approve), or a borrow has no such proof: reporting it connected would clear a problem the
  // module raised (and, for a borrow, rows this check never observed). An outage of one heals on its next real call.
  const provable = (name: string, outage: boolean): boolean => {
    const conn = d.registry.connection(name);
    if (!conn) return false;
    const { decl: c, auth } = conn;
    if (c.health || c.transport.kind === "mcp" || c.transport.kind === "adapter") return true;
    return outage ? c.transport.kind === "http" : auth.kind !== "none" && auth.kind !== "credential";
  };
  // An HTTP connection with no probe of its own, read as its vendor not answering: any answer from its address, whatever it says, ends
  // that outage and nothing else, since it is sent without the credential.
  const backUp = async ({ name, decl, endpoint, timeoutMs }: ResolvedConnection, b: Bounds & { observedAt: number }): Promise<boolean> => {
    if (decl.transport.kind !== "http" || decl.health || !endpoint || !URL.canParse(endpoint)) return false;
    if (!(await d.store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2 and outage_since is not null", [d.ws, name])).rowCount) return false;
    const r = await d.net.request(new URL(endpoint), { method: "HEAD", headers: {}, timeoutMs: b.timeoutMs ?? timeoutMs, maxBytes: 1024, ...(b.signal ? { signal: b.signal } : {}) }).catch(() => undefined);
    if (r === undefined || healthOf(r.status) === "unavailable") return false;
    await d.creds.observe(name, "ok", b.observedAt, "it answered");
    return (await d.store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'connected'", [d.ws, name])).rowCount === 1;
  };

  const startDevice = async (t: Target, account: string, groups?: string[]): Promise<StartResult | Refusal> => {
    const connection = t.decl.connection;
    // A device client is always the owner's own (its id and secret from the vault), never a registered one.
    if (t.oauth.register !== "preregistered") return refuse("bad_client", `${connection}'s device sign-in needs register: preregistered`);
    const client = preregistered(t);
    if (!client) return refuse("no_client", `${connection}'s sign-in isn't configured yet: add its client id on the setup page`);
    // Registered before any vendor call, so a disconnect while the code is still coming cancels this run too.
    const key = `${connection}/${account}`;
    devices.get(key)?.cancel();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run: DeviceState & { cancel(): void } = {
      state: "pending",
      cancel: () => {
        cancelled = true;
        clearTimeout(timer);
      },
    };
    devices.set(key, run);
    const begun = await (async () => {
      const ep = await discoverFor(t);
      if (!ep.device) return refuse("no_device", `${connection}'s vendor publishes no device sign-in endpoint`);
      if (!secretMayGo(t, client, ep.token)) return refuse("token_host", `${connection}'s token endpoint ${new URL(ep.token).host} is not one of its hosts`);
      const s = await deviceStart(net, ep.device, client.id, scopesOf(t, groups, await sharedOf(t)));
      return cancelled ? refuse("cancelled", `${connection} was disconnected while the sign-in started`) : { ep, s };
    })().catch((err: unknown) => {
      if (devices.get(key) === run) devices.delete(key);
      if (err instanceof SignInError) return refuse("vendor", words(err));
      throw err;
    });
    if ("kind" in begun) {
      if (devices.get(key) === run) devices.delete(key);
      return begun;
    }
    const { ep, s } = begun;
    // The destinations consent was asked for: a token never lands for ones that changed while the code was pending.
    const asked = JSON.stringify(d.creds.binding(connection));
    Object.assign(run, { code: s.userCode, verifyUrl: s.verifyUrl });
    const ends = Date.now() + Math.min(s.expiresIn * 1000, MAX_DEVICE_MS);
    let interval = s.interval;
    const end = (why: string) => Object.assign(run, { state: "ended", why, endedAt: Date.now() });
    const tick = async () => {
      if (cancelled) return;
      if (Date.now() >= ends) return end("the code expired before it was entered");
      const p = await devicePoll(net, ep.token, s.deviceCode, client);
      if (cancelled) return;
      if (p.kind === "ended") return end(p.why);
      if (p.kind === "done") {
        // Checked again under the account's lock: a disconnect that landed meanwhile wins.
        await d.creds.put(connection, account, tokenFor(p.pair, client, ep), async () => !cancelled && JSON.stringify(d.creds.binding(connection)) === asked).then((saved) => (saved ? Object.assign(run, { state: "ok" }) : end("disconnected, or its destination changed: connect again")), (err: unknown) => end(words(err)));
        return;
      }
      if (p.kind === "slow_down") interval += 5;
      timer = setTimeout(() => void tick(), d.deviceWaitMs?.(interval) ?? interval * 1000);
    };
    timer = setTimeout(() => void tick(), d.deviceWaitMs?.(interval) ?? interval * 1000);
    return { device: { code: s.userCode, verifyUrl: s.verifyUrl } };
  };

  const redeem: Signin["callback"] = async (path, query, expected) => {
    const state = query.get("state");
    if (!state) return refuse("bad_callback", "the sign-in answer carries no state");
    // Spent before anything else, whatever the answer says: a state never redeems twice. The row stays until the
    // grant is saved, so a disconnect meanwhile (which deletes it) stops the save.
    const { rows } = await d.store.pool.query(
      `update core.signin_states set used_at = now() where workspace_id = $1 and state_hash = $2 and used_at is null and ($3::text is null or connection = $3)
       returning connection, account, callback_path, redirect_uri, verifier, client_id, token_endpoint, issuer, binding, return_to, (expires_at > now()) as live`,
      [d.ws, sha256(state), expected ?? null],
    );
    const row = rows[0] === undefined ? undefined : StateRow.parse(rows[0]);
    const spend = (tx?: Tx) => (tx ?? d.store.pool).query("delete from core.signin_states where workspace_id = $1 and state_hash = $2", [d.ws, sha256(state)]);
    if (row && (!row.live || row.callback_path !== path)) await spend();
    if (!row) return refuse("expired", "this sign-in link expired or was already used; start again from the board");
    const lost = (code: string, why: string) => ({ ...refuse(code, why), connection: row.connection, account: row.account, ...(row.return_to ? { returnTo: row.return_to } : {}) });
    if (!row.live || row.callback_path !== path) return lost("expired", "this sign-in link expired or was already used; start again from the board");
    const vendorError = query.get("error");
    if (vendorError || !query.get("code")) await spend();
    if (vendorError) return lost("denied", `the vendor refused the sign-in: ${vendorError.slice(0, 100)}`);
    const code = query.get("code");
    if (!code) return lost("bad_callback", "the sign-in answer carries no code");
    const t = target(row.connection);
    if ("kind" in t) {
      await spend();
      return { ...t, connection: row.connection };
    }
    // RFC 9207: an `iss` the vendor returns names the server that answered; another one is a mix-up and spends the state.
    // Only a discovered issuer is compared: fixed endpoints carry a synthetic one (their origin).
    const iss = query.get("iss");
    if (iss !== null && !t.oauth.endpoints && !sameIssuer(iss, row.issuer)) {
      await spend();
      return lost("bad_callback", "the sign-in answer came from another server than the one it started with; start again from the board");
    }
    // The grant is for the destination the sign-in started with: one that changed since is refused, never relabelled.
    if (!d.creds.bindingMatches(row.connection, row.binding)) {
      await spend();
      return lost("changed", `${row.connection}'s address changed since this sign-in started; start again from the board`);
    }
    const pre = t.oauth.register === "preregistered" ? preregistered(t) : undefined;
    // A client-bound grant is for the app configured now: a tab opened for the app the owner has since replaced never saves over the new one.
    // Checked again as the grant is saved: the owner may have replaced the app while the token exchange was in flight.
    const replaced = () => {
      const now = t.oauth.client_bound === true && t.oauth.register === "preregistered" ? preregistered(t) : undefined;
      return now !== undefined && now.id !== row.client_id;
    };
    if (replaced()) {
      await spend();
      return lost("changed", `${row.connection}'s sign-in app changed since this sign-in started; start again from the board`);
    }
    const dyn = savedClient(row.connection, row.redirect_uri, row.issuer);
    const secret = pre?.id === row.client_id ? pre.secret : dyn?.client_id === row.client_id ? dyn.client_secret : undefined;
    const client: Client = { id: row.client_id, ...(secret ? { secret } : {}) };
    if (!secretMayGo(t, client, row.token_endpoint)) {
      await spend();
      return lost("token_host", `${row.connection}'s token endpoint is not one of its hosts`);
    }
    const resource = d.creds.binding(row.connection).resource;
    let pair: Pair;
    let answer: Record<string, unknown> = {};
    try {
      pair = await exchange(net, row.token_endpoint, { code, verifier: row.verifier, redirectUri: row.redirect_uri, client, ...(resource ? { resource } : {}), ...(t.oauth.token_in ? { tokenIn: t.oauth.token_in } : {}), answer: (raw) => (answer = raw) });
    } catch (err) {
      await spend();
      return lost("vendor", `the vendor refused the sign-in: ${words(err)}`);
    }
    const saved = await d.creds.put(row.connection, row.account, tokenFor(pair, client, { token: row.token_endpoint, issuer: row.issuer }), async (tx) => d.creds.bindingMatches(row.connection, row.binding) && !replaced() && (await spend(tx)).rowCount === 1);
    if (!saved) return lost("disconnected", `${row.connection} was disconnected or its address changed while this sign-in finished; connect again from the board`);
    await d.store.pool.query(
      `insert into core.signin_redirects (workspace_id, connection, client_id, origin) values ($1, $2, $3, $4)
       on conflict (workspace_id, connection, client_id) do update set origin = excluded.origin, landed_at = now()`,
      [d.ws, row.connection, row.client_id, new URL(row.redirect_uri).origin],
    );
    // What the install added (Slack's bot token) belongs to the default account only: a second workspace never replaces it.
    const installed = (await isDefaultAccount(row.connection, row.account, false)) && !replaced() && installs(t, row.redirect_uri, await sharedOf(t));
    for (const [at, secret] of installed ? Object.entries(t.oauth.install?.save ?? {}) : []) {
      const value = pointerGet(answer, at);
      if (typeof value !== "string" || !value) continue;
      try {
        const r = await d.saveSecret?.(t.m.name, secret, value);
        if (r && "kind" in r) log("error", "signin", `${row.connection} could not save ${secret}: ${r.why}`);
      } catch (err) {
        log("error", "signin", `${row.connection} could not save ${secret}`, err);
      }
    }
    return { ok: true, connection: row.connection, account: row.account, ...(row.return_to ? { returnTo: row.return_to } : {}) };
  };

  // Whether any service waits on this connection: its own adapter, or one of the module's `services`.
  const onDemand = (connection: string) => {
    const m = d.registry.connection(connection)?.module.manifest;
    return m !== undefined && onDemandServices(m).some((s) => "connection" in s.needs && s.needs.connection === connection);
  };
  // The owner's press: an on-demand service for this connection is placed from here on (host apply).
  const askSetup = (connection: string) =>
    d.store.tx(async (tx) => {
      await tx.query("update core.connections set setup_started_at = now(), setup_problem = null where workspace_id = $1 and name = $2", [d.ws, connection]);
      await tx.query("select pg_notify('core_settings', $1)", [d.ws]);
    });
  // A setup abandoned before anything linked leaves nothing to run its service for.
  const dropSetup = (connection: string) =>
    d.store.tx(async (tx) => {
      const r = await tx.query("update core.connections set setup_started_at = null, setup_problem = null where workspace_id = $1 and name = $2 and last_ok_at is null and (setup_started_at is not null or setup_problem is not null)", [d.ws, connection]);
      if (r.rowCount) await tx.query("select pg_notify('core_settings', $1)", [d.ws]);
    });
  // What an adapter that is not answering means after a press: still starting, or the start failed. Undefined with no press to answer.
  const startState = async (connection: string): Promise<PairState | undefined> => {
    const { rows } = await d.store.pool.query(
      `select setup_problem as problem, coalesce(setup_started_at > now() - interval '2 minutes', false) as fresh
         from core.connections where workspace_id = $1 and name = $2 and (setup_started_at is not null or setup_problem is not null)`,
      [d.ws, connection],
    );
    if (!rows[0]) return undefined;
    const { problem, fresh } = z.object({ problem: z.string().nullable(), fresh: z.boolean() }).parse(rows[0]);
    return fresh ? { state: "starting" } : { state: "start_failed", why: problem ? `It didn't start: ${problem}` : "It didn't start within 2 minutes." };
  };

  const pairStatus: Signin["pairStatus"] = async (connection) => {
    const a = adapterPair(connection);
    if ("kind" in a) return a;
    const observedAt = Date.now();
    const r = await a.pair.status(connection);
    if ("kind" in r && r.code === "adapter_unreachable" && onDemand(connection)) return (await startState(connection)) ?? r;
    // The account the adapter signs writes for is the one the connection records: a writes' account binding reads the same name.
    if ("state" in r && r.state === "linked" && r.account) {
      const account = r.account;
      await d.store.tx((tx) => reportStatus(tx, d.ws, connection, { status: "connected", account, observedAt, ...linkedBy(connection) }));
    }
    return r;
  };

  // One connection's live check. Its writes carry when the check began, so a newer sign-in or check is never overwritten.
  // `selfOnly` (a problem recheck) writes this row alone: it proves nothing about the rows that borrow the sign-in.
  // `bounds`: the recheck's own deadline and end, which reach the probe's request.
  const checkConnection = (connection: string, o: { selfOnly?: true; bounds?: Bounds } = {}): Promise<SigninCheck> => asCheck(d.ws, connection, () => checked(connection, o));
  const checked = async (connection: string, o: { selfOnly?: true; bounds?: Bounds }): Promise<SigninCheck> => {
    const observedAt = Date.now();
    const only = o.selfOnly ? { selfOnly: true as const } : {};
    const r = d.registry.connection(connection);
    if (!r) return { ok: false, problem: `no loaded module serves ${connection}`, fix: "install or enable the module that provides it" };
    const { decl: c, auth } = r;
    // A pairing is the adapter's to prove, and it proves it by its own pairing status (never through the gated health read: a
    // carried session starts `needs_connect`, which that read refuses, so it could never be proven). Signed in means connected.
    if (c.transport.kind === "adapter") {
      const a = adapterPair(connection);
      if ("kind" in a) return { ok: false, problem: `${connection}'s pairing can't be verified until its adapter attests it`, fix: "pair it from its setup page" };
      // A link that held and can't be proven now reads as not working; one never made is not a failure.
      const downgradeHeld = (problem: string, reason: Reason) =>
        d.store.tx(async (tx) => {
          const held = await tx.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'connected' for update", [d.ws, connection]);
          if (held.rowCount) await reportStatus(tx, d.ws, connection, { status: "problem", problem, observedAt, reason });
        });
      const r = await a.pair.status(connection);
      if ("kind" in r) {
        // A placed adapter that is not answering is an outage; one never placed will not answer on its own.
        if (r.code === "adapter_unreachable") return { ok: false, waiting: true, problem: `${connection}'s adapter is not answering`, fix: "wait for it to come back, or restart it" };
        if (r.code === "no_adapter") {
          const problem = `${connection}'s adapter is not placed on this install`;
          await downgradeHeld(problem, "module_down");
          return { ok: false, problem, fix: "install or enable the module that provides it" };
        }
        const problem = `${connection}'s pairing can't be verified until its adapter attests it`;
        await downgradeHeld(problem, "check_failed");
        return { ok: false, problem, fix: "pair it from its setup page" };
      }
      if (r.state === "linked" && r.account) {
        const account = r.account;
        // `at` is this check's own observation start, so its health result below is not read as older than its own attestation.
        await d.store.tx((tx) => reportStatus(tx, d.ws, connection, { status: "connected", account, at: new Date(observedAt), observedAt, ...linkedBy(connection) }));
        // Attested: the connection's own health read is no longer refused, and still has to pass.
        if (c.health) {
          const h = await d.probe(connection, c.health.tool, c.health.args ?? {});
          if (h.kind === "failed" || h.kind === "refused") {
            const problem = `${c.health.tool} failed: ${(h.kind === "failed" ? h.error : h.why).slice(0, 300)}`;
            await setProblem(connection, problem, observedAt);
            return { ok: false, problem, fix: "pair it from its setup page" };
          }
        }
        return { ok: true };
      }
      if (r.state === "waiting") {
        // A pairing step waits for the owner; only a step-less wait is the adapter resuming a carried session by itself.
        if (r.step) return { ok: false, problem: `${connection} is waiting for its sign-in step`, fix: "finish or cancel the sign-in on its setup page" };
        return { ok: false, waiting: true, problem: `${connection}'s adapter is reconnecting`, fix: "wait for it to reconnect" };
      }
      const problem = r.state === "failed" && r.why ? `${connection}'s adapter is not signed in: ${r.why}` : `${connection}'s pairing can't be verified until its adapter attests it`;
      // The adapter answers and holds no link: only pairing it again helps.
      await downgradeHeld(problem, "unauthorized");
      return { ok: false, problem, fix: "pair it from its setup page" };
    }
    if (auth.kind !== "none") {
      let cred;
      try {
        // A secret map has no default entry to ask for: its connection is signed in while the map holds an entry.
        cred = auth.kind === "secret_map" ? (await d.creds.accounts(connection))[0] : await d.creds.get(connection);
      } catch (err) {
        // An outage is not a sign-out: the refresh recorded it, and the row is never marked `needs_connect` (the grant is fine).
        if (err instanceof SignInUnavailable) return { ok: false, problem: err.message, fix: RETRYING, outage: true };
        throw err;
      }
      if (!cred) {
        await d.creds.setStatus(connection, "needs_connect", undefined, { observedAt, reason: "unauthorized", ...only });
        return { ok: false, problem: `${connection} is not connected`, fix: `connect it on ${CONNECTIONS_PAGE}` };
      }
    }
    // The proof the vendor answers: its probe (a tool-level error is an answer), or an unprobed MCP server's tool list. What the
    // exchange showed was recorded where it was made, so a failure here only reads the row back.
    // The probe's start orders everything below: its own exchange, and this check's report of it.
    const probeAt = Date.now();
    const bounds = { ...o.bounds, observedAt: probeAt };
    const probed = c.health ? await d.probe(connection, c.health.tool, c.health.args ?? {}, { ...bounds, probe: true }) : undefined;
    const pinged = c.health ? undefined : c.transport.kind === "mcp" && d.ping ? await d.ping(connection, bounds) : undefined;
    if (!probed && !pinged && (await backUp(r, bounds))) return { ok: true };
    const answered = probed ? probed.kind === "ok" || (probed.kind === "failed" && probed.answered) : pinged === "ok";
    // A bounded check cut off at its deadline has no answer: retry it rather than read the cut-off as the vendor's failure.
    if (!answered && (o.bounds?.signal?.aborted === true || (o.bounds?.timeoutMs !== undefined && Date.now() - probeAt >= o.bounds.timeoutMs))) {
      return { ok: false, problem: `${connection} did not answer within the check's deadline`, fix: RETRYING, waiting: true };
    }
    if (!answered) {
      const { rows } = await d.store.pool.query("select status, problem, outage_since from core.connections where workspace_id = $1 and name = $2", [d.ws, connection]);
      const row = rows[0];
      if (row?.status === "needs_connect") {
        // Only a refused credential asks the owner to reconnect; an unanswered or local probe waits for another check.
        const refused = (probed?.kind === "failed" && probed.unauthorized === true) || pinged === "refused";
        if (refused) return { ok: false, problem: typeof row.problem === "string" ? row.problem : `${connection} is not connected`, fix: `reconnect it on ${CONNECTIONS_PAGE}` };
        if (pinged === "unavailable" || (probed?.kind === "failed" && !probed.answered && hasUnavailableBlip(d.ws, connection, probeAt))) {
          return { ok: false, problem: typeof row.problem === "string" ? row.problem : `${connection} is not answering`, fix: RETRYING, outage: true };
        }
        return { ok: false, problem: typeof row.problem === "string" ? row.problem : `${connection} is not connected`, fix: "it is checked again by itself", waiting: true };
      }
      // A vendor not answering, or a row whose outage no probe can disprove: a saved credential is never proof it is back.
      if (row?.outage_since) return { ok: false, problem: typeof row.problem === "string" ? row.problem : `${connection} is not answering`, fix: RETRYING, outage: true };
      if (pinged !== undefined) return { ok: false, problem: `${connection} did not list its tools`, fix: "it is checked again by itself" };
      if (probed !== undefined) {
        const why = probed.kind === "failed" ? probed.error : probed.kind === "refused" ? probed.why : "no answer";
        const problem = `${c.health?.tool ?? "its probe"} failed: ${why.slice(0, 300)}`;
        // Refused here (a drifted tool, its own arguments, no reader wired) says nothing of the vendor: nothing is written.
        // An unanswered probe that was counted as the vendor not answering is `reportHealth`'s, after a second one in a row; a local failure (nothing counted) is written here.
        if (probed.kind === "failed" && !probed.answered && hasUnavailableBlip(d.ws, connection, probeAt)) return { ok: false, problem, fix: "it is checked again by itself" };
        if (probed.kind !== "refused") await setProblem(connection, problem, probeAt);
        return { ok: false, problem, fix: "it is checked again by itself" };
      }
      // A problem the module raised is not disproved here when this check has nothing that can prove the connection healthy.
      if (row?.status === "problem" && !provable(connection, false)) {
        return { ok: false, problem: typeof row.problem === "string" ? row.problem : `${connection} is not working`, fix: "its module clears this when it works again" };
      }
    }
    await d.creds.setStatus(connection, "connected", undefined, { observedAt: probeAt, keepOutages: true, ...only });
    return { ok: true };
  };
  // One check within `timeoutMs`: the probe gets the deadline and an abort at it.
  const boundedCheck = (connection: string, timeoutMs: number, o: { selfOnly?: true } = {}): Promise<SigninCheck> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    return checkConnection(connection, { ...(o.selfOnly ? { selfOnly: true } : {}), bounds: { timeoutMs, signal: ctrl.signal } }).finally(() => clearTimeout(timer));
  };

  // Rechecks back off per connection while they keep failing: the minutes until the next, by how many failed in a row.
  const backoff = new Map<string, { step: number; next: number }>();

  return {
    async start(connection, o) {
      if (isAdapter(connection)) {
        const a = adapterPair(connection);
        if ("kind" in a) return a;
        if (o.account !== undefined && o.account !== "default") return refuse("one_account", `${connection} holds one account`);
        if (o.phone && !a.decl.phone) return refuse("no_phone", `${connection} links by QR code only`);
        if (onDemand(connection)) await askSetup(connection);
        // A link finished after the Board stopped asking (a closed tab) is recorded now, not refused as "already signed in".
        const now = await pairStatus(connection);
        if ("state" in now && now.state === "linked") return refuse("already_linked", `${connection} is linked already${now.account ? ` as ${now.account}` : ""}`);
        // The Board's polling follows a start, and tells one that failed.
        if ("state" in now && (now.state === "starting" || now.state === "start_failed")) return { starting: true };
        const r = await a.pair.start(connection, o.phone ? { phone: o.phone } : {});
        if (r.kind === "refused") return r;
        pairing.add(connection);
        return { pair: r };
      }
      const t = target(connection);
      if ("kind" in t) return t;
      await askSetup(connection);
      const account = await accountFor(connection, o.account);
      if (typeof account !== "string") return account;
      if (o.returnTo !== undefined && !RETURN_TO.test(o.returnTo)) return refuse("bad_return", "return_to is a path on this board");
      try {
        if (t.oauth.device) return await startDevice(t, account, o.groups);
        // One snapshot of the shared app for the redirect and the scopes, so a switch of organisation mid-start can't split them.
        const shared = await sharedOf(t);
        const route = await routeFor(t, account, o.host, o.paste === true, shared);
        if (route.via === "none" || !route.origin) return refuse("no_route", route.why);
        const redirectUri = route.origin + pathOf(t.decl);
        const ep = await discoverFor(t);
        let client: Client | undefined;
        if (t.oauth.register === "preregistered") {
          client = preregistered(t);
          if (!client) return refuse("no_client", `${connection}'s client isn't set up: add its client id (and secret) on the setup page`);
          if (!secretMayGo(t, client, ep.token)) return refuse("token_host", `${connection}'s token endpoint ${new URL(ep.token).host} is not one of its hosts: declare it under the connection's hosts, or fix its endpoints`);
        } else {
          const saved = savedClient(connection, redirectUri, ep.issuer);
          if (saved) client = { id: saved.client_id, ...(saved.client_secret ? { secret: saved.client_secret } : {}) };
          else {
            client = await register(net, ep, redirectUri);
            await d.vault.put(clientPath(connection, redirectUri, ep.issuer), JSON.stringify({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), redirect_uri: redirectUri, issuer: ep.issuer }));
          }
        }
        const resource = d.creds.binding(connection).resource;
        const install = installs(t, redirectUri, shared) && (await isDefaultAccount(connection, account, true));
        const p = await authorize(ep, {
          client: client.id,
          redirectUri,
          ...(resource ? { resource } : {}),
          scopes: scopesOf(t, o.groups, shared),
          ...(t.oauth.scope_separator ? { separator: t.oauth.scope_separator } : {}),
          ...(t.oauth.scope_param ? { scopeParam: t.oauth.scope_param } : {}),
          params: { ...t.oauth.authorize_params, ...(install ? t.oauth.install?.params : {}) },
        });
        await d.store.pool.query(
          `with gone as (delete from core.signin_states where workspace_id = $1 and expires_at < now() and (used_at is null or used_at < now() - interval '5 minutes'))
           insert into core.signin_states (workspace_id, state_hash, connection, account, callback_path, redirect_uri, verifier, client_id, token_endpoint, issuer, binding, return_to, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13))`,
          [d.ws, sha256(p.state), connection, account, pathOf(t.decl), redirectUri, p.verifier, client.id, ep.token, ep.issuer, JSON.stringify(d.creds.binding(connection)), o.returnTo ?? null, STATE_MS / 1000],
        );
        return { url: p.url, route };
      } catch (err) {
        if (err instanceof SignInError) return refuse("vendor", words(err));
        throw err;
      }
    },

    async callback(path, query, expected) {
      const r = await redeem(path, query, expected);
      // Said as a fact once the state named its connection: a chat waiting on this sign-in shows why it did not finish.
      const connection = "kind" in r ? r.connection : undefined;
      if ("kind" in r && connection)
        await d.store.tx(async (tx) => {
          const why = r.why.slice(0, 400);
          // The event first: it takes the log's head, which every other writer of a wait row holds before its row.
          await append(tx, d.ws, { source: "connections", sourceId: `${connection}:signin_failed:${randomUUID()}`, kind: "connection.signin_failed", actor: { kind: "system" }, body: { connection, account: r.account, why } });
          await signinFailed(tx, d.ws, { connection, account: r.account, why });
        });
      return r;
    },

    offers: () =>
      [...d.registry.modules.values()].flatMap((m) =>
        (m.manifest.signins ?? []).flatMap((s) => {
          const auth = d.registry.connection(s.connection)?.auth;
          if (auth?.kind !== "oauth") return [];
          // A vendor that registers no client by itself needs the app the setup flow makes (or an organisation's) before Connect works.
          const t = target(s.connection);
          const bare = !("kind" in t) && t.oauth.register === "preregistered" && !preregistered(t);
          const setup = !m.manifest.setup_flows?.length ? "none" : bare ? "needed" : "done";
          return [{ connection: s.connection, module: m.name, label: m.manifest.title, setup, groups: auth.scopes.optional ?? {}, ...(s.access ? { access: s.access } : {}) } satisfies ConnectOffer];
        }),
      ),

    async holds(connection, o = {}) {
      if (o.account !== undefined) {
        if (!(await d.creds.accounts(connection)).some((a) => a.account === o.account) || (await d.creds.unbound(connection, o.account))) return "none";
      } else {
        const { rows } = await d.store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'connected'", [d.ws, connection]);
        if (!rows.length) return "none";
      }
      const granted = o.scopes?.length ? await d.creds.grantedScopes(connection, o.account) : undefined;
      const has = (x: string) => granted?.some((s) => s === x || s.endsWith(`/${x}`));
      return granted && !o.scopes?.some(has) ? "no_access" : "held";
    },

    pairStatus,

    async submit(connection, value) {
      const a = adapterPair(connection);
      return "kind" in a ? a : a.pair.submit(connection, value);
    },

    async cancel(connection) {
      // A browser sign-in's device code: stop waiting for it, so approving it later saves nothing.
      if (!isAdapter(connection)) {
        for (const [key, run] of devices) if (key.startsWith(`${connection}/`)) (run.cancel(), devices.delete(key));
        await dropSetup(connection);
        return { ok: true };
      }
      const a = adapterPair(connection);
      if ("kind" in a) return a;
      const r = await a.pair.cancel(connection);
      if (!onDemand(connection)) return (pairing.delete(connection), r);
      // A link that had just landed is recorded first, and kept.
      await pairStatus(connection);
      pairing.delete(connection);
      await dropSetup(connection);
      return "kind" in r && r.code === "adapter_unreachable" ? { ok: true } : r;
    },

    check: (connection, o) => (o?.timeoutMs !== undefined ? boundedCheck(connection, o.timeoutMs, o) : checkConnection(connection, o?.selfOnly ? { selfOnly: true } : {})),

    async device(connection, account) {
      const now = Date.now();
      for (const [k, v] of devices) if (v.endedAt !== undefined && now - v.endedAt > ENDED_KEPT_MS) devices.delete(k);
      const name = await accountFor(connection, account);
      const attempt = typeof name === "string" ? devices.get(`${connection}/${name}`) : undefined;
      return attempt ? { state: attempt.state, ...(attempt.why ? { why: attempt.why } : {}) } : undefined;
    },

    async status(connection, host) {
      const { rows } = await d.store.pool.query("select status, problem from core.connections where workspace_id = $1 and name = $2", [d.ws, connection]);
      if (!rows[0]) return refuse("unknown_connection", `no connection ${connection}`);
      // A destination changed since sign-in leaves the default token unsendable: show it, without refreshing anything.
      // Read-only: a reconnect racing this request is never downgraded by it.
      const stored = z.string().parse(rows[0].status);
      const status = stored === "connected" && (await d.creds.unbound(connection)) ? "needs_connect" : stored;
      const t = target(connection);
      const accounts = await d.creds.accounts(connection);
      // An adapter's pairing is read live and recorded nowhere here: only `pairStatus`, which the Board polls, records a link.
      const pair = isAdapter(connection) && d.pair ? await d.pair.status(connection) : undefined;
      const signin = "kind" in t ? undefined : await (async () => {
        if (t.oauth.device) return { id: t.decl.id, device: true };
        const route = await routeFor(t, "default", host, false, await sharedOf(t));
        return { id: t.decl.id, callback_path: pathOf(t.decl), via: route.via, why: route.why, ...(route.origin ? { redirect: route.origin + pathOf(t.decl) } : {}) };
      })();
      const devicesNow = [...devices].filter(([k]) => k.startsWith(`${connection}/`)).map(([k, v]) => ({ account: k.slice(connection.length + 1), state: v.state, ...(v.why ? { why: v.why } : {}) }));
      return { status, problem: rows[0].problem, accounts, ...(pair && "state" in pair ? { pair } : {}), ...(signin ? { signin } : {}), ...(devicesNow.length ? { devices: devicesNow } : {}) };
    },

    async primary(connection, account) {
      if (!d.registry.connection(connection)) return refuse("unknown_connection", `no loaded module serves ${connection}`);
      if (!(await d.creds.setDefault(connection, account))) return refuse("unknown_account", `${connection} has no account ${account}`);
      // The status follows the new main account: a healthy backup clears the reconnect the lapsed one raised, and the reverse.
      // A refresh can take a while: the status is set only if this account is still the main one when it lands.
      const observedAt = Date.now();
      try {
        const cred = await d.creds.get(connection);
        const still = (await d.creds.accounts(connection)).find((a) => a.isDefault)?.account === account;
        if (still) await d.creds.setStatus(connection, cred ? "connected" : "needs_connect", undefined, { observedAt });
      } catch (err) {
        if (!(err instanceof SignInUnavailable)) throw err;
      }
      return { ok: true };
    },

    async disconnect(connection, which) {
      const conn = d.registry.connection(connection);
      if (!conn) return refuse("unknown_connection", `no loaded module serves ${connection}`);
      if (isAdapter(connection)) {
        const a = adapterPair(connection);
        if ("kind" in a) return a;
        // Signed out at the vendor first: a link the adapter could not end stays recorded, so the owner sees it and tries again.
        const r = await a.pair.unpair(connection);
        if ("kind" in r) return r;
        await d.store.tx((tx) => reportStatus(tx, d.ws, connection, { status: "needs_connect", account: null, forget: true }));
        return { ok: true };
      }
      if (conn.auth.kind === "credential") return refuse("no_signin", `${connection} signs in through ${conn.auth.credential}: disconnect that one`);
      if (conn.auth.kind === "secret_map") return refuse("no_signin", `${connection} has no sign-in: remove its entry from its secret map`);
      const account = await accountFor(connection, which);
      if (typeof account !== "string") return account;
      devices.get(`${connection}/${account}`)?.cancel();
      devices.delete(`${connection}/${account}`);
      // A consent tab still open can't bring the account back.
      await d.store.pool.query("delete from core.signin_states where workspace_id = $1 and connection = $2 and account = $3", [d.ws, connection, account]);
      const held = await d.creds.remove(connection, account);
      // The grant dies at the vendor too, best effort: a vendor that is down or names no endpoint never blocks the disconnect.
      const revoked = held ? await revokeAtVendor(connection, held) : undefined;
      return { ok: true, ...(revoked === undefined ? {} : { revoked }) };
    },

    // The owner-added connections' one path is served from the start, so one added later finishes without a restart; an
    // adapter's pairing returns to no address, so it has no callback to route.
    callbackPaths: () => [...new Set([ADDED_CALLBACK, ...[...d.registry.modules.values()].flatMap((m) => (m.manifest.signins ?? []).filter((s) => m.manifest.connections?.[s.connection]?.transport.kind !== "adapter").map(pathOf))])].sort(),
    async access(connection) {
      const t = target(connection);
      if (!("m" in t)) return { readOnly: false };
      const readOnly = (await sharedOf(t))?.read_only === true;
      const optional = t.oauth.scopes.optional ?? {};
      // A group is held when every scope in it is among that account's grant.
      const accounts = await d.creds.accounts(connection);
      const granted: Record<string, string[]> = {};
      for (const a of accounts) {
        const scopes = await d.creds.grantedScopes(connection, a.account);
        if (scopes) granted[a.account] = Object.entries(optional).filter(([, list]) => list.every((x) => scopes.includes(x))).map(([g]) => g);
      }
      const defaultAccount = accounts.find((a) => a.isDefault)?.account;
      return { readOnly, ...(Object.keys(granted).length ? { granted } : {}), ...(defaultAccount ? { defaultAccount } : {}), ...(accounts.length ? { accounts: accounts.map((a) => a.account) } : {}) };
    },
    async resumeSignins(o: { only?: string[]; checked?: Set<string> } = {}) {
      const { rows } = await d.store.pool.query(
        `select c.name from core.connections c
           join core.connection_accounts a on a.workspace_id = c.workspace_id and a.connection = c.name and a.is_default
         where c.workspace_id = $1 and c.status = 'needs_connect'
         order by c.name`,
        [d.ws],
      );
      const only = o.only ? new Set(o.only) : undefined;
      const resumed: string[] = [];
      const retry: string[] = [];
      for (const r of rows) {
        const name = z.string().parse(r.name);
        if (only && !only.has(name)) continue;
        const auth = d.registry.connection(name)?.auth;
        if (!auth || auth.kind === "pairing" || auth.kind === "none" || auth.kind === "secret_map") continue;
        // An outage or an unreadable token leaves the row as it is and is tried again; a refusal (no credential) waits for the owner.
        o.checked?.add(name);
        const observedAt = Date.now();
        const cred = await d.creds.get(name).catch((err: unknown) => {
          if (!(err instanceof SignInUnavailable)) log("error", "modhost", `re-checking ${name}'s saved sign-in failed`, err);
          retry.push(name);
          return undefined;
        });
        if (!cred) continue;
        // Only a positive answer, and only to rows still signed out with the account saved when it lands. A borrowing
        // connection has no account of its own, so its row is restored with the lending one.
        if (await d.creds.resume(name, observedAt)) resumed.push(name);
      }
      return { resumed, retry };
    },
    async attestAdapters(o: { checked?: Set<string> } = {}) {
      const adapters = [...d.registry.modules.values()].flatMap((m) => Object.entries(m.manifest.connections ?? {}).filter(([, c]) => c.transport.kind === "adapter").map(([name]) => name));
      if (!adapters.length) return [];
      // Only rows that read signed out: a slow resume can never demote a connected one, and a disconnect (which signs the adapter out first) stays disconnected.
      const { rows } = await d.store.pool.query("select name from core.connections where workspace_id = $1 and name = any($2) and status = 'needs_connect' order by name", [d.ws, adapters]);
      const attested: string[] = [];
      for (const r of rows) {
        const name = z.string().parse(r.name);
        const a = adapterPair(name);
        if ("kind" in a) continue;
        // Only a positive answer is applied, and only to a row still signed out when it lands: a pairing finished or a disconnect made meanwhile is never overwritten by this sweep.
        o.checked?.add(name);
        const observedAt = Date.now();
        const seen = await a.pair.status(name).catch(() => undefined);
        if (!seen || !("state" in seen) || seen.state !== "linked" || !seen.account) continue;
        const account = seen.account;
        const done = await d.store.tx(async (tx) => {
          const cur = await tx.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'needs_connect' for update", [d.ws, name]);
          if (!cur.rowCount) return false;
          await reportStatus(tx, d.ws, name, { status: "connected", account, observedAt });
          return true;
        });
        if (done) attested.push(name);
      }
      return attested;
    },
    async recheckProblems(o: { skip?: ReadonlySet<string>; now?: number } = {}) {
      const now = o.now ?? Date.now();
      const { rows } = await d.store.pool.query(
        `select c.name, c.status = 'needs_connect' as signed_out, c.outage_since is not null as outage from core.connections c
          where c.workspace_id = $1 and ((c.status = 'problem' and (c.last_ok_at is not null or c.outage_since is not null))
             or (c.status = 'needs_connect' and c.last_ok_at is not null and not c.unbound
                 and exists (select 1 from core.connection_accounts a where a.workspace_id = c.workspace_id and a.connection = c.name and a.is_default)))
          order by c.name`,
        [d.ws],
      );
      const live = new Set(rows.map((r) => z.string().parse(r.name)));
      for (const name of backoff.keys()) if (!live.has(name)) backoff.delete(name);
      // A sign-in the vendor accepts again is back for every connection that sends it, as after a Test.
      const signedOut = new Set(rows.flatMap((r) => (r.signed_out === true ? [z.string().parse(r.name)] : [])));
      const due = rows.flatMap((r) => {
        const name = z.string().parse(r.name);
        // A sign-in no probe can prove again waits for the owner.
        const unproven = signedOut.has(name) && !d.registry.connection(name)?.decl.health && d.registry.connection(name)?.transport !== "mcp";
        if (o.skip?.has(name) || unproven || !provable(name, r.outage === true) || (backoff.get(name)?.next ?? 0) > now) return [];
        return [name];
      });
      // A few at a time, each held to its own deadline: one vendor that hangs never holds up another's recovery.
      const queue = [...due];
      const one = async (name: string) => {
        try {
          const r = await boundedCheck(name, RECHECK_MS, signedOut.has(name) ? {} : { selfOnly: true });
          if (r.ok) backoff.delete(name);
          else {
            const step = Math.min((backoff.get(name)?.step ?? -1) + 1, BACKOFF_MIN.length - 1);
            backoff.set(name, { step, next: now + (BACKOFF_MIN[step] ?? 30) * 60_000 });
          }
        } catch (err) {
          log("error", "modhost", `re-checking ${name}'s problem failed`, err);
        }
      };
      await Promise.all(Array.from({ length: Math.min(RECHECK_POOL, queue.length) }, async () => {
        for (let name = queue.shift(); name !== undefined; name = queue.shift()) await one(name);
      }));
      return due;
    },
    reportOutages: ({ now }) => reportOutages(d.store, d.ws, now, (name) => {
      const c = d.registry.connection(name);
      return c?.decl.title ?? c?.module.manifest.title ?? name;
    }),

    stop() {
      for (const r of devices.values()) r.cancel();
      devices.clear();
    },
  };
}

/** Whether a request carries this install's probe key (`x-aidenhq-probe`): only the updater holds it. A missing or short key authorizes nothing. */
export function probeAuthorized(req: Request, key: string | undefined): boolean {
  const given = req.headers.get("x-aidenhq-probe") ?? "";
  return (key ?? "").length >= 32 && given.length === key?.length && timingSafeEqual(Buffer.from(given), Buffer.from(key));
}

// A vendor's tab that failed to sign in: when it carries a state (a person came back from the vendor), it returns to the Board's
// Connections with the reason, opening that connection's Connect when it is known; with none (the updater's probe), plain text, never HTML.
const WHY_MAX = 400;
function signInFailed(r: Refusal & { connection?: string; returnTo?: string }, returning: boolean, origin = ""): Response {
  const headers = { "cache-control": "no-store" };
  if (!returning) return new Response(`Sign-in failed: ${r.why}`, { status: 400, headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
  // A sign-in a chat started returns to that chat, which says why; any other to Connections.
  if (r.returnTo?.startsWith("/#/") && !r.returnTo.startsWith("/#/connections")) return new Response(null, { status: 303, headers: { ...headers, location: `${origin}${r.returnTo}` } });
  const why = r.why.length > WHY_MAX ? `${r.why.slice(0, WHY_MAX - 1)}…` : r.why;
  const query = new URLSearchParams({ ...(r.connection ? { connect: r.connection } : {}), error: why });
  return new Response(null, { status: 303, headers: { ...headers, location: `${origin}/#/connections?${query}` } });
}

// The owner's sign-in routes and every vendor callback path, on the kernel's listener. Each owner route needs the
// workspace owner's session; a POST takes JSON only, so a cross-site form can't post one.
export function mountSignin(http: Http, s: Signin, o: { ws: WorkspaceId; session(cookie: string): Promise<Session | undefined>; probeKey?: string; /** The board's own origin: a failed sign-in returns there, not to a callback alias (a named_host sign-in's sslip.io name) that holds no board session. */ origin?: string }): void {
  const probeKey = o.probeKey;
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const answer = (r: object) => ("kind" in r && r.kind === "refused" ? json(r, 409) : json(r));
  const owner = (h: (req: Request, connection: string) => Promise<Response>): Handler => async (req, params) => {
    const sess = await o.session(req.headers.get("cookie") ?? "");
    if (!sess || sess.role !== "owner" || sess.workspace !== o.ws) return json(refuse("not_owner", "sign in to the board as its owner"), 401);
    if (req.method === "POST" && !(req.headers.get("content-type") ?? "").startsWith("application/json")) return json(refuse("bad_request", "send JSON"), 415);
    return h(req, params.connection ?? "");
  };
  const body = (req: Request) => readJson(req, Body);
  http.route("POST", "/c/:connection/auth/start", owner(async (req, c) => {
    const b = await body(req);
    if (!b) return json(refuse("bad_request", "start takes { account?, return_to?, paste?, groups? }"), 400);
    return answer(await s.start(c, { host: req.headers.get("host") ?? "", ...(b.account ? { account: b.account } : {}), ...(b.return_to ? { returnTo: b.return_to } : {}), ...(b.paste ? { paste: true } : {}), ...(b.groups ? { groups: b.groups } : {}) }));
  }));
  // The paste way: the owner pastes the address the vendor sent the browser to (a loopback page this browser can't
  // reach); its path and query redeem the same single-use state a direct callback would.
  http.route("POST", "/c/:connection/auth/finish", owner(async (req, c) => {
    const b = await body(req);
    const pasted = b?.url && URL.canParse(b.url) ? new URL(b.url) : undefined;
    if (!pasted) return json(refuse("bad_request", "finish takes { url }: the whole address the sign-in ended on"), 400);
    const r = await s.callback(pasted.pathname, pasted.searchParams, c);
    return "kind" in r ? json(r, 409) : json({ ok: true, account: r.account });
  }));
  http.route("POST", "/c/:connection/auth/check", owner(async (_req, c) => json(await s.check(c))));
  http.route("GET", "/c/:connection/auth/status", owner(async (req, c) => answer(await s.status(c, req.headers.get("host") ?? ""))));
  http.route("POST", "/c/:connection/auth/disconnect", owner(async (req, c) => {
    const b = await body(req);
    if (!b?.account) return json(refuse("bad_request", "disconnect takes { account }"), 400);
    return answer(await s.disconnect(c, b.account));
  }));
  // The callback paths the enabled modules declare, for the updater route check.
  http.route("GET", "/v1/signin/routes", async (req) => {
    // Only the updater: it holds this install's probe key (AIDENHQ_PROBE_KEY, in the kernel's env file) and sends it. A Host or a
    // forwarded header proves nothing (a LAN peer reaches the same Caddy listener), so a missing key disables the route.
    if (!probeAuthorized(req, probeKey)) return new Response("not found", { status: 404 });
    return json({ callbacks: s.callbackPaths() });
  });
  // Plain text, never HTML: nothing the vendor sent is rendered as markup.
  for (const path of s.callbackPaths()) {
    http.route("GET", path, async (req) => {
      const r = await s.callback(path, new URL(req.url).searchParams);
      if ("kind" in r) return signInFailed(r, new URL(req.url).searchParams.has("state"), o.origin);
      if (r.returnTo) return new Response(null, { status: 303, headers: { location: r.returnTo, "cache-control": "no-store" } });
      return new Response(`${r.connection} is connected. You can close this tab.`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    });
  }
}
const Body = z.strictObject({ url: z.string().max(8192).optional(), account: z.string().optional(), return_to: z.string().optional(), paste: z.boolean().optional(), groups: z.array(z.string()).optional() });
