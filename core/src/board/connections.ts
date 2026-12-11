// One connection-status record (Decision 11): modhost's `reportStatus` is its only writer, `connectionView` derives what
// the owner sees once, and the routes below render it for the Connections door, the reconnect banner and Home's Get started.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append, recordUserAction } from "../events/index.ts";
import { AUTH_FAILS, HISTORY_ALL_DAYS } from "../sources/index.ts";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { reportStatus, STATUS_COLS, StatusRow as Row, type Added, type Pairing, type Signin, type Status } from "../modhost/index.ts";
import { PROVIDER_CONNECTIONS, type ProviderId } from "../models/index.ts";
import type { Settings } from "../settings/index.ts";
import { sourceEmpty, type Store, type Tx } from "../store/index.ts";
import type { ConnectionStateView, ConnectionTile } from "./contract.ts";
import { SourceRow, SourceRows, AddedRefreshed, AddedRemove, AddedSave, AddedSaved, AddedTried, AddedTry, ConnectInput, ConnectionDismiss, SetupSkip, Connections, ConnectionSetupDone, ConnectionSetupFlows, ConnectionSetupStep, ConnectionTested, ConnectionTestInput, ConnectStarted, Disconnected, DisconnectInput, IngestInput, Ok, OrganisationApplied, OrganisationChoice, OwnerPaired, PairCode, PairState, PairSubmit, PrimaryInput, ProviderKeyInput, ReconnectBanner, SecretSave, SigninRoutes } from "./contract.ts";
import type { StatusFacts, StatusPort } from "./ports.ts";
import { NoInput, route, type Ctx, type RawRoute, type Route } from "./route.ts";

