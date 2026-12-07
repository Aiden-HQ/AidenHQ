import type { AuthorKind, FlowSummary, IdleList, JourneyInfo, JourneyList, JourneySort, Waterfall } from "./legacy/flow";
import type { SecretMapView, AgentProfile, TaskRow, FeatureCost, Features, Advisory, Agents, AsideMessage, Lineage, Home, Approval, Board, Bucket, ChatAgent, ChatDetail, LaneAgent, LaneMessage, ChatRow, CostLedger, CostTop, IssueView, Models, ModuleDetail, ModuleRow, NeedsYou, PageRow, RecurringView, RosterAgent, RunTrace, Scorecard, SettingChange, SharePreview, FiledChange, SettingsData, Update, SessionRow } from "./types";
import type { ConnectionsData } from "./connections";
import { APPS_PAGE, BUILDER_KEYS, readApps, readDeploys, readLogs, writeFailure, type AppAccess } from "./modules/apps-platform/data";
import type { ListedData, RefreshResult, SaveBody, TestBody, TestResult as ListedTestResult } from "./legacy/listed-connections";
import type { TimelineEntry } from "./legacy/timeline";
import type { Explanation } from "./legacy/explain";
import type { CatalogModel } from "./shared/model-catalog";
import type { ModelProviderView } from "./legacy/settings-provider";
import type { PushDevice, BrowseModule, GrantConnection, LibraryPlan, MarketplaceRow, NotifyTestResult, SavedView, ScheduledRow, GetStartedAct, GetStartedView, TeammateReach, TeammateStart, TeammatesList, TrialView, ViewSpec, WorkCard } from "./types";