const esc = (v: string) => v.replace(/[&"'<>]/g, (c) => `&#${c.charCodeAt(0)};`);
const isProvider = (id: string): id is ProviderId => PROVIDER_CONNECTIONS.some((p) => p === id);

type SigninRoute = { via: "callback" | "loopback" | "none"; origin?: string; why: string };
/** A module's declared sign-in, as phase 3a's registry holds it, with its `Route` for the current exposure. */
/** `groups`: the optional scope groups a Connect may ask for besides the always-asked scopes (`on`: the picker starts it ticked). */
type ScopeGroup = { id: string; label: string; scopes: string[]; on: boolean };
type SigninDecl = { id: string; label: string; callbackPath: string; mode: "redirect" | "device" | "qr" | "none"; offer?: boolean; groups?: ScopeGroup[]; /** A qr sign-in that can also link by a code typed in the vendor's app. */ phone?: boolean; route: SigninRoute };
export type ConnectionDecl = {
  name: string;
  module: string;
  title: string;
  /** The banner's name when the title says more than the banner needs. */
  short?: string;
  kind: "connection" | "service";
  /** Holds several accounts (`accounts: many`): Connect may name another account to add. */
  many?: boolean;
  /** Added by the owner, not shipped by a module. */
  added?: boolean;
  /** What the owner should know while it isn't connected. */
  why?: string;
  /** An extra the module works without: not connected, it never needs the owner. */
  optional?: boolean;
  builtin?: boolean;
  /** Needs nothing from a person (no sign-in, no pasted credential): the module's own worker or a token the kernel holds. It gets no tile while it works. */
  internal?: boolean;
  signin?: SigninDecl;
  setup?: { flow: string; done: boolean };
  /** A setup step pairs the owner's own account on it: connected is not finished until the pairing lands on this attesting connection. */
  pairs?: string;
};
import type { Organisation } from "../settings/index.ts";
export type { Organisation };
/** Phase 3a's registry as the Connections door reads it: each connection's declaration, and the organisations' shared apps. */
type ConnectionsPort = { decls(ws: WorkspaceId): ConnectionDecl[]; organisations?(ws: WorkspaceId): Organisation[] };
/** Setup flows through 3a's `Workers.invoke(setup:<flow>.<step>)`. */
export type SetupPort = {
  flows(ws: WorkspaceId, module: string): z.infer<typeof ConnectionSetupFlows>["flows"] | undefined;
  /** `press`: the owner's session and this press's own id, which keys an action's owner write so a retried press runs once. */
  /** `origin`: the board address the owner pressed on, where a redirect step's vendor sends the browser back. */
  run(ws: WorkspaceId, module: string, flow: string, step: string, input: Record<string, unknown>, press: { user: UserId; request: string; origin?: string }): Promise<{ ok: true; value: unknown; unsaved?: { secret: string; why: string }[] } | Refusal>;
  /** A redirect step's destination, for the owner who pressed it (not spent). */
  go?(ws: WorkspaceId, module: string, state: string, user: UserId): { url: string; form?: Record<string, string> | undefined } | Refusal;
  /** The vendor's answer to a redirect step, for the owner who pressed it: spent, then read by the step's `finish`. */
  back?(ws: WorkspaceId, module: string, state: string, user: UserId, query: Record<string, string>): Promise<{ flow: string; step: string } | Refusal>;
};
/** A module's declared secret, written through 3a's credential store; a stored value is never read back. */
/** An empty `value` clears the secret. */
type SecretSavePort = {
  save(ws: WorkspaceId, module: string, secret: string, value: string): Promise<{ ok: true } | Refusal>;
};
export type ProviderSignin = {
  connect(ws: WorkspaceId, id: "chatgpt" | "claude"): Promise<z.infer<typeof ConnectStarted> | Refusal>;
  /** Where the sign-in stands: a ChatGPT device login is polled once; Claude's pasted `code` finishes its login; otherwise the saved login is checked. */
  test(ws: WorkspaceId, id: ProviderId, code?: string): Promise<z.infer<typeof ConnectionTested> | Refusal>;
  disconnect(ws: WorkspaceId, id: "chatgpt" | "claude"): Promise<{ ok: true } | Refusal>;
  /** Saves a pasted key into the provider's vault secret and checks it; the key never comes back. */
  setKey(ws: WorkspaceId, id: ProviderId, key: string): Promise<z.infer<typeof ConnectionTested> | Refusal>;
};
/** `key`: the provider takes a pasted key (its `Provider.key`). */
export type ProviderInfo = { id: ProviderId; label: string; terms: string; key?: boolean };

export type StatusRow = { status: Status; problem: string | null; lastOkAt: Date | null };
export type ViewDecl = Partial<Pick<ConnectionDecl, "module" | "signin" | "setup" | "builtin" | "why" | "optional">>;

/** Every label `connectionView` gives: fixed words, so the owner MCP passes them through unfenced. */
export const CONNECTION_LABELS = ["Off", "Not checked yet", "Built in", "Connected", "Not working", "Optional", "Not set up", "Not connected", "Needs reconnecting"] as const;

/**
 * What a connection means for the owner, from its status and declaration alone. One that was never connected is "not
 * connected", never "needs reconnecting"; a sign-in that signs in to nothing never offers a reconnect.
 */
export function connectionView(s: StatusRow, d: ViewDecl = {}): ConnectionStateView {
  const si = d.signin && d.signin.mode !== "none" ? d.signin : undefined;
  // A working connection whose service has access to choose (its scope groups) offers "Change access"; one that stopped working says "Reconnect".
  const reconnect = si ? { action: { kind: "reconnect" as const, label: "Reconnect" } } : {};
  const change = si ? { action: { kind: "reconnect" as const, label: si.offer || (si.groups?.length ?? 0) > 0 ? "Change access" : "Reconnect" } } : {};
  const setup = d.setup && !d.setup.done ? { action: { kind: "setup" as const, label: "Set up", href: `#/connections/setup/${d.module ?? ""}?flow=${encodeURIComponent(d.setup.flow)}` } } : {};
  const since = s.lastOkAt ? { since: s.lastOkAt.toISOString() } : {};
  switch (s.status) {
    case "disabled":
      return { state: "disabled", label: "Off" };
    case "connected":
      // Connected from the start (it signs in to nothing) but never checked: nothing says it answers yet.
      if (!s.lastOkAt && !d.builtin) return { state: "unchecked", label: "Not checked yet", ...change };
      return { state: "connected", label: d.builtin ? "Built in" : "Connected", ...change };
    case "problem":
      return { state: "problem", label: "Not working", ...(s.problem ? { why: s.problem } : {}), ...(s.lastOkAt ? reconnect : {}), ...since };
    case "needs_connect":
      // An optional extra asks nothing of the owner, even once it lapsed (Slack's 12-hour app setup token).
      if (d.optional) return { state: "not_connected", label: "Optional", ...(d.why ? { why: d.why } : {}), ...(setup.action ? setup : si ? { action: { kind: "connect" as const, label: "Connect" } } : {}) };
      if (!s.lastOkAt) {
        // Never started: an optional thing the owner may set up (it asks nothing of them yet, so it is not "Needs you"). `needs_setup` is half done.
        if (setup.action) return { state: "not_connected", label: "Not set up", ...(d.why ? { why: d.why } : {}), ...setup };
        // A sign-in that stopped fitting before it was ever checked still says why (the app it was made with changed).
        return { state: "not_connected", label: "Not connected", ...(s.problem ?? d.why ? { why: s.problem ?? d.why } : {}), ...(si ? { action: { kind: "connect" as const, label: "Connect" } } : {}) };
      }
      return { state: "needs_reconnect", label: "Needs reconnecting", why: s.problem ?? "The sign-in stopped working.", ...(si ? reconnect : setup), ...since };
    default: {
      const never: never = s.status;
      return never;
    }
  }
}

const dedupe = <T>(rows: T[], by: (r: T) => string) => rows.filter((r, i) => rows.findIndex((x) => by(x) === by(r)) === i);

/** An internal connection shows only while it has a problem the owner should hear of; every other row is listed. */
export const listed = (decl: Pick<ConnectionDecl, "internal"> | undefined, status: string) => !decl?.internal || status === "problem";

type Joined = { name: string; row: z.infer<typeof Row>; decl: ConnectionDecl | undefined };

/** The banner's rows: connections that worked and stopped and have a way back, one per short name. */
export function bannerRows(rows: Joined[]): { connection: string; name: string }[] {
  const owed = rows.flatMap((j) => {
    const v = connectionView({ status: j.row.status, problem: j.row.problem, lastOkAt: j.row.last_ok_at }, j.decl ?? {});
    // Device and QR sign-ins and optional extra access are reconnected from their tile, never the banner.
    const si = j.decl?.signin;
    const tileOnly = si && (si.mode === "device" || si.mode === "qr" || si.offer);
    return j.row.last_ok_at && j.row.status !== "connected" && v.action?.kind === "reconnect" && !tileOnly ? [{ connection: j.name, name: j.decl?.short ?? j.decl?.title ?? j.name }] : [];
  });
  return dedupe(owed, (r) => r.name);
}

async function joined(tx: Tx, ws: WorkspaceId, decls: ConnectionDecl[]): Promise<(Joined & { bulk: boolean; dismissed: string[]; skipped: boolean })[]> {
  const { rows } = await tx.query(`select name, bulk_ingest, dismissed, setup_skipped, ${STATUS_COLS} from core.connections where workspace_id = $1 order by name`, [ws]);
  return rows.map((r) => ({ name: z.string().parse(r.name), row: Row.parse(r), bulk: z.boolean().parse(r.bulk_ingest), dismissed: z.array(z.string()).parse(r.dismissed), skipped: z.boolean().parse(r.setup_skipped), decl: decls.find((d) => d.name === r.name) }));
}

/**
 * Why a model provider can't take calls now, in the words its Connections tile shows; undefined when it is connected.
 * A provider with no connection row reads as never connected.
 */
export async function providerReadiness(store: Pick<Store, "pool">, ws: WorkspaceId, p: Pick<ProviderInfo, "id" | "label">): Promise<string | undefined> {
  const { rows } = await store.pool.query(`select ${STATUS_COLS} from core.connections where workspace_id = $1 and name = $2`, [ws, p.id]);
  const row = rows[0] ? Row.parse(rows[0]) : undefined;
  if (row?.status === "connected") return undefined;
  const v = connectionView(row ? { status: row.status, problem: row.problem, lastOkAt: row.last_ok_at } : { status: "needs_connect", problem: null, lastOkAt: null });
  return `${p.label} isn't ready: ${v.label.toLowerCase()}${v.why ? `. ${v.why}` : ""}`;
}

// The provider the `model_provider` setting selects to run the agents.
const activeProvider = async (settings: Pick<Settings, "read">, ws: WorkspaceId) => z.string().catch("openrouter").parse((await settings.read(ws, [{ kind: "setting", key: "model_provider" }]))[0]?.value);

/**
 * Home's Get started facts read from the connection rows: the model is ready when the selected model provider is
 * connected, the sources are the connected connections, and reach is the connected ones among `reach` (the
 * owner-channel connections).
 */
export function connectionStatusPort(store: Store, settings: Pick<Settings, "read">, o: { reach?: (ws: WorkspaceId) => string[] } = {}): StatusPort {
  return {
    async facts(ws): Promise<StatusFacts> {
      const { rows } = await store.pool.query("select name, status from core.connections where workspace_id = $1", [ws]);
      const on = rows.filter((r) => r.status === "connected").map((r) => z.string().parse(r.name));
      const model = on.includes(await activeProvider(settings, ws));
      const transports = (o.reach?.(ws) ?? []).filter((n) => on.includes(n));
      return { model: { ready: model, state: model ? "ready" : "auth" }, reach: { set: transports.length > 0, transports }, connected: on.filter((n) => !isProvider(n)) };
    },
  };
}

/**
 * A module's setup flows as a person reads them for the host they are on: the markers in each step's text filled with the
 * address its sign-in returns to (`{redirect_url}`) and how the tab comes back (`{callback_note}`). The Board's setup page and
 * the chief of staff's chat walk-through read the same answer.
 */
export async function setupGuide(
  d: { flows(module: string): z.infer<typeof ConnectionSetupFlows>["flows"] | undefined; connection(module: string): string | undefined; status?(connection: string, host: string): Promise<unknown> },
  module: string,
  host: string,
): Promise<z.infer<typeof ConnectionSetupFlows> | undefined> {
  const f = d.flows(module);
  if (!f) return undefined;
  // The address its sign-in returns to: the answer Connect itself acts on, for the host this page was opened by.
  const connection = d.connection(module);
  const st = connection && d.status ? SigninAnswer.safeParse(await d.status(connection, host)) : undefined;
  const si = st?.success ? st.data.signin : undefined;
  const redirect: z.infer<typeof ConnectionSetupFlows>["redirect"] = si?.redirect && si.via === "callback" ? { url: si.redirect, via: "callback" } : si?.redirect && si.via === "loopback" ? { url: si.redirect, via: "loopback" } : undefined;
  // A browser already on the loopback address lands back on the board whichever way the sign-in returns.
  const here = redirect?.via === "callback" || /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(host);
  // Connect refuses from an address its client can't return to: the steps say so, with the reason, instead of describing a callback that can't happen.
  const note = si?.via === "none" ? `Connect won't start from this address (${si.why ?? "its client can't return here"}): open the board at its own address and press Connect there.` : here ? SIGNIN_RETURNS_TO_BOARD : SIGNIN_LOOPBACK_PAGE;
  const fill = (t: string) => t.split("{redirect_url}").join(redirect?.url ?? "the address its sign-in returns to").split("{callback_note}").join(note);
  return { module, ...(redirect ? { redirect } : {}), flows: f.map((w) => ({ ...w, steps: w.steps.map((x) => (x.text ? { ...x, text: fill(x.text) } : x)) })) };
}

export type ConnectionDeps = {
  store: Store;
  settings: Pick<Settings, "read" | "checkSecret" | "ownerSave">;
  /** 3a's sign-in for the module host's workspace; absent (no module host), a module connection refuses `not_wired`. */
  signin?: Pick<Signin, "start" | "callback" | "check" | "device" | "status" | "disconnect" | "primary" | "pairStatus" | "submit" | "cancel" | "access">;
  /** Code pairing for an attesting connection (the module host's). */
  pairing?: Pairing;
  connections: ConnectionsPort;
  /** The AI-model providers' labels and terms (phase 2's `Provider.terms`), in the order shown. */
  providers: ProviderInfo[];
  /** ChatGPT and Claude plan sign-in, and the OpenRouter key check. */
  provider?: ProviderSignin;
  setup?: SetupPort;
  secrets?: SecretSavePort;
  /** The owner's own connections (3a's module host); absent, adding one refuses `not_wired`. */
  added?: Added;
  /** Which of a source's scopes have lost their own rows (the question Resync asks); absent, the whole source is asked. */
  scopesEmpty?: (tx: Tx, ws: WorkspaceId, source: string, scopes: readonly string[]) => Promise<Map<string, boolean>>;
  /** The code part's reading of the GitHub App (its vault and the github row), run before the door's tiles are read. */
  appState?: (ws: WorkspaceId) => Promise<void>;
};

/** What happens after Allow, for the setup steps' `{callback_note}`: the tab returns by itself, or the person pastes its address back. */
const SIGNIN_RETURNS_TO_BOARD = "the tab comes back to this board and connects by itself: there is nothing to copy or paste.";
const SIGNIN_LOOPBACK_PAGE = "the tab ends on a page that can't load (`127.0.0.1` or `localhost` refused to connect). That is expected: copy that page's full address, come back here and paste it into the box that opens.";

/** The part of `signin.status` a setup page reads: where the sign-in returns, and how. */
const SigninAnswer = z.object({ signin: z.object({ via: z.string().optional(), redirect: z.string().optional(), why: z.string().optional() }).optional() });

const ORGANISATION = { kind: "setting" as const, key: "organisation" };
const noOwner = refuse("not_owner", "sign in as the owner");
const notWired = (what: string) => refuse("not_wired", `${what} isn't available on this install`);

/** `returnTo` is a path on this origin: never a full address, never protocol-relative. */
const localPath = (p: string) => p.startsWith("/") && !p.startsWith("//") && !p.includes("\\");

export function connectionRoutes(d: ConnectionDeps): Route[] {
  const { store } = d;
  const audit = (ws: WorkspaceId, user: UserId, a: { kind: string; target: string; detail: string }) =>
    store.tx((tx) => recordUserAction(tx, ws, user, a));
  async function owner(ctx: Ctx<unknown>): Promise<boolean> {
    if (!ctx.user || ctx.via !== "board") return false;
    const { rows } = await store.pool.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null", [ctx.ws, ctx.user]);
    return rows.length > 0;
  }
  const decls = (ws: WorkspaceId) => d.connections.decls(ws);
  const exists = async (ws: WorkspaceId, name: string) => (await store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2", [ws, name])).rows.length > 0;

  // Who holds each connection's tools: one grouped read; `writes` when any held tool writes.
  async function usedBy(ws: WorkspaceId): Promise<Map<string, ConnectionTile["usedBy"]>> {
    const { rows } = await store.pool.query(
      `select g.connection, a.key, a.name, bool_or(t.access <> 'read') as writes from core.grants g
       join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
       join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
       where g.workspace_id = $1 group by g.connection, a.key, a.name order by a.name, a.key`,
      [ws],
    );
    const out = new Map<string, ConnectionTile["usedBy"]>();
    for (const r of rows) {
      const c = z.string().parse(r.connection);
      out.set(c, [...(out.get(c) ?? []), { agent: { key: z.string().parse(r.key), name: z.string().parse(r.name) }, writes: z.boolean().parse(r.writes) }]);
    }
    return out;
  }

  // How many tools each connection offers, read and write: one grouped read.
  async function toolCounts(ws: WorkspaceId): Promise<Map<string, ConnectionTile["tools"]>> {
    const { rows } = await store.pool.query("select connection, count(*) filter (where access = 'read') as reads, count(*) filter (where access <> 'read') as writes from core.tools where workspace_id = $1 group by connection", [ws]);
    return new Map(rows.map((r) => [z.string().parse(r.connection), { read: Number(r.reads), write: Number(r.writes) }]));
  }

  const tile = (j: Joined & { bulk: boolean; dismissed: string[]; skipped: boolean }, users: Map<string, ConnectionTile["usedBy"]>, counts: Map<string, ConnectionTile["tools"]>, access: Map<string, { readOnly: boolean; granted?: Record<string, string[]>; defaultAccount?: string; accounts?: string[] }>, paired: Set<string>): ConnectionTile => {
    const decl = j.decl;
    const view = connectionView({ status: j.row.status, problem: j.row.problem, lastOkAt: j.row.last_ok_at }, decl ?? {});
    const held = access.get(j.name);
    // With the organisation's read-only app in place there is no access to change: it is a plain Reconnect. A grant that records its scopes starts the picker from them.
    const working = view.state === "connected" || view.state === "unchecked";
    const pairing = decl?.pairs !== undefined && working ? { paired: paired.has(decl.pairs), connection: decl.pairs } : undefined;
    // A skipped setup is the owner's to return to: its pairing stays on the tile, quietly (still connected, not under "Needs you").
    const unpaired = pairing?.paired === false;
    const finish = { kind: "setup" as const, label: "Finish pairing", href: `#/connections/setup/${decl?.module ?? ""}?pair=${pairing?.connection}` };
    const shown: ConnectionStateView = unpaired && j.skipped
      ? { ...view, why: "Pairing skipped: your own account isn't linked yet.", action: finish }
      : unpaired
        ? { state: "needs_setup", label: "Not paired yet", why: "Send the pairing code from your own account to finish.", action: finish }
        : held?.readOnly && view.action?.label === "Change access" ? { ...view, action: { ...view.action, label: "Reconnect" } } : view;
    // A saved account whose grant records no scopes is not a first connect: nothing is known to be held, so nothing starts
    // ticked (the picker must never add a group, now that Jira's write is recommended, that the grant may not hold).
    const start = held?.defaultAccount ? (held.granted?.[held.defaultAccount] ?? []) : undefined;
    const groups = (decl?.signin?.groups ?? []).map((g) => (start ? { ...g, on: start.includes(g.id) } : g));
    return {
      name: j.name,
      module: decl?.module ?? "",
      title: decl?.title ?? j.name,
      kind: decl?.kind ?? "connection",
      view: shown,
      account: j.row.account,
      // A suggestion the owner dismissed stays gone (only a line with a `key` can be dismissed).
      lines: j.row.lines && j.row.lines.filter((l) => !l.key || !j.dismissed.includes(l.key)),
      // The saved accounts are the kernel's: the one it holds as default is the main one (calls naming none use it), and a connection no module reported accounts for lists them as signed in.
      accounts: j.row.accounts?.length
        ? held?.defaultAccount ? j.row.accounts.map((a) => ({ ...a, primary: a.id === held.defaultAccount })) : j.row.accounts
        : held?.accounts?.length ? held.accounts.map((id) => ({ id, label: id, state: "ok" as const, ...(id === held.defaultAccount ? { primary: true } : {}) })) : j.row.accounts,
      connectedAt: j.row.connected_at?.toISOString() ?? null,
      lastOkAt: j.row.last_ok_at?.toISOString() ?? null,
      signin: decl?.signin ? { id: decl.signin.id, mode: decl.signin.mode, offer: decl.signin.offer ?? false, phone: decl.signin.phone ?? false, groups, granted: held?.granted ?? {}, readOnly: held?.readOnly === true, many: decl.many === true } : null,
      setup: decl?.setup ? { ...decl.setup, skipped: j.skipped && !decl.setup.done } : null,
      ...(pairing ? { pairing } : {}),
      bulkIngest: j.bulk,
      tools: counts.get(j.name) ?? { read: 0, write: 0 },
      usedBy: users.get(j.name) ?? [],
    };
  };

  const list = route({
    method: "GET",
    path: "/api/connections",
    auth: "session",
    input: NoInput,
    output: Connections,
    async handle(ctx) {
      const ds = decls(ctx.ws);
      // Now that GitHub is signed in, its tile says the App is still missing before a box has to fail for it.
      await d.appState?.(ctx.ws).catch((err: unknown) => console.error("connections: the GitHub App's need was not recorded:", err instanceof Error ? err.message : "failed"));
      const rows = await store.tx((tx) => joined(tx, ctx.ws, ds));
      const users = await usedBy(ctx.ws);
      const counts = await toolCounts(ctx.ws);
      const paired = new Set((await store.pool.query("select connection from core.connection_owners where workspace_id = $1", [ctx.ws])).rows.map((r) => String(r.connection)));
      const defs = new Map((await (d.added?.list() ?? Promise.resolve([]))).map((r) => [r.name, r]));
      const mine = rows.filter((j) => !isProvider(j.name) && listed(j.decl, j.row.status));
      const active = await activeProvider(d.settings, ctx.ws);
      // What Connect may ask each connection that has scope groups: whether an organisation's read-only app refuses them, and which its grant holds.
      const access = new Map(await Promise.all(mine.filter((j) => j.decl?.signin?.groups?.length || j.decl?.many).map(async (j) => [j.name, (await d.signin?.access(j.name)) ?? { readOnly: false }] as const)));
      const [chosen, email] = await d.settings.read(ctx.ws, [ORGANISATION, { kind: "setting", key: "owner_email" }]);
      const orgs = d.connections.organisations?.(ctx.ws) ?? [];
      const picked = z.string().catch("").parse(chosen?.value);
      const domain = z.string().catch("").parse(email?.value).split("@")[1]?.toLowerCase() ?? "";
      return {
        tiles: mine.filter((j) => !j.decl?.added).map((j) => tile(j, users, counts, access, paired)),
        added: mine.flatMap((j) => {
          const r = defs.get(j.name);
          if (!j.decl?.added || !r) return [];
          return [{ ...tile(j, users, counts, access, paired), title: r.label || j.name, def: { label: r.label, kind: r.kind, url: r.url, auth: r.auth, tools: r.tools, guide: r.guide ?? null, reviewAll: r.reviewAll === true, testPath: r.testPath ?? null, revision: r.revision } }];
        }),
        organisations: orgs.map((o) => ({ id: o.id, name: o.name, domains: o.domains, connections: [...new Set(o.clients.map((c) => c.module))] })),
        organisation: {
          chosen: orgs.some((o) => o.id === picked) ? picked : null,
          // The one the owner's sign-in email is at (a subdomain counts), offered first.
          suggested: (domain && orgs.find((o) => o.domains.some((x) => domain === x || domain.endsWith(`.${x}`)))?.id) || null,
        },
        model: {
          active,
          providers: d.providers.map((p) => {
            const j = rows.find((x) => x.name === p.id);
            const view = connectionView(j ? { status: j.row.status, problem: j.row.problem, lastOkAt: j.row.last_ok_at } : { status: "needs_connect", problem: null, lastOkAt: null }, { signin: { id: p.id, label: p.label, callbackPath: "", mode: p.key ? "none" : "redirect", route: { via: "none", why: "" } } });
            return { id: p.id, label: p.label, terms: p.terms, connection: p.id, view, account: j?.row.account ?? null, key: p.key === true };
          }),
        },
      };
    },
  });

  const banner = route({
    method: "GET",
    path: "/api/connections/banner",
    auth: "session",
    input: NoInput,
    output: ReconnectBanner,
    async handle(ctx) {
      const ds = decls(ctx.ws);
      return { rows: bannerRows(await store.tx((tx) => joined(tx, ctx.ws, ds))) };
    },
  });

  const connect = route({
    method: "POST",
    path: "/api/connections/:id/connect",
    auth: "session",
    input: ConnectInput,
    output: ConnectStarted,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const id = ctx.params.id ?? "";
      if (!localPath(ctx.input.returnTo)) return refuse("invalid", "return to a page on this board");
      if (id === "chatgpt" || id === "claude") {
        const r = d.provider ? await d.provider.connect(ctx.ws, id) : notWired("plan sign-in");
        if ("kind" in r) return r;
        await audit(ctx.ws, ctx.user, { kind: "connection.connect_started", target: id, detail: "Connect started" });
        return r;
      }
      if (!(await exists(ctx.ws, id))) return refuse("unknown_connection", `no connection ${id}`);
      if (!d.signin) return notWired("sign-in");
      const { account, groups, paste, phone } = ctx.input;
      const r = await d.signin.start(id, { host: new URL(ctx.req.url).host, returnTo: ctx.input.returnTo, ...(account ? { account } : {}), ...(groups ? { groups } : {}), ...(paste ? { paste: true } : {}), ...(phone ? { phone } : {}) });
      if ("kind" in r) return r;
      await audit(ctx.ws, ctx.user, { kind: "connection.connect_started", target: id, detail: "Connect started" });
      // A loopback return may not load in this browser: the owner pastes the address it ended on into Test.
      if ("url" in r) return r.route.via === "loopback" ? { url: r.url, paste: "url" as const } : { url: r.url };
      if ("device" in r) return { device: r.device };
      const { expires_in: seconds, interval, ...step } = r.pair;
      return { pair: { ...step, ...(seconds ? { expiresAt: Date.now() + seconds * 1000 } : {}), ...(interval ? { interval } : {}) } };
    },
  });

  const disconnect = route({
    method: "POST",
    path: "/api/connections/:id/disconnect",
    auth: "session",
    input: DisconnectInput,
    output: Disconnected,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const id = ctx.params.id ?? "";
      const said = ctx.input.account ? `Disconnected ${ctx.input.account}` : "Disconnected";
      if (id === "chatgpt" || id === "claude") {
        const r = d.provider ? await d.provider.disconnect(ctx.ws, id) : notWired("plan sign-in");
        if ("kind" in r) return r;
        await audit(ctx.ws, ctx.user, { kind: "connection.disconnected", target: id, detail: said });
        return r;
      }
      if (!(await exists(ctx.ws, id))) return refuse("unknown_connection", `no connection ${id}`);
      const r = d.signin ? await d.signin.disconnect(id, ctx.input.account) : notWired("sign-in");
      if ("kind" in r) return r;
      await audit(ctx.ws, ctx.user, { kind: "connection.disconnected", target: id, detail: said });
      return r;
    },
  });

  // What each warehouse source last brought in, and which ones the owner may resync: the scopes the source engine runs, plus a scope
  // the bulk rule retired (it keeps its reason and can be re-baselined) and any source whose tables are empty while a pass reports rows.
  const sourceList = route({
    method: "GET",
    path: "/api/connections/sources",
    auth: "session",
    input: NoInput,
    output: SourceRows,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      const Auth = z.object({ cause: z.string(), message: z.string(), url: z.string().optional(), fails: z.number() });
      return store.tx(async (tx) => {
        const { rows } = await tx.query(
          `select s.source, s.account, s.scope, s.state, s.covered_to, s.baseline_from, s.fails, s.last_error, s.auth, s.history_days,
             (s.state = 'live' and s.every_ms > 0 and s.covered_to is not null and s.covered_to < now() - greatest(s.every_ms * 5, 900000) * interval '1 millisecond') as behind,
             exists (select 1 from core.dispositions d where d.workspace_id = s.workspace_id and d.source = s.source and d.account = s.account and d.scope = s.scope and d.outcome = 'window_expired' and d.resolved_at is null) as gap,
             r.why as retired_why
           from core.source_scopes s left join lateral (
             select d.why, d.detail->>'bulk' as bulk from core.dispositions d
             where d.workspace_id = s.workspace_id and d.source = s.source and d.account = s.account and d.scope = s.scope and d.outcome = 'retired'
             order by d.at desc limit 1
           ) r on true
           where s.workspace_id = $1 and (s.state <> 'retired' or r.bulk = 'true') order by s.source, s.account, s.scope`,
          [ctx.ws],
        );
        const parsed = rows.map((raw) => z.object({ source: z.string(), account: z.string(), scope: z.string(), state: SourceRow.shape.state, covered_to: z.date().nullable(), baseline_from: z.date().nullable(), fails: z.number(), last_error: z.string().nullable(), auth: Auth.nullable(), history_days: z.number(), behind: z.boolean(), gap: z.boolean(), retired_why: z.string().nullable() }).parse(raw));
        // "Empty" is a contradiction, not just a state: only a running scope whose own rows are gone while a finished pass of
        // that scope this recent reported rows. A new connection with nothing yet, or one still starting, is not flagged.
        const empty = new Map<string, boolean>();
        const wholeSource = async (t: Tx, ws: WorkspaceId, source: string, scopes: readonly string[]) => {
          const gone = (await sourceEmpty(t, ws, source)).empty;
          return new Map(scopes.map((s) => [s, gone]));
        };
        const probe = d.scopesEmpty ?? wholeSource;
        for (const source of new Set(parsed.map((r) => r.source))) {
          const running = parsed.filter((r) => r.source === source && (r.state === "live" || r.state === "history"));
          if (!running.length) continue;
          const reported = new Set((await tx.query(
            `select distinct scope from src_meta.ingest_run
             where workspace_id = $1 and source = $2 and status is null and error is null and finished is true and rows > 0
               and finished_at >= now() - interval '2 hours'`,
            [ctx.ws, source],
          )).rows.map((r) => String(r.scope)));
          const reporting = running.filter((r) => reported.has(`${r.account}/${r.scope}`));
          if (!reporting.length) continue;
          const scopes = reporting.map((r) => r.scope);
          const gone = await probe(tx, ctx.ws, source, scopes);
          for (const r of reporting) empty.set(`${source}\0${r.account}\0${r.scope}`, gone.get(r.scope) === true);
        }
        const sources: z.infer<typeof SourceRow>[] = parsed.map((row) => {
          // A scope that is not running is not "Empty": the probe proves a running scope's tables lost the rows a pass reported.
          const running = row.state === "live" || row.state === "history";
          const isEmpty = running && empty.get(`${row.source}\0${row.account}\0${row.scope}`) === true;
          // An empty source is flagged on every row, but Resync is offered only on a scope that walks history: a feed scope
          // with none writes no warehouse rows, so resyncing it would report success without repairing the empty tables.
          return { source: row.source, account: row.account, scope: row.scope, state: row.state, coveredTo: row.covered_to?.toISOString() ?? null, baselineFrom: row.baseline_from?.toISOString() ?? null, historyAll: row.history_days === HISTORY_ALL_DAYS, fails: row.fails, error: row.last_error ? { text: row.last_error.slice(0, 500), untrusted: true } : null, auth: row.auth && row.auth.fails >= AUTH_FAILS ? { cause: row.auth.cause, message: { text: row.auth.message.slice(0, 500), untrusted: true }, ...(row.auth.url ? { url: row.auth.url } : {}) } : null, behind: row.behind, gap: row.gap, empty: isEmpty, why: row.state === "retired" ? row.retired_why : null, resync: row.auth !== null || row.gap || row.state === "retired" || (isEmpty && row.history_days !== 0) };
        });
        return { sources };
      });
    },
  });

  const primary = route({
    method: "POST",
    path: "/api/connections/:id/primary",
    auth: "session",
    input: PrimaryInput,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      const id = ctx.params.id ?? "";
      if (!(await exists(ctx.ws, id))) return refuse("unknown_connection", `no connection ${id}`);
      return d.signin ? d.signin.primary(id, ctx.input.account) : notWired("sign-in");
    },
  });

  // Where a sign-in stands: a device login in progress is polled once, Claude's pasted code is finished, anything else is
  // checked live.
  const test = route({
    method: "POST",
    path: "/api/connections/:id/test",
    auth: "session",
    input: ConnectionTestInput,
    output: ConnectionTested,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      const id = ctx.params.id ?? "";
      if (isProvider(id)) return d.provider ? d.provider.test(ctx.ws, id, ctx.input.code) : notWired("model sign-in");
      if (!(await exists(ctx.ws, id))) return refuse("unknown_connection", `no connection ${id}`);
      if (!d.signin) return notWired("sign-in");
      // The paste way: the address a loopback sign-in ended on redeems its single-use state, for this connection only.
      if (ctx.input.url) {
        if (!URL.canParse(ctx.input.url)) return refuse("invalid", "paste the whole address the sign-in ended on");
        const u = new URL(ctx.input.url);
        const r = await d.signin.callback(u.pathname, u.searchParams, id);
        return "kind" in r ? r : { state: "connected" as const, account: r.account };
      }
      // A dialog on one account reads that account's device attempt: still waiting, or ended (expired or denied). A plain Test reads the connection.
      const attempt = ctx.input.account === undefined ? undefined : await d.signin.device(id, ctx.input.account);
      if (attempt?.state === "ended") return { state: "ended" as const, problem: attempt.why ?? "the sign-in ended before it finished" };
      if (attempt?.state === "pending") return { state: "pending" as const };
      // The check records what it found on the row; the answer is the row, so a never-connected one isn't a problem.
      // A vendor's outage is not a row status (it must never read needs_connect): its answer is the check's own problem.
      const checked = await d.signin.check(id);
      const { rows } = await store.pool.query("select status, problem from core.connections where workspace_id = $1 and name = $2", [ctx.ws, id]);
      // Removed between the check above and this read.
      if (!rows[0]) return refuse("unknown_connection", `no connection ${id}`);
      const row = z.object({ status: z.string(), problem: z.string().nullable() }).parse(rows[0]);
      // The status is the row's ([R:core.connection-status]); the check's own problem goes beside it when it says more.
      const live = !checked.ok && (checked.outage === true || checked.waiting === true || row.status === "connected" || row.status === "problem");
      return { state: "checked" as const, status: row.status, problem: live ? checked.problem : row.problem };
    },
  });

  // An adapter's pairing in progress. Reading it records the account once linked; a login code or password passes through
  // `submit` to the adapter and is neither stored nor echoed (the answer is `{ ok }`).
  const pairState = route({
    method: "GET",
    path: "/api/connections/:id/pair",
    auth: "session",
    input: NoInput,
    output: PairState,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.signin) return notWired("sign-in");
      return d.signin.pairStatus(ctx.params.id ?? "");
    },
  });

  const pairSubmit = route({
    method: "POST",
    path: "/api/connections/:id/pair/submit",
    auth: "session",
    input: PairSubmit,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.signin) return notWired("sign-in");
      return d.signin.submit(ctx.params.id ?? "", ctx.input.value);
    },
  });

  const pairCancel = route({
    method: "POST",
    path: "/api/connections/:id/pair/cancel",
    auth: "session",
    input: NoInput,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.signin) return notWired("sign-in");
      return d.signin.cancel(ctx.params.id ?? "");
    },
  });

  const ingest = route({
    method: "POST",
    path: "/api/connections/:id/ingest",
    auth: "session",
    input: IngestInput,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const user = ctx.user;
      const id = ctx.params.id ?? "";
      return store.tx(async (tx) => {
        const { rows } = await tx.query("select module, bulk_ingest from core.connections where workspace_id = $1 and name = $2 for update", [ctx.ws, id]);
        if (!rows[0]) return refuse("unknown_connection", `no connection ${id}`);
        if (rows[0].bulk_ingest !== ctx.input.on) {
          await tx.query("update core.connections set bulk_ingest = $3 where workspace_id = $1 and name = $2", [ctx.ws, id, ctx.input.on]);
          await append(tx, ctx.ws, { source: "connections", sourceId: `${id}:ingest:${randomUUID()}`, kind: "connection.status", actor: { kind: "user", user }, body: { connection: id, module: z.string().parse(rows[0].module), bulkIngest: ctx.input.on } });
        }
        return { ok: true as const };
      });
    },
  });

  const flows = route({
    method: "GET",
    path: "/api/connections/setup/:module",
    auth: "session",
    input: NoInput,
    output: ConnectionSetupFlows,
    async handle(ctx) {
      if (!d.setup) return notWired("setup");
      const module = ctx.params.module ?? "";
      const g = await setupGuide({ flows: (m) => d.setup?.flows(ctx.ws, m), connection: (m) => decls(ctx.ws).find((c) => c.module === m && c.signin)?.name, ...(d.signin ? { status: d.signin.status } : {}) }, module, new URL(ctx.req.url).host);
      return g ?? refuse("unknown_module", `no module ${module} with a setup`);
    },
  });

  const step = route({
    method: "POST",
    path: "/api/connections/setup/:module",
    auth: "session",
    input: ConnectionSetupStep,
    output: ConnectionSetupDone,
    async handle(ctx) {
      const user = ctx.user;
      if (!user || !(await owner(ctx))) return noOwner;
      if (!d.setup) return notWired("setup");
      const module = ctx.params.module ?? "";
      if (!d.setup.flows(ctx.ws, module)) return refuse("unknown_module", `no module ${module} with a setup`);
      const r = await d.setup.run(ctx.ws, module, ctx.input.flow, ctx.input.step, ctx.input.input, { user, request: ctx.input.request ?? randomUUID(), origin: ctx.req.headers.get("origin") ?? new URL(ctx.req.url).origin });
      return "ok" in r ? { result: r.value, ...(r.unsaved ? { unsaved: r.unsaved } : {}) } : r;
    },
  });

  // Nothing here echoes the value: the answer is `{ ok }`, and a refusal names the secret, never its content.
  const secret = route({
    method: "POST",
    path: "/api/secrets",
    auth: "session",
    input: SecretSave,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.secrets) return notWired("secret storage");
      const { module, secret: name, value } = ctx.input;
      // An empty value is a clear, which the module's check may refuse (the secret in use), failing closed.
      const bad = await d.settings.checkSecret(ctx.ws, value ? { module, name, op: "set", value } : { module, name, op: "clear" });
      if (bad) return bad;
      return d.secrets.save(ctx.ws, module, name, value);
    },
  });

  // The owner's own connections: try a draft, save (add or replace, by revision), remove, and list the vendor's tools again.
  // Keys and client values go to the kernel's stores and never come back.
  const addedTry = route({
    method: "POST",
    path: "/api/connections/added/try",
    auth: "session",
    input: AddedTry,
    output: AddedTried,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.added) return notWired("adding connections");
      const { kind, url, auth, value, testPath } = ctx.input;
      return d.added.test({ kind, url, auth, ...(value ? { value } : {}), ...(testPath ? { testPath } : {}) });
    },
  });
  const addedSave = route({
    method: "POST",
    path: "/api/connections/added",
    auth: "session",
    input: AddedSave,
    output: AddedSaved,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      if (!d.added) return notWired("adding connections");
      const { name, revision, value, clientId, clientSecret, guide, reviewAll, testPath, ...rest } = ctx.input;
      const def = { ...rest, ...(guide ? { guide } : {}), ...(reviewAll ? { reviewAll } : {}), ...(testPath ? { testPath } : {}) };
      const r = await d.added.save(name, def, { ...(value ? { value } : {}), ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}) }, revision);
      if ("kind" in r) return r;
      await audit(ctx.ws, ctx.user, { kind: revision === undefined ? "connection.added" : "connection.changed", target: name, detail: revision === undefined ? "Added" : "Changed" });
      return r;
    },
  });
  const addedRemove = route({
    method: "POST",
    path: "/api/connections/added/:name/remove",
    auth: "session",
    input: AddedRemove,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      if (!d.added) return notWired("adding connections");
      const name = ctx.params.name ?? "";
      const r = await d.added.remove(name, ctx.input.revision);
      if ("kind" in r) return r;
      await audit(ctx.ws, ctx.user, { kind: "connection.removed", target: name, detail: "Removed" });
      return r;
    },
  });
  const addedRefresh = route({
    method: "POST",
    path: "/api/connections/added/:name/refresh",
    auth: "session",
    input: NoInput,
    output: AddedRefreshed,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      if (!d.added) return notWired("adding connections");
      const r = await d.added.refresh(ctx.params.name ?? "");
      return "kind" in r ? r : { tools: r.tools, revision: r.revision };
    },
  });

  // Choosing an organisation is a save of the `organisation` setting: the settings service swaps the sign-in clients'
  // secrets (the one switch every change runs). `null` returns to the owner's own apps.
  const organisation = route({
    method: "POST",
    path: "/api/connections/organisation",
    auth: "session",
    input: OrganisationChoice,
    output: OrganisationApplied,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const { id } = ctx.input;
      const orgs = d.connections.organisations?.(ctx.ws) ?? [];
      const org = id === null ? undefined : orgs.find((o) => o.id === id);
      if (id !== null && !org) return refuse("not_found", `no organisation ${id}`);
      const [cur] = await d.settings.read(ctx.ws, [ORGANISATION]);
      const set = org?.clients ?? [];
      const saved = await d.settings.ownerSave(ctx.ws, ctx.user, [{ subject: ORGANISATION, value: id ?? "", base: cur?.rev ?? 0 }], "board");
      if ("kind" in saved) return saved;
      return { ok: true, results: set.map((c) => ({ module: c.module, secret: c.secret, ok: true })) };
    },
  });

  // A model provider's pasted key: written to the vault secret that provider declares, checked, and never echoed.
  const providerKey = route({
    method: "POST",
    path: "/api/models/providers/:id/key",
    auth: "session",
    input: ProviderKeyInput,
    output: ConnectionTested,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      const p = d.providers.find((x) => x.id === ctx.params.id);
      if (!p?.key) return refuse("no_key", `${ctx.params.id ?? ""} takes no pasted key`);
      if (!d.provider) return notWired("model sign-in");
      return d.provider.setKey(ctx.ws, p.id, ctx.input.key);
    },
  });

  // For the cookieless host probe and the installer: declarations and routes only.
  const signins = route({
    method: "GET",
    path: "/v1/signin/routes",
    auth: "none",
    input: NoInput,
    output: SigninRoutes,
    async handle(ctx) {
      const all = decls(ctx.ws).flatMap((c) => (c.signin ? [{ id: c.signin.id, connection: c.name, label: c.signin.label, callback_path: c.signin.callbackPath, route: c.signin.route }] : []));
      return { routes: dedupe(all, (r) => r.id) };
    },
  });

  // A one-time code the owner sends from their own account, so the connection's module learns which identity is theirs.
  const pair = route({
    method: "POST",
    path: "/api/connections/:id/owner-pairing",
    auth: "session",
    input: NoInput,
    output: PairCode,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      return d.pairing ? d.pairing.mint(ctx.params.id ?? "") : notWired("pairing");
    },
  });

  // Whether the owner is paired yet, and when: the Board's pairing step reads it until the code is used.
  const paired = route({
    method: "GET",
    path: "/api/connections/:id/owner-pairing",
    auth: "session",
    input: NoInput,
    output: OwnerPaired,
    async handle(ctx) {
      if (!(await owner(ctx))) return noOwner;
      return d.pairing ? d.pairing.status(ctx.params.id ?? "") : notWired("pairing");
    },
  });

  // Set aside, for good: one suggestion a connection's sign-in report makes (a line's `key`), or the connection's module's setup (the
  // setup page's "Skip this step"; `skipped: false` takes it back). Neither changes what the connection does.
  const dismiss = route({
    method: "POST",
    path: "/api/connections/:id/dismiss",
    auth: "session",
    input: ConnectionDismiss,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const user = ctx.user;
      const id = ctx.params.id ?? "";
      return store.tx(async (tx) => {
        const { rows } = await tx.query("update core.connections set dismissed = array(select distinct unnest(dismissed || $3::text)) where workspace_id = $1 and name = $2 returning module", [ctx.ws, id, ctx.input.key]);
        if (!rows[0]) return refuse("unknown_connection", `no connection ${id}`);
        await append(tx, ctx.ws, { source: "connections", sourceId: `${id}:dismiss:${randomUUID()}`, kind: "connection.status", actor: { kind: "user", user }, body: { connection: id, module: z.string().parse(rows[0].module) } });
        return { ok: true as const };
      });
    },
  });

  const skipSetup = route({
    method: "POST",
    path: "/api/connections/setup/:module/skip",
    auth: "session",
    input: SetupSkip,
    output: Ok,
    async handle(ctx) {
      if (!(await owner(ctx)) || !ctx.user) return noOwner;
      const user = ctx.user;
      const module = ctx.params.module ?? "";
      return store.tx(async (tx) => {
        const { rows } = await tx.query("update core.connections set setup_skipped = $3 where workspace_id = $1 and module = $2 returning name", [ctx.ws, module, ctx.input.skipped]);
        if (rows.length === 0) return refuse("unknown_module", `no module ${module} with a connection`);
        for (const r of rows) await append(tx, ctx.ws, { source: "connections", sourceId: `${z.string().parse(r.name)}:skip:${randomUUID()}`, kind: "connection.status", actor: { kind: "user", user }, body: { connection: z.string().parse(r.name), module } });
        return { ok: true as const };
      });
    },
  });

  return [dismiss, skipSetup, list, sourceList, banner, flows, step, secret, organisation, providerKey, addedTry, addedSave, addedRemove, addedRefresh, signins, connect, disconnect, primary, test, pairState, pairSubmit, pairCancel, ingest, pair, paired];
}