async function call<T>(method: string, path: string, body?: unknown, answered?: Response, timeoutMs?: number): Promise<T> {
  // The deadline is its own signal, so any abort of it (fetch or a stalled body read) reads as this call's timeout.
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = answered ?? await fetch(path, {
      method,
      headers: { accept: "application/json", ...(method === "GET" ? {} : { "content-type": "application/json", "x-aidenhq-board": "1" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    text = await res.text();
  } catch (e) {
    if (signal?.aborted) throw new Error("the board took too long to answer — check the board before trying again");
    throw e;
  }
  // A proxy's HTML error page is not the board's JSON: the status still decides, so a restart reads as one.
  let data: { error?: string; why?: string; code?: string; redo?: Redo } = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (e) {
    if (res.ok) throw e;
  }
  // Not signed in, or no authenticator yet: the app shows the right screen.
  if ((res.status === 401 && (data.error === "sign in" || data.code === "signed_out")) || (res.status === 403 && data.error === "totp")) throw new SignInRequired();
  if (!res.ok) throw new HttpStatusError(res.status, data.error ?? data.why ?? `${res.status}`, data.redo);
  return data as T;
}

/** A reply that must be a whole task (the drawer stores it): anything else is refused here, not read as one. */
export function asIssue(v: IssueView): IssueView {
  if (!v || typeof v !== "object" || !Array.isArray(v.crew)) throw new Error("the board's answer wasn't a task");
  return v;
}

/** A saved board written at a stale revision: `current` is the row now (null: deleted elsewhere). */
export class ViewConflict extends Error {
  constructor(readonly current: SavedView | null) {
    super(current ? "This board changed elsewhere" : "This board was deleted elsewhere");
  }
}
async function viewWrite<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, { method, headers: { accept: "application/json", "content-type": "application/json", "x-aidenhq-board": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status !== 409) return call<T>(method, path, body, res);
  throw new ViewConflict(((await res.json()) as { current: SavedView | null }).current);
}

/** A file's bytes as base64 (uploads are JSON, like every other write: checkRequest). */
function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** Not signed in (or the session ended), or an admin without an authenticator yet. */
export class SignInRequired extends Error {
  constructor() {
    super("sign in");
  }
}

/** A refused request, with its HTTP status: a page can tell a 409 (the service is still restarting) from a failure. */
/** A setup step to redo (an id in the flow's steps) and the console page that does it: Google's errors name one. */
export interface Redo {
  step: string;
  link: string;
}

/** A connection's live test: it works (`detail` says what answered), or what is wrong with the one thing to do. */
export type TestResult = { ok: true; detail?: string } | { ok: false; message: string; fix?: string; redo?: Redo };

export class HttpStatusError extends Error {
  readonly status: number;
  readonly redo?: Redo;
  constructor(status: number, message: string, redo?: Redo) {
    super(message);
    this.status = status;
    this.redo = redo;
  }
}

/** A sign-in's Connect dialog (Connect.tsx) as GET /api/sign-ins/<id> returns it: `scopes` only when the vendor offers a choice. */
export interface SignInView {
  id: string;
  label: string;
  connect: string;
  /** Its per-install values are in place (asked afresh: the dialog waits on it after a save). */
  configured: boolean;
  /** It needs the owner's values (its address, or a token that isn't working yet): `fields` are what to ask. */
  asks: boolean;
  /** Why it stopped working, when the service said. */
  detail?: string;
  /** Per field's secret, when the services its save restarts last read it: a value saved before then (signInSecret's `saved`) is in use. */
  restarted: Record<string, string>;
  /** `address`: a per-company address, shown again (`value`, the saved one) when the vendor refuses it; `suggested`: a guess from the signed-in email. */
  fields: { secret: string; label: string; pattern: string; help?: string; address?: true; value?: string; suggested?: string }[];
  scopes: { supported: string[]; recommended: string[]; granted?: string[] } | null;
  state: string;
  /** How the vendor sends the browser back from here: `callback` (the board's own https address: the tab finishes by itself), `loopback` (an address that may not load: pasted back), `none` (not from this address: see `preflight`). */
  via: "callback" | "loopback" | "none";
  /** A loopback (paste) attempt is possible for it: false for a vendor that takes https only. */
  canPaste: boolean;
  /** The loopback address a `loopback` sign-in ends on, whose full address (with its code) the owner pastes back; null otherwise. */
  redirect: string | null;
  /** When the last sign-in landed (changes when one finishes, so a waiting dialog sees it even on a Reconnect); null: never. */
  landed: string | null;
  /** redirect: the vendor sends the browser back; device: a code typed on the vendor's page; qr: a link scanned in the vendor's app (DeviceSignIn in Connect.tsx). */
  mode?: "redirect" | "device" | "qr";
  /** Its service can revoke the sign-in at the vendor (Disconnect). */
  disconnect?: true;
  /** A qr sign-in that can also link by a code typed in the vendor's app for the person's phone number. */
  phone?: true;
  /** What stops this sign-in before it starts, in words. */
  preflight?: string | null;
}

/** The Board API's pairing step and state (`core/src/board/contract.ts`: PairStep, PairState). */
export interface PairStep { kind: "qr" | "code" | "password_needed"; value?: string; label?: string; hint?: string }
export interface PairState { state: "waiting" | "linked" | "failed"; step?: PairStep; account?: string; why?: string }
const pairing = (p: { expiresAt?: number; interval?: number }) => ({ expires_in: p.expiresAt ? Math.max(1, Math.round((p.expiresAt - Date.now()) / 1000)) : 300, interval: p.interval ?? 2 });
/** What the dialog follows: a QR code (it refreshes), the password step, linked, or why it stopped. */
const deviceProgress = (s: PairState): DeviceProgress => {
  if (s.state === "linked") return { state: "ok" };
  if (s.state === "failed") return { state: "failed", ...(s.why ? { detail: s.why } : {}) };
  if (s.step?.kind === "password_needed") return { state: "secret", secret: { label: s.step.label ?? "Password", ...(s.step.hint ? { hint: s.step.hint } : {}) } };
  return { state: "pending", ...(s.step?.kind === "qr" && s.step.value ? { qr: s.step.value } : {}) };
};

/** A device sign-in's code, for the person to type on the vendor's page; the board then follows it. */
export type DeviceCode =
  | { user_code: string; verification_uri: string; verification_uri_complete?: string; expires_in: number; interval: number }
  | { qr: string; expires_in: number; interval: number };
export interface DeviceProgress {
  state: "idle" | "pending" | "secret" | "ok" | "expired" | "denied" | "cancelled" | "failed";
  detail?: string;
  /** The current link while pending; it refreshes. */
  qr?: string;
  /** While state is secret: one transient value the service asks for (a password). */
  secret?: { label: string; hint?: string };
}

/** Organisations that run internal apps (GET /api/organisations): the connections each fills, and the one the email suggests. */
export interface Organisations {
  organisations: { id: string; name: string; domains: string[]; connections: string[] }[];
  suggested: string | null;
  chosen: string | null;
  /** Per module: the organisation whose app is that module's client now (none once the owner pastes their own). */
  applied: Record<string, string>;
}

/** A module's advanced flow: the person's own app, for what the basic sign-in can't do. */
interface AdvancedFlowView {
  title: string;
  why: string;
  effort: string;
  admin?: string;
  steps: string;
  capabilities: string[];
  secrets?: string[];
  fields?: { secret: string; label: string; pattern: string; help?: string }[];
  console_url?: string;
  pair_url?: string;
  done: boolean;
}

/** One module's setup flow as GET /api/setup-flows returns it (services/board/src/setup-flows.ts). */
/** One way to get a flow's paste values (board.setup_flows `ways`). */
export interface SetupWay {
  id: string;
  title: string;
  detail: string;
  effort?: string;
  steps?: string;
  organisation?: boolean;
  paste?: boolean;
  fallback?: boolean;
  domains?: string[];
}

export interface SetupFlowView {
  module: string;
  order: number;
  title: string;
  why: string;
  effort: string;
  steps: string;
  before_connect?: string;
  console_scopes?: string[];
  ways?: SetupWay[];
  secrets?: string[];
  fields?: { secret: string; label: string; pattern: string; help?: string }[];
  signin?: string;
  connect_url?: string;
  pair_url?: string;
  pair?: "status";
  console_url?: string;
  /** The exact redirect its sign-in sends (the steps' {redirect_url}): what a hand-made client must list. */
  redirect_url?: string;
  /** A connect-path flow's return (`callback`: the tab comes back to the board by itself; `loopback`: pasted back). */
  redirect_via?: "callback" | "loopback";
  present: Record<string, boolean>;
  signedIn: boolean;
  /** A sign-in just landed here and the page is waiting for its next read to say so: a pending step, never the Connect prompt. */
  pending?: boolean;
  /** Signed in, and its Reconnect may pick what to grant. */
  scopes?: boolean;
  paired: boolean;
  /** A saved secret's services are being recreated: the Pair step waits rather than treating the module's 409 as an error. */
  restarting?: boolean;
  /** How much of that restart is left (ms): the page counts it down on its own clock, which need not match the board's. */
  restarting_for?: number;
  done: boolean;
  dismissed: boolean;
  /** A module with modes (board.setup_flows `choose`): what is live, what the owner picked, and the options. */
  choose?: SetupChoice;
  /** Who else may need to approve. */
  admin?: string;
  /** Its sign-in is a device code (Connect opens the code dialog). */
  signin_mode?: "device" | "qr";
  advanced?: AdvancedFlowView;
  /** With an advanced flow: the basic option's short name and what it gives (the page's two option cards). */
  label?: string;
  capabilities?: string[];
  /** The module makes or updates the vendor app from a pasted short-lived token. */
  app?: SetupAppView;
}

/** A module's app maker (board.setup_flows `app`): the token's field, and the app it made or updated last. */
export interface SetupAppView {
  label: string;
  pattern: string;
  help: string;
  console_url?: string;
  /** null: the module didn't answer. */
  status: SetupAppStatus | null;
  /** This flow's secrets the chosen organisation supplies (its app is the sign-in's). */
  org_secrets: string[];
}
interface SetupAppStatus {
  app_id: string | null;
  part: "basic" | "advanced" | null;
  /** The app has today's manifest for its part. */
  current: boolean;
  /** current but for its sign-in redirect URLs: updated here, no bot reinstall needed. */
  redirectStale?: boolean;
  url: string | null;
}

export interface SetupChoice {
  setting: string;
  value: string | null;
  chosen: string | null;
  options: { value: string; label: string; detail: string; unavailable?: string; inputs?: { setting: string; label: string; help?: string; pattern: string; value: string }[] }[];
}

export interface Session {
  mode: "lan";
  account?: { id: string; email: string; name: string; role: "admin" | "user"; owner: boolean } | null;
  /** The modules' sign-ins (board.signins) work from this address: the board's https address, or loopback. */
  signInConnect?: boolean;
  /** The kernel's admin listener: sign-in and your password. */
  adminUrl?: string | null;
  /** The server's web build id (build.ts): a tab compares it with the build it booted with and reloads when it changed. */
  build?: string;
}

export interface Account {
  id: string;
  email: string;
  name: string;
  role: "admin" | "user";
  owner: boolean;
  twoFactorEnabled: boolean;
  disabled: boolean;
  lockedUntil: string | null;
  createdAt: string;
}

export interface AuthSession {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  updatedAt: string;
  current: boolean;
}

export interface AppAdmins {
  app: string;
  host: string;
  default: string;
  admins: string[];
}

export interface McpClient {
  id: string;
  client: string;
  lastUsed: string | null;
}

export const accountsApi = {
  /** The Claude apps (MCP clients) this admin has signed in, and ending one. */
  mcpClients: () => call<{ grants: McpClient[] }>("GET", "/api/accounts/mcp-clients"),
  revokeMcpClient: (id: string) => call("POST", `/api/accounts/mcp-clients/${id}/revoke`, {}),
  sessions: () => call<{ sessions: AuthSession[] }>("GET", "/api/accounts/sessions"),
  revokeSession: (id: string) => call("POST", `/api/accounts/sessions/${id}/revoke`, {}),
  list: () => call<{ accounts: Account[]; me: string }>("GET", "/api/accounts"),
  /** Each shared app, its admins (AidenHQ admins are admins of every app) and default; name or remove an app admin. */
  appAdmins: () => call<{ apps: AppAdmins[] }>("GET", "/api/app-admins"),
  setAppAdmin: (app: string, email: string, admin: boolean) => call("POST", `/api/app-admins/${encodeURIComponent(app)}`, { email, admin }),
  invite: (email: string, name: string, role: "admin" | "user") => call<{ account: Account; url: string | null }>("POST", "/api/accounts", { email, name, role }),
  setRole: (id: string, role: "admin" | "user") => call<Account>("POST", `/api/accounts/${id}/role`, { role }),
  setDisabled: (id: string, disabled: boolean) => call<Account>("POST", `/api/accounts/${id}/${disabled ? "disable" : "enable"}`, {}),
  newLink: (id: string) => call<{ url: string | null }>("POST", `/api/accounts/${id}/link`, {}),
};

/** The kernel's admin listener (from /api/session): sign-in. */
export const admin = { url: "" };

const pageTool = (page: string, tool: string, args: Record<string, unknown>, request?: string) =>
  call<{ result: unknown }>("POST", `/api/pages/${page}/tools/${tool}`, { arguments: args, ...(request ? { request } : {}) });

export const api = {
  session: () => call<Session>("GET", "/api/session").then((s) => ((admin.url = s.adminUrl ?? ""), s)),
  /** The board's own session ends (the kernel's sign-in stays; sign out there too from Password). */
  signOut: () => call<{ ok: boolean }>("POST", "/api/sign-out", {}),
  board: () => call<Board>("GET", "/api/board"),
  /** Task search (docs/design/task-search.md): the hit ids, the closed hits as Done cards, and whether meaning search answered. */
  search: (q: string, page?: { after: string; keyword: boolean }) => call<{ ids: string[]; done: WorkCard[]; next: string | null; semantic: boolean }>("GET", `/api/search?q=${encodeURIComponent(q)}${page ? `&after=${encodeURIComponent(page.after)}${page.keyword ? "&keyword=1" : ""}` : ""}`),
  /** Sessions (src/sessions.ts): `enabled` false when the sessions module is off. */
  sessions: () => call<{ enabled: boolean; agent: string | null; sessions: SessionRow[] }>("GET", "/api/sessions"),
  /** Signed, short-lived path to a session's terminal (only its creator gets them). */
  sessionOpen: (task: string) => call<{ term: string }>("POST", `/api/sessions/${encodeURIComponent(task)}/open`, {}),
  views: () => call<{ views: SavedView[] }>("GET", "/api/views"),
  addView: (name: string, spec: ViewSpec) => call<SavedView>("POST", "/api/views", { name, spec }),
  /** A 409 (changed or deleted elsewhere) throws ViewConflict with the row as it is now. */
  updateView: (v: { id: string; rev: number; name?: string; spec?: ViewSpec }) => viewWrite<SavedView>("PUT", `/api/views/${v.id}`, { rev: v.rev, ...(v.name ? { name: v.name } : {}), ...(v.spec ? { spec: v.spec } : {}) }),
  deleteView: (v: { id: string; rev: number }) => viewWrite<{ ok: true }>("DELETE", `/api/views/${v.id}?rev=${v.rev}`),
  /** Every chat (⌘K), or one agent's page of chats (`state`: active or settled, newest first; `more`: a next page, read from `next_offset`). */
  chats: (agent?: string, opts: { offset?: number; state?: "active" | "settled" } = {}) =>
    call<{ chats: ChatRow[]; agents: ChatAgent[]; more?: boolean; next_offset?: number }>("GET", `/api/chats${agent ? `?${new URLSearchParams({ agent, offset: String(opts.offset ?? 0), state: opts.state ?? "active" })}` : ""}`),
  home: (from?: string) => call<Home>("GET", `/api/home${from ? `?from=${encodeURIComponent(from)}` : ""}`),
  homeSeen: (asOf: string) => call<{ seen: string }>("POST", "/api/home/seen", { as_of: asOf }),
  /** Hide a row from Home until 08:00 on `date` (YYYY-MM-DD, after today), or with no date bring a hidden row back. */
  homeSnooze: (id: string, date: string | null) => call<{ until?: string }>("POST", "/api/home/snooze", date === null ? { id, on: false } : { id, on: true, date }),
  chat: (ref: string) => call<ChatDetail>("GET", `/api/chats/${encodeURIComponent(ref)}`),
  newChat: (text: string, agent?: string) => call<{ identifier: string }>("POST", "/api/chats", { text, ...(agent ? { agent } : {}) }),
  /** The fast chat lane (LaneChat.tsx): its agents (empty without a lane), and one agent's conversation after message `after`. */
  lane: () => call<{ agents: LaneAgent[] }>("GET", "/api/lane"),
  laneMessages: (key: string, after: string) => call<{ messages: LaneMessage[]; busy: boolean }>("GET", `/api/lane/${encodeURIComponent(key)}/messages${after ? `?after=${encodeURIComponent(after)}` : ""}`),
  laneSend: (key: string, text: string) => call<{ ok: boolean }>("POST", `/api/lane/${encodeURIComponent(key)}/messages`, { text }),
  notRight: (ref: string, text: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/not-right`, { text }),
  needsYou: () => call<NeedsYou>("GET", "/api/needs-you"),
  approvals: () => call<{ approvals: Approval[] }>("GET", "/api/approvals"),
  agents: () => call<Agents>("GET", "/api/agents"),
  /** The fleet without run history: the Agents page's first paint. */
  roster: () => call<{ roster: RosterAgent[] }>("GET", "/api/agents/roster"),
  /** Not the server's cached list: a teammate that was just added is in it. */
  rosterFresh: () => call<{ roster: RosterAgent[] }>("GET", "/api/agents/roster?fresh"),
  agentProfile: (key: string) => call<{ profile: AgentProfile }>("GET", `/api/agents/by-key/${encodeURIComponent(key)}`),
  /** Lane B: pause or resume an agent now; `stop` also cancels its live runs. */
  pauseAgent: (key: string, body: { paused: boolean; stop?: boolean }) => call<{ status: string }>("POST", `/api/agents/by-key/${encodeURIComponent(key)}/pause`, body),
  pauseRoutine: (id: string, paused: boolean) => call<{ status: string; next?: string }>("POST", `/api/routines/${encodeURIComponent(id)}/pause`, { paused }),
  agentOpenTasks: (key: string) => call<{ needs: TaskRow[]; ongoing: TaskRow[] }>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/tasks?view=open`),
  agentHistory: (key: string, opts: { q?: string; status?: "done" | "cancelled"; offset?: number } = {}) => {
    const p = new URLSearchParams({ view: "history", ...(opts.q ? { q: opts.q } : {}), ...(opts.status ? { status: opts.status } : {}), ...(opts.offset ? { offset: String(opts.offset) } : {}) });
    return call<{ rows: TaskRow[]; next: number | null }>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/tasks?${p}`);
  },
  agentTimeline: (key: string) => call<{ entries: TimelineEntry[] }>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/timeline`),
  /** One card by its id, whatever its age. */
  approval: (id: string) => call<{ approval: Approval }>("GET", `/api/approvals/${encodeURIComponent(id)}`),
  /** One card decided on the board, against the digest it showed (the kernel checks the board session). */
  decide: (id: string, digest: string, decision: "approve" | "reject", reason?: string) =>
    call<{ id: string; ok: boolean; state?: string }>("POST", `/api/approvals/${encodeURIComponent(id)}/decide`, { digest, decision, ...(reason ? { reason } : {}) }),
  explain: (id: string) => call<{ explanation: Explanation }>("GET", `/api/approvals/${encodeURIComponent(id)}/explain`),
  scorecard: (id: string) => call<Scorecard>("GET", `/api/agents/${encodeURIComponent(id)}/scorecard`),
  signIn: (id: string, params?: Record<string, string>) => call<SignInView>("GET", `/api/sign-ins/${encodeURIComponent(id)}${params && Object.keys(params).length ? `?${new URLSearchParams(params)}` : ""}`),
  signInDismiss: (id: string, key: string) => call<{ ok: boolean }>("POST", `/api/sign-ins/${encodeURIComponent(id)}/dismiss`, { key }),
  /** `params`: the account or app the pasted address is for (its own client proved it takes loopback). */
  signInFinish: (id: string, url: string, params?: Record<string, string>) => call<{ ok: boolean }>("POST", `/api/sign-ins/${encodeURIComponent(id)}/finish`, { url, ...params }),
  // An adapter's pairing (a QR code, a two-step password, a code typed in the vendor's app) on the kernel's Board API; `id` is the connection's name.
  deviceStart: (id: string) => call<{ pair: PairStep & { expiresAt?: number; interval?: number } }>("POST", `/api/connections/${encodeURIComponent(id)}/connect`, {}).then(({ pair }): DeviceCode => ({ qr: pair.kind === "qr" ? (pair.value ?? "") : "", ...pairing(pair) })),
  deviceProgress: (id: string) => call<PairState>("GET", `/api/connections/${encodeURIComponent(id)}/pair`).then(deviceProgress),
  deviceSecret: (id: string, value: string) => call<{ ok: boolean }>("POST", `/api/connections/${encodeURIComponent(id)}/pair/submit`, { value }),
  disconnect: (id: string, account?: string) => call<{ ok: boolean }>("POST", `/api/sign-ins/${encodeURIComponent(id)}/disconnect`, account ? { account } : {}),
  devicePhone: (id: string, phone: string) => call<{ pair: PairStep & { expiresAt?: number } }>("POST", `/api/connections/${encodeURIComponent(id)}/connect`, { phone }).then(({ pair }) => ({ code: pair.value ?? "", expires_in: pairing(pair).expires_in })),
  deviceCancel: (id: string) => call<{ ok: boolean }>("POST", `/api/connections/${encodeURIComponent(id)}/pair/cancel`, {}),
  googleFinish: (url: string) => call<{ ok: boolean }>("POST", "/api/google/finish", { url }),
  googlePrimary: (account: string) => call<{ ok: boolean }>("POST", "/api/google/primary", { account }),
  organisations: () => call<Organisations>("GET", "/api/organisations"),
  /** `explicit`: the owner pressed a button that names the organisation's app ("Use Polygon Labs's app"); only that replaces a saved Slack app. */
  organisationApply: (id: string, module?: string, explicit?: boolean) => call<{ ok: boolean; results: { module: string; secret: string; ok: boolean; error?: string }[] }>("POST", `/api/organisations/${encodeURIComponent(id)}/apply`, { ...(module ? { module } : {}), ...(explicit ? { explicit: true } : {}) }),
  signInSecret: (id: string, secret: string, value: string) => call<{ ok: boolean; saved: string }>("POST", `/api/sign-ins/${encodeURIComponent(id)}/secret`, { secret, value }),
  /** `fresh`: the flow whose sign-in just landed is read live; the other flows keep the board's minute's cache. */
  setupFlows: (fresh?: string) => call<{ flows: SetupFlowView[]; board_url: string }>("GET", `/api/setup-flows${fresh ? `?fresh=${encodeURIComponent(fresh)}` : ""}`),
  setupSecret: (module: string, secret: string, value: string) => call<{ ok: boolean; restarted?: string[]; restarting_for?: number }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/secret`, { secret, value }),
  setupChoose: (module: string, value: string, inputs: Record<string, string>) => call<{ ok: boolean; identifier?: string }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/choose`, { value, inputs }),
  setupDismiss: (module: string) => call<{ ok: boolean }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/dismiss`, {}),
  setupApp: (module: string, token: string, part: "basic" | "advanced", appId?: string, own?: boolean) => call<{ status?: SetupAppStatus; saved: string[] }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/app`, { token, part, ...(appId ? { app_id: appId } : {}), ...(own ? { own: true } : {}) }),
  /** An app for one more workspace of the same service: its public client ID back, nothing saved. */
  setupWorkspaceApp: (module: string, token: string) => call<{ client_id: string }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/app`, { token, part: "basic", workspace: true }),
  setupPair: (module: string) => call<{ code: string; link?: string; link_label?: string; minted_at: number; expires_in?: number }>("POST", `/api/setup-flows/${encodeURIComponent(module)}/pair`, {}),
  setupPaired: (module: string) => call<{ paired: boolean; paired_at?: string | number; stalled?: { observed: string[]; check: string[] } }>("GET", `/api/setup-flows/${encodeURIComponent(module)}/pair`),
  /** Home's Get started card and tips (src/get-started.ts): null for anyone but the owner. */
  getStarted: () => call<{ getStarted: GetStartedView | null }>("GET", "/api/get-started").then((r) => r.getStarted),
  getStartedDo: (act: GetStartedAct) => call<{ ok: true }>("POST", "/api/get-started", act),
  /** Hiring and onboarding (src/teammates.ts): every catalog teammate, the one to offer first, and who builds new ones. */
  teammates: () => call<TeammatesList>("GET", "/api/teammates"),
  /** After its module is applied: resume its routines and run its trial once (`trial: false` resumes only). */
  teammateStart: (ref: string, body: { trial?: boolean } = {}) => call<TeammateStart>("POST", `/api/teammates/${encodeURIComponent(ref)}/start`, body),
  teammateTrial: (ref: string) => call<TrialView>("GET", `/api/teammates/${encodeURIComponent(ref)}/trial`),
  teammateReach: (key: string) => call<TeammateReach>("GET", `/api/teammates/${encodeURIComponent(key)}/reach`),
  /** The phone app's push devices (channel-push, through the board). */
  push: () => call<{ key: string; devices: PushDevice[] }>("GET", "/api/push"),
  pushAdd: (subscription: unknown, label: string) => call<{ id: string }>("POST", "/api/push", { subscription, label }),
  pushRemove: (id: string) => call<unknown>("DELETE", `/api/push/${encodeURIComponent(id)}`),
  /** One fixed test card through one transport only; its answer as the transport gave it. */
  notifyTest: (transport: string) => call<NotifyTestResult>("POST", "/api/notify/test", { transport }),
  modules: () => call<{ modules: ModuleRow[]; advisories: Advisory[] }>("GET", "/api/modules"),
  pages: () => call<{ pages: PageRow[] }>("GET", "/api/pages"),
  /** A module view's tool call (ModuleView.tsx): the module's JSON-RPC answer, `result` or `error`. */
  viewCall: (page: string, name: string, args: unknown) => call<{ result?: unknown; error?: { code?: number; message?: string } }>("POST", `/api/pages/${page}/call`, { name, arguments: args ?? {} }),
  /** The owner's Save of the settings a module view proposed. */
  viewSave: (page: string, changes: unknown[]) => call<{ identifier: string; state?: string }>("POST", `/api/pages/${page}/save`, { changes }),
  /** A page's Sign-ins panel: which keys are set (never a value), then the owner's Set / Replace (`values`) or Clear (null) of one key. */
  pageSecrets: (page: string) => call<{ maps: SecretMapView[] }>("GET", `/api/pages/${page}/secrets`),
  pageSecretSet: (page: string, secret: string, key: string, values: Record<string, string> | null) => call<{ ok: boolean }>("POST", `/api/pages/${page}/secrets/${secret}/${key}`, { values }),
  module: (name: string) => call<ModuleDetail>("GET", `/api/modules/${encodeURIComponent(name)}`),
  /** Installed modules whose setup flow isn't done (docs/design/guided-setup.md); a 404 means no flows. */
  settings: () => call<SettingsData>("GET", "/api/settings"),
  modelCatalog: (provider?: string) => call<{ models: CatalogModel[]; provider?: string | null }>("GET", `/api/model-catalog${provider ? `?provider=${encodeURIComponent(provider)}` : ""}`),
  modelProvider: () => call<ModelProviderView>("GET", "/api/model-provider"),
  /** Settings' three model picks (src/settings-provider.ts): a model id each, validated by the kernel. */
  setModelPicks: (picks: { default?: string; checker?: string; advisor?: string }) => call<ModelProviderView>("PUT", "/api/model-provider/picks", picks),
  connections: (fresh = false) => call<ConnectionsData>("GET", `/api/settings/connections${fresh ? "?fresh" : ""}`),
  /** The connections added from a form (Add connection), with each OAuth one's sign-in state; the agents that can be granted them. */
  listedConnections: () => call<ListedData & { signIns: Record<string, { state: string; configured: boolean; since: string; detail?: string; offer?: boolean } | null> }>("GET", "/api/connections"),
  testConnection: (b: TestBody) => call<ListedTestResult>("POST", "/api/connections/test", b),
  saveConnection: (b: SaveBody) => call<{ identifier: string; revision: number }>("POST", "/api/connections/save", b),
  removeConnection: (b: { name: string; revision: number }) => call<{ identifier: string }>("POST", "/api/connections/remove", b),
  refreshConnection: (name: string) => call<RefreshResult>("POST", "/api/connections/refresh", { name }),
  /** Files a settings change as the Engineer's task; its commit becomes an apply card. */
  testGoogle: () => call<TestResult>("POST", "/api/google/check"),
  testSignIn: (id: string) => call<TestResult>("POST", `/api/sign-ins/${encodeURIComponent(id)}/check`),
  changeSettings: (changes: SettingChange[]) => call<{ identifier: string }>("POST", "/api/settings/change", { changes }),
  sharePreview: (b: { module: string; repo: string; ref: string }) => call<SharePreview>("POST", "/api/modules/share/preview", b),
  settingsChanges: () => call<{ changes: FiledChange[] }>("GET", "/api/settings/changes"),
  /** One call of a module page's tool (`POST /api/pages/<page>/tools/<tool>`): the module's answer. A write carries `request`, the id of one press, so a retry applies once. */
  pageTool: pageTool,
  apps: () => pageTool(APPS_PAGE, "app_list", {}).then((r) => readApps(r.result)),
  /** New teammates being designed or just hired: the same record as an app's build, by `kind`. */
  teammateBuilds: () => api.apps().then((d) => ({ builds: d.builds.filter((b) => b.kind === "teammate") })),
  appStatus: (name: string) => pageTool(APPS_PAGE, "app_status", { name }).then((r) => readDeploys(r.result)),
  appLogs: (name: string) => pageTool(APPS_PAGE, "app_logs", { name }).then((r) => ({ logs: readLogs(r.result) })),
  /** Deploy (the app's newest commit), restart or roll back: one press, one `request` id. */
  appRun: (tool: "app_deploy" | "app_restart" | "app_rollback", name: string, request: string) => pageTool(APPS_PAGE, tool, { name }, request).then((r) => writeFailure(r.result)),
  /** The agents that build (the apps platform's, the agent builder's), found on the roster by their keys. */
  buildBuilders: () =>
    api.agents().then(({ roster = [] }) => {
      const find = (key: string) => roster.find((a) => a.key === key);
      const pick = (key: string) => { const a = find(key); return a ? { key, name: a.name } : null; };
      return { app: pick(BUILDER_KEYS.app), teammate: pick(BUILDER_KEYS.teammate) };
    }),
  /** Who may open each app (the owner's Board routes over the gate's rows). */
  appAccessAll: () => call<{ apps: AppAccess[] }>("GET", "/api/app-access"),
  setAppAccess: (app: string, body: { host?: string | null; aud?: string | null; default_role?: string }) => call<AppAccess>("POST", `/api/apps/${encodeURIComponent(app)}/access`, body),
  setAppRole: (app: string, email: string, role: string | null) => call<AppAccess>("POST", `/api/apps/${encodeURIComponent(app)}/roles`, { email, role }),
  costLedger: (q: URLSearchParams) => call<CostLedger>("GET", `/api/costs/ledger?${q}`),
  featureCost: (ref: string) => call<{ cost: FeatureCost | null }>("GET", `/api/issues/${encodeURIComponent(ref)}/feature-cost`),
  features: () => call<Features>("GET", "/api/costs/features"),
  flow: (days: number, scope: string, journey: string) => call<{ summary: FlowSummary | null; idle: IdleList }>("GET", `/api/flow?days=${days}&scope=${encodeURIComponent(scope)}${journey ? `&journey=${encodeURIComponent(journey)}` : ""}`),
  flowItem: (id: string) => call<Waterfall>("GET", `/api/flow/item?id=${encodeURIComponent(id)}`),
  flowJourneys: () => call<{ journeys: JourneyInfo[] }>("GET", "/api/flow/journeys"),
  flowJourney: (name: string, days: number, author: AuthorKind[], sort: JourneySort) =>
    call<JourneyList | null>("GET", `/api/flow/journey?name=${encodeURIComponent(name)}&days=${days}&author=${author.join(",")}&sort=${sort}`),
  costTop: (q: URLSearchParams) => call<CostTop>("GET", `/api/costs/top?${q}`),
  run: (id: string) => call<RunTrace>("GET", `/api/runs/${encodeURIComponent(id)}`),
  issue: (ref: string) => call<IssueView>("GET", `/api/issues/${encodeURIComponent(ref)}`),
  lineage: (ref: string) => call<Lineage>("GET", `/api/issues/${encodeURIComponent(ref)}/lineage`),
  /** The owner's Stop: the kernel ends the task's running job; the task stays open. */
  stop: (ref: string) => call<{ stopped: number }>("POST", `/api/issues/${encodeURIComponent(ref)}/stop`, {}),
  settle: (ref: string, settled: boolean) => call<{ settled: boolean }>("POST", `/api/issues/${encodeURIComponent(ref)}/settle`, { settled }),
  /** The side chat: answered by a model, never posted on the task, never waking its agent. */
  aside: (ref: string, messages: AsideMessage[]) => call<{ answer: string }>("POST", `/api/issues/${encodeURIComponent(ref)}/aside`, { messages }),
  update: (ref: string, u: Update) => call<IssueView>("PATCH", `/api/issues/${encodeURIComponent(ref)}`, u),
  /** `brief`: the chat's send, which refetches the chat itself; the board then skips building the whole task view. */
  comment: (ref: string, body: string, answer = false, brief = false, sendId?: string) =>
    call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/comments`, { body, ...(answer ? { answer: true } : {}), ...(brief ? { brief: true } : {}), ...(sendId ? { send_id: sendId } : {}) }).then((v) => (brief ? v : asIssue(v))),
  /** An answer to the task's open question, bound to the wait it answers (`waitSince`): refused when that wait is no longer the open one or was answered. */
  answer: (ref: string, body: string, waitSince: string) => call<{ identifier: string; message: string }>("POST", `/api/issues/${encodeURIComponent(ref)}/answer`, { body, wait_since: waitSince }),
  attach: async (ref: string, file: File) =>
    call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/files`, { name: file.name, type: file.type, data: await base64(file) }),
  move: (ref: string, bucket: Bucket, position: "top" | "bottom" = "top") => call("POST", `/api/issues/${encodeURIComponent(ref)}/move`, { bucket, position }),
  order: (bucket: Bucket, ids: string[]) => call("PUT", `/api/buckets/${bucket}`, { ids }),
  carried: (action: "keep" | "tomorrow" | "later") => call<{ ok: true; count: number }>("POST", "/api/buckets/today/carried", { action }),
  // The only call with a deadline: a create that stalls must hand the dialog back. 45s clears the server's four bounded
  // context() reads and the create write, so a normal create is never cut off.
  create: (title: string, bucket: Bucket, description = "") => call<{ id: string; identifier: string }>("POST", "/api/issues", { title, bucket, description }, undefined, 45_000),
  schedule: (ref: string, body: { date: string; bucket?: Bucket; park?: Bucket } | { clear: true }) =>
    call<{ scheduled: IssueView["scheduled"]; movedNow: boolean }>("POST", `/api/issues/${encodeURIComponent(ref)}/schedule`, body),
  recurring: (ref: string, body: { action: "set"; schedule: { every?: string; between?: [string, string]; days?: string[]; at?: string; crons?: string[]; timezone?: string }; words?: string; repos?: string[] } | { action: "pause" | "resume" | "stop" | "run_now" }) =>
    call<{ recurring: RecurringView | null }>("POST", `/api/issues/${encodeURIComponent(ref)}/recurring`, body),
  addAgent: (ref: string, agent: string, instructions: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/agents`, { agent, instructions }),
  merge: (ref: string, into: string) => call<{ merged: string; into: string; files: number }>("POST", `/api/issues/${encodeURIComponent(ref)}/merge`, { into }),
  handOver: (ref: string, from: string, to: string) => call<IssueView>("POST", `/api/issues/${encodeURIComponent(ref)}/handover`, { from, to }),
  models: (assignee: string) => call<Models>("GET", `/api/models/${encodeURIComponent(assignee)}`),
  // Lane C: the agent page's Handbook tab.
  handbook: (key: string) => call<import("./AgentHandbook").HandbookData>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/handbook`),
  memory: (key: string) => call<import("./AgentHandbook").MemoryData>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/memory`),
  handbookHistory: (key: string) => call<import("./AgentHandbook").HandbookHistory>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/handbook/history`),
  // Lane E: Browse, marketplaces, an agent's grants, and the setup flows other work adds (a 404 means none).
  browse: (q: string, kind: string) => call<{ modules: BrowseModule[] }>("GET", `/api/modules/browse?${new URLSearchParams({ q, kind })}`),
  scheduled: () => call<{ scheduled: ScheduledRow[] }>("GET", "/api/scheduled"),
  runRoutine: (id: string) => call<{ ok: true }>("POST", `/api/routines/${encodeURIComponent(id)}/run`, {}),
  resolveMarketplace: (repo: string) => call<{ sha: string; date: string }>("POST", "/api/marketplaces/resolve", { repo }),
  marketplaces: () => call<{ marketplaces: MarketplaceRow[] }>("GET", "/api/marketplaces"),
  libraryInstall: (entry: string, digest: string, settings?: Record<string, unknown>) => call<{ change: { identifier: string; record: string } }>("POST", "/api/library/install", { entry, digest, ...(settings ? { settings } : {}) }),
  libraryPlan: (entry: string, settings?: Record<string, unknown>) => call<LibraryPlan>("GET", `/api/library/plan?${new URLSearchParams({ entry, ...(settings ? { settings: JSON.stringify(settings) } : {}) })}`),
  agentGrants: (key: string) => call<{ connections: GrantConnection[] }>("GET", `/api/agents/by-key/${encodeURIComponent(key)}/grants`),
};