/**
 * A redirect setup step's round trip (`SetupPort.go`/`back`): `go` sends the owner's browser to the vendor, `return` is where the vendor
 * sends it back, and `finish` reads the answer. The vendor answers cross-site, where the board's SameSite=Strict cookie isn't sent:
 * `return` only hops once on this site, to `finish`, which needs the owner's session and the state they pressed.
 */
export function setupTripRoutes(d: { store: Store; setup?: SetupPort }): RawRoute[] {
  const owner = async (ws: WorkspaceId, user: UserId) => (await d.store.pool.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null", [ws, user])).rows.length > 0;
  const html = (body: string, extra: Record<string, string> = {}) => new Response(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">${body}`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...extra } });
  const setupBack = (module: string, why: string) => new Response(null, { status: 303, headers: { location: `/#/connections/setup/${encodeURIComponent(module)}?error=${encodeURIComponent(why.slice(0, 400))}`, "cache-control": "no-store" } });
  const setupGo: RawRoute = {
    method: "GET",
    path: "/api/connections/setup/:module/go/:state",
    auth: "session",
    async raw(_req, ctx) {
      const module = ctx.params.module ?? "";
      if (!ctx.user || !(await owner(ctx.ws, ctx.user)) || !d.setup?.go) return setupBack(module, "only the owner sets this up");
      const to = d.setup.go(ctx.ws, module, ctx.params.state ?? "", ctx.user);
      if ("kind" in to) return setupBack(module, to.why);
      const target = new URL(to.url);
      if (!to.form) return new Response(null, { status: 303, headers: { location: target.href, "cache-control": "no-store" } });
      // A form the browser posts to the vendor (it takes the manifest only that way), sent by itself; the button is the fallback.
      const nonce = randomUUID();
      const fields = Object.entries(to.form).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
      return html(
        `<title>Continue</title><form id="go" method="post" action="${esc(target.href)}">${fields}<button>Continue to ${esc(target.host)}</button></form><script nonce="${nonce}">document.getElementById("go").submit()</script>`,
        { "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${target.origin}; base-uri 'none'; frame-ancestors 'none'` },
      );
    },
  };
  const setupReturn: RawRoute = {
    method: "GET",
    path: "/api/connections/setup/:module/return/:state",
    auth: "none",
    async raw(req, ctx) {
      const to = `/api/connections/setup/${encodeURIComponent(ctx.params.module ?? "")}/finish/${encodeURIComponent(ctx.params.state ?? "")}${new URL(req.url).search}`;
      return html(`<title>Back</title><meta http-equiv="refresh" content="0;url=${esc(to)}"><a href="${esc(to)}">Continue</a>`, { "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
    },
  };
  const setupFinish: RawRoute = {
    method: "GET",
    path: "/api/connections/setup/:module/finish/:state",
    auth: "session",
    async raw(req, ctx) {
      const module = ctx.params.module ?? "";
      if (!ctx.user || !(await owner(ctx.ws, ctx.user)) || !d.setup?.back) return setupBack(module, "only the owner sets this up");
      const r = await d.setup.back(ctx.ws, module, ctx.params.state ?? "", ctx.user, Object.fromEntries(new URL(req.url).searchParams));
      if ("kind" in r) return setupBack(module, r.why);
      return new Response(null, { status: 303, headers: { location: `/#/connections/setup/${encodeURIComponent(module)}?flow=${encodeURIComponent(r.flow)}&done=${encodeURIComponent(r.step)}`, "cache-control": "no-store" } });
    },
  };

  return [setupGo, setupReturn, setupFinish];
}
