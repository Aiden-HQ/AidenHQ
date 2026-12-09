import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { buildIdOf } from "./build.js";
import { agentPaused } from "@aidenhq/sdk/agent-paused";
import { forOthers } from "@aidenhq/sdk/for-others";
import { readFile, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { Logger } from "pino";
import { z } from "zod";
import { agentWithRole, designTokens, kitFiles, moduleAppRepo, promptTemplate, type Kind } from "./build-guide.js";
import { createTransfers, UPLOAD_LIMITS } from "./build-transfer.js";
import { TarRefused } from "./tarball.js";
import { handbook, history } from "./agent-handbook.js";
import { PauseSchema, RoutinePauseSchema, setAgentPaused } from "./agent-pause.js";
import { teammateReach, type ReachPoint } from "./reach.js";
import { HISTORY_PAGE, agentByKey, agentProfile, historyPage, splitTasks, tasksOf } from "./agent-page.js";
import { timelineOf, type AgentJob } from "./timeline.js";
import { liveActivity, type SessionSources } from "./live-activity.js";
import { JOB_AFTER_TRIGGER_MS, lastOf, suggest, type LibraryNeed, type LibraryRow, type ScheduledRow } from "./library.js";
import { ownerAlert } from "./notify.js";
import { cachedActivity, lastRunsOf, liveRunsOf, makeRuns, pastRunsOf, type LiveRun, type Work } from "./runs.js";
import { agentsView, roster, runTasks, teammateOf, workingOn, type RunContext, type TaskRef, type Working } from "./activity.js";
import { type TimeFormat, timeFormatOf } from "./clock.js";
import { OwnerWordsSchema, ROUTINE_PREFIX, RecurringSchema, change as recurringChange_, changeRecurring, exclusive, readyKey, recurringView, withLabel } from "./recurring.js";
import { isRefusal, refusalText, scheduleSpec } from "@aidenhq/sdk/schedule";
import { ScheduleSchema, scheduleMove } from "./scheduled-moves.js";
import { moveStale, staleTasks } from "./stale.js";
import { grantsTable as grantsReader } from "./grants.js";
import { AddAgentSchema, BadRequest, BRIEF_LABEL, CreateSchema, HandOverSchema, PassSchema, isSystemNote, UpdateSchema, assignees, buildBoard, inColumns, closedAt, commentView, displayText, executorOf, isWork, onMyDay, openrouterEngine, paperclipUpdate, replyTarget, toCard, workCard, type Assignee, type WorkCard } from "./board.js";
import { FOR_OTHERS, RELAY_MARKER, closedIssue, crewOf, deliveredFrom, deliveredText, foldedChildren, fromMarker, handOverText, mentionedAgents, withHandle, partsToClose, summaryOf, waitsOnItsOwn, type DeliveredFrom } from "./crew.js";
import { AccountError, forwardedProto, type AccountSession, type KernelAuth } from "./kernel-auth.js";
import { INLINE_TYPES, MAX_UPLOAD_BODY, UploadSchema, decode, fileType, fileViews, isPdf, pdfText, safeName } from "./files.js";
import { appShot, ControlSchema, CostsSchema, RelaySchema, OpenChatSchema, Refused, holdsRole, agentIdByKey, requireAgentCaller, setRoutinePaused, appsApi, assertMeantTask, assertFresh, boundedFleetStatus, fleetStatusPage, STATUS_BRIEF, fleetControl, fleetCosts, fleetStatus, recordedOpening, CHAT_OPENING, relayableWords, requireAgent, requireFleetRole } from "./fleet.js";
import { metricsText } from "./monitoring.js";
import { isLive, kernelRecords, shownWait, type Approval, type Records, type SettingsCredential } from "./records.js";
import { gatherFacts, scorecard, statusSummary } from "./fleet-stats.js";
import type { AuthorKind, Flow } from "./flow.js";
import { gradeShown, milestonesOf, runLineOf } from "./task-truth.js";
import { searchView, type TaskSearch } from "./search.js";
import { maskSecrets } from "./mask-secrets.js";
import { moduleAuthority, moduleId, moduleStates } from "./modules.js";
import { CommitUnreadable, agentGrants, browseModules, createDescends, createResolver, marketplacesOf } from "./marketplace.js";
import { connectionsView, readSources, readUpdates, settingsView, type Probe, type Wakes } from "./settings.js";
import { createLibrary, InstallBusy, type Library } from "./library-install.js";
import { ChangeRefused, ChangesSchema, InstallSchema, NAME_Q, SETTINGS_LABEL, type InstallChange, SharePreviewSchema, changesOf, checkChange, settingsByModule, stageOf, taskFor, type Change } from "./settings-change.js";
import { createGrading, type Grading } from "./grading.js";
import { costReport, modelCatalog, modelCatalogCached, modelCatalogProvider, spendSummary } from "./costs.js";
import { ledgerRange, ledgerSummary, ledgerTop } from "./cost-ledger.js";
import { descendants, FEATURE_DEPTH, featureCost, recentFeatures, runsOf } from "./feature-cost.js";
import { MergeSchema, mergedDescription } from "./merge.js";
import { deviceRoutes } from "./device-signin.js";
import { suggestAddress } from "./suggest.js";
import { McpAuthFailed, SIGNIN_LOOPBACK, asksValues, pastedCallback, refusalWords, type McpAuth, type McpAuthStatus } from "./mcpauth.js";
import { callbackOrigin, resolveRoute, type Redirect } from "./signin-route.js";
import { isIP } from "node:net";
import { appliedKey, organisationRoutes, type OrganisationPoint } from "./organisations.js";
import type { checkSlackClientId } from "./slack-client.js";
import { flowGuide, setupFlowRoutes, type SetupFlowPoint } from "./setup-flows.js";
import type { SetupField } from "./config.js";
import { getStartedRoutes } from "./get-started.js";
import { MODEL_FIRST_TEXT } from "./model-first.js";
import { providerRoutes } from "./settings-provider.js";
import { GoogleAuthFailed, loopbackPort, type GoogleAuth, type Redo } from "./google.js";
import { Swr } from "./swr.js";
import { CLOSED_WINDOW_MS, OPEN, Paperclip, PaperclipError, actingAccount, type Agent, type Attachment, type Comment, type Issue, type Label, type Routine } from "./paperclip.js";
import { createMcp, WRITE_TOOLS } from "./mcp.js";
import { FRAME_CSP, FRAME_TYPE, ViewError, appliedValues, mapKeys, mayPropose, type ViewHost } from "./module-views.js";
import { createMcpAuth } from "./mcp-auth.js";
import { KernelRefused, kernelConnections, listedSignIns, type KernelConnections, type SaveBody } from "./listed-connections.js";
import { accountSession, type BoardSession, type SessionOf } from "./session.js";
import { createTerminals, isSessionPath, loggedPath, sessionAgent, SessionError, type SessionsKernel } from "./sessions.js";
import { laneAgents, laneMessages, laneSend, type LaneOptions } from "./lane.js";
import { createTeammates, type HireCatalogRow, type HireGrants, grantsKeyOf, isTeammate, teammateFor, teammateKeys } from "./teammates.js";
import { aboutTask, buildHome, eightOn, type HomeDeps } from "./home.js";
import { NOTICE_MARKER, askedQuestions, boundQuestions, chatAgent, chatAgentMarker, conversation, foldOutcomeLines, lastWord, pickAgent, replyQuestions, type Message, type Question } from "./chats.js";
import { isActive, issuesOf, needsOwner, noStates, shown, statesOf, waitsForAnswer, type ShownState, type TaskStates } from "./task-state.js";
import type { StateRow } from "@aidenhq/sdk/task-state-types";
import { DATE, addDays, nextWorkday, type Weekday } from "./dates.js";
import { BUCKETS, isBucket, localDate, type Store } from "./store.js";
import { CreateViewSchema, UpdateViewSchema, ViewSpecSchema, type View } from "./views.js";
import { AsideSchema, askGateway, asideMessages, lineageTotal, modelOf, stillSettled, type LineageRow } from "./lineage.js";

/** One module sign-in (board.signins), with its proxy client. */
/** The board's record of a chat's opening message (store meta key prefix + the chat's id). */
/**
 * Scope words that change things, lowercased: a first connect that has no recommended set keeps only the scopes with none of
 * them. `readwrite`/`send`/`modify`/`compose`/`full` catch Microsoft's `Files.ReadWrite`, Google's `Mail.Send` and
 * `gmail.modify`; a scope with no known read word is not read-only (it is never granted unasked).
 */
const WRITES = new Set(["write", "readwrite", "create", "update", "delete", "remove", "manage", "admin", "edit", "send", "modify", "compose", "execute", "publish", "upload", "full", "fullcontrol", "owner"]);
/** A scope's words that say it reads (or names the owner's identity), never data that changes. */
const READ_WORDS = new Set(["read", "reads", "readonly", "email", "profile"]);
/** Scopes that are a token's own refresh or the sign-in's identity: kept whatever the word split makes of them. */
const ALWAYS_READ = new Set(["offline_access", "openid", "openidconnect"]);

/**
 * The scopes a first connect asks for when the vendor names no recommended set (its recommended list is everything it offers):
 * the read-only ones only. A scope is read-only when it carries no write word and names a plain read (or identity/token)
 * permission; one that can't be classified is left out, so a guess never grants access. Empty when none qualify: the caller
 * then starts with no scopes rather than silently granting every write.
 */
export function readOnlyScopes(supported: readonly string[]): string[] {
  return supported.filter((scope) => {
    const raw = scope.toLowerCase();
    if (ALWAYS_READ.has(raw)) return true;
    const words = raw.split(/[^a-z0-9]+/).filter(Boolean);
    if (!words.length || words.some((w) => WRITES.has(w))) return false;
    // A scope is read-only only when a word says so (`Files.Read`, `read:things`); `.All`, `.Access` or a bare name is not.
    return words.some((w) => READ_WORDS.has(w)) && !words.some((w) => w === "all" || w === "access" || w === "write" || w === "manage");
  });
}

/** Whether a scope changes things (a write, or one that can't be classified as a read). */
const changingScope = (scope: string) => readOnlyScopes([scope]).length === 0;
/**
 * Whether a first connect must open the picker: the vendor names a recommended set narrower than what it offers, and that set
 * includes a scope that changes things (Jira's writes by default), so the owner can untick it before signing in. Where the
 * recommended set is everything the vendor offers, the read-only rule (`readOnlyScopes`) stands instead.
 */
const firstPicksScopes = (offer: { supported: string[]; recommended: string[] } | undefined) =>
  Boolean(offer && offer.supported.length > 1 && offer.recommended.length < offer.supported.length && offer.recommended.some(changingScope));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export interface SignIn { id: string; label: string; connect: string; callback: string; mode?: "redirect" | "device" | "qr"; disconnect?: boolean; phone?: boolean; redirect: Redirect; namedHost?: boolean; alsoLoopback?: boolean; missing: string; stopped: string; fields: SetupField[]; auth: McpAuth }

export interface AppOptions {
  /** Paperclip through the kernel, as the owner: every read and every write (all admins write as the owner, 2026-11-12). */
  paperclip: Paperclip;
  /**
   * Who a request comes from, in place of `accounts` (tests only: a stub resolver). The listeners in main.ts never set it;
   * "lan" refuses to start with neither.
   */
  session?: SessionOf;
  store: Store;
  log: Logger;
  allowedHosts: string[];
  staticDir: string;
  timezone: string;
  /** The days Tomorrow rolls into Today; Monday to Friday when not given. */
  workdays?: Weekday[];
  /** Slack host → workspace or organization ID, so the web app opens Slack links in the desktop app. */
  slackTeams?: Record<string, string>;
  /**
   * "lan": the board's https address and home network (3121), a signed-in admin on every API route (admins sign in on the
   * kernel's admin listener, 3120). "internal": the tasks bridge and the kernel, with a bearer token, /internal/ only.
   */
  mode?: "lan" | "internal";
  /** GitHub's REST API for a marketplace's newest pinnable commit (tests: a fake). */
  fetch?: typeof fetch;
  /** The kernel's admin listener (AIDENHQ_ADMIN_URL): sign-in. */
  adminUrl?: string;
  lan?: { url: string };
  internalToken?: string;
  /** The fast chat lane: its agents and their chat tasks, from the grants table; without it the lane routes answer empty. */
  lane?: LaneOptions;
  /** Where a Codex agent's session log is (see live-activity.ts): without it, a working agent shows no steps. */
  sessions?: SessionSources;
  /** Sessions (sessions.ts): the kernel's session rows, and the computer launcher with the board's session key (computer_session_key) for a session's terminal and phone UI. Without it, the Sessions page says the module is off. */
  terminals?: { kernel: SessionsKernel; launcher?: { url: string; key: string } };
  /** The channel-push module's board endpoints (/api/push/*): the owner's phone and desktop devices. Without it the routes answer 503. */
  /** The kernel's backplane and the board's key there: the module board APIs (/v1/board-api) such as channel-push's devices. */
  kernel?: { url: string; token: string };
  /** Google sign-in state and re-consent; no banner and no reconnect without it. */
  google?: GoogleAuth;
  /** The modules' sign-ins through their MCP proxies (board.signins, config.ts): a banner and a Connect each. */
  signIns?: SignIn[];
  /** The kernel's connection list (listed-connections.ts); default: the kernel at `kernel`. Tests stand one in. */
  connections?: KernelConnections;
  /** Organisations that run internal apps (organisations.ts): choosing one writes its public client values. */
  organisations?: OrganisationPoint[];
  /** The modules' setup flows (board.setup_flows, setup-flows.ts), with each pair token read from the vault; fetchImpl stands in for fetch to the module's pairing endpoint and checkClientId for Slack's Client ID check. */
  setupFlows?: { flows: (SetupFlowPoint & { token?: string })[]; fetchImpl?: typeof fetch; checkClientId?: typeof checkSlackClientId };
  /** Onboarding's finished marker (data/board/welcome-sent): present means onboarding is done. */
  welcomeMarker?: string;
  /** The kernel's push test (POST /v1/notify/test): the fixed test card to one channel's transport, its answer back. */
  notifyTest?: (to: string) => Promise<{ sent: boolean; off?: true; reason?: string }>;
  /** The grading module's client (grading.ts); default: built from GRADING_URL and GRADING_BOARD_KEY_FILE. */
  grading?: Grading;
  /** The modules' Fleet pages (board.pages) and their views' calls through the kernel (module-views.ts). Without it, Fleet lists only its own pages. */
  views?: ViewHost;
  /** board.reach: how people reach a teammate (reach.ts); read on every use, like the pages. */
  reach?: () => ReachPoint[];
  /**
   * "internal" mode: the kernel's key (secret gateway_board_key, x-gateway-key; held only by the kernel and the board): the model
   * gateway reads its settings, and channels reach the owner's cards, decisions and notices only through the kernel (lean-core 2f).
   */
  gatewayKey?: string;
  /** The model gateway: its spend summary and cost reports (costs.ts). */
  gateway?: { url: string; token: string };
  /** The kernel's records, read-only (records.ts): the cards every view shows. Without it, there are none. */
  records?: Records;
  /** The kernel's jobs (runs.ts kernelWork): the run pages and a task's run links. Without it, there are none. */
  work?: Work;
  /** The kernel's task states (task-state.ts): the one state every view shows. Without it, no task has one. */
  taskStates?: TaskStates;
  /** The kernel's flow reads (flow.ts): the Flow page. Without it, the page is empty. */
  flow?: Flow;
  /** The warehouse module's task search (search.ts): the Tasks page's search field. Without it, a search answers 503. */
  search?: TaskSearch;
  /**
   * Board sign-in (kernel-auth.ts, docs/design/access.md): every route on "lan" needs a ready admin's board session, handed off
   * by the kernel. Required there (or the `session` stub).
   */
  accounts?: KernelAuth;
}

/** What the board and agents see of a card; the executor's args stay in the kernel, and a wait reason is bounded here. */
const approvalView = (approval: Approval) => {
  const { args: _args, ...a } = approval;
  return { ...a, ...(a.wait !== null ? { wait: shownWait(a.wait) } : {}) };
};
/**
 * Which snapshot of one card to keep when two reads returned it. The kernel's own `updated_at` decides, because a state is not
 * one-way: `hold()` moves an approved card back to `owner` when its cap no longer holds, and a Tier 0 record's `auto` is its
 * word both while queued and once it ended. A record whose stamp would not parse loses to one that has it.
 */
const newer = (a: Approval, b: Approval) => {
  const ta = Date.parse(a.updatedAt), tb = Date.parse(b.updatedAt);
  if (Number.isNaN(ta)) return false;
  // A tie: a record only moves forward, and an ended one never returns to live, so the terminal snapshot is the current one.
  if (!Number.isNaN(tb) && ta === tb) return a.live !== true && b.live === true;
  return Number.isNaN(tb) || ta > tb;
};
/** The registered merge kinds: the two code hosts' (`github.merge`, `codehost-local.merge`) and the board's short `merge`.
 * A card of any other kind — a module's own `.merge`, say — says only what the board's own view says, whatever its args hold. */
const MERGE_KINDS = ["merge", "github.merge", "codehost-local.merge"];
const isMergeKind = (action: string) => MERGE_KINDS.includes(action);
/** A merge card's view: the PRs and heads it is bound to (never the args whole), so a run can match the head it published. */
const mergeView = (a: Approval) => {
  // A module's own args are its own shape: only an array of well-formed bindings is read, so one odd record never fails the
  // whole read and hides a merge card.
  const raw = isMergeKind(a.action) ? (a.args as { prs?: unknown } | null)?.prs : undefined;
  const prs = (Array.isArray(raw) ? raw : [])
    .filter((p): p is { repo: string; number: number; head: string } => typeof (p as { repo?: unknown })?.repo === "string" && Number.isInteger((p as { number?: unknown })?.number) && typeof (p as { head?: unknown })?.head === "string")
    .map((p) => ({ repo: String(p.repo), number: Number(p.number), head: String(p.head) }));
  return { ...approvalView(a), ...(prs.length ? { prs } : {}) };
};

/** Pages of a task's merge history one approval read walks (500 records a page): far past any task's real history. */
const HISTORY_PAGES = 20;
const REF = /^(?:[0-9a-f-]{36}|[A-Z][A-Z0-9]{1,9}-\d{1,7})$/;
const RECENT_MS = CLOSED_WINDOW_MS;
/** Older closed search hits per page (the Done lane asks for more while the owner's filters keep too few). */
const SEARCH_DONE_PAGE = 50;
/** The Approvals page acts on what it shows: it waits this long for a fresh read before showing its last one (marked stale, controls held). */
const APPROVALS_WAIT_MS = 15_000;
const WORKWEEK: Weekday[] = ["monday", "tuesday", "wednesday", "thursday", "friday"];

// The page and its assets only. Remote images are blocked too (tracking pixels in email/Slack text).
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly errors?: { field: string; message: string }[], readonly redo?: Redo, /** A retryable refusal: seconds until the caller may save again (an apply mid-flight). */ readonly retryAfter?: number) {
    super(message);
  }
}
/** A saved board written at a stale revision: the 409 carries the row as it is now (null: deleted elsewhere). */
class ViewConflict extends HttpError {
  constructor(readonly current: View | null) {
    super(409, current ? "this board changed elsewhere" : "this board was deleted elsewhere");
  }
}

/**
 * Requests must name an allowed host (DNS rebinding), and writes must be same-origin JSON with the
 * board's header (a cross-site form or fetch can't add it without a CORS preflight, which is never answered).
 */
export function checkRequest(req: Pick<IncomingMessage, "method" | "headers" | "url">, allowedHosts: string[], boardHeader = true): string | undefined {
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!allowedHosts.includes(host)) return "unknown host";
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return "JSON only";
  if (boardHeader && req.headers["x-aidenhq-board"] !== "1") return "missing board header";
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    try {
      // Scheme, host and port (the scheme from X-Forwarded-Proto, which `tailscale serve` sets).
      if (new URL(origin).origin !== new URL(`${forwardedProto(req)}://${host}`).origin) return "cross-origin";
    } catch {
      return "bad origin";
    }
  } else if (origin === "null") return "opaque origin";
  if (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"]))) return "cross-site";
  return undefined;
}

/** The board's listener, and its sweep (the writes the live watch runs: see `sweep`). */
export function createApp(opts: AppOptions): Server & { sweep(): Promise<void>; suggestRecipes(): Promise<void>; library: Library } {
  const { paperclip: boardPc, store, log } = opts;
  // Read once: a deploy writes new asset names and restarts the board (build.ts); a tab compares this with its booted build.
  const build = buildIdOf(opts.staticDir);
  const mode = opts.mode ?? "lan";
  if (mode !== "internal" && !opts.accounts && !opts.session) throw new Error(`the ${mode} listener needs board accounts`);
  const grading = opts.grading ?? createGrading();
  const resolveCommit = createResolver(opts.fetch ?? fetch);
  const descends = createDescends(opts.fetch ?? fetch);
  /** The rubric rows of these tasks; the grading module unreachable: undefined (the drawer shows the check unavailable). */
  const gradesOf = (ids: string[]) => grading.grades(ids).catch((err) => (log.warn({ err: String(err) }, "grading module unreachable"), undefined));

  /**
   * Every admin writes as the owner (through the kernel: agents act on their words, owner decision 2026-11-12). Which
   * account wrote a task or comment is recorded (`authored`) from the request's session, for the board's "by <name>" label;
   * never in the text. The kernel is told the account with each write it makes for a session (actingAccount), and logs it.
   * Outside a session (the internal listener, timers, the board's own notices) nothing is recorded.
   */
  /** `req`: a signed-in browser request (routeApi), whose board session a settings change forwards to the kernel. */
  const perRequest = new AsyncLocalStorage<{ session: BoardSession | null; via?: "mcp"; req?: IncomingMessage; res?: ServerResponse; credential?: SettingsCredential }>();
  const pc = new Proxy(boardPc, {
    get(client, prop) {
      const value = Reflect.get(client, prop, client);
      if (typeof value !== "function") return value;
      const s = perRequest.getStore()?.session;
      const account = s ? s.accountId : undefined;
      // What the board posts or opens is announced to open boards (events.ts): the task's id only.
      if (prop === "addComment" || prop === "createIssue")
        return async (...args: unknown[]) => {
          const made = await (account ? actingAccount.run(account, () => value.apply(client, args)) : value.apply(client, args));
          if (account) store.setAuthored(made.id, account);
          store.events.emit("chat", prop === "addComment" ? String(args[0]) : made?.id);
          return made;
        };
      return account ? (...args: unknown[]) => actingAccount.run(account, () => value.apply(client, args)) : value.bind(client);
    },
  }) as Paperclip;

  /** Display names of the accounts other than the owner: what they wrote or decided carries a "by <name>" label. */
  async function bylines(): Promise<Map<string, string>> {
    if (!opts.accounts) return new Map();
    return new Map((await opts.accounts.names()).filter((a) => !a.owner).map((a) => [a.id, a.name || a.email]));
  }
  const terminals = opts.terminals && createTerminals({
    launcher: opts.terminals.launcher,
    kernel: opts.terminals.kernel,
    authoredBy: (task) => store.authoredBy(task),
    // Only a task Paperclip doesn't have ends the chain; a failed read is the caller's 502, never "no parent".
    parentOf: async (task) => (await boardPc.issue(task).catch((e: unknown) => { if (e instanceof PaperclipError && e.status === 404) return null; throw e; }))?.parentId ?? null,
    issue: async (task) => {
      const i = await boardPc.issueSummary(task).catch((e: unknown) => { if (e instanceof PaperclipError && e.status === 404) return null; throw e; });
      if (!i) return null;
      const agent = i.createdByAgentId ? (await boardPc.agents()).find((a) => a.id === i.createdByAgentId)?.name ?? null : null;
      return { identifier: i.identifier, title: i.title, agent };
    },
    nameOf: async (id) => (await opts.accounts?.names().catch(() => []))?.find((a) => a.id === id)?.name || undefined,
    hosts: opts.allowedHosts,
  });
  /** The account behind the request, named to the kernel when it stops a job (the board's own timers: "operator"). */
  const stopper = () => perRequest.getStore()?.session?.accountId ?? "operator";
  /** The signed-in admin's name when that admin is not the owner (what the lane labels "by <name>"). */
  async function laneByline(_req: IncomingMessage): Promise<string | undefined> {
    const s = perRequest.getStore()?.session;
    return s ? (await bylines()).get(s.accountId) : undefined;
  }
  /** `{ by }` for something an admin other than the owner wrote (a task or comment id), else nothing. */
  const byOf = (names: Map<string, string>, id: string) => {
    const name = names.get(store.authoredBy(id) ?? "");
    return name ? { by: name } : {};
  };
  /** An approval as the board shows it, with the deciding admin's name when that isn't the owner. */
  const shownApproval = (names: Map<string, string>, a: Approval) => {
    const name = a.decidedBy?.startsWith("account:") ? names.get(a.decidedBy.slice("account:".length)) : undefined;
    return { ...approvalView(a), ...(name ? { decidedByName: name } : {}) };
  };
  // Every approval record lives in the kernel (records.ts). A record names its task by id (and its identifier when its filer knew it).
  const records = opts.records ?? kernelRecords(undefined);
  const transfers = createTransfers();
  // Connections the owner added from the form (listed-connections.ts): the kernel keeps them. The listed OAuth ones are sign-ins
  // beside the compiled board.signins (allSignIns), read live from the kernel and kept five seconds, so a new one connects without a restart.
  const listed = opts.connections ?? kernelConnections(opts.kernel);
  const listedAuths = new Map<string, McpAuth>();
  let liveListed: { at: number; signIns: SignIn[] } = { at: 0, signIns: [] };
  const allSignIns = (): SignIn[] => [...(opts.signIns ?? []), ...liveListed.signIns];
  async function liveSignIns(force = false): Promise<void> {
    if (!opts.kernel || (!force && Date.now() - liveListed.at < 5_000)) return;
    const taken = new Set((opts.signIns ?? []).map((s) => s.id));
    const data = await listed.list().catch((e: Error) => { log.warn({ err: e.message.slice(0, 200) }, "couldn't read the listed connections"); return undefined; });
    // A kernel that doesn't answer keeps the last list: a sign-in in progress isn't lost to one failed read.
    liveListed = { at: Date.now(), signIns: data ? listedSignIns(data.connections, opts.kernel, taken, listedAuths, log) : liveListed.signIns };
  }
  /**
   * A sign-in or setup flow for `module` finished: the open tabs refresh, and the kernel clears the module's down state and wakes
   * the tasks waiting on it. A kernel that doesn't answer is logged, not fatal: the next successful tool call clears the state too.
   */
  function connected(module: string) {
    // The state read below the sign-in's card and the setup flow is cached for a minute: drop it first, so the reload the event
    // fires asks the proxy instead of answering with the state from before the sign-in landed.
    for (const s of allSignIns()) if (s.id === module) s.auth.forget();
    if (module === "google") opts.google?.forget();
    // Name the setup pages this connection finishes, one event each: a page waits on `connections` only when it names its flow,
    // so another tab's test or another connection's save never puts this page's open Connect dialog away.
    const finished = (opts.setupFlows?.flows ?? []).filter((f) => f.signin === module || f.connect_url === (module === "google" ? "/google/connect" : allSignIns().find((s) => s.id === module)?.connect));
    if (finished.length) for (const f of finished) store.events.emit("connections", f.module);
    else store.events.emit("connections", module);
    void suggestRecipes(module);
    void records.connectionOk(module).catch((err) => log.warn({ err: String((err as Error).message ?? err).slice(0, 300), module }, "couldn't tell the kernel a connection is up"));
  }

  // ------------------------------------------------------------ the library: Scheduled, and Aiden's suggestions
  /** The library's rows (GET /api/modules/browse): what Scheduled, the suggestions and fleet_catalog's library section read. */
  const libraryRows = async (): Promise<LibraryRow[]> => browseModules(readSources(settingsFiles()).catalog, "", "", await connectedOf(), await library.states()).modules;
  /** A recipe offered after a connection, once each ever (library_suggested:<recipe>), as one message through the owner's notify. */
  const suggestRecipes = (module?: string): Promise<string[]> =>
    suggest({ rows: libraryRows, claim: (key) => store.claimMeta(key, new Date().toISOString()), send: (text) => ownerAlert(text, "done"), link: (id) => `${httpsBoard?.origin ?? ""}/#/fleet/library?entry=${encodeURIComponent(id)}` }, module).catch((err) => {
      log.warn({ err: String((err as Error).message ?? err).slice(0, 300) }, "couldn't suggest library recipes");
      return [];
    });
  const identifiers = new Map<string, string>();
  async function named<T extends Approval>(a: T): Promise<T> {
    if (a.identifier !== a.issueId) return a;
    const id = identifiers.get(a.issueId) ?? (await taskStates.issues([a.issueId]).then((l) => l[0]?.identifier ?? undefined, () => undefined));
    if (id) identifiers.set(a.issueId, id);
    return id ? { ...a, identifier: id } : a;
  }
  const cardsOf = async (state: Parameters<Records["list"]>[0], opt?: Parameters<Records["list"]>[1]) => Promise.all((await records.list(state, opt)).map(named));

  const sessionOf = liveActivity(opts.sessions);
  const work = opts.work ?? { job: async () => null, task: async () => [], agent: async () => [], activity: async () => ({ running: [], recent: [], queued: [], parked: [], failing: [] }), stop: async () => [] };
  const kernelActivity = cachedActivity(work);
  const liveRuns = async () => liveRunsOf(await kernelActivity());
  const recentRuns = async () => pastRunsOf(await kernelActivity());
  const taskStates = opts.taskStates ?? noStates;
  /** Rows as views show them: what a row's ref names (a card's sentence, a blocker, how a job ended) is read from what the board already has. */
  /** `known`: identifiers the caller already has (by task id), so only the others are read from the kernel. */
  async function shownRows(rows: StateRow[], known = new Map<string, string>()): Promise<ShownState[]> {
    // A task's own ref (a handback, an orphaned task) names itself: nothing to read.
    const refs = rows.flatMap((r) => [r.ref, r.blocker, ...r.attention.map((a) => a.ref)].filter((x): x is string => Boolean(x) && x !== `task:${r.task}`));
    const blockers = [...new Set(refs.filter((x) => x.startsWith("task:")).map((x) => x.slice(5)).filter((t) => !known.has(t)))];
    const [named, cards, activity, agents] = await Promise.all([
      blockers.length ? statesOf(taskStates, blockers) : new Map<string, StateRow>(),
      refs.some((x) => x.startsWith("record:")) ? records.list("pending").catch(() => []) : [],
      refs.some((x) => x.startsWith("job:")) ? kernelActivity() : undefined,
      rows.some((r) => r.waits_on) ? pc.agents().catch(() => []) : [],
    ]);
    const jobs = new Map((activity?.recent ?? []).map((j) => [j.id, j]));
    return rows.map((r) => shown(r, { identifier: (t) => known.get(t) ?? named.get(t)?.identifier ?? undefined, card: (id) => cards.find((c) => c.id === id)?.sentence, job: (id) => jobs.get(id), agent: (id) => agents.find((a) => a.id === id)?.name }));
  }
  /** The state of each task (by id) the kernel has facts for; a task it has none for isn't in the map and shows none. */
  async function stateRows(ids: string[]): Promise<Map<string, ShownState>> {
    const read = await statesOf(taskStates, ids);
    return new Map((await shownRows([...read.values()])).map((r) => [r.task, r]));
  }
  /** The kernel's cost reports (its rollup of the model gateway's ledger). */
  const report = costReport(opts.gateway);
  const runOf = makeRuns({ work, report, grantsFile: process.env.AIDENHQ_GRANTS_FILE });
  /** The newest runs (kernel jobs) on a task, for the links to their run pages. */
  const runLinks = async (issueId: string, agents: Agent[]) =>
    (await work.task(issueId).catch(() => [])).slice(0, 6).map((j) => ({ id: j.id, agent: agents.find((a) => a.id === j.agent)?.name ?? "Agent", status: j.state, at: j.started_at }));
  /** A run's page data with the names of its agent and task. */
  async function runView(id: string) {
    const run = await runOf(id);
    if (!run) throw new HttpError(404, "the kernel has no such run");
    // ignore: an unreadable task shows no issue
    const [agents, issue] = await Promise.all([pc.agents(), run.issueId ? pc.issueSummary(run.issueId).catch(() => undefined) : undefined]);
    return { ...run, agent: agents.find((a) => a.id === run.agentId)?.name ?? "Agent", issue: issue ? { identifier: issue.identifier, title: issue.title } : null };
  }
  /** A Paperclip-run Codex agent's live words, plan and steps from its session log, on top of what Paperclip says. */
  async function withSession(w: Working | null | undefined, live: LiveRun[], issueId: string, full: boolean): Promise<Working | null> {
    const run = w && !w.queued && !w.plan ? live.find((r) => r.issueId === issueId && r.status === "running") : undefined;
    const a = run && (await sessionOf(run.agentId, run.startedAt));
    if (!w || !a) return w ?? null;
    return { ...w, ...(a.said ? { said: a.said, saidAt: a.saidAt } : {}), ...(full ? { ...(a.plan ? { plan: a.plan } : {}), ...(a.steps.length ? { steps: a.steps } : {}) } : {}) };
  }

  async function context() {
    const [me, agents, labels, company] = await Promise.all([pc.me(), pc.agents(), pc.labels(), pc.company()]);
    return { me, agents, labels, assignees: assignees(agents, descriptions()), prefix: company.issuePrefix ?? "" };
  }

  /** Each agent's routing description (what `task_team` serves), by Paperclip id, from the grants table; none before the first apply. */
  const grants = grantsReader(process.env.AIDENHQ_GRANTS_FILE);
  function descriptions(): Record<string, string> {
    try {
      return Object.fromEntries(Object.entries(grants()).flatMap(([id, g]) => (g.description ? [[id, g.description]] : [])));
    } catch {
      return {};
    }
  }

  /**
   * Setup's log tasks an agent holds, from the grants table only (the kernel's task-scope.ts logTasks reads the same fields):
   * logs, never board work.
   */
  const logTasks = (): Set<string> => {
    try {
      const g = JSON.parse(readFileSync(process.env.AIDENHQ_GRANTS_FILE ?? "", "utf8")) as { agents?: Record<string, { review_log?: string; chat_task?: string }>; fleet_issues?: string };
      return new Set([...Object.values(g.agents ?? {}).flatMap((a) => [a.review_log, a.chat_task]), g.fleet_issues].filter((x): x is string => typeof x === "string" && x !== ""));
    } catch { return new Set(); }
  };
  /** The tasks the board shows: assigned to the user, the Researcher or an Engineer; never setup's log tasks an agent holds. */
  const mine = (issues: Issue[], ctx: { me: string; assignees: Assignee[] }) =>
    issues.filter((i) => onMyDay(i, ctx) && !(i.assigneeAgentId && (logTasks().has(i.id) || logTasks().has(i.identifier))));

  /** A task the board may change: assigned to the user, the Researcher or an Engineer. */
  async function ownIssue(ref: string) {
    if (!REF.test(ref)) throw new HttpError(400, "bad task reference");
    const [ctx, issue] = await Promise.all([context(), pc.issue(ref)]);
    // A chat (label `chat`) is the owner's conversation with any agent.
    const assigned = isChat(issue, ctx) || mine([issue], ctx).length > 0;
    return { ctx, issue, assigned };
  }

  /** `ownIssue`, refused unless the board may change it. */
  async function editableIssue(ref: string, refusal = "this task isn't yours or the Researcher's") {
    const own = await ownIssue(ref);
    if (!own.assigned) throw new HttpError(403, refusal);
    return own;
  }

  const isChat = (i: Issue, ctx: { labels: Label[] }) => Boolean(i.labels?.some((l) => l.name === "chat") || i.labelIds?.some((id) => ctx.labels.find((l) => l.id === id)?.name === "chat"));

  /** The kernel (gateway_board_key): every channel reaches the owner's cards, decisions and notices only through it. */
  const kernelKeyed = (req: IncomingMessage) => Boolean(opts.gatewayKey && keyMatches(req.headers["x-gateway-key"], opts.gatewayKey));
  /** An agent through the tasks bridge: the kernel's caller assertion (X-AidenHQ-Caller), granted `tool` on paperclip_tasks (and `role`, if named). */
  async function requireAgentTool(req: IncomingMessage, tool: string, role?: string) {
    const ok = (g: { roles?: string[]; tools?: Record<string, string[]> }) => (g.tools?.paperclip_tasks ?? []).includes(tool) && (!role || (g.roles ?? []).includes(role));
    try {
      return await requireAgent(pc, req, ok, `only an agent granted ${tool}${role ? ` with the ${role} role` : ""} may call this`);
    } catch (err) {
      throw err instanceof Refused ? new HttpError(403, err.message) : err;
    }
  }
  /** As requireAgentTool, with the caller's claims and the grants entry the check just read fresh (not a module's cached copy). */
  async function requireAgentToolCaller(req: IncomingMessage, tool: string) {
    const ok = (g: { tools?: Record<string, string[]> }) => (g.tools?.paperclip_tasks ?? []).includes(tool);
    try {
      return await requireAgentCaller(pc, req, ok, `only an agent granted ${tool} may call this`);
    } catch (err) {
      throw err instanceof Refused ? new HttpError(403, err.message) : err;
    }
  }



  /** A label by name, created on first use. */
  async function labelNamed(ctx: { labels: Label[] }, name: string, color: string): Promise<Label> {
    return ctx.labels.find((l) => l.name === name) ?? (await pc.createLabel(name, color));
  }

  /** A module view's call: its refusals and failures in the owner's words, and no page without the view host. */
  async function viewCall<T>(f: () => Promise<T>): Promise<T> {
    if (!opts.views) throw new HttpError(404, "module pages are off");
    try {
      return await f();
    } catch (e) {
      if (e instanceof ViewError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }

  /**
   * A typed settings change (docs/design/settings-changes.md): checked, filed as the owner's own task (kept here by task id for
   * the page), and handed to the kernel with the owner's sign-in it was made in (the board session of a save, the OAuth bearer
   * of the MCP's change_settings), so the kernel checks it and decides the change as that account.
   */
  /** The owner's sign-in this request is made in: the OAuth bearer of the MCP, or the board session's token. */
  async function ownerCredential(): Promise<SettingsCredential | undefined> {
    const ctx0 = perRequest.getStore();
    let credential = ctx0?.credential;
    if (!credential && ctx0?.req && opts.accounts) {
      const board = (await opts.accounts.sessionOf(ctx0.req))?.token;
      if (!board) throw new HttpError(401, "sign in");
      credential = { board };
    }
    return credential;
  }

  /** A read or test of the kernel's connection list: its answer, or its own reason as the HTTP error. */
  async function viaKernel<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof KernelRefused) throw new HttpError(e.status === 0 ? 502 : e.status === 503 ? 503 : e.status >= 500 ? 502 : e.status === 401 || e.status === 403 ? e.status : 422, e.message);
      throw e;
    }
  }

  /**
   * The owner's save or removal of a listed connection: filed on his own settings task like any settings change (so it has the
   * same history), handed to the kernel with his sign-in, which decides the record as his account. The task never carries a secret.
   */
  async function fileConnection<T>(what: string, name: string, send: (task: string, credential: SettingsCredential | undefined) => Promise<T>): Promise<T & { identifier: string; task: string }> {
    const credential = await ownerCredential();
    const ctx = await context();
    const label = await labelNamed(ctx, SETTINGS_LABEL, "#7048e8");
    const issue = await pc.createIssue({ title: `${what} the ${name} connection`, description: `The owner's own change on the board: ${what.toLowerCase()} the connection ${name}. The kernel keeps its record.`, status: "todo", priority: "medium", assigneeUserId: ctx.me, labelIds: [label.id] });
    try {
      const done = await send(issue.id, credential);
      await pc.updateIssue(issue.id, { status: "done" }).catch((err) => log.warn({ issue: issue.identifier, connection: name, err: String((err as Error)?.message ?? err).slice(0, 300) }, "connection change filed but its task not closed"));
      log.info({ issue: issue.identifier, connection: name }, "connection change filed");
      return { ...done, identifier: issue.identifier, task: issue.id };
    } catch (e) {
      const status = e instanceof KernelRefused ? e.status : 0;
      const why = String((e as Error).message).slice(0, 300);
      // 0 or 5xx: the kernel may have written it, so the task stays open to show whatever it did.
      if (status === 0 || status >= 500) {
        // ignore: the note is best effort; the error thrown below tells the caller
        await pc.addComment(issue.id, `**Outcome unknown:** ${why}. The kernel may still have recorded this change.`).catch(() => {});
        throw new HttpError(502, `couldn't tell whether the change was saved (${issue.identifier}): ${why}`);
      }
      // ignore: the note is best effort; the error thrown below tells the caller
      await pc.addComment(issue.id, `**Not saved:** ${why}`).catch(() => {});
      // ignore: the cancel is best effort; the error thrown below tells the caller
      await pc.updateIssue(issue.id, { status: "cancelled" }).catch(() => {});
      throw new HttpError(status === 409 ? 409 : status === 401 || status === 403 ? status : 422, status === 409 ? "this connection changed elsewhere; reload it and save again" : why);
    }
  }

  async function fileSettingsChange(changes: (Change | InstallChange)[], onTask?: (task: { id: string; identifier: string }) => void) {
    const credential = await ownerCredential();
    // A share is the owner's save on the board alone (its preview is a board page), one per task.
    const sharing = changes.find((c) => c.kind === "share");
    if (sharing && (changes.length > 1 || !credential || !("board" in credential))) throw new HttpError(400, "a share is saved on its own, from the module's page on the board");
    // An install likewise: the owner's save of one Library plan (library-install.ts), on the board alone.
    const installing = changes.find((c) => c.kind === "install");
    if (installing && (changes.length > 1 || !credential || !("board" in credential))) throw new HttpError(400, "an install is saved on its own, from the Library on the board");
    const { compiled, catalog } = readSources(settingsFiles());
    try {
      for (const ch of changes) checkChange(ch, compiled, catalog);
    } catch (e) {
      if (e instanceof ChangeRefused) throw new HttpError(400, e.message);
      throw e;
    }
    // The module's own check of the values it is about to be given (module.yaml `validate:`): a refusal is the field's error.
    const unchecked: string[] = [];
    for (const [module, settings] of settingsByModule(changes, catalog)) {
      const v = await records.validate(module, settings).catch((e: Error) => { throw new HttpError(502, `couldn't check ${module}'s settings: ${e.message}`); });
      if (!v.ok) throw new HttpError(422, v.errors.map((e) => (e.field ? `${e.field}: ${e.message}` : e.message)).join(" "), v.errors);
      if (v.unchecked) unchecked.push(v.unchecked);
    }
    const ctx = await context();
    const label = await labelNamed(ctx, SETTINGS_LABEL, "#7048e8");
    const { title, description } = taskFor(changes, compiled);
    const issue = await pc.createIssue({ title, description, status: "todo", priority: "medium", assigneeUserId: ctx.me, labelIds: [label.id] });
    // Kept before the kernel is asked (a Library install): a lost answer is then read from the task's own records.
    onTask?.({ id: issue.id, identifier: issue.identifier });
    store.setMeta(`settings-change:${issue.id}`, JSON.stringify(changes));
    // The kernel checks it again, has the instance repo's code host write exactly its files and files the apply on the task.
    let filed: { record: string; tier: number; state: string };
    try {
      filed = sharing ? await records.share(issue.id, sharing, credential) : installing ? await records.install(issue.id, installing, credential) : await records.settingsChange(issue.id, changes, credential);
    } catch (e) {
      // A retryable refusal (an apply is between its detach and the kernel's restart): the kernel compiled nothing, so nothing was
      // written and the same change can be saved again. The task is closed with the reason, and the answer says when to retry.
      const retry = (e as { retry_after_s?: number }).retry_after_s;
      if (retry !== undefined) {
        const why = String((e as Error).message).slice(0, 300);
        // ignore: the note and the cancel are best effort; the error thrown below tells the caller
        await pc.addComment(issue.id, `**Not written:** ${why}`).catch(() => {});
        // ignore: the cancel is best effort; the error thrown below tells the caller
        await pc.updateIssue(issue.id, { status: "cancelled" }).catch(() => {});
        log.info({ issue: issue.identifier, retry }, "settings change deferred by an apply");
        throw new HttpError(503, `not written: ${why}`, undefined, undefined, retry);
      }
      if (!(e as { refused?: boolean }).refused) {
        // A lost response, a timeout or a 5xx: the kernel may have filed it, so the task stays open to show whatever it did.
        const why = String((e as Error).message).slice(0, 300);
        // ignore: the note is best effort; the error thrown below tells the caller
        await pc.addComment(issue.id, `**Outcome unknown:** ${why}. The kernel may still have filed this change.`).catch(() => {});
        log.warn({ issue: issue.identifier, err: why }, "settings change outcome unknown");
        throw new HttpError(502, `couldn't tell whether the change was written (${issue.identifier}): ${why}`);
      }
      // ignore: the note is best effort; the error thrown below tells the caller
      await pc.addComment(issue.id, `**Not written:** ${String((e as Error).message).slice(0, 500)}`).catch(() => {});
      // ignore: the cancel is best effort; the error thrown below tells the caller
      await pc.updateIssue(issue.id, { status: "cancelled" }).catch(() => {});
      log.warn({ issue: issue.identifier, err: String((e as Error).message).slice(0, 300) }, "settings change not written");
      // 409: what the owner previewed moved (an install's plan): the page shows it again.
      throw new HttpError((e as { status?: number }).status === 409 ? 409 : 422, `not written: ${(e as Error).message}`);
    }
    log.info({ issue: issue.identifier, changes: changes.map((c) => c.kind) }, "settings change filed");
    return { identifier: issue.identifier, task: issue.id, ...filed, ...(unchecked.length ? { unchecked } : {}) };
  }

  /**
   * The owner's Claude proposes a local module (MCP propose_module): filed on a settings task of its own (the plan fenced in its
   * description) and handed to the kernel, which checks and compiles it and files the card the AI reviewer decides. The same
   * proposal again reuses its task (the kernel answers with the same card).
   */
  async function proposeModule(b: { name: string; base: string; plan: string; upload: string; app_base?: string }) {
    const credential = await ownerCredential();
    if (!credential) throw new HttpError(401, "sign in");
    const account = perRequest.getStore()?.session?.accountId;
    const sent = (account && transfers.upload(b.upload, account)) || undefined;
    if (!sent) throw new HttpError(422, "upload: no folder by that id from you (it lasts 24 hours, and a board restart drops it): send the folder again to a fresh build_kit upload address");
    const body = { name: b.name, base: b.base, plan: b.plan, ...proposalFiles(sent), ...(b.app_base ? { app_base: b.app_base } : {}) };
    const key = `module-proposal:${createHash("sha256").update(JSON.stringify([body.name, body.base, body.plan, Object.entries(body.files).sort(), Object.entries(body.app_files ?? {}).sort(), body.app_base ?? null])).digest("hex")}`;
    const ctx = await context();
    const kept = store.meta(key);
    // ignore: an unreadable task is made again
    const earlier = kept ? await pc.issue(kept).catch(() => undefined) : undefined;
    const reuse = earlier && !["cancelled", "done"].includes(String(earlier.status)) ? earlier : undefined;
    const label = await labelNamed(ctx, SETTINGS_LABEL, "#7048e8");
    const issue = reuse ?? (await pc.createIssue({ title: `New module ${String(body.name).slice(0, 60)}`, description: `The owner's own Claude proposed the local module ${String(body.name).slice(0, 60)}. Its plan is in the module (PLAN.md) once the kernel has checked it, and on the card.`, status: "todo", priority: "medium", assigneeUserId: ctx.me, labelIds: [label.id] }));
    store.setMeta(key, issue.id);
    try {
      const r = await records.proposeModule(issue.id, body, credential);
      log.info({ issue: issue.identifier, module: body.name, record: r.record }, "module proposed");
      return { identifier: issue.identifier, task: issue.id, ...r };
    } catch (e) {
      // A confirmed retryable no-write (an apply mid-flight, `retry_after_s`): nothing was filed, the task is closed with the reason,
      // and the answer says when to propose again, exactly as a settings save does.
      const retry = (e as { retry_after_s?: number }).retry_after_s;
      if (retry !== undefined) {
        const why = String((e as Error).message).slice(0, 300);
        // ignore: the note and the cancel are best effort; the error thrown below tells the caller
        await pc.addComment(issue.id, `**Not filed:** ${why}`).catch(() => {});
        // ignore: the cancel is best effort; the error thrown below tells the caller
        await pc.updateIssue(issue.id, { status: "cancelled" }).catch(() => {});
        throw new HttpError(503, `not filed: ${why}`, undefined, undefined, retry);
      }
      if (!(e as { refused?: boolean }).refused) {
        // ignore: the note is best effort; the error thrown below tells the caller
        await pc.addComment(issue.id, `**Outcome unknown:** ${String((e as Error).message).slice(0, 300)}. The kernel may still have filed this module.`).catch(() => {});
        throw new HttpError(502, `couldn't tell whether the module was filed (${issue.identifier}): ${String((e as Error).message).slice(0, 300)}`);
      }
      // ignore: the note is best effort; the error thrown below tells the caller
      await pc.addComment(issue.id, `**Not filed:** ${String((e as Error).message).slice(0, 500)}`).catch(() => {});
      // ignore: the cancel is best effort; the error thrown below tells the caller
      await pc.updateIssue(issue.id, { status: "cancelled" }).catch(() => {});
      throw new HttpError(422, `not filed: ${(e as Error).message}`);
    }
  }

  // Agent activity (Paperclip runs).
  /** The task a run is attached to, and the user's tasks it works on. */
  async function runContext(issueId: string | null, prefix: string): Promise<RunContext> {
    if (!issueId) return { run: null, tasks: [] };
    // ignore: an unreadable issue shows no run
    const issue = await pc.issueSummary(issueId).catch(() => undefined);
    if (!issue) return { run: null, tasks: [] };
    const tasks = runTasks(issue, prefix);
    await titled(tasks);
    return { run: { identifier: issue.identifier, title: issue.title }, tasks };
  }

  /** Names the tasks that carry only an identifier, looked up at once. */
  // ignore: a task whose title can't be read keeps its identifier
  const titled = (tasks: TaskRef[]) => Promise.all(tasks.filter((t) => t.title == null).map(async (t) => (t.title = (await refCache(t.identifier).catch(() => null))?.title)));

  async function activity(ctx: { agents: Awaited<ReturnType<typeof pc.agents>>; prefix: string }, withPast: boolean) {
    // The roster never fails the page: without routines or run history, cards just show less. Started alongside the runs.
    const rosterParts = withPast ? pc.routines().catch(() => []) : undefined;
    const [live, past] = await Promise.all([liveRuns(), withPast ? recentRuns() : Promise.resolve([])]);
    const view = await agentsView({ live, past, agents: ctx.agents, resolve: (id) => runContext(id, ctx.prefix) });
    if (!rosterParts) return view;
    await titled([...view.sessions, ...view.finished].flatMap((x) => x.tasks));
    const act = await kernelActivity();
    return { ...view, roster: roster(ctx.agents, await rosterParts, lastRunsOf(act), act) };
  }

  /** Who is working on which task. Never fails the board: without it, cards just show no activity. */
  async function working(ctx: Parameters<typeof activity>[0]) {
    try {
      const view = await activity(ctx, false);
      return { map: workingOn(view.sessions), active: view.sessions.filter((x) => x.state === "working").length };
    } catch (err) {
      log.warn({ err: String((err as Error).message ?? err).slice(0, 300) }, "agent activity unavailable");
      return { map: new Map<string, never>(), active: 0 };
    }
  }

  /**
   * The one issue inventory both Tasks layouts are built from: the open issues and those closed in the last 48 hours (each list
   * paged to LIST_BOUND; `incomplete` when a bound cut it), the kernel's snapshot of the open tasks and those it saw close in that
   * window (one read, one `as_of`), and the project catalog (null when it can't be read). Read-only: the sweep writes.
   */
  async function inventory() {
    const since = new Date(Date.now() - RECENT_MS).toISOString();
    const [ctx, open, closed, read, projects] = await Promise.all([
      context(),
      pc.openListed(),
      pc.closedListed(since),
      taskStates.read({ open: true, closed_since: since }),
      pc.projects().catch((err) => (log.warn({ err: String((err as Error).message ?? err).slice(0, 300) }, "project catalog unavailable"), null)),
    ]);
    return { ctx, since, open: open.issues, closed: closed.issues, incomplete: open.incomplete || closed.incomplete, read, projects };
  }

  /**
   * Agent work: every issue its own card (no folding), with its kernel lane. Open issues all show (a task with no kernel row is
   * Idle, "No reported state"); a closed one only while the kernel's row says it closed in the window. The brief, the owner's
   * settings tasks and setup's log tasks are never work.
   */
  async function agentWork(inv: Awaited<ReturnType<typeof inventory>>, states: Map<string, ShownState>, ctx: Awaited<ReturnType<typeof context>>): Promise<WorkCard[]> {
    const logs = logTasks();
    const byId = new Map([...inv.closed, ...inv.open].map((i) => [i.id, i]));
    const kids = new Map<string, string[]>();
    for (const i of byId.values()) if (i.parentId && i.assigneeAgentId) kids.set(i.parentId, [...(kids.get(i.parentId) ?? []), i.assigneeAgentId]);
    const shown = [...byId.values()].filter((i) => isWork(i) && !logs.has(i.id) && !logs.has(i.identifier));
    // Done: the kernel's row is done and Paperclip's own close time is in the window (a close fact the kernel dated by a later
    // edit never brings an old task back).
    const cards = shown.filter((i) => !closedIssue(i) || (states.get(i.id)?.lane === "done" && closedAt(i) >= inv.since));
    // A parent outside the inventory (closed before the window) is named from the kernel's issue mirror, in one read.
    const missing = [...new Set(cards.flatMap((i) => (i.parentId && !byId.has(i.parentId) ? [i.parentId] : [])))];
    const parents = new Map<string, string>();
    if (missing.length) for (const p of (await issuesOf(taskStates, missing).catch(() => new Map())).values()) if (p.identifier) parents.set(p.id, p.identifier);
    const out: WorkCard[] = [];
    for (const i of cards) {
      const closed = closedIssue(i);
      // An open issue whose row still says done was reopened after the snapshot: no state yet.
      const state = !closed && states.get(i.id)?.lane === "done" ? null : (states.get(i.id) ?? null);
      const parent = i.parentId ? (byId.get(i.parentId)?.identifier ?? parents.get(i.parentId) ?? null) : null;
      out.push(workCard(i, ctx.assignees, state, parent, [...new Set(kids.get(i.id) ?? [])].filter((a) => a !== i.assigneeAgentId)));
    }
    return out;
  }

  /**
   * The board's writes that used to ride on GET /api/board, run by the live watch (and once at start-up): settled tasks that
   * changed come back, crew parts of tasks closed elsewhere close, and new tasks get a place on My day.
   */
  async function sweep() {
    const ctx = await context();
    const since = new Date(Date.now() - RECENT_MS).toISOString();
    // Writes follow from this inventory: it must be a successful read, never the last one kept through a failure.
    const [all, listed] = await Promise.all([pc.openListed(true).then((l) => mine(l.issues, ctx)), pc.closedListed(since, true).then((l) => mine(l.issues, ctx))]);
    const settledAt = store.settledAt();
    const closed = listed.filter((i) => {
      if (!settledAt.has(i.id)) return true;
      if (stillSettled(settledAt.get(i.id), i, null)) return false;
      store.unsettle(i.id);
      return true;
    });
    const open = await closeLeftoverParts(all, closed, ctx);
    // Agents' sub-tasks are part of their parent's card: they never get a place of their own.
    const folded = foldedChildren([...open, ...closed], ctx.assignees);
    store.placeNew(open.filter((i) => !folded.has(i.id) && inColumns(i)).map((i) => ({ id: i.id, createdAt: i.createdAt, status: i.status })));
    // Stale owner tasks the brief has mentioned go to Later once a brief after the mention is out (stale.ts).
    const listedBriefs = [...open, ...closed].filter((i) => (i.labels ?? []).some((l) => l.name === BRIEF_LABEL));
    // A list row cuts a long description: read the whole brief before trusting its "Moving to Later" line.
    const briefs = await Promise.all(listedBriefs.map(async (b) => (b.descriptionTruncated ? await pc.issue(b.id).catch(() => b) : b)));
    const moved = moveStale(open, briefs, store, ctx.me);
    if (moved.length) log.info({ moved: moved.length }, "stale tasks moved to Later");
  }

  /** The account the page is signed in as: saved boards are its own. */
  const viewer = () => perRequest.getStore()?.session?.accountId ?? "operator";
  /**
   * The signed-in request's connection, as a signal: a tree read stops when the browser leaves (the kernel's /v1/cp/tasks aborts
   * its remaining reads with it, so an abandoned traversal never holds the shared issue-list queue). Watches the response's
   * connection, not the request's: a request's `close` fires once its body is read (`complete`), long before the answer. None
   * off a request.
   */
  const goneSignal = (): AbortSignal | undefined => {
    const res = perRequest.getStore()?.res;
    if (!res) return undefined;
    const c = new AbortController();
    if (res.destroyed) c.abort();
    else res.once("close", () => { if (!res.writableEnded) c.abort(); });
    return c.signal;
  };
  /** The big pages' last good responses (swr.ts), per account; anything the board or Paperclip changes makes the next read look again. */
  const swr = new Swr();
  store.events.listen((name) => {
    if (name === "progress") return;
    // The board's own placement changed (possibly through another app on this store): a read under way would still show the old one.
    if (name === "board") swr.forget("board:");
    swr.touch();
  });
  /** Runs a route; a write (or anything that failed halfway) makes the pages read again, whichever way the route was reached. */
  const handled = async (route: { handle: (m: RegExpMatchArray, body: unknown, url: URL, req: IncomingMessage) => Promise<unknown> }, method: string | undefined, m: RegExpMatchArray, body: unknown, url: URL, req: IncomingMessage) => {
    try {
      return await route.handle(m, body, url, req);
    } finally {
      if (method !== "GET") swr.touch();
    }
  };
  const served = <T extends object>(page: string, load: () => Promise<T>, waitMs?: number) => swr.serve(`${page}:${viewer()}`, load, waitMs);
  /** What Home is built from (home.ts): the board's own reads and helpers. */
  const homeCache: HomeDeps["cache"] = {};
  const homeDeps = async (): Promise<HomeDeps> => {
    const names = await bylines();
    return {
      pc, taskStates, records, views: opts.views, store, log, cache: homeCache, timezone: opts.timezone,
      compiled: () => readSources(settingsFiles()).compiled,
      roster: async () => { const [agents, routines, act] = await Promise.all([pc.agents(), pc.routines().catch(() => []), kernelActivity()]); return roster(agents, routines, new Map(), act); },
      shownRows: (rows) => shownRows(rows),
      named,
      shownApproval: (a) => shownApproval(names, a),
    };
  };
  const savedViews = (): View[] => store.views(viewer()).map((r) => ({ ...r, spec: ViewSpecSchema.parse(JSON.parse(r.spec)) }));
  const viewConflict = (id: string) => new ViewConflict(savedViews().find((x) => x.id === id) ?? null);

  /** The owner's last comment on a crew part, by the part's last activity (closeLeftoverParts). */
  const ownComments = new Map<string, { stamp: string; at: string | undefined }>();
  /** Close the crew parts of tasks closed elsewhere (`partsToClose`), and return the open tasks left. */
  async function closeLeftoverParts(open: Issue[], closed: Issue[], ctx: Awaited<ReturnType<typeof context>>): Promise<Issue[]> {
    const known = new Map([...open, ...closed].map((i) => [i.id, i]));
    const crew = (i: Issue) => ctx.assignees.some((a) => a.kind !== "me" && a.key === i.assigneeAgentId);
    // A parent closed before the recent window isn't loaded: fetch it.
    const missing = [...new Set(open.filter((i) => i.parentId && crew(i) && !known.has(i.parentId)).map((i) => i.parentId!))];
    // Every board refresh asks again: a parent closed long ago changes rarely (a minute's cache), and a part's comments are
    // read again only when the part has changed.
    // ignore: an unreadable parent is skipped
    for (const p of await Promise.all(missing.map((id) => pc.issueSummary(id).catch(() => null)))) if (p) known.set(p.id, p);
    const ownCommentAt = async (part: Issue) => {
      const stamp = part.lastActivityAt ?? part.updatedAt;
      const hit = ownComments.get(part.id);
      if (hit?.stamp === stamp) return hit.at;
      const at = (await pc.comments(part.id)).filter((c) => commentView(c, ctx.me, []).author.kind === "me").at(-1)?.createdAt;
      ownComments.set(part.id, { stamp, at });
      return at;
    };
    // A parked part's kernel state says whether it waits on an answer (waitsOnItsOwn).
    const parked = open.filter((i) => i.parentId && crew(i) && (i.status === "backlog" || i.status === "blocked") && closedIssue(known.get(i.parentId) ?? i));
    // Unread, they stay parked until the next sweep; the rest of the sweep goes on.
    const states = await statesOf(taskStates, parked.map((i) => i.id)).catch((e: Error) => (log.warn({ err: e.message }, "parked parts' states unread"), new Map<string, StateRow>()));
    const leftover = await partsToClose(open, known, ctx.assignees, ownCommentAt, states);
    if (!leftover.length) return open;
    const busy = (await working(ctx)).map;
    const gone = new Set<string>();
    for (const { part, status } of leftover) {
      if (busy.has(part.identifier)) continue;
      try {
        await pc.updateIssue(part.id, { status });
        gone.add(part.id);
        log.info({ issue: part.identifier, status }, "crew part closed with its task");
      } catch (err) {
        log.warn({ issue: part.identifier, err: String((err as Error).message ?? err).slice(0, 300) }, "could not close a crew part");
      }
    }
    return open.filter((i) => !gone.has(i.id));
  }

  /**
   * Put an agent on a task: a sub-task assigned to it, created as the user so the runner takes the
   * description as the user's request. An agent already on the task gets the instructions as a
   * comment on its part instead: one part per agent.
   */
  async function addToCrew(ctx: Awaited<ReturnType<typeof context>>, parent: Issue, agent: Assignee, instructions: string, executor: { model?: string; effort?: string }, marker = "") {
    // The user's words lose any hidden markers; only the board's own (where a message came from) stay.
    const text = marker ? `${displayText(instructions)}\n\n${marker}` : displayText(instructions);
    // Checked and created under the task's lock: two deliveries at once must not give one agent two parts.
    return exclusive(parent.id, async () => {
      const existing = (await pc.children(parent.id)).find((k) => k.assigneeAgentId === agent.key && !["done", "cancelled"].includes(k.status));
      if (existing) {
        const posted = await pc.addComment(existing.id, text, true);
        log.info({ issue: parent.identifier, part: existing.identifier, agent: agent.name }, "instructions to the crew");
        return { ...existing, message: posted.id };
      }
      const assign = paperclipUpdate(
        { ...parent, assigneeAgentId: null, assigneeAdapterOverrides: null },
        { assignee: agent.key, ...(agent.kind === "engineer" && executor.model ? { model: executor.model } : {}), ...(agent.kind === "engineer" && executor.effort ? { effort: executor.effort } : {}) },
        ctx,
      );
      // Every part carries the task's title, which Paperclip would take for a duplicate of the first one.
      const part = await pc.createIssue({
        title: parent.title,
        description: text,
        status: "todo",
        priority: parent.priority,
        parentId: parent.id,
        allowDuplicate: true,
        ...assign,
    });
    if ((part as Issue & { deduplicated?: boolean }).deduplicated) throw new HttpError(409, `Paperclip returned ${part.identifier} instead of a new task`);
    store.markSeen(part.id, new Date(Date.now() + 5_000).toISOString());
    log.info({ issue: parent.identifier, part: part.identifier, agent: agent.name }, "agent joined");
    return { ...part, message: `${part.id}:opening` };
    });
  }

  /** The user's task a chat belongs to: the task itself, or the task an agent's part is part of. */
  async function userTaskOf(issue: Issue, ctx: Awaited<ReturnType<typeof context>>): Promise<Issue | undefined> {
    if (issue.assigneeUserId === ctx.me && !issue.assigneeAgentId) return issue;
    if (!issue.parentId) return undefined;
    const parent = await pc.issue(issue.parentId);
    return parent.assigneeUserId === ctx.me ? parent : undefined;
  }

  /**
   * A message of the user's for one agent on their task, from a mention or passed on by another
   * agent: it goes to that agent's part as the user's own comment, with where it came from. Its latest part
   * takes it (reopened when it was done, so the work and the session carry on); otherwise it joins the task.
   */
  async function deliver(ctx: Awaited<ReturnType<typeof context>>, task: Issue, agent: Assignee, text: string, from: DeliveredFrom) {
    const body = deliveredText(displayText(text), from);
    const parts = (await pc.children(task.id)).filter((k) => k.assigneeAgentId === agent.key && k.status !== "cancelled");
    const part = parts.find((k) => k.status !== "done") ?? parts.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
    if (!part) return addToCrew(ctx, task, agent, body, {}, fromMarker(from));
    if (part.status === "done") await pc.updateIssue(part.id, { status: "todo" });
    const posted = await pc.addComment(part.id, `${body}\n\n${fromMarker(from)}`);
    log.info({ issue: task.identifier, part: part.identifier, agent: agent.name, from: from.identifier }, "message delivered");
    return { ...part, message: posted.id };
  }

  async function issueView(ref: string) {
    const { ctx, issue, assigned } = await ownIssue(ref);
    const [comments, busy, files, parent, crewTree, names, grades, facts] = await Promise.all([
      pc.comments(issue.id),
      working(ctx),
      pc.attachments(issue.id).catch(() => []),
      // ignore: an unreadable parent or tree is left out of the view
      issue.parentId ? pc.issueSummary(issue.parentId).catch(() => undefined) : undefined,
      // The crew works in sub-tasks of the user's task: read with their latest words in one call.
      // ignore: an unreadable parent or tree is left out of the view
      issue.assigneeUserId === ctx.me ? pc.tree([issue.id], 1, 1, goneSignal()).catch(() => undefined) : undefined,
      bylines(),
      gradesOf([issue.id]),
      opts.flow?.task(issue.id).catch((err) => (log.warn({ err: String(err) }, "kernel facts unreachable; the task shows no milestones"), null)) ?? null,
    ]);
    const kids = crewTree?.children.get(issue.id) ?? [];
    const kidStates = await statesOf(taskStates, [issue.id, ...kids.map((k) => k.id)]);
    const crew = crewOf(issue, kids, { assignees: ctx.assignees, working: busy.map, state: (id) => kidStates.get(id) });
    // Each crew member's latest word, when there's one issue to read it from (a fan-out shows its count instead):
    // what it says while working, else its last comment.
    const said = Object.fromEntries(
      await Promise.all(
        crew.map(async (m) => {
          const live = m.issues.length === 1 ? busy.map.get(m.issues[0]!.identifier) : undefined;
          if (live?.said && !live.queued) return [m.agent, { text: live.said, at: live.saidAt ?? new Date().toISOString() }];
          const only = m.issues.length === 1 ? m.issues[0]!.id : undefined;
          const c = only === issue.id ? comments.at(-1) : only ? crewTree?.comments.get(only)?.at(-1) : undefined;
          const view = c && commentView(c, ctx.me, ctx.agents);
          return [m.agent, view && view.author.kind !== "me" ? { text: summaryOf(c.body), at: c.createdAt } : null];
        }),
      ),
    );
    store.markSeen(issue.id);
    const state = (await stateRows([issue.id])).get(issue.id) ?? null;
    const placement = store.placements().get(issue.id);
    const rec = store.recurring(issue.id);
    return {
      ...toCard(issue, ctx.assignees, new Date().toISOString()),
      ...byOf(names, issue.id),
      state,
      description: displayText(issue.description),
      bucket: placement?.bucket ?? null,
      placed: placement?.reason ? { by: placement.by ?? "", reason: placement.reason } : null,
      editable: assigned,
      settled: store.settledAt().has(issue.id),
      labelIds: issue.labelIds ?? (issue.labels ?? []).map((l) => l.id),
      executor: executorOf(issue, ctx.assignees),
      replyTarget: replyTarget(issue, ctx.assignees, crew.length > 0),
      scheduled: store.schedules().get(issue.id) ?? null,
      // ignore: an unreadable routine shows no schedule detail
      recurring: rec ? recurringView(rec, await pc.routine(rec.routineId).catch(() => undefined), timeFormat()) : null,
      working: busy.map.get(issue.identifier) ?? null,
      comments: comments.map((c) => ({ ...commentView(c, ctx.me, ctx.agents), ...byOf(names, c.id), ...(replyQuestions(c.body) ? { questions: replyQuestions(c.body) } : {}) })),
      files: fileViews(files, ctx.me),
      // An agent's sub-task links back to the task it works on.
      parent: parent ? { identifier: parent.identifier, title: parent.title } : null,
      crew: crew.map((m) => ({ ...m, said: said[m.agent] ?? null })),
      grade: gradeShown(grades, issue.id, facts),
      milestones: milestonesOf(facts),
      about: aboutTask(issue, parent, issue.assigneeAgentId ? (ctx.assignees.find((a) => a.key === issue.assigneeAgentId)?.name ?? null) : null),
    };
  }

  // A chat's conversation, re-read only when the chat has changed (the list asks for every chat's last word).
  const conversations = new Map<string, { stamp: string; messages: Message[] }>();
  const chatStamp = (issue: Issue) => `${issue.lastActivityAt ?? issue.updatedAt}`;
  /** The conversation as last read, when the chat hasn't changed since: no read of Paperclip. */
  const knownMessages = (issue: Issue): Message[] | undefined => (conversations.get(issue.id)?.stamp === chatStamp(issue) ? conversations.get(issue.id)!.messages : undefined);
  /** The chats whose conversations are being read for the list's previews (the list doesn't wait for them). */
  const warming = new Set<string>();
  /** Reads these chats' conversations a few at a time, then has the pages look again: a cold list shows previews a moment later. */
  function warmChats(issues: Issue[], ctx: Awaited<ReturnType<typeof context>>) {
    const todo = issues.filter((i) => !warming.has(i.id));
    for (const i of todo) warming.add(i.id);
    const next = async () => {
      // ignore: a failed warm-up is read again when the view opens
      for (let i = todo.shift(); i; i = todo.shift()) await chatMessages(i, ctx).catch(() => {}).finally(() => warming.delete(i!.id));
    };
    return Promise.all([next(), next(), next(), next()]).then(() => swr.touch());
  }
  /** How long a chat list waits for conversations it hasn't read yet before it shows without their previews. */
  const WARM_WAIT_MS = 1_000;
  async function chatMessages(issue: Issue, ctx: Awaited<ReturnType<typeof context>>, comments?: Comment[]): Promise<Message[]> {
    const stamp = chatStamp(issue);
    const hit = comments ? undefined : knownMessages(issue);
    if (hit) return hit;
    // Lists truncate descriptions, and the opening message's marker sits at the end.
    const full = issue.descriptionTruncated ? await pc.issue(issue.id) : issue;
    const name = (id: string | null | undefined) => ctx.agents.find((a) => a.id === id)?.name ?? "Agent";
    const messages = conversation(full, comments ?? (await pc.comments(issue.id)), ctx.me, name, isChat(issue, ctx));
    conversations.set(issue.id, { stamp, messages });
    return messages;
  }

  /** Unassigned chats' agents from their whole description (the marker at its end never changes), by chat id. */
  const markers = new Map<string, string | undefined>();
  /** A listed chat's agent: lists truncate descriptions, so an unassigned chat whose marker was cut is read whole, once. */
  async function chatAgentOf(i: Issue): Promise<string | undefined> {
    if (i.assigneeAgentId || !i.descriptionTruncated) return chatAgent(i);
    // A row gone since the list was read (deleted) has no agent here; the next list leaves it out.
    if (!markers.has(i.id)) {
      // ignore: a row that can't be read is left out
      const whole = await pc.issue(i.id).catch(() => undefined);
      if (!whole) return undefined;
      markers.set(i.id, chatAgent(whole));
    }
    return markers.get(i.id);
  }

  /**
   * One chat, as the conversation view shows it: messages, the live run, files, approvals, and the work handed out from it.
   * `peek` (a prefetch from a hovered row) leaves it unread.
   */
  async function chatView(ref: string, peek = false) {
    const { ctx, issue } = await editableIssue(ref, "this chat isn't yours");
    // Read up to when the first read started: a reply that lands while the rest loads stays unread.
    const readAt = new Date().toISOString();
    const [comments, files, busy, live, kids, parent, names, cards, runs, facts] = await Promise.all([
      pc.comments(issue.id),
      pc.attachments(issue.id).catch(() => []),
      working(ctx),
      liveRuns(),
      pc.children(issue.id).catch(() => [] as Issue[]),
      // ignore: an unreadable parent or tree is left out of the view
      issue.parentId ? pc.issueSummary(issue.parentId).catch(() => undefined) : undefined,
      bylines(),
      cardsOf("recent", { limit: 50 }),
      runLinks(issue.id, ctx.agents),
      // ignore: a flow that can't be read shows none
      opts.flow?.task(issue.id).catch(() => null) ?? null,
    ]);
    const ids = new Set([issue.id, ...kids.map((k) => k.id)]);
    // The chat's own cards, read by task: the fleet-wide page above is the latest 50 records, so an old card of this chat
    // (a failure from weeks ago) is not in it, and read only from there it would be missing from the chat.
    const [said, states, jobs, own] = await Promise.all([
      chatMessages(issue, ctx, comments),
      stateRows([...ids]),
      work.task(issue.id).catch(() => []),
      // The chat's own cards whole, not a page of them: `live` is every card still able to act (pending, approved or
      // claimed), so a decision the owner still owes is never crowded out by newer records (`recent` alone would cap it),
      // and `recent` with `tier0` adds what ended (a failure is shown; conversation.ts shownInChat).
      Promise.all([...ids].flatMap((t) => [
        records.allOf("live", undefined, t).then((rows) => Promise.all(rows.map(named))).catch(() => [] as Approval[]),
        cardsOf("recent", { task: t, limit: 100, tier0: true }).catch(() => [] as Approval[]),
      ])).then((p) => p.flat()),
    ]);
    const byId = new Map<string, Approval>(cards.map((a) => [a.id, a]));
    for (const a of own) byId.set(a.id, a);
    // A reply's `answers`: the newest owner message its run had read. The reply's own kernel tag names the run (a model can't write
    // one: the plugin quotes it), and the run's `saw` is the newest comment its prompt or live input carried.
    const saw = new Map(jobs.map((j) => [j.id, j.saw ?? []]));
    const bodies = new Map(comments.map((c) => [c.id, c.body]));
    const ownerIds = new Set(said.filter((m) => m.kind === "owner").map((m) => m.id));
    const answersOf = (body: string): string | undefined => {
      // A comment written mid-run names how many steps the run had read (`_<n>_`); a run's final reply, the last.
      const m = /<!-- aidenhq:job=(j-[0-9a-f]{16})(?:_(\d+)_[A-Za-z0-9_-]+)? kind=(?:reply|cp) -->\s*$/.exec(body);
      const steps = saw.get(m?.[1] ?? "") ?? [];
      const seen = m?.[2] ? (Number(m[2]) > 0 ? steps[Number(m[2]) - 1] : undefined) : steps.at(-1);
      const opening = ownerIds.has(`${issue.id}:opening`) ? `${issue.id}:opening` : undefined;
      if (seen === "opening") return opening;
      if (!seen || !comments.some((c) => c.id === seen)) return undefined;
      let last = opening;
      for (const c of comments) {
        if (ownerIds.has(c.id)) last = c.id;
        if (c.id === seen) break;
      }
      return last;
    };
    const mine = [...byId.values()].filter((a) => ids.has(a.issueId));
    // A failure's outcome line stays only while the card it names isn't here (chats.ts foldOutcomeLines).
    const messages = foldOutcomeLines(said.map((m) => (m.kind === "reply" ? { ...m, answers: answersOf(bodies.get(m.id) ?? ""), run: runLineOf(bodies.get(m.id) ?? "", facts, ctx.agents) } : m)), mine.map((a) => a.id));
    const agentOf = (id: string | null | undefined) => ctx.agents.find((a) => a.id === id);
    const agent = agentOf(chatAgent(issue));
    if (!peek) store.markSeen(issue.id, readAt);
    const [liveWork, handedOut, asks] = await Promise.all([
      withSession(busy.map.get(issue.identifier), live, issue.id, true),
      // Work handed out from this chat (Aiden's delegations are children of the chat).
      Promise.all(
        kids
          .filter((k) => k.status !== "cancelled")
          .map(async (k) => ({ identifier: k.identifier, title: k.title, agent: agentOf(k.assigneeAgentId)?.name ?? "You", state: states.get(k.id) ?? null, updatedAt: k.lastActivityAt ?? k.updatedAt, working: await withSession(busy.map.get(k.identifier), live, k.id, false) })),
      ),
      asksOf(issue, kids, states, ctx),
    ]);
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      open: !["done", "cancelled"].includes(issue.status),
      agent: agent ? { key: agent.id, name: agent.name } : { key: "", name: "You" },
      state: states.get(issue.id) ?? null,
      // Settled as the chat lists show it (GET /api/chats): until something happens on it, or work handed out from it runs again.
      settled: stillSettled(store.settledAt().get(issue.id), issue, states.get(issue.id)) && !kids.some((k) => isActive(states.get(k.id))),
      // The owner's side of the chat: an admin other than the owner wrote it gets their name on it (the opening is the task's).
      messages: messages.map((m) => (m.kind === "owner" ? { ...m, ...byOf(names, m.id === `${issue.id}:opening` ? issue.id : m.id) } : m)),
      working: liveWork,
      files: fileViews(files, ctx.me),
      approvals: mine.map((a) => shownApproval(names, a)),
      handedOut,
      parent: parent ? { identifier: parent.identifier, title: parent.title } : null,
      runs,
      asks,
    };
  }

  /**
   * The questions work handed out from a chat asks the owner: each task the kernel says waits for his answer (its question is
   * the wait's), with the options of the agent's newest reply that offered some. Only work the chat's own agent or the owner put
   * under it counts: another agent can't hang a task under his chat to collect his words.
   */
  /** The compiled teammates by key, and whether an agent is one (by its grants-table key, never metadata). */
  const teammates = () => {
    const keys = teammateKeys(readSources(settingsFiles()).compiled);
    return { keys, is: (a: { id: string }) => isTeammate(a, keys) };
  };
  /**
   * A new chat with the agent named (an id, setup key or name) or the best fit for the text, else Aiden. It is the board's own
   * task (the owner's key, no agent made it), so the owner counts as writing there. `owned`: the text is the owner's own typing
   * (the board), whose digest is kept so Aiden can pass it on; an agent's chat for him leaves it out.
   */
  async function startChat(text: string, agentRef: string | undefined, req: IncomingMessage | undefined, owned: boolean) {
    // The owner's words: keys masked before they reach a task title, a description or a lane comment.
    const words = maskSecrets(text);
    const ctx = await context();
    // Only a teammate takes a chat; hidden agents work through their teammate (teammates.ts).
    const { keys, is } = teammates();
    const crew = ctx.agents.filter(is);
    const named = agentRef ? ctx.agents.find((a) => a.id === agentRef) ?? ctx.agents.find((a) => a.metadata?.setupKey === `aidenhq:${agentRef}` || a.name.toLowerCase() === agentRef.toLowerCase()) : undefined;
    if (named && !is(named)) {
      const front = agentIdByKey(teammateFor(grantsKeyOf(named.id) ?? "", keys));
      const name = ctx.agents.find((a) => a.id === front)?.name ?? "Aiden";
      throw new HttpError(400, `${named.name} works behind ${name}; ask ${name} instead`);
    }
    // A paused teammate named outright is refused, never quietly sent to someone else.
    if (named && agentPaused(named)) throw new HttpError(409, `${named.name} is paused; resume ${named.name} to chat`);
    const { agent, note } = named ? { agent: named, note: undefined } : pickAgent(words, crew);
    // A fast-lane agent answers in the lane, not in a task: the board opens its lane chat (`lane:<key>`).
    const lane = (await laneAgents(pc, opts.lane)).find((l) => l.id === agent.id);
    if (lane) {
      const message = await laneSend(pc, opts.lane, lane.key, words, await laneByline(req!));
      return { identifier: `lane:${lane.key}`, message };
    }
    const label = await labelNamed(ctx, "chat", "#0ea5e9");
    // Masked first, so a token is never cut and a marker never split between title and description.
    const title = words.split("\n")[0]!.replace(/^(?:@\S+|\[(?:telegram|slack)[^\]]*\])\s*/, "").slice(0, 80) || "New chat";
    const description = `${note ? `${words}\n\n${note}` : words}\n\n${chatAgentMarker(agent.id)}`;
    // A chat is never another one: Paperclip would hand back an open chat whose title matches (the same first line) and the message would go nowhere.
    const issue = await pc.createIssue({ title, description, status: "todo", assigneeAgentId: agent.id, labelIds: [label.id], allowDuplicate: true });
    // The owner's own opening message (a request; a chat the board opens on its own has none), so Aiden can pass it on like his
    // later messages (/internal/relay, comment_id = the chat's own id). The board keeps only a digest of the description
    // as created, never the text: an agent's edit to the description no longer matches, so it is never passed on.
    if (owned && req) store.setMeta(`${CHAT_OPENING}${issue.id}`, JSON.stringify({ sha: sha256(description), length: words.length, createdAt: new Date().toISOString() }));
    log.info({ issue: issue.identifier, agent: agent.name }, "chat started");
    return { identifier: issue.identifier, id: issue.id, message: `${issue.id}:opening` };
  }
  /** A model-backed send needs a model: refused before any task or message exists, so the owner's draft stays where it was typed.
   * Read with the board's key, so the owner's MCP sends are held to it too. */
  async function requireModel() {
    if (!opts.accounts) return;
    // The kernel not answering is not "no model": the send goes on and fails where it always did.
    const ready = await opts.accounts.modelReady().then((r) => r.ready, () => true);
    if (!ready) throw new HttpError(409, MODEL_FIRST_TEXT);
  }
  const openingOf = (chat: Issue, me: string) => recordedOpening(store, chat, me);
  /** A message of the owner's on one of the chief of staff's open `chat` tasks: the chat's own id names its opening, any other id a comment on it. */
  async function chiefChatMessage(cosId: string, commentId: string, me: string): Promise<{ chat: Issue; comment: Comment }> {
    const chats = (await pc.openIssues()).filter((i) => i.assigneeAgentId === cosId && (i.labels ?? []).some((l) => l.name === "chat"));
    const opened = chats.find((c) => c.id === commentId);
    const opening = opened && openingOf(opened, me);
    if (opened && opening) return { chat: opened, comment: opening };
    if (!opened)
      for (const chat of chats) {
        const comment = (await pc.comments(chat.id)).find((c) => c.id === commentId);
        if (comment) return { chat, comment };
      }
    throw new Refused("refused: that comment is not on your open `chat` task");
  }
  const handedOutBy = (chat: Issue, k: Issue, me: string) =>
    k.parentId === chat.id && (k.createdByAgentId ? k.createdByAgentId === chatAgent(chat) : k.createdByUserId === me);
  async function asksOf(chat: Issue, kids: Issue[], states: Map<string, ShownState>, ctx: Awaited<ReturnType<typeof context>>) {
    const asking = kids.filter((k) => k.assigneeAgentId && handedOutBy(chat, k, ctx.me) && waitsForAnswer(states.get(k.id)));
    return Promise.all(
      asking.map(async (k) => {
        const st = states.get(k.id)!;
        const q = askedQuestions(await pc.comments(k.id).catch(() => [] as Comment[]), k.assigneeAgentId);
        const question = st.question ?? "";
        return { id: q?.id ?? `wait:${k.id}`, at: q?.at ?? st.since, text: q && boundQuestions(q, question) === q.questions ? q.text : question, questions: boundQuestions(q, question), waitSince: st.wait_since ?? "", identifier: k.identifier, agent: ctx.agents.find((a) => a.id === k.assigneeAgentId)?.name ?? "Agent" };
      }),
    );
  }

  /**
   * The lineage strip: a chat's or task's delegated tasks and theirs, each with its state, model, latest word, tokens and
   * cost (the kernel's cost reports, by task), and the pending approvals on any of them (decided through the Approvals routes).
   */
  async function lineage(ref: string) {
    const { ctx, issue } = await ownIssue(ref);
    // Two levels of sub-tasks with their latest words, in one read.
    const { children, comments } = await pc.tree([issue.id], 2, 1, goneSignal());
    const open = (id: string) => (children.get(id) ?? []).filter((k) => k.status !== "cancelled");
    const kids = open(issue.id);
    const grand = kids.map((k) => open(k.id));
    const all = [...kids, ...grand.flat()];
    const [states, busy, names, spent] = await Promise.all([
      stateRows(all.map((i) => i.id)),
      working(ctx),
      bylines(),
      // The cards' tokens and dollars; without the kernel's answer they show none.
      report<{ issueId: string; tokens: number; usd: number | null }[]>("issues", { ids: all.flatMap((i) => [i.id, i.identifier]) }).catch((err) => (log.warn({ err: String(err) }, "task usage unavailable"), [])),
    ]);
    const usage = new Map(spent.map((r) => [r.issueId, r]));
    const pending = await cardsOf("pending");
    const agentOf = (id: string | null | undefined) => ctx.agents.find((a) => a.id === id);
    const row = async (k: Issue, children: LineageRow[]): Promise<LineageRow & { approvals: ReturnType<typeof shownApproval>[] }> => {
      const w = busy.map.get(k.identifier);
      const c = w?.said ? undefined : comments.get(k.id)?.at(-1);
      const u = usage.get(k.id) ?? usage.get(k.identifier);
      return {
        identifier: k.identifier,
        title: k.title,
        agent: agentOf(k.assigneeAgentId)?.name ?? "You",
        model: modelOf(k, agentOf(k.assigneeAgentId)),
        state: states.get(k.id) ?? null,
        latest: w?.said ? { text: summaryOf(w.said, 160), at: w.saidAt ?? k.updatedAt } : c && c.authorType === "agent" ? { text: summaryOf(c.body, 160), at: c.createdAt } : null,
        tokens: u ? u.tokens : null,
        usd: u ? u.usd : null,
        startedAt: k.createdAt,
        endedAt: k.completedAt ?? k.cancelledAt ?? null,
        children,
        approvals: pending.filter((a) => a.issueId === k.id).map((a) => shownApproval(names, a)),
      };
    };
    const rows = await Promise.all(kids.map(async (k, i) => row(k, await Promise.all((grand[i] ?? []).map((g) => row(g, []))))));
    return { identifier: issue.identifier, children: rows, total: lineageTotal(rows) };
  }

  /** Settle a finished chat or task out of the active lists (or bring it back): the board's own state, never Paperclip's. */
  async function settle(ref: string, body: unknown) {
    const { settled } = parse(z.object({ settled: z.boolean() }).strict(), body);
    const { ctx, issue } = await editableIssue(ref);
    if (!settled) {
      store.unsettle(issue.id);
      return { settled: false };
    }
    const kids = await pc.children(issue.id).catch(() => [] as Issue[]);
    const chat = isChat(issue, ctx);
    const states = await stateRows([issue.id, ...kids.map((k) => k.id)]);
    // A task needs to be finished; a chat only to be at rest (nothing running, nothing waiting on anyone).
    if (chat ? isActive(states.get(issue.id)) : states.get(issue.id)?.kind !== "done") throw new HttpError(409, chat ? "this chat isn't finished: its agent is working or waiting on you" : "only a finished task can be settled");
    if (kids.some((k) => isActive(states.get(k.id)))) throw new HttpError(409, "work handed out from here is still running or waiting on you");
    const agent = ctx.agents.find((a) => a.id === (chat ? chatAgent(issue) : issue.assigneeAgentId))?.name ?? "You";
    store.settle({ issueId: issue.id, identifier: issue.identifier, title: issue.title, agent, kind: chat ? "chat" : "task" });
    store.events.emit("chat", issue.id);
    return { settled: true };
  }

  /**
   * The side chat: the owner's question about a task, answered by the default role's model through the gateway with the task
   * as fenced data. Nothing is posted on the task and no agent wakes; the conversation lives in the owner's browser.
   */
  async function aside(ref: string, body: unknown) {
    const { messages } = parse(AsideSchema, body);
    if (!opts.gateway) throw new HttpError(503, "the board has no model gateway configured (AIDENHQ_GATEWAY_URL, gateway_board_key)");
    const { ctx, issue } = await ownIssue(ref);
    const [comments, kids] = await Promise.all([pc.comments(issue.id), pc.children(issue.id).catch(() => [] as Issue[])]);
    const name = (id: string | null | undefined) => ctx.agents.find((a) => a.id === id)?.name ?? "Agent";
    const prompt = asideMessages(
      {
        issue,
        agent: issue.assigneeAgentId ? name(issue.assigneeAgentId) : "the owner",
        comments: comments.slice(-8).map((c) => ({ ...c, author: c.authorAgentId ? name(c.authorAgentId) : "the owner" })),
        children: kids.filter((k) => k.status !== "cancelled").map((k) => ({ identifier: k.identifier, title: k.title, status: k.status, agent: name(k.assigneeAgentId) })),
      },
      messages,
    );
    return { answer: await askGateway(opts.gateway, prompt) };
  }

  /** Upload one file to a task (validation, decoding, a PDF's text); returns the new attachment and whether a PDF was readable. */
  async function upload(issue: Issue, body: unknown): Promise<{ attachment: Attachment; readable?: boolean }> {
    const input = parse(UploadSchema, body);
    const data = decode(input.data);
    if (typeof data === "string") throw new BadRequest(data);
    const name = safeName(input.name);
    const type = fileType(input.type, name);
    const attachment = await pc.addAttachment(issue.id, name, type, data);
    log.info({ issue: issue.identifier, type, bytes: data.length }, "file attached");
    if (isPdf(type, name)) {
      const text = await pdfText(data);
      if (!text) {
        // Nothing ends silently: the person hears the file can't be read, instead of the agent skipping it.
        log.warn({ issue: issue.identifier }, "no text in an attached PDF");
        await pc.addComment(issue.id, `I couldn't read ${name} (it looks scanned or protected). Send it as a picture or another format.\n\n${NOTICE_MARKER}`);
        return { attachment, readable: false };
      } else
        await pc
          .addAttachment(issue.id, `${name}.txt`, "text/plain", Buffer.from(text, "utf8"))
          .catch((err) => log.warn({ err: String(err.message ?? err).slice(0, 300), issue: issue.identifier }, "couldn't attach a PDF's text"));
    }
    return { attachment };
  }

  /** Attach a file to a task the board may change; a PDF also gets its text as `<name>.txt`, for the agents. */
  async function attach(ref: string, body: unknown) {
    const { issue } = await editableIssue(ref);
    const { readable } = await upload(issue, body);
    return readable === false ? { ...(await issueView(issue.id)), readable: false } : issueView(issue.id);
  }

  /** A task's file, for the user: downloaded, except plain images, which open in the browser. */
  async function download(res: ServerResponse, ref: string, id: string) {
    const { issue } = await ownIssue(ref);
    const file = (await pc.attachments(issue.id)).find((a) => a.id === id);
    if (!file) throw new HttpError(404, "no such file");
    const data = await pc.attachmentContent(file.id);
    const inline = INLINE_TYPES.has(file.contentType);
    const name = file.originalFilename ?? "file";
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-security-policy": "default-src 'none'; img-src 'self'; sandbox",
      "content-type": inline ? file.contentType : "application/octet-stream",
      "content-length": String(data.length),
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "cache-control": "private, no-store",
    });
    res.end(data);
  }

  /**
   * Merge one of the user's tasks into another: its description goes into the other's word for word
   * (`mergedDescription`), its files are copied and the user's sub-tasks move over, and it's cancelled
   * with its crew. A task with an Engineer on it is refused: its workspace and branches don't move.
   */
  async function merge(ref: string, body: unknown) {
    const { into } = parse(MergeSchema, body);
    if (!REF.test(into)) throw new HttpError(400, "bad task reference");
    const { ctx, issue } = await ownIssue(ref);
    // An agent's part stands for the user's task it belongs to.
    const [source, target] = await Promise.all([userTaskOf(issue, ctx), pc.issue(into).then((i) => userTaskOf(i, ctx))]);
    if (!source || !target) throw new HttpError(403, "only your own tasks merge");
    const closed = (i: Issue) => ["done", "cancelled"].includes(i.status);
    if (source.id === target.id) throw new HttpError(400, "a task can't be merged into itself");
    if (closed(source)) throw new HttpError(409, `${source.identifier} is already closed`);
    if (closed(target)) throw new HttpError(409, `${target.identifier} is closed: reopen it first`);
    if (target.parentId === source.id) throw new HttpError(400, `${target.identifier} is part of ${source.identifier}`);
    if (store.recurring(source.id)) throw new HttpError(409, `${source.identifier} repeats: stop it first`);
    const kids = await pc.children(source.id);
    const kind = (i: Issue) => ctx.assignees.find((a) => a.kind !== "me" && a.key === i.assigneeAgentId)?.kind;
    const engineers = kids.filter((k) => kind(k) === "engineer" && k.status !== "cancelled");
    if (engineers.length) {
      const names = engineers.map((k) => ctx.assignees.find((a) => a.key === k.assigneeAgentId)).map((a) => a?.name ?? "an Engineer");
      throw new HttpError(409, `${source.identifier} has ${[...new Set(names)].join(" and ")}'s work on it, which can't move: merge ${target.identifier} into it instead, or dismiss the Engineer first`);
    }
    // Lists truncate descriptions; these come from single reads, so they're whole.
    const files = await pc.attachments(source.id);
    for (const f of files) await pc.addAttachment(target.id, f.originalFilename ?? "file", f.contentType, await pc.attachmentContent(f.id));
    await pc.updateIssue(target.id, { description: mergedDescription(target, source) });
    for (const k of kids) if (k.assigneeUserId === ctx.me && !k.assigneeAgentId) await pc.updateIssue(k.id, { parentId: target.id });
    // The crew's parts close with the task, except one an agent is busy with (the board closes it later).
    const busy = (await working(ctx)).map;
    for (const k of kids) if (kind(k) && !closed(k) && !busy.has(k.identifier)) await pc.updateIssue(k.id, { status: "cancelled" });
    store.unschedule(source.id);
    // Cancelled first: a comment on a closed task wakes nobody, and the notice marker keeps it from the Researcher.
    await pc.updateIssue(source.id, { status: "cancelled" });
    await pc.addComment(source.id, `Merged into ${target.identifier}.\n\n${NOTICE_MARKER}`);
    log.info({ issue: source.identifier, into: target.identifier, files: files.length }, "task merged");
    return { merged: source.identifier, into: target.identifier, files: files.length };
  }

  async function schedule(ref: string, body: unknown, by = "") {
    const { issue } = await editableIssue(ref);
    const result = scheduleMove(store, issue, parse(ScheduleSchema, body), opts.timezone, by);
    log.info({ issue: issue.identifier, scheduled: result.scheduled, movedNow: result.movedNow }, "move scheduled");
    store.events.emit("board");
    store.events.emit("tasks", issue.id);
    return { identifier: issue.identifier, ...result };
  }

  /**
   * task_schedule: the Researcher (board-writer) moves any of the owner's tasks on their words. First-pass triage (skill
   * owner-triage): the agent that filed an owner task, or a fleet settler, places it out of New with a reason, only while it
   * is still in New and unscheduled, so the owner's own moves always win.
   */
  async function agentSchedule(ref: string, body: unknown, req: IncomingMessage) {
    const { agent, grant } = await requireAgentToolCaller(req, "task_schedule");
    if ((grant.roles ?? []).includes("kernel.board-writer")) return schedule(ref, body);
    if (!REF.test(ref)) throw new HttpError(400, "bad task reference");
    const [ctx, issue] = await Promise.all([context(), pc.issue(ref)]);
    const filed = issue.assigneeUserId === ctx.me && !issue.assigneeAgentId && Boolean(issue.createdByAgentId) && !issue.createdByUserId;
    if (!filed || !(issue.createdByAgentId === agent.id || (grant.roles ?? []).includes("kernel.fleet-settle"))) throw new HttpError(403, "first-pass triage places only an owner task you filed (a fleet settler: any an agent filed)");
    const input = parse(ScheduleSchema, body);
    if ("clear" in input || !input.reason) throw new HttpError(400, "placing an owner task takes a one-line reason");
    // The check and the write together, after every read: an owner's move made meanwhile stands.
    if ((store.placements().get(issue.id)?.bucket ?? "triage") !== "triage" || store.schedules().has(issue.id)) throw new HttpError(409, `${issue.identifier} is already placed: the owner's move stands`);
    const result = scheduleMove(store, issue, input, opts.timezone, agent.name || "an agent");
    log.info({ issue: issue.identifier, placed: input.reason }, "task placed");
    store.events.emit("board");
    store.events.emit("tasks", issue.id);
    return { identifier: issue.identifier, ...result };
  }

  /** task_stale (the daily brief): the owner's New tasks idle 14 days, recorded as mentioned (stale.ts moves them later). */
  async function staleForBrief(req: IncomingMessage) {
    await requireAgentTool(req, "task_stale");
    const ctx = await context();
    const open = mine((await pc.openListed(true)).issues, ctx);
    const rows = staleTasks(open, store, ctx.me);
    store.mentionStale(rows.map((r) => r.issue.id));
    return { stale: rows.map((r) => ({ identifier: r.issue.identifier, title: r.issue.title, idle_days: r.idle_days })) };
  }

  async function recurringChange(ref: string, body: unknown) {
    const { ctx, issue } = await editableIssue(ref);
    const recurring = await changeRecurring(pc, store, { me: ctx.me, labels: ctx.labels, assistant: ctx.assignees.find((a) => a.kind === "assistant")?.key }, issue, parse(RecurringSchema, body), opts.timezone, timeFormat(), log);
    return { identifier: issue.identifier, recurring };
  }

  /**
   * Aiden's `task_create` with `recurring.owner_words`: `owner_words` only names the owner's own chat message (the one the
   * original-message check accepts; its message is the pointer, no age limit), and `schedule` is the structured schedule the agent
   * read from it. The board validates the structure and never reads the owner's prose to decide the time.
   */
  async function ownerSchedule(req: IncomingMessage, body: unknown) {
    const cos = await requireAgentTool(req, "task_create", "kernel.board-writer");
    const { comment_id, schedule } = parse(OwnerWordsSchema, body);
    const { me } = await context();
    try {
      const { comment } = await chiefChatMessage(cos.id, comment_id, me);
      // Ownership and authenticity only: the words themselves are not parsed (the same message stays usable while it exists).
      relayableWords(comment, me);
    } catch (err) {
      throw err instanceof Refused ? new HttpError(403, err.message) : err;
    }
    const p = scheduleSpec(schedule ?? {}, timeFormat());
    if (isRefusal(p)) throw new HttpError(400, refusalText(p));
    return { text: p.words, spec: schedule ?? {}, parsed: p };
  }
  async function recurringFromChat(ref: string, req: IncomingMessage, body: unknown) {
    const { spec } = await ownerSchedule(req, body);
    const { comment_id } = parse(OwnerWordsSchema, body);
    const { ctx, issue } = await editableIssue(ref);
    // The task must have been filed from this very message (task_create's marker), and a message sets its repeat once: a replay after the
    // owner changed the time, repositories or stopped it finds the binding and leaves what they did.
    if (!String(issue.description ?? "").includes(`<!-- source:owner-words:${comment_id} -->`)) throw new HttpError(403, "that task wasn't filed from the owner's message");
    const bound = `owner-words:${comment_id}`;
    // Checked and written inside the task's edit lock. A repeat that already exists (made before bindings, or by a concurrent call) counts as applied.
    await exclusive(issue.id, async () => {
      if (store.meta(bound)) return;
      // A record without its triggers (a routine made before a failed reconcile) is not a finished setup: "set" resumes it.
      if (!store.recurring(issue.id) || !store.meta(readyKey(issue.id))) await recurringChange_(pc, store, { me: ctx.me, labels: ctx.labels, assistant: ctx.assignees.find((a) => a.kind === "assistant")?.key }, issue, { action: "set", schedule: spec, repos: store.recurring(issue.id)?.repos ?? [] }, opts.timezone, timeFormat(), log);
      // The label write is the last step of a set: a retry finishes it when an earlier attempt failed there.
      const mark = ctx.labels.find((l) => l.name === "recurring");
      const ids = withLabel(issue, mark, true);
      if (ids) await pc.updateIssue(issue.id, { labelIds: ids });
      // The record is a finished repeat only after its triggers are made; a retry after one reconcile failed leaves this unset.
      if (store.meta(readyKey(issue.id))) store.setMeta(bound, issue.id);
    });
    const have = store.recurring(issue.id);
    // ignore: an unreadable routine shows no schedule detail
    const recurring = have ? recurringView(have, await pc.routine(have.routineId).catch(() => undefined), timeFormat()) : null;
    return { identifier: issue.identifier, schedule: recurring ? { words: recurring.summary, nextRunAt: recurring.nextRunAt } : null, recurring };
  }

  // The tasks bridge (agents' tools, with the agent's own credential) and the runner (its key), behind the internal token.
  const internal: typeof routes = [
    // Aiden's `fleet_catalog` library section reads the same rows the Library page does.
    { method: "GET", path: /^\/internal\/library$/, handle: async (_m, _b, _u, req) => (await requireAgentTool(req, "fleet_catalog"), { library: await libraryRows() }) },
    // A module's setup steps for fleet_catalog's setup section: the page's own text (setup-flows.ts flowGuide), so chat and page never differ.
    { method: "GET", path: /^\/internal\/setup-guide\/([a-z0-9-]{1,63})$/, handle: async (m, _b, _u, req) => {
      await requireAgentTool(req, "fleet_catalog");
      const flows = (opts.setupFlows?.flows ?? []).filter((f) => f.module === m[1]);
      // Official text only is trusted: a third-party marketplace's module or a fork (tier unlisted) wrote its own steps, so the tool fences them as data (`untrusted`).
      const entry = (readSources(settingsFiles()).catalog as unknown as { name: string; marketplace?: string; tier?: string }[]).find((c) => c.name === m[1]);
      const from = entry?.marketplace;
      return { flows: flows.map((f) => ({ ...flowGuide(f, Boolean(opts.organisations?.some((o) => o.clients.some((c) => c.module === m[1])))), ...((from && from !== "aidenhq") || (entry?.tier && entry.tier !== "official") ? { untrusted: true } : {}) })) };
    } },
    // The owner's board connections for fleet_catalog: a module grants one as `name?` (scripts/modules.ts, kernel listed-connections.ts).
    // Every tool and whether it is on, plus the row's revision: an agent switching tools by name (change_settings
    // `connection_tools`) needs the disabled tools' names (to switch them on) and the revision it files `base` against.
    { method: "GET", path: /^\/internal\/board-connections$/, handle: async (_m, _b, _u, req) => (await requireAgentTool(req, "fleet_catalog"), { connections: ((await listed.list()).connections ?? []).filter((c) => c.origin === "form").map((c) => ({ name: c.name, grant_as: `${c.name}?`, label: c.label, revision: c.revision, tools: c.tools.map((t) => ({ name: t.name, class: t.class, on: t.on })) })) }) },
    // Fleet tools of the Chief of Staff: the kernel's caller assertion names the caller, who must be the CoS.
    // The status read also takes fleet-read (the Fleet Steward).
    { method: "POST", path: /^\/internal\/fleet\/status$/, handle: async (_m, body, _u, req) => fleetCall(req, async (pc) => {
      // The summary is extra: a failed read there never fails fleet_status (summary: null). After the status reads, not beside
      // them (Paperclip limits concurrent list requests per client).
      const window = (body as { window?: string } | null)?.window === "7d" ? "7d" : "24h";
      const status = await fleetStatus(pc, records, kernelActivity);
      const summary = await statusSummary(pc, recentRuns, report, records, window, opts.timezone).catch((err) => (log.warn({ err: String(err) }, "fleet summary failed"), null));
      // A cursor pages a list a truncated reply cut: the caller passes the same window, so the rows are its own read's again (never a
      // cache), and it gets whole rows with a `more` cursor for the rest. About 4k characters a page, like the default reply.
      const cursor = (body as { cursor?: unknown } | null)?.cursor;
      if (typeof cursor === "string" && cursor) return fleetStatusPage({ ...status, summary }, cursor);
      // A bounded reply: the lists are what get long, and a cut-off payload is unreadable. About 4k characters unless the caller asks
      // for `full` (an agent's prompt carries every read); `truncated` and `continues` say what was cut and how to page it.
      const reply = boundedFleetStatus({ ...status, summary }, (body as { full?: boolean } | null)?.full === true ? undefined : STATUS_BRIEF);
      return reply.truncated ? { ...reply, truncated: [...reply.truncated, "call fleet_status with the `continues` cursor of a cut list to read its rows, or full: true for up to 24k at once"] } : reply;
    }, ["kernel.fleet-admin", "kernel.fleet-read"]) },
    { method: "POST", path: /^\/internal\/fleet\/costs$/, handle: async (_m, body, _u, req) => fleetCall(req, (pc) => fleetCosts(pc, report, opts.timezone, parse(CostsSchema, body ?? {}).days)) },
    { method: "POST", path: /^\/internal\/fleet\/control$/, handle: async (_m, body, _u, req) => fleetCall(req, async (pc, cos) => fleetControl(pc, cos, parse(ControlSchema, body), store)) },
    {
      // The Chief of Staff relays the owner's own chat message, word for word, to an engineer's or the Researcher's task. The agent picks the
      // comment and the task, never the words; it lands as the owner's own comment with the delivered-from marker, so the runner acts on it.
      method: "POST",
      path: /^\/internal\/relay$/,
      handle: async (_m, body, _u, req) =>
        fleetCall(req, async (_pc, cos) => {
          const { comment_id, target } = parse(RelaySchema, body);
          const ctx = await context();
          const source = await chiefChatMessage(cos.id, comment_id, ctx.me);
          const words = relayableWords(source.comment, ctx.me);
          assertFresh(source.comment);
          if (!REF.test(target)) throw new Refused("refused: target must be a task identifier");
          // ignore: an unreadable target is refused below
          const dest = await pc.issue(target).catch(() => undefined);
          const agent = dest && ctx.assignees.find((a) => a.key === dest.assigneeAgentId);
          if (!dest || !agent || dest.assigneeAgentId === cos.id) throw new Refused("refused: target must be a task assigned to an engineer");
          if (["done", "cancelled"].includes(dest.status)) throw new Refused("refused: that task is closed");
          // An answer to the questions an agent this chat handed work to is asking (never an engineer's: the runner reads
          // relayed words there as the owner's instructions): handed out by the chat's own agent or the owner, and written after it asked.
          const kids = await pc.children(source.chat.id);
          const states = await stateRows(kids.map((k) => k.id));
          const asking = kids.filter((k) => k.assigneeAgentId && !["done", "cancelled"].includes(k.status) && handedOutBy(source.chat, k, ctx.me) && waitsForAnswer(states.get(k.id)));
          const ask = agent.kind === "engineer" ? undefined : asking.find((k) => k.id === dest.id);
          if (ask) {
            // The words must be newer than the question: the kernel's start of the open owner wait, never a guess from comments.
            const askedAt = states.get(ask.id)!.wait_since;
            if (!askedAt) throw new Refused("refused: the kernel has no open question on that task; answer on the task");
            if (source.comment.createdAt <= askedAt) throw new Refused("refused: that message was written before the agent asked; ask the owner again");
          }
          if (!ask && !["engineer", "assistant"].includes(agent.kind)) throw new Refused("refused: target must be an engineer's or the Researcher's task, or a task handed out from this chat whose agent is asking the owner");
          // One set of tasks that could take the owner's words: whenever more than one could, the words must name the target.
          // Engineer tasks that could take the owner's words: those with their review or checks under way (the kernel's state).
          const engineers = (await pc.openIssues()).filter((i) => ctx.assignees.some((a) => a.key === i.assigneeAgentId && a.kind === "engineer"));
          const engineerStates = await stateRows(engineers.map((i) => i.id));
          const inReview = engineers.filter((i) => ["card_review", "card_owner", "module_wait"].includes(engineerStates.get(i.id)?.reason ?? "")).map((i) => i.identifier);
          const waiting = [...new Set([...inReview, ...asking.filter((k) => ctx.assignees.find((a) => a.key === k.assigneeAgentId)?.kind !== "engineer").map((k) => k.identifier)])];
          // The owner's ask for the Researcher (an email or calendar change he asked Aiden for): a task the chat's agent handed
          // out under this chat. Aiden names the task, so his words go there as they are (task ids in them are the ask's
          // subject), once per task: one message may ask for several things. An answer to a question it is asking stays bound
          // like any answer (the target check, once per message).
          const asked = !ask && agent.kind === "assistant" && handedOutBy(source.chat, dest, ctx.me);
          if (!asked) assertMeantTask(words, dest.identifier, waiting, ctx.prefix);
          // Once per message, whatever the target (per task for an ask): reserved before posting, released if the post fails.
          // Every delivery also marks its own task, so a message reaches a task at most once whichever path it took.
          // A message is an ask or an answer, never both: an answer refuses one any task already took (the per-task markers), an ask
          // refuses one already delivered whole (also what older relays recorded) and writes only its own task's, so one message
          // may still ask several tasks.
          const keys = [`relayed:${comment_id}:${dest.id}`, ...(asked ? [] : [`relayed:${comment_id}`])];
          const taken = [...keys, `relayed:${comment_id}`].some((k) => store.meta(k)) || (!asked && store.hasMetaPrefix(`relayed:${comment_id}:`));
          if (taken) throw new Refused("refused: that message was already relayed");
          for (const k of keys) store.setMeta(k, new Date().toISOString());
          const from: DeliveredFrom = { identifier: source.chat.identifier, commentId: source.comment.id, note: `Written in chat on ${source.chat.identifier}.` };
          let posted: Comment;
          try {
            posted = await pc.addComment(dest.id, `${deliveredText(words, from)}\n\n${fromMarker(from)}\n${RELAY_MARKER}`);
          } catch (err) {
            for (const k of keys) store.delMeta(k);
            throw err;
          }
          log.info({ chat: source.chat.identifier, task: dest.identifier }, "chat message relayed");
          return { relayed: true, task: dest.identifier, to: agent.name, comment_id: posted.id };
        }),
    },
    {
      // The owner's own chat message opens a chat with another agent (the board's "+ New agent" does the same for the Agent
      // Architect): the message is the chat's opening, so the owner counts as writing there and the agent's questions reach him
      // directly. Aiden picks the message and the agent, never the words. Once per message.
      method: "POST",
      path: /^\/internal\/chat$/,
      handle: async (_m, body, _u, req) =>
        fleetCall(req, async (_pc, cos) => {
          const { comment_id, agent } = parse(OpenChatSchema, body);
          const ctx = await context();
          const source = await chiefChatMessage(cos.id, comment_id, ctx.me);
          const words = relayableWords(source.comment, ctx.me);
          assertFresh(source.comment);
          // By the grants table's key, never Paperclip metadata, which agents edit: a lookalike can't take the owner's message.
          const id = agentIdByKey(agent);
          const to = id ? ctx.agents.find((a) => a.id === id) : undefined;
          if (!to || to.id === cos.id) throw new Refused("refused: agent must be another agent's key");
          if (!teammates().is(to)) throw new Refused(`refused: ${agent} isn't a teammate; hidden agents work through their teammate`);
          if (agentPaused(to)) throw new Refused("refused: that agent is paused");
          if (store.meta(`relayed:${comment_id}`) || store.hasMetaPrefix(`relayed:${comment_id}:`)) throw new Refused("refused: that message was already passed on");
          store.setMeta(`relayed:${comment_id}`, new Date().toISOString());
          try {
            // The channel the owner wrote from stays on the opening, so the agent's first form goes back to it; the board's byline too.
            const via = /^\s*(\[(?:telegram|slack)\])/i.exec(source.comment.body)?.[1];
            const started = await startChat(via ? `${via} ${words}` : words, to.id, req, false);
            const by = store.authoredBy(source.comment.id);
            if (by && "id" in started && started.id) store.setAuthored(started.id, by);
            log.info({ chat: source.chat.identifier, opened: started.identifier }, "chat opened for the owner's message");
            return { opened: true, chat: started.identifier, to: to.name };
          } catch (err) {
            store.delMeta(`relayed:${comment_id}`);
            throw err;
          }
        }),
    },
    {
      // The owner asks, through Aiden, for an app's access to change (docs/design/access.md, In-app requests and roles): his own
      // chat comment becomes an in-app request on that app, with his email as the requester. Aiden picks the comment and the
      // app, never the words; the app's agent gets only the request id and acts on it with app_role_set.
      method: "POST",
      path: /^\/internal\/owner\/app-request$/,
      handle: async (_m, body, _u, req) =>
        fleetCall(req, async (_pc, cos) => {
          const { comment_id, app } = parse(z.object({ comment_id: z.string().regex(/^[0-9a-f-]{36}$/), app: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/) }).strict(), body);
          const ctx = await context();
          const chats = (await pc.openIssues()).filter((i) => i.assigneeAgentId === cos.id && (i.labels ?? []).some((l) => l.name === "chat"));
          let comment: Comment | undefined;
          for (const chat of chats) comment ??= (await pc.comments(chat.id)).find((c) => c.id === comment_id);
          if (!comment) throw new Refused("refused: that comment is not on your open `chat` task");
          const words = relayableWords(comment, ctx.me);
          assertFresh(comment);
          if (!opts.accounts) throw new Refused("refused: the board has no kernel to file it with");
          const key = `app-request:${comment_id}`;
          if (store.meta(key)) throw new Refused("refused: that message was already filed as a request");
          // The kernel checks the words name the app and files them as the owner's request.
          const r = await opts.accounts.ownerRequest(app, words).catch((e: AccountError) => { throw new Refused(e.message); });
          store.setMeta(key, r.id);
          log.info({ app, request: r.id }, "owner's app request filed");
          return { request_id: r.id, app, note: `Pass ${r.id} to ${app}'s agent; it acts on it with app_role_set.` };
        }),
    },
    {
      // Every card on one task, any state, read from the kernel's records (an agent's task_approvals through the tasks bridge; no args).
      method: "GET",
      path: /^\/internal\/approvals$/,
      handle: async (_m, _b, url, req) => {
        const issue = url.searchParams.get("issue");
        if (!issue) throw new HttpError(400, "issue=<task>");
        const { caller, grant } = await requireAgentToolCaller(req, "task_approvals");
        // A lookup that failed is not a task with no cards: the run's check for a merge card must be able to tell them apart.
        const found = await pc.issue(issue).then((i) => i, (e: Error) => {
          throw new HttpError(502, `couldn't read ${issue}: ${String(e?.message ?? e).slice(0, 200)}`);
        });
        const task = found.id;
        // The kernel stores a record under the task its filer named, which is a run's workspace *identifier* for a merge it files
        // itself (kernel/src/localmerge.ts) and the task id for a tool call. Reading by both finds either; authorization above
        // is on the id alone.
        const refs = [...new Set([task, found.identifier].filter((r): r is string => Boolean(r)))];
        // `strict`: a kernel that didn't answer must not read as "no cards". This task's merges are read by kind, over every
        // page of the states one can still be in (the reviewer's or owner's wait, and the approved or claimed run): a Tier 0
        // merge the fleet filed for a green PR reaches the read there, so the newest page stays the reviewed cards alone and a
        // run of Tier 0 writes can never push a decision that still blocks the task out of it.
        const kinds = ["github.merge", "codehost-local.merge"];
        const mine = (a: Approval) => refs.some((r) => a.issueId === r || a.identifier === r);
        // The history read pages newest-first filtered to the merge kinds, so a merge that landed a while ago is still found
        // behind newer writes, while its other cards can never crowd it out. Only merges are paged up: a bounded number of
        // pages, well past a task's plausible history, and any page failing throws rather than reading as "no merge". The live
        // read is every kind: a card still waiting on the reviewer or the owner blocks the task whatever it is (a deploy, an
        // apply), and a full page of newer writes must never hide it.
        const [recent, history, live] = await Promise.all([
          Promise.all(refs.map((r) => cardsOf("recent", { task: r, limit: 50, strict: true }))).then((p) => p.flat()),
          Promise.all(refs.map((r) => records.allOf("recent", kinds, r, HISTORY_PAGES))).then((p) => p.flat()),
          Promise.all(refs.map((r) => records.allOf("live", undefined, r))).then((p) => p.flat()),
        ]);
        // The reads run side by side, and one card can be in two of them: the later snapshot wins, so an ended card's
        // `merged-prs` line is never overwritten by a live snapshot taken a moment before it finished, and a card approved
        // between the two reads is never reported as still waiting on a decision. A record only moves forward through these
        // states, so the rank orders the two snapshots without trusting either read's timing.
        const byId = new Map<string, Approval>();
        for (const a of [...recent, ...history, ...live.filter(mine)]) {
          const seen = byId.get(a.id);
          if (!seen || newer(a, seen)) byId.set(a.id, a);
        }
        // Newest first. Two different attempts for one PR can share a millisecond (one filed under the task id, one under its
        // identifier, in reads that are separate and so carry no shared row order): the one that can still land is the current
        // attempt, so it sorts ahead of an ended one. The other snapshot tiebreak (same card) is `newer`'s.
        const shown = [...byId.values()].sort((a, b) => (a.createdAt === b.createdAt ? Number(b.live === true) - Number(a.live === true) : a.createdAt < b.createdAt ? 1 : -1));
        return { approvals: shown.map(mergeView) };
      },
    },
    // Board changes are the Researcher's (board-writer), through the tasks bridge with its own credential.
    { method: "POST", path: /^\/internal\/issues\/([^/]+)\/schedule$/, handle: async (m, body, _u, req) => agentSchedule(dec(m[1]!), body, req) },
    { method: "POST", path: /^\/internal\/stale$/, handle: async (_m, _b, _u, req) => staleForBrief(req) },
    // Aiden's recurring chat requests: the schedule is checked before the task exists, then set on it (task_create's `recurring.owner_words`).
    { method: "POST", path: /^\/internal\/recurring\/chat$/, handle: async (_m, body, _u, req) => { const { parsed } = await ownerSchedule(req, body); return { schedule: { words: parsed.words } }; } },
    { method: "POST", path: /^\/internal\/issues\/([^/]+)\/recurring-chat$/, handle: async (m, body, _u, req) => recurringFromChat(dec(m[1]!), req, body) },
    { method: "POST", path: /^\/internal\/issues\/([^/]+)\/recurring$/, handle: async (m, body, _u, req) => (await requireAgentTool(req, "task_recurring", "kernel.board-writer"), recurringChange(dec(m[1]!), body)) },
    { method: "POST", path: /^\/internal\/issues\/([^/]+)\/merge$/, handle: async (m, body, _u, req) => (await requireAgentTool(req, "task_merge", "kernel.board-writer"), merge(dec(m[1]!), body)) },
    {
      // An agent attaches a file to the task its run is on (a `file` deliverable) or one assigned to it: never another's.
      // The body is the browser route's ({name, type, data} base64); the reply is the new file as the board lists it.
      method: "POST",
      path: /^\/internal\/issues\/([^/]+)\/files$/,
      maxBody: MAX_UPLOAD_BODY + 1024,
      handle: async (m, body, _u, req) => {
        const { agent, caller } = await requireAgentToolCaller(req, "task_file_upload");
        const ref = dec(m[1]!);
        if (!REF.test(ref)) throw new HttpError(400, "bad task reference");
        const issue = await pc.issue(ref);
        if (issue.assigneeAgentId !== agent.id && issue.id !== caller.task) throw new HttpError(403, "a file may be attached only to the task this run is working on, or one assigned to you");
        const { attachment } = await upload(issue, body);
        const [all, owner] = await Promise.all([pc.attachments(issue.id).catch(() => [attachment]), pc.me()]);
        // fileViews gives the same shape the browser's file list has (a PDF's text version is `textOf`).
        return { file: fileViews(all.some((f) => f.id === attachment.id) ? all : [...all, attachment], owner).find((f) => f.id === attachment.id) };
      },
    },
    {
      // The owner's file from a channel (Telegram's photo or document): the kernel attaches it through the board's own upload, so it gets
      // the same name, type and PDF-text handling as a file attached on the board.
      method: "POST",
      path: /^\/internal\/issues\/([^/]+)\/owner-files$/,
      maxBody: MAX_UPLOAD_BODY + 1024,
      handle: async (m, body, _u, req) => {
        if (!kernelKeyed(req)) throw new HttpError(403, "only the kernel attaches the owner's files");
        const ref = dec(m[1]!);
        if (!REF.test(ref)) throw new HttpError(400, "bad task reference");
        const { attachment } = await upload(await pc.issue(ref), body);
        return { id: attachment.id };
      },
    },
    {
      // An agent passes one of the user's messages on to another agent on the same task. Only the
      // user's own comment travels, word for word: the agent picks which one and for whom, never the words.
      method: "POST",
      path: /^\/internal\/issues\/([^/]+)\/pass$/,
      // The Researcher through the tasks bridge.
      handle: async (m, body, _u, req) => {
        await requireAgentTool(req, "task_pass_on", "kernel.board-writer");
        const { comment, to, by } = parse(PassSchema, body);
        const { ctx, issue } = await ownIssue(dec(m[1]!));
        const task = await userTaskOf(issue, ctx);
        if (!task) throw new HttpError(400, "only on the user's tasks and their agents' parts");
        const c = (await pc.comments(issue.id)).find((x) => x.id === comment && !x.deletedAt);
        if (!c || c.authorType !== "user" || c.authorUserId !== ctx.me || isSystemNote(c.body) || forOthers(c.body)) throw new HttpError(400, "pass on a comment the user wrote on this task");
        const named = ctx.assignees.find((a) => a.kind !== "me" && a.key === to);
        const byName = withHandle(ctx.assignees, to);
        const agent = named ?? (byName.length === 1 ? byName[0] : undefined);
        if (!agent) throw new HttpError(400, `${byName.length > 1 ? "more than one agent answers to" : "no agent is called"} ${to}: ${ctx.assignees.flatMap((a) => (a.kind === "me" ? [] : [a.name])).join(", ")}`);
        // An agent may pass only to the Researcher, an Engineer, or an agent already on this task; never the Chief of Staff.
        const chief = holdsRole(agent.key, "kernel.fleet-admin");
        const onTask = (await pc.children(task.id)).some((k) => k.assigneeAgentId === agent.key);
        if (chief || (agent.kind === "agent" && !onTask)) throw new HttpError(403, `${agent.name} can't be passed to from here`);
        if (agent.key === issue.assigneeAgentId) throw new HttpError(400, `this is ${agent.name}'s own chat`);
        const key = `passed:${c.id}:${agent.key}`;
        if (store.meta(key)) return { passed: false, reason: `already passed on to ${agent.name}` };
        // A message already delivered here keeps pointing at the chat it was written in.
        const origin = deliveredFrom(c.body) ?? { identifier: issue.identifier, commentId: c.id };
        const sender = by ? withHandle(ctx.assignees, by)[0] : undefined;
        // Reserved before the post (a concurrent pass finds it), released if the post fails.
        store.setMeta(key, new Date().toISOString());
        let part: Awaited<ReturnType<typeof deliver>>;
        try {
          part = await deliver(ctx, task, agent, displayText(c.body).replace(/\n\n_(Written in|Passed on by) [^\n]*_$/, ""), { ...origin, note: `Passed on by ${sender?.name ?? "an agent"} from ${issue.identifier}.` });
        } catch (err) {
          store.delMeta(key);
          throw err;
        }
        return { passed: true, to: agent.name, part: part.identifier };
      },
    },
  ];

  // Where OAuth sign-ins start on a board without an https address: the loopback board, through an SSH tunnel (docs/setup.md).
  const TUNNEL = "http://localhost:3121 through ssh -N -L 3121:127.0.0.1:3121 <you>@<host> from your laptop";
  /**
   * Where a module sign-in (board.signins) started at `host` returns: the loopback address it came from (a tunnel), or the
   * board's https address (BOARD_LAN_URL) when the request reached the board by that name. Undefined anywhere else: plain
   * http off loopback never carries a sign-in.
   */
  const httpsBoard = mode === "lan" && !!opts.lan?.url.startsWith("https://") ? new URL(opts.lan!.url) : undefined;
  /**
   * Whether the Google client in place is a Web application (a redirect to the board's own https callback) or a Desktop one (a
   * loopback redirect, pasted back). A client the organisation supplies is a Desktop app (modules/marketplace.json), the only
   * kind that redirects to loopback; any other client is the owner's own, which setup asks for as a Web application. A pasted
   * Desktop client made elsewhere can start the paste way (`via=paste`), which stays loopback.
   */
  const googleWebClient = () => !appliedOrganisation("google");
  /**
   * The client an account signed in with: "web" or "desktop", kept at its sign-in. An account keeps the client it signed in with
   * on a reconnect (Reconnect.start), so its own memory decides the redirect; no record (a first sign-in, or one from before this
   * was kept) falls back to the client in place.
   */
  const googleClientOf = (account: string | undefined) => (account ? store.meta(`google_client:${account}`) : undefined) as "web" | "desktop" | undefined;
  /**
   * How a Google sign-in started from `host` returns, by the one rule every board sign-in uses (signin-route.ts): a Web client
   * registers the board's own callback as its one redirect (`named_host`: Google refuses an IP host, so a public board's sign-in
   * name, signin-host.ts) and returns to it, even when the request reached the board over the tunnel; a Desktop client (the
   * organisation's, or a pasted one) takes only loopback. `paste` asks for the loopback way explicitly (an existing instance whose
   * pasted client is a Desktop app). The setup steps' {redirect_url} and Connect both read this same answer.
   */
  const googleRoute = (host: string, paste = false, account?: string) => {
    const kind = googleClientOf(account);
    const web = kind ? kind === "web" : googleWebClient();
    const route = resolveRoute({ redirect: web ? "register" : "loopback", namedHost: true, board: httpsBoard, host, signedBefore: false, paste });
    // A Web client registers exactly one redirect, the board's own callback (the setup steps show it): Google refuses any other
    // with redirect_uri_mismatch. So a request that reached the board over the tunnel (its loopback address) still returns to that
    // callback, not the loopback one it never registered — the same address the steps showed. The paste way stays loopback (a
    // pasted Desktop client), and a board without an https name keeps the shared rule.
    if (web && !paste && httpsBoard && route.via === "loopback") return { ...route, via: "callback" as const, origin: callbackOrigin(httpsBoard, true), why: "a Web client registers only the board's callback" };
    return route;
  };
  const vendorOrigin = (host: string): string | undefined => {
    const h = host.toLowerCase();
    if (loopbackPort(h)) return `http://${h}`;
    return httpsBoard && h.replace(/:\d+$/, "") === httpsBoard.hostname ? httpsBoard.origin : undefined;
  };
  /**
   * The target a Connect is for (`account`: reconnect it; `client_id`: sign a new one in with its app), and what the redirect
   * memory keys on: a hand-made client lists its own redirects, so each app keeps the redirect it last landed with — a second
   * Slack workspace's app starts as a new client (the callback, or the paste way) instead of inheriting another app's.
   * `signedBefore` is that app's, never the sign-in's whole state: one working workspace doesn't make a new app an old one.
   * No target: the sign-in's own (one client).
   */
  const targetOf = (status: McpAuthStatus | undefined, which: { account?: string; client_id?: string }) => {
    const states = ["ok", "expired", "unknown"];
    const account = which.account ? status?.accounts?.find((a) => a.id === which.account) : which.client_id ? status?.accounts?.find((a) => a.client_id === which.client_id) : undefined;
    // No target: the app in place for the sign-in, which is the primary workspace's own app — so it keys on that app's client
    // where the proxy names it (Slack). Keyed there by the account Connect alone used to be, an ordinary Connect and a
    // "Change access" on that primary are the same app and share its memory. Undefined (one client): the sign-in's own key.
    if (!which.account && !which.client_id) {
      // `status.client_id`: the app the proxy would sign an untargeted Connect in with now (Slack reports its configured client),
      // which after a settings change is a different app than the primary grant still records until it signs in again. The
      // primary's grant stands in only where the proxy names no client (an adopted single sign-in).
      const key = status?.client_id ?? status?.accounts?.find((a) => a.primary)?.client_id ?? "";
      if (!key) return { key: "", signedBefore: states.includes(status?.state ?? ""), existing: true };
      const grant = status?.accounts?.find((a) => a.client_id === key);
      // A sign-in with no accounts list (Microsoft) names the client of its one grant in `client_id`, and says "missing" once the app is replaced.
      const only = !status?.accounts?.length && states.includes(status?.state ?? "");
      return { key, signedBefore: states.includes(grant?.state ?? "") || only, existing: Boolean(grant) || only };
    }
    // "existing": this account is one the proxy already reports. A brand-new app is not, so no earlier landing may stand in for it.
    return { key: which.client_id ?? account?.client_id ?? `account:${which.account}`, signedBefore: states.includes(account?.state ?? ""), existing: Boolean(account) };
  };
  /**
   * The redirect a client last landed with. Empty `key` is the sign-in's own (one app); a targeted client's is kept under its own
   * key. An install from before this was per client recorded only the sign-in's: a targeted client with none of its own falls back
   * to that memory when it is the only one in play — never when several apps are connected, where it may be another app's.
   */
  const redirectMemory = (s: SignIn, target: { key: string; existing: boolean }, status: McpAuthStatus | undefined) => {
    const own = store.meta(`signin_redirect:${s.id}${target.key ? `:${target.key}` : ""}`) ?? undefined;
    // -- every landing before this was keyed by app was written to the sign-in's own key, a primary's included.
    if (own || !target.key || !target.existing || (status?.accounts?.length ?? 0) > 1) return own;
    return store.meta(`signin_redirect:${s.id}`) ?? undefined;
  };
  /**
   * Where a sign-in started at `host` returns: the one decision (signin-route.ts) Connect's view, the setup steps' {redirect_url}
   * and the start all share. `paste`: the owner chose the loopback way after the callback didn't work. `which`: the account or
   * app it is for, whose own memory and state it uses.
   */
  const routeOf = async (s: SignIn, host: string, paste = false, which: { account?: string; client_id?: string } = {}, status?: McpAuthStatus) => {
    const now = status ?? (await s.auth.status());
    const target = targetOf(now, which);
    return resolveRoute({
      redirect: s.redirect,
      namedHost: s.namedHost,
      alsoLoopback: s.alsoLoopback,
      board: httpsBoard,
      host,
      remembered: redirectMemory(s, target, now),
      signedBefore: target.signedBefore,
      paste,
    });
  };
  /**
   * A sign-in finished at `host` (the callback, or a pasted address: ""): what it returned to is kept for its client (a hand-made
   * client, HubSpot, keeps the redirect list it was made with), and when it landed (a Connect dialog waiting on it closes when
   * that changes).
   */
  const signInLanded = (s: SignIn, host: string, key = "") => {
    // A named_host callback reaches the board at its IP through Caddy's redirect, but its client lists the sign-in name it returned to.
    // Keyed by the app that landed (`signInLanded`'s key), never written back over the sign-in's own key: that one is what an
    // install from before the per-app key left behind, and another app's landing must not stand in for the primary's.
    const output = httpsBoard && host.toLowerCase().replace(/:\d+$/, "") === httpsBoard.hostname ? callbackOrigin(httpsBoard, s.namedHost) : SIGNIN_LOOPBACK;
    store.setMeta(`signin_redirect:${s.id}${key ? `:${key}` : ""}`, output);
    store.setMeta(`signin_landed:${s.id}`, new Date().toISOString());
  };

  // ------------------------------------------------------------------ Settings (settings.ts)

  /** Setup's routine ids by key (grants.json `routine_keys`: Paperclip id -> compiled key); empty before the first apply. */
  const grantsTable = (): { routine_keys?: Record<string, string>; routine_events?: Record<string, Wakes> } => { try { return JSON.parse(readFileSync(process.env.AIDENHQ_GRANTS_FILE ?? "", "utf8")); } catch { return {}; } };
  const routineKeys = () => grantsTable().routine_keys ?? {};
  // The Library's installs (library-install.ts): filed as the owner's settings change, then their routines resumed once applied.
  const library = createLibrary({
    store, records, catalog: () => readSources(settingsFiles()).catalog as never, routineKeys, pc: pc as never, log,
    file: async (change, onTask) => { const f = await fileSettingsChange([change], onTask); return { identifier: f.identifier, task: f.task, record: f.record, tier: f.tier, state: f.state }; },
    // Every required need connected (the Library's one readiness rule), checked here as well as in the dialog: never an
    // installed routine that fails every run.
    ready: async (entry) => {
      const [name, mkt = "aidenhq"] = entry.split("@") as [string, string?];
      const row = browseModules(readSources(settingsFiles()).catalog, "", "", await connectedOf()).modules.find((r) => r.name === name && r.marketplace === mkt);
      if (!row) throw new HttpError(422, `there is no ${entry} in the Library`);
      const missing = row.needs.filter((n) => !n.optional && !n.connected).map((n) => n.title ?? n.module);
      if (missing.length) throw new HttpError(422, `Connect ${missing.join(" and ")} first: ${entry} reads from ${missing.length > 1 ? "them" : "it"}.`);
    },
  });
  /**
   * The one readiness rule the Library, chat and suggestions use: a module is connected when it is on and every setup flow it
   * has is done (the setup page's own rule, setup-flows.ts); a module with no setup flow is connected once it is on.
   */
  async function connectedOf(): Promise<(module: string) => boolean> {
    const catalog = readSources(settingsFiles()).catalog;
    // A states read that failed proves nothing: a module with a setup flow or a sign-in then reads not connected.
    // ignore: a failed read proves nothing; the states read as unknown
    const flows = await (setupFlows?.states() ?? Promise.resolve([])).catch(() => undefined);
    // ignore: a failed read proves nothing; the states read as unknown
    const signIns = await signInStates().catch(() => undefined);
    const flowed = (module: string) => (opts.setupFlows?.flows ?? []).some((f) => f.module === module);
    // A sign-in's id is its module's name (compile): its live state, "none" for one that needs no sign-in.
    const signedIn = (module: string) => { const x = allSignIns().find((i) => i.id === module); if (!x) return true; return ["ok", "none"].includes(signIns?.find((i) => i.id === module)?.status?.state ?? ""); };
    return (module) => Boolean(catalog.find((m) => m.name === module && m.enabled)) && (!flowed(module) || (flows !== undefined && flows.filter((f) => f.module === module).every((f) => f.done))) && signedIn(module);
  }
  const settingsFiles = () => {
    const compiled = process.env.BOARD_PAPERCLIP_CONFIG ?? "/config/paperclip.yaml";
    return { compiled, catalog: process.env.BOARD_MODULES_FILE ?? "/config/modules.json", grants: process.env.AIDENHQ_GRANTS_FILE, engines: join(dirname(compiled), "engines.json") };
  };

  /** The owner's `time_format` setting (kernel/settings.json) as the last apply compiled it; the file is re-read only when it changes. */
  let formatRead: { mtime: number; format: TimeFormat } | undefined;
  const timeFormat = (): TimeFormat => {
    const file = settingsFiles().compiled;
    try {
      const mtime = statSync(file).mtimeMs;
      if (formatRead?.mtime !== mtime) formatRead = { mtime, format: timeFormatOf(readSources({ compiled: file }).compiled?.settings?.time_format?.value) };
    } catch { formatRead = undefined; }
    return formatRead?.format ?? "12h";
  };

  /** An active routine's next scheduled run: the soonest of its enabled triggers (a paused one has none). */
  const nextRunOf = (r: { status: string; triggers?: { enabled?: boolean; nextRunAt?: string | null }[] }) => (r.status === "active" ? (r.triggers ?? []).filter((t) => t.enabled !== false).map((t) => t.nextRunAt).filter(Boolean).sort()[0] ?? undefined : undefined);

  /** The Scheduled page: each installed recipe's routine and each repeating task, with the next run and the last result. */
  async function scheduledData(): Promise<ScheduledRow[]> {
    const { compiled, catalog } = readSources(settingsFiles());
    const [rows, live, agents] = await Promise.all([libraryRows(), pc.routines().catch(() => []), pc.agents().catch(() => [])]);
    const byId = new Map(live.filter((x) => x.status !== "archived").map((x) => [x.id, x]));
    const idOf = new Map(Object.entries(routineKeys()).map(([id, key]) => [key, id]));
    const routinesOf = new Map((catalog as unknown as { name: string; marketplace?: string; routines?: string[] }[]).map((m) => [moduleId(m), m.routines ?? []]));
    // Each routine's jobs since its last trigger, quiet runs included, so a quiet run is known as one rather than guessed.
    const jobsOf = (agentKey: string, triggeredAt: string) => {
      const id = agents.find((a) => a.metadata?.setupKey === `aidenhq:${agentKey}`)?.id;
      if (!id) return Promise.resolve(null);
      // ignore: an unreadable run list shows no run
      return work.agent(id, new Date(Date.parse(triggeredAt) - JOB_AFTER_TRIGGER_MS).toISOString()).catch(() => null);
    };
    // Whether each need is connected now is the Library's own reading of it: a failed run offers to repair the one that isn't.
    const recipes = await Promise.all(
      rows.filter((r) => r.kind === "recipe" && r.installed).flatMap((r) =>
        (routinesOf.get(r.id) ?? []).map(async (key): Promise<ScheduledRow | null> => {
          const spec = compiled?.routines?.[key];
          const live1 = byId.get(idOf.get(key) ?? "");
          if (!spec || !live1) return null;
          // The kernel's runs unread: no result is shown, rather than a guess from the trigger alone.
          const list = live1.lastTriggeredAt ? (await jobsOf(spec.agent ?? "", live1.lastTriggeredAt))?.filter((j) => j.routine === key) : [];
          return {
            id: live1.id, kind: "recipe", title: r.name, ref: key, routine: live1.id,
            crons: (spec.schedules ?? []).map((x) => x.cron ?? "").filter(Boolean),
            timezone: spec.schedules?.[0]?.timezone ?? null,
            nextRunAt: nextRunOf(live1) ?? null, paused: live1.status === "paused",
            last: list ? lastOf({ triggeredAt: live1.lastTriggeredAt, jobs: list, needs: r.needs }) : null,
          };
        }),
      ),
    );
    const repeats = await Promise.all(
      [...store.allRecurring()].map(async ([issueId, rec]): Promise<ScheduledRow | null> => {
        const r = byId.get(rec.routineId);
        // ignore: an unreadable issue drops the row
        const issue = r && (await pc.issueSummary(issueId).catch(() => undefined));
        if (!r || !issue) return null;
        const v = recurringView(rec, r, timeFormat());
        // A repeat's zone is the one the owner named (several triggers are labelled repeats#1, repeats#2, so no label is assumed);
        // without one, its enabled schedule triggers' zone, which is the instance's.
        const trigger = r.triggers?.find((t) => t.kind === "schedule" && t.enabled && t.timezone);
        // A repeat's run is a task the routine files; the kernel ties no outcome to it, so only that it ran.
        return { id: r.id, kind: "repeat", title: issue.title, ref: issue.identifier, routine: r.id, words: v.summary, timezone: rec.zone ?? trigger?.timezone ?? null, nextRunAt: nextRunOf(r) ?? null, paused: v.paused, last: r.lastTriggeredAt ? { at: r.lastTriggeredAt, ok: null, summary: "Ran" } : null };
      }),
    );
    return [...recipes, ...repeats].filter((x): x is ScheduledRow => x !== null).sort((a, b) => Number(a.paused) - Number(b.paused) || (a.nextRunAt ?? "9").localeCompare(b.nextRunAt ?? "9"));
  }

  const appliedSettings = () => appliedValues(readSources(settingsFiles()).compiled?.settings);
  async function settingsData() {
    const [pending, live, agents] = await Promise.all([records.list("owner"), Promise.resolve().then(() => pc.routines()).catch(() => []), pc.agents().catch(() => [])]);
    // Each routine's live row (setup's id for its key): its pause and resume are Paperclip's, shown and changed live.
    const rows = new Map(live.filter((x) => x.status !== "archived").map((x) => [x.id, x]));
    const { routine_keys = {}, routine_events = {} } = grantsTable();
    // A routine's wake source comes from the applied subscriptions, so it shows even while Paperclip can't be asked (an entry
    // the new setup hasn't rewritten yet, with no selector, shows none).
    const byKey = Object.fromEntries(Object.entries(routine_keys).flatMap(([id, k]) => {
      const r = rows.get(id);
      const ev = routine_events[id];
      const next = r && nextRunOf(r);
      return r || ev ? [[k, { ...(r ? { id, paused: r.status === "paused" } : {}), ...(next ? { next } : {}), ...(ev?.selector ? { wakes: { selector: ev.selector, live: ev.live } } : {}) }]] : [];
    }));
    // Recurring tasks are routines the board made (recurring.ts): listed on the agent that runs them, beside its compiled routines.
    const recurring = [...store.allRecurring().values()].flatMap((rec) => {
      const r = rows.get(rec.routineId);
      const agent = agents.find((x) => x.id === r?.assigneeAgentId)?.metadata?.setupKey?.toString().replace(/^aidenhq:/, "");
      if (!r || !agent) return [];
      const v = recurringView(rec, r, timeFormat());
      return [{ agent, title: r.title, task: r.title.replace(ROUTINE_PREFIX, ""), summary: v.summary, paused: v.paused, zone: r.triggers?.find((t) => t.kind === "schedule" && t.label === "repeats")?.timezone ?? undefined, ...(v.nextRunAt ? { next: v.nextRunAt } : {}) }];
    });
    // The signed-in owner's own account: the General page shows its sign-in email, never the settings value as a login.
    const account = perRequest.getStore()?.session?.accountId;
    const me = account && opts.accounts ? (await opts.accounts.names().catch(() => [])).find((a) => a.id === account) : undefined;
    const view = settingsView({
      ...readSources(settingsFiles()),
      live: byKey,
      recurring,
      boardTimezone: opts.timezone,
      pendingApprovals: pending.length,
      updates: readUpdates(join(dirname(process.env.AIDENHQ_GENERATIONS_FILE ?? "/generations/generations.jsonl"), "updates.json")),
      ...(me ? { ownerAccount: { email: me.email, ...(me.name ? { name: me.name } : {}) } } : {}),
    });
    // A setting a module's Fleet page lists (board.pages settings) is edited there alone: the generic screens leave it off.
    const pages = opts.views?.pages() ?? [];
    return { ...view, settings: view.settings.map((x) => { const p = pages.find((pg) => (pg.settings ?? []).includes(x.key)); return p ? { ...x, page: p.id } : x; }) };
  }

  // Each HTTP connection's /healthz, asked at most every 20 s (the page polls); when it last answered ok, since the board started.
  let probed: { at: number; probes: Record<string, Probe> } | null = null;
  const lastOk = new Map<string, string>();
  async function connectionsData(fresh: boolean) {
    const { compiled, catalog } = readSources(settingsFiles());
    if (fresh || !probed || Date.now() - probed.at > 20_000) {
      const results = Object.entries(await records.connectionHealth());
      for (const [n, p] of results) if (p.ok) lastOk.set(n, p.checkedAt);
      probed = { at: Date.now(), probes: Object.fromEntries(results.map(([n, p]) => [n, { ...p, ...(lastOk.has(n) ? { lastOkAt: lastOk.get(n) } : {}) }])) };
    }
    const [googleStatus, states, sources] = await Promise.all([
      opts.google?.status(),
      signInStates(fresh),
      appsApi<{ sources?: { source: string; last_ok: string | null; failing: boolean }[] }>("/internal/sources", { auth: true, timeoutMs: 5000 }).then(
        (r) => r.sources ?? [],
        () => null,
      ),
    ]);
    // Its Connect: the picker first where the proxy offers a choice of scopes, and the per-install values first while it has none.
    const signIns = Object.fromEntries(states.map((s) => [s.id, s.status && { ...s.status, id: s.id, offer: s.offer, ...(s.firstPick ? { firstPick: true as const } : {}), ...(s.mode === "device" || s.mode === "qr" ? { mode: s.mode } : {}), ...(s.disconnect ? { disconnect: true as const } : {}), ...signInFields(s) }] as const));
    // Whether the Google sign-in returns to the board's own callback (a Web client on an https board) or to the loopback page
    // pasted back (a Desktop client, or a board without https). The settings page and its dialog show it in words (Connect.tsx).
    // Per account, its own client decides a reconnect's redirect, so the dialog says what the account's client does.
    const google = googleStatus ? { ...googleStatus, web: googleWebClient() && Boolean(httpsBoard), clients: Object.fromEntries(googleStatus.accounts.flatMap((a) => { const k = googleClientOf(a.email); return k ? [[a.email, k === "web" ? "callback" : "loopback"] as const] : []; })) } : googleStatus;
    return connectionsView({ compiled, catalog, probes: probed.probes, signIns, google, sources });
  }

  /** A sign-in's card rows without the suggestions the owner dismissed (a row's `dismiss` key, kept for good in the store). */
  const undismissed = (id: string, lines: NonNullable<McpAuthStatus["lines"]>) =>
    lines.map((l) => (l.dismiss && store.meta(`dismissed:${id}:${l.dismiss}`) ? (({ hint: _h, action: _a, dismiss: _d, ...rest }) => rest)(l) : l));

  /**
   * Each module sign-in's state (McpAuth caches it for a minute; `fresh` asks again), undefined where the proxy can't be asked,
   * and whether its Connect offers a choice of scopes.
   */
  const signInStates = (fresh = false) => Promise.all(allSignIns().map(async (x) => {
    const seen = await x.auth.status(fresh ? 0 : undefined);
    // Per-install values (its address) saved but no token: read as signed out only when the board saw a sign-in complete for it
    // (signin_landed, set by the callback or a pasted address). A saved address alone could be an abandoned first Connect, which
    // is never connected and must not banner; the landed record is what proves it worked before (an upgrade's move to the shared
    // connector keeps the address, not the token).
    const lapsed = seen?.state === "missing" && seen.configured && x.fields.length && (x.mode ?? "redirect") === "redirect" && Boolean(store.meta(`signin_landed:${x.id}`));
    const status = lapsed ? { ...seen, state: "expired" as const, detail: "Sign in again so agents can use it." } : seen;
    const offer = await x.auth.offers();
    // A first connect (never connected, no per-install value missing) whose recommended set includes a scope that changes
    // things opens the picker in its own dialog; the Connect button reads this to open the dialog rather than a tab.
    const firstPick = offer && status?.state === "missing" && !asksValues(status) && firstPicksScopes(await x.auth.scopes());
    return { ...x, status: status?.lines ? { ...status, lines: undismissed(x.id, status.lines) } : status, offer, firstPick };
  }));

  /** What a Connect asks first: every field while values are missing, else its address fields (shown with the saved one, to change). */
  const signInFields = (s: { status?: McpAuthStatus; fields: SignIn["fields"] }) => {
    const fields = (asksValues(s.status) ? s.fields : s.fields.filter((f) => f.address)).map(({ suggest: _s, ...f }) => f);
    return fields.length ? { fields } : {};
  };

  const routes: { method: string; path: RegExp; maxBody?: number; handle: (m: RegExpMatchArray, body: unknown, url: URL, req: IncomingMessage) => Promise<unknown> }[] = [
    // A sign-in's Connect dialog: its name and Connect path, whether it is set up (asked afresh: the dialog waits on it after a
    // save), the values it asks for first, and the scopes on offer.
    {
      method: "GET",
      path: /^\/api\/sign-ins\/([a-z0-9_-]{1,63})$/,
      handle: async (m, _b, u, req) => {
        const id = m[1]!;
        const s = allSignIns().find((x) => x.id === id);
        if (!s) throw new HttpError(404, "no such sign-in");
        // The account being reconnected, or the app a new one signs in with: its own offer and what it holds.
        const target = (key: string) => {
          const v = u.searchParams.get(key) ?? undefined;
          if (v !== undefined && !/^[\w.-]{1,100}$/.test(v)) throw new HttpError(400, `that ${key.replace("_", " ")} doesn't look right`);
          return v;
        };
        const which = { account: target("account"), client_id: target("client_id") };
        const [status, offered] = await Promise.all([s.auth.status(0), s.auth.scopes(which)]);
        // The route of this account's or app's own client: a new Slack app is not made an old one by another workspace's landing.
        const route = await routeOf(s, String(req.headers.host ?? ""), u.searchParams.get("via") === "paste", { account: which.account ?? undefined, client_id: which.client_id ?? undefined }, status);
        // The chosen organisation's app for this module grants reads only: its writes aren't offered (Slack would refuse them). That is
        // the app in place for the primary sign-in; a workspace or app signed in here with its own app is governed by that one.
        const module = opts.setupFlows?.flows.find((f) => f.signin === s.id)?.module;
        // The organisation app governs the sign-in with no target and the primary account (that app is its own); a secondary
        // workspace, or an app named by client_id, has its own app, so the organisation's read-only limit doesn't apply to it.
        const governed = !which.client_id && (!which.account || status?.accounts?.find((a) => a.id === which.account)?.primary === true);
        const offer = offered && module && governed && appliedOrganisation(module)?.read_only?.includes(module) ? { supported: offered.recommended, recommended: offered.recommended } : offered;
        // Signed in (or lapsed, its recorded token still naming its scopes): the picker opens on what it grants, not the recommended
        // set. A never-connected sign-in records no scope, so its held list is empty and the picker falls back to the recommended one.
        const heldFor = (state: string | undefined) => (which.client_id ? "" : which.account ? (status?.accounts?.find((a) => a.id === which.account)?.scope ?? "") : (status?.scope ?? ""));
        // A targeted account opens on its own grant, whatever the primary's state.
        const granted = offer ? heldFor(status?.state).split(/[\s,]+/).filter((x) => x && x !== "offline_access" && offer.supported.includes(x)) : [];
        // Each address field with the one saved (shown again when the vendor refuses it) and a guess from the signed-in email.
        const who = s.fields.length && opts.accounts ? await opts.accounts.sessionOf(req) : null;
        const none = { values: {} as Record<string, string>, restarted: {} as Record<string, string> };
        const setup = who ? await opts.accounts!.call<typeof none>("setup_addresses", who, { module: s.id, secrets: s.fields.map((f) => f.secret) }).catch(() => none) : none;
        const fields = s.fields.map(({ suggest, ...f }) => {
          const guess = suggestAddress(suggest, f.pattern, who?.account.email);
          return { ...f, ...(setup.values[f.secret] ? { value: setup.values[f.secret] } : {}), ...(guess ? { suggested: guess } : {}) };
        });
        return {
          id,
          label: s.label,
          connect: s.connect,
          configured: Boolean(status?.configured),
          asks: asksValues(status),
          detail: status?.detail,
          // Per field, when the services its save restarts last read it: a value saved before then is in use.
          restarted: setup.restarted,
          fields,
          scopes: offer && offer.supported.length > 1 ? { ...offer, ...(granted.length ? { granted } : {}) } : null,
          // A first connect opens the picker when its recommended set includes a scope that changes things, so it can be unticked.
          ...(status?.state === "missing" && firstPicksScopes(offer) ? { firstPick: true } : {}),
          state: status?.state ?? "unknown",
          mode: s.mode ?? "redirect",
          ...(s.disconnect ? { disconnect: true } : {}),
          ...(s.phone ? { phone: true } : {}),
          // How it returns from here (callback: the tab finishes by itself; loopback: the owner pastes the address back; none: not from this address), in words.
          via: route.via,
          // A loopback attempt can be started from here (the dialog's "paste way" after a callback that didn't work).
          canPaste: s.redirect !== "https",
          landed: store.meta(`signin_landed:${s.id}`) ?? null,
          preflight: s.mode !== "device" && s.mode !== "qr" && route.via === "none" ? `${s.label}: ${route.why}. ${httpsBoard ? `Open the board at ${httpsBoard.origin} to connect it.` : "Give the board its https address (docs/setup.md, Tailscale), then connect from there."}` : null,
          // The address a loopback sign-in ends on, pasted back; null when it returns to the board itself.
          redirect: s.mode === "device" || s.mode === "qr" || route.via !== "loopback" ? null : `${SIGNIN_LOOPBACK}${s.callback}`,
        };
      },
    },
    // Test connection: one live read through the sign-in's proxy, answered in words (ok, or what is wrong and how to fix it).
    {
      method: "POST",
      path: /^\/api\/sign-ins\/([a-z0-9_-]{1,63})\/check$/,
      handle: async (m) => {
        const s = allSignIns().find((x) => x.id === m[1]);
        if (!s) throw new HttpError(404, "no such sign-in");
        const r = await s.auth.check();
        store.events.emit("connections");
        return r;
      },
    },
    // Test connection for Google: one live read through the same Google connection the Connect button uses.
    {
      method: "POST",
      path: /^\/api\/google\/check$/,
      handle: async () => {
        if (!opts.google) throw new HttpError(404, "Google sign-in isn't set up on the board");
        const r = await opts.google.check();
        store.events.emit("connections");
        return r;
      },
    },
    // Finishing a Google sign-in with a Desktop client: the loopback address its tab ended on, pasted on its Connect dialog.
    {
      method: "POST",
      path: /^\/api\/google\/finish$/,
      handle: async (_m, body) => {
        if (!opts.google) throw new HttpError(404, "Google sign-in isn't set up on the board");
        const { url: pasted } = parse(z.object({ url: z.string().max(8000) }).strict(), body);
        try {
          const back = pastedCallback(pasted, `${SIGNIN_LOOPBACK}/google/callback`);
          const kind = store.meta(`google_client_by_state:${back.state}`) as "web" | "desktop" | undefined;
          let email: string;
          try {
            ({ email } = await opts.google.finish(back.state, back.code, back.code ? undefined : back.error));
          } finally {
            if (kind) store.delMeta(`google_client_by_state:${back.state}`);
          }
          // The pasted way is the loopback one: keep that for the account's next reconnect too.
          store.setMeta(`google_client:${email}`, kind ?? "desktop");
          log.info({ account: email }, "Google account connected");
        } catch (err) {
          log.warn({ err: String((err as Error).message ?? err).slice(0, 500) }, "Google sign-in failed");
          throw err instanceof McpAuthFailed ? new HttpError(400, `Couldn't connect Google: ${err.message}`) : err instanceof GoogleAuthFailed ? new HttpError(400, `Couldn't connect Google: ${err.message}`, undefined, err.redo) : new HttpError(502, "Couldn't connect Google: google-workspace-mcp isn't answering");
        }
        connected("google");
        return { ok: true };
      },
    },
    // Make a connected Google account the one Calendar and meeting documents use.
    {
      method: "POST",
      path: /^\/api\/google\/primary$/,
      handle: async (_m, body) => {
        if (!opts.google) throw new HttpError(404, "Google sign-in isn't set up on the board");
        const { account } = parse(z.object({ account: z.string().email().max(320) }).strict(), body);
        try {
          await opts.google.setPrimary(account);
        } catch (err) {
          throw err instanceof GoogleAuthFailed ? new HttpError(400, err.message) : new HttpError(502, "google-workspace-mcp isn't answering");
        }
        store.events.emit("connections");
        return { ok: true };
      },
    },
    // Dismissing a suggestion on a sign-in's card (a row's `dismiss` key, e.g. GitHub's "code review can post as its own App" for
    // one org): kept for good; the row stays, without its suggestion.
    {
      method: "POST",
      path: /^\/api\/sign-ins\/([a-z0-9_-]{1,63})\/dismiss$/,
      handle: async (m, body) => {
        const s = allSignIns().find((x) => x.id === m[1]);
        if (!s) throw new HttpError(404, "no such sign-in");
        const { key } = parse(z.object({ key: z.string().regex(/^[\w.:/-]{1,120}$/) }).strict(), body);
        store.setMeta(`dismissed:${s.id}:${key}`, new Date().toISOString());
        return { ok: true };
      },
    },
    // Finishing a loopback sign-in: the address its tab ended on, pasted on Connect. Checked to be exactly that redirect; the
    // proxy then exchanges the code as the callback would (its state is single-use, the PKCE verifier never left it).
    {
      method: "POST",
      path: /^\/api\/sign-ins\/([a-z0-9_-]{1,63})\/finish$/,
      handle: async (m, body) => {
        const s = allSignIns().find((x) => x.id === m[1] && x.redirect !== "https");
        if (!s) throw new HttpError(404, "no such sign-in");
        // Which account or app this paste is for: its own client proved it takes loopback, so only that client's memory changes.
        const { url: pasted, ...which } = parse(z.object({ url: z.string().max(8000), account: z.string().regex(/^[\w.-]{1,100}$/).optional(), client_id: z.string().regex(/^[\w.-]{1,100}$/).optional() }).strict(), body);
        try {
          const back = pastedCallback(pasted, `${SIGNIN_LOOPBACK}${s.callback}`);
          if (!back.code) throw new McpAuthFailed(`${s.label} didn't grant access: ${refusalWords(s.label, back.error ?? "", back.description, (await s.auth.status(0))?.blocked)}`);
          await s.auth.finish(back.state, back.code);
        } catch (err) {
          log.warn({ err: String((err as Error).message ?? err).slice(0, 500) }, `${s.label} sign-in failed`);
          throw err instanceof McpAuthFailed ? new HttpError(400, `Couldn't connect ${s.label}: ${err.message}`) : new HttpError(502, `Couldn't connect ${s.label}: ${s.label.toLowerCase()}-mcp isn't answering`);
        }
        log.info(`${s.label} connected`);
        signInLanded(s, "", targetOf(await s.auth.status(), which).key);
        connected(s.id);
        return { ok: true };
      },
    },
    {
      method: "GET",
      path: /^\/api\/model-state$/,
      handle: async () => ({ model_state: (await spendSummary(opts.gateway))?.model_state ?? null }),
    },
    {
      method: "GET",
      path: /^\/api\/board$/,
      handle: () => served("board", async () => {
        const inv = await inventory();
        const { ctx } = inv;
        // Who is working and the connections' states don't depend on the tasks: started with them, not after.
        const extras = Promise.all([working(ctx), opts.google?.status(), signInStates(), bylines(), spendSummary(opts.gateway)]);
        // ignore: the failure surfaces where it is awaited below; this only marks it handled
        extras.catch(() => {}); // awaited below; this only keeps a failure there from going unhandled meanwhile
        // My day: the tasks the board shows (mine), a settled one kept off until something happens on it (the sweep unsettles it).
        const settledAt = store.settledAt();
        const open = mine(inv.open, ctx);
        const closed = mine(inv.closed, ctx).filter((i) => !stillSettled(settledAt.get(i.id), i, null));
        const routines = store.allRecurring().size ? new Map((await pc.routines()).map((r) => [r.id, r])) : new Map<string, Routine>();
        const recurring = new Map([...store.allRecurring()].map(([id, r]) => { const v = recurringView(r, routines.get(r.routineId), timeFormat()); return [id, { summary: v.summary, nextRunAt: v.nextRunAt, paused: v.paused }]; }));
        const [busy, google, signIns, names, summary] = await extras;
        // The header's spend line: the day and the month against the install's spend limits.
        const spend = summary?.install ?? null;
        const rows = new Map(inv.read.tasks.map((r) => [r.task, r]));
        const board = buildBoard({ open, closed, placements: store.placements(), seen: store.allSeen(), schedules: store.schedules(), recurring, installedAt: store.meta("installed_at")!, assignees: ctx.assignees, crew: { working: busy.map, state: (id) => rows.get(id) } });
        const cards = [...Object.values(board.buckets).flat(), ...board.recurring, ...board.done];
        // One kernel snapshot for both layouts: each row's refs named once (identifiers from the inventory).
        const idents = new Map([...inv.open, ...inv.closed].map((i) => [i.id, i.identifier]));
        const states = new Map((await shownRows(inv.read.tasks, idents)).map((r) => [r.task, r]));
        const work = await agentWork(inv, states, ctx);
        for (const card of cards) {
          const w = busy.map.get(card.identifier);
          if (w) card.working = w;
          card.state = states.get(card.id) ?? null;
          Object.assign(card, byOf(names, card.id));
        }
        // Lists truncate long descriptions; the brief is read in full.
        const brief = open.find((i) => i.id === board.brief?.id);
        if (board.brief && brief?.descriptionTruncated) board.brief.description = displayText((await pc.issue(brief.id)).description);
        // When Tomorrow next rolls into Today: the next calendar day, except before days off.
        const today = localDate(opts.timezone);
        const rollsOn = nextWorkday(today, opts.workdays ?? WORKWEEK);
        return { ...board, work, asOf: inv.read.as_of, incomplete: inv.incomplete, projects: inv.projects, assignees: ctx.assignees, labels: ctx.labels, prefix: ctx.prefix, timezone: opts.timezone, timeFormat: timeFormat(), slackTeams: opts.slackTeams ?? {}, rollsOn, rollsTomorrow: rollsOn === addDays(today, 1), buckets: board.buckets, agentsActive: busy.active, spend, google: google ?? null, signIns: signIns.map(({ id, label, missing, stopped, status, offer, mode, disconnect }) => ({ id, label, missing, stopped, status: status ?? null, offer, ...(mode === "device" || mode === "qr" ? { mode } : {}), ...(disconnect ? { disconnect: true as const } : {}) })) };
      }),
    },
    // Saved boards (views.ts): the signed-in account's own; a write at a stale rev is a 409 with the row as it is now (null: gone).
    { method: "GET", path: /^\/api\/views$/, handle: async () => ({ views: savedViews() }) },
    {
      method: "POST",
      path: /^\/api\/views$/,
      handle: async (_m, body) => {
        const v = parse(CreateViewSchema, body);
        const row = store.addView(viewer(), v.name, JSON.stringify(v.spec));
        return { ...row, spec: v.spec };
      },
    },
    {
      method: "PUT",
      path: /^\/api\/views\/([0-9a-f-]{36})$/,
      handle: async (m, body) => {
        const v = parse(UpdateViewSchema, body);
        if (!store.updateView(viewer(), m[1]!, v.rev, { name: v.name, spec: v.spec && JSON.stringify(v.spec) })) throw viewConflict(m[1]!);
        return savedViews().find((x) => x.id === m[1]);
      },
    },
    {
      method: "DELETE",
      path: /^\/api\/views\/([0-9a-f-]{36})$/,
      handle: async (m, _b, url) => {
        const rev = Number(url.searchParams.get("rev"));
        if (!Number.isInteger(rev) || rev < 1) throw new HttpError(400, "rev is the view's revision");
        if (!store.deleteView(viewer(), m[1]!, rev)) throw viewConflict(m[1]!);
        return { ok: true };
      },
    },
    { method: "GET", path: /^\/api\/issues\/([^/]+)$/, handle: async (m) => issueView(dec(m[1]!)) },
    { method: "GET", path: /^\/api\/runs\/(j-[0-9a-f]{16})$/, handle: async (m) => runView(m[1]!) },
    { method: "GET", path: /^\/api\/chats\/([^/]+)$/, handle: async (m, _b, url) => chatView(dec(m[1]!), url.searchParams.has("peek")) },
    { method: "GET", path: /^\/api\/agents$/, handle: () => served("agents", async () => activity(await context(), true)) },
    // The Agents page's first paint: who is in the fleet, where each sits and its schedules (no run history; /api/agents
    // brings that, with each agent's last run, after).
    { method: "GET", path: /^\/api\/agents\/roster$/, handle: async (_m, _b, url) => {
        const [agents, routines, act] = await Promise.all([pc.agents(url.searchParams.has("fresh")), pc.routines().catch(() => []), kernelActivity()]);
        return { roster: roster(agents, routines, new Map(), act) };
      },
    },
    // One agent's page (web/src/AgentPage.tsx): its profile, then its tasks. Registered before the uuid routes; a key is never a uuid.
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)$/,
      handle: async (m) => {
        const [agents, routines, activity] = await Promise.all([pc.agents(), pc.routines().catch(() => []), kernelActivity()]);
        const agent = agentByKey(agents, m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        const { compiled, catalog } = readSources(settingsFiles());
        return { profile: agentProfile({ agent, agents, routines, activity, effort: compiled?.agents?.[m[1]!]?.reasoning_effort ?? null, catalog }) };
      },
    },
    // The Handbook tab (agent-handbook.ts): main handbook, the owner's rules, the compiled text, the fork's state; and its history.
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/handbook$/,
      handle: async (m) => {
        const agent = agentByKey(await pc.agents(), m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        const { compiled, catalog } = readSources(settingsFiles());
        const module = String(agent.metadata?.module ?? "");
        const text = await pc.request<{ content?: string }>("GET", `/api/agents/${encodeURIComponent(agent.id)}/instructions-bundle/file?path=AGENTS.md`).then((r) => String(r.content ?? ""), () => null);
        return handbook({ key: m[1]!, module, local: agent.metadata?.tier === "local", revision: catalog.find((c) => c.name === module)?.revision?.slice(0, 7), compiled: text, dirs: { modules: process.env.BOARD_MODULES_DIR, instance: process.env.BOARD_INSTANCE_DIR } });
      },
    },
    // The Handbook tab's Memory block: what the agent's memory holds, read-only (the agent and its memory tools change it).
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/memory$/,
      handle: async (m) => {
        const memory = work.memory ? await work.memory(m[1]!) : null;
        if (!memory) throw new HttpError(404, "no such agent");
        return memory;
      },
    },
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/handbook\/history$/,
      handle: async (m) => {
        const agent = agentByKey(await pc.agents(), m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        return history(m[1]!, process.env.BOARD_INSTANCE_DIR, agent.metadata?.tier === "local" ? String(agent.metadata.module) : undefined);
      },
    },
    // A routine's live pause and resume (the module page's routine rows): Paperclip's status, no settings change.
    {
      method: "POST",
      path: /^\/api\/routines\/([0-9a-f-]{36})\/pause$/,
      handle: async (m, body) => {
        const ask = parse(RoutinePauseSchema, body);
        // ignore: an unreadable routine is a 404 below
        const t = await pc.routine(m[1]!).catch(() => undefined);
        if (!t || t.status === "archived") throw new HttpError(404, "no such routine");
        await setRoutinePaused(pc, t, ask.paused);
        log.info({ routine: t.title, paused: ask.paused }, ask.paused ? "routine paused" : "routine resumed");
        store.events.emit("fleet");
        const next = nextRunOf(await pc.routine(t.id).catch(() => t));
        return { status: ask.paused ? "paused" : "active", ...(next ? { next } : {}) };
      },
    },
    // Run now: a routine's run starts at once, and its schedule doesn't move.
    {
      method: "POST",
      path: /^\/api\/routines\/([0-9a-f-]{36})\/run$/,
      handle: async (m) => {
        // ignore: an unreadable routine is a 404 below
        const t = await pc.routine(m[1]!).catch(() => undefined);
        if (!t || t.status === "archived") throw new HttpError(404, "no such routine");
        await pc.request("POST", `/api/routines/${t.id}/run`, { source: "manual" });
        log.info({ routine: t.title }, "routine run now");
        store.events.emit("fleet");
        return { ok: true };
      },
    },
    {
      method: "POST",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/pause$/,
      handle: async (m, body) => {
        const agent = agentByKey(await pc.agents(), m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        const ask = parse(PauseSchema, body);
        const done = await setAgentPaused(pc, agent, ask, (id) => work.stop({ agent: id }, stopper()));
        log.info({ agent: m[1], paused: ask.paused }, ask.paused ? "agent paused" : "agent resumed");
        store.events.emit("fleet");
        return done;
      },
    },
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/tasks$/,
      handle: async (m, _b, url) => {
        const ctx = await context();
        const agent = agentByKey(ctx.agents, m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        const chat = ctx.labels.find((l) => l.name === "chat");
        if (url.searchParams.get("view") === "history") {
          const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
          const status = url.searchParams.get("status");
          const closed = await pc.closedFor(agent.id, { q: url.searchParams.get("q") ?? "", ...(status === "done" || status === "cancelled" ? { status } : {}), offset, limit: HISTORY_PAGE });
          return historyPage(closed, offset, chat?.id, await stateRows(closed.map((i) => i.id)), ctx.agents);
        }
        // A display page: the inventory failing shows its last good response, marked stale (swr.ts).
        return served(`agent-tasks:${agent.id}`, async () => {
          const mine = tasksOf(await pc.openIssues(), agent.id, chat?.id);
          return splitTasks(mine, await stateRows(mine.map((i) => i.id)), ctx.agents);
        });
      },
    },
    // The Activity tab (timeline.ts): the agent's last 50 jobs, one kernel read; task titles from what Paperclip already lists.
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/timeline$/,
      handle: async (m) => {
        const agents = await pc.agents();
        const agent = agentByKey(agents, m[1]!);
        if (!agent) throw new HttpError(404, "no such agent");
        const [jobs, open, closed, routines] = await Promise.all([work.agent(agent.id), pc.openIssues().catch(() => []), pc.closedFor(agent.id, { limit: 100 }).catch(() => []), pc.routines().catch(() => [])]);
        return { entries: timelineOf(jobs, { agents, issues: [...open, ...closed], routines }) };
      },
    },
    // One card by its id, whatever its age (#/approvals/<id>: an old card still waiting is never lost behind newer ones).
    {
      method: "GET",
      path: /^\/api\/approvals\/(k-[0-9a-f]{16})$/,
      handle: async (m) => {
        const a = await records.one(m[1]!);
        if (!a) throw new HttpError(404, "no such card");
        return { approval: shownApproval(await bylines(), await named(a)) };
      },
    },
    // A card's Approve or Reject (the single-approval route, #/approvals/<id>): the signed-in admin's board session goes to the kernel,
    // which checks it and decides the card as that account against the digest the card showed. Same-origin only, and the
    // Origin must be there: a decision is never made by a request whose origin can't be checked.
    {
      method: "POST",
      path: /^\/api\/approvals\/(k-[0-9a-f]{16})\/decide$/,
      handle: async (m, body, _u, req) => {
        if (!opts.accounts) throw new HttpError(503, "deciding needs board accounts");
        if (!req.headers.origin) throw new HttpError(403, "no origin");
        const b = parse(DecideSchema, body);
        const token = (await opts.accounts.sessionOf(req))?.token;
        if (!token) throw new HttpError(401, "sign in");
        const o = await opts.accounts.boardDecide(token, { id: m[1]!, ...b });
        if (!o.ok) throw new HttpError(409, o.error ?? "not decided");
        return o;
      },
    },
    // A card's "Explain" (explain.ts): who decided, why, what was asked and what it would change.
    {
      method: "GET",
      path: /^\/api\/approvals\/(k-[0-9a-f]{16})\/explain$/,
      handle: async (m) => records.explain(m[1]!).then((explanation) => ({ explanation }), (e: Error & { status?: number }) => { throw new HttpError(e.status === 404 ? 404 : 502, e.message); }),
    },
    { method: "GET", path: /^\/api\/agents\/([0-9a-f-]{36})\/scorecard$/, handle: async (m) => scorecard(await gatherFacts(pc, recentRuns, report, records, Date.now(), opts.timezone), m[1]!, Date.now(), opts.timezone) },
    {
      // Chats: open ones first, then the 20 newest finished ones; each with its agent and state. With `agent` (a key), that
      // agent's chats only (by the chat's own agent, handed-back ones included), no fleet-wide cap: `state=active` its open,
      // unsettled chats; `state=settled` its settled and finished ones, newest first, a page of finished ones from `offset`.
      method: "GET",
      path: /^\/api\/chats$/,
      handle: (_m, _b, url) => {
        const key = url.searchParams.get("agent");
        const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
        const want = url.searchParams.get("state") === "settled" ? "settled" : "active";
        return served(key ? `chats:${key}:${want}:${offset}` : "chats", async () => {
        const ctx = await context();
        const id = key ? agentIdByKey(key) : undefined;
        if (key && (!id || !ctx.agents.some((a) => a.id === id))) throw new HttpError(404, `no agent ${key}`);
        // Each chat's agent; an unassigned one's is the marker at the end of its description (chatAgentOf reads it whole).
        const agentIds = new Map<string, string | undefined>();
        const resolve = (rows: Issue[]) => Promise.all(rows.map(async (i) => void agentIds.set(i.id, await chatAgentOf(i))));
        const ours = (i: Issue) => !id || agentIds.get(i.id) === id;
        const label = await labelNamed(ctx, "chat", "#0ea5e9");
        // The open chats are among the open tasks (the snapshot, which also gives the work handed out from them); only the newest finished ones are read.
        // One agent's settled list reads whole pages of 100 from `offset` until it holds 25 of that agent's chats or a page
        // comes back short, so other agents' newer chats never hide this one's older ones; `next_offset` is the raw offset after.
        const readFinished = async () => {
          if (!key || want === "active") {
            const p = await pc.labelled(label.id, "done,cancelled", key ? "100" : "20", offset);
            await resolve(p);
            return p;
          }
          const rows: Issue[] = [];
          for (let at = offset, full = true; full && rows.filter(ours).length < 25; ) {
            const p = await pc.labelled(label.id, "done,cancelled", "100", at);
            await resolve(p);
            rows.push(...p);
            at += p.length;
            full = p.length === 100;
          }
          return rows;
        };
        const [finishedPage, openTasks] = await Promise.all([readFinished(), pc.openIssues()]);
        const finished = new Set(finishedPage.map((i) => i.id));
        const closed = finishedPage.filter(ours);
        // A later page of one agent's chats is finished ones only: its open chats are on the first.
        const openChats = offset ? [] : openTasks.filter((i) => isChat(i, ctx) && !finished.has(i.id));
        await resolve(openChats);
        const open = openChats.filter(ours);
        const newest = (a: Issue, b: Issue) => (b.lastActivityAt ?? b.updatedAt).localeCompare(a.lastActivityAt ?? a.updatedAt);
        const all = [...open.sort(newest), ...(key && want === "active" ? [] : closed.sort(newest))];
        // Work an agent handed out from an open chat (a child task of it): listed under that chat's agent (the fleet-wide list
        // only), and read for every list, since it running again brings a settled chat back.
        const chatIds = new Map(open.map((i) => [i.id, i.identifier]));
        const kids = chatIds.size ? openTasks.filter((i) => i.parentId && chatIds.has(i.parentId) && !all.some((c) => c.id === i.id)) : [];
        const states = await stateRows([...all, ...kids].map((i) => i.id));
        const agentOf = (id: string | null | undefined) => ctx.agents.find((a) => a.id === id);
        const row = (i: Issue, agent: ReturnType<typeof agentOf>) => ({
          identifier: i.identifier,
          title: i.title,
          open: !["done", "cancelled"].includes(i.status),
          agent: agent ? { key: agent.id, name: agent.name } : { key: "", name: "You" },
          state: states.get(i.id) ?? null,
          updatedAt: i.lastActivityAt ?? i.updatedAt,
        });
        const settledAt = store.settledAt();
        // The preview is the chat's last word, from conversations already read; a cold list reads the rest a few at a time and waits only a moment for them.
        const cold = all.filter((i) => !knownMessages(i));
        if (cold.length) await Promise.race([warmChats(cold, ctx), new Promise((r) => setTimeout(r, WARM_WAIT_MS).unref())]);
        const stillCold = cold.some((i) => !knownMessages(i));
        const chats = await Promise.all(
          all.map(async (i) => {
            const messages = knownMessages(i) ?? [];
            const r = row(i, agentOf(agentIds.get(i.id)));
            const said = lastWord(messages);
            // Settled: out of the active list until something happens on it (then it comes back on its own).
            const settled = stillSettled(settledAt.get(i.id), i, r.state);
            if (!settled && settledAt.has(i.id)) store.unsettle(i.id);
            // Unread: the agent spoke after the owner last opened the chat.
            return { ...r, ...(said ? { preview: said } : {}), unread: said?.from === "agent" && said.at > store.seenAt(i.id), ...(settled ? { settled } : {}) };
          }),
        );
        const handedOut = kids.map((i) => ({ ...row(i, agentOf(i.assigneeAgentId)), from: chatIds.get(i.parentId!)!, unread: false }));
        const { is } = teammates();
        const agents = ctx.agents
          .filter((a) => !agentPaused(a) && is(a))
          .map((a) => ({ key: a.id, name: a.name, front: a.metadata?.setupKey === "aidenhq:chief-of-staff" }));
        // A settled chat whose handed-out work runs or waits on the owner is active again.
        for (const c of chats) {
          if (!c.settled || !handedOut.some((h) => h.from === c.identifier && isActive(h.state))) continue;
          delete (c as { settled?: boolean }).settled;
          store.unsettle(all.find((i) => i.identifier === c.identifier)!.id);
        }
        if (key) {
          const rows = chats.filter((c) => (want === "settled" ? c.settled || !c.open : c.open && !c.settled));
          // The last page read was full when the rows read are a whole number of pages (every page but the last is full).
          const more = want === "settled" && finishedPage.length > 0 && finishedPage.length % 100 === 0;
          return { chats: rows, agents, more, next_offset: offset + finishedPage.length, ...(stillCold ? { stale: true as const } : {}) };
        }
        return { chats: [...chats, ...handedOut], agents, ...(stillCold ? { stale: true as const } : {}) };
        });
      },
    },
    {
      // Everything that needs someone, from the kernel (task-state.ts): each open task with attention, oldest first, and the
      // fleet's counts (needs you, failed, unexplained idle).
      method: "GET",
      path: /^\/api\/needs-you$/,
      handle: () => served("needs-you", async () => {
        const ctx = await context();
        const [read, open] = await Promise.all([taskStates.read({ open: true }), pc.openIssues()]);
        const byId = new Map(open.map((i) => [i.id, i]));
        const rows = await shownRows(read.tasks.filter((r) => r.attention.length && byId.has(r.task)));
        // A row with an open owner question carries it and its options.
        const items = await Promise.all(rows.map(async (state) => {
          const i = byId.get(state.task)!;
          const open = waitsForAnswer(state) && state.wait_since;
          const q = open ? askedQuestions(await pc.comments(i.id).catch(() => [] as Comment[]), i.assigneeAgentId) : undefined;
          const ask = open ? { question: state.question ?? "", ...(state.detail ? { detail: state.detail } : {}), questions: boundQuestions(q, state.question ?? ""), waitSince: state.wait_since! } : undefined;
          return { identifier: i.identifier, title: i.title, agent: ctx.agents.find((a) => a.id === (i.assigneeAgentId ?? chatAgent(i)))?.name ?? "You", state, ...(ask ? { ask } : {}) };
        }));
        // Oldest first, by the obligation each row shows: its open question, else the owner's (or first) attention entry.
        const since = (r: (typeof items)[number]) => r.ask?.waitSince ?? (r.state.attention.find((a) => a.who === "owner") ?? r.state.attention[0]!).since;
        items.sort((a, b) => since(a).localeCompare(since(b)));
        // The counts come from the rows the list shows.
        const has = (r: ShownState, f: (a: ShownState["attention"][number]) => boolean) => r.attention.some(f);
        const counts = {
          needs_you: rows.filter((r) => has(r, (a) => a.who === "owner")).length,
          failed: rows.filter((r) => has(r, (a) => a.why === "failed")).length,
          unexplained_idle: rows.filter((r) => has(r, (a) => ["unpolled", "orphaned", "unknown", "history_expired"].includes(a.why))).length,
        };
        // approvals: the Tier 2 cards the owner decides in Approvals.
        return { counts, items, approvals: (await records.list("owner", { strict: true })).length };
      }),
    },
    // Home (home.ts): one snapshot per account; `from` pins the since window to the one this visit started with.
    {
      method: "GET",
      path: /^\/api\/home$/,
      handle: (_m, _b, url) => {
        const from = url.searchParams.get("from") ?? undefined;
        if (from !== undefined && Number.isNaN(Date.parse(from))) throw new HttpError(400, "from is an ISO time");
        return served(`home:${from ?? ""}`, async () => {
          return buildHome(await homeDeps(), { accountId: viewer() }, from);
        }, 2_000);
      },
    },
    {
      // The account looked at Home up to `as_of`: the next visit's since window starts there (never moves back).
      method: "POST",
      path: /^\/api\/home\/seen$/,
      handle: async (_m, body) => {
        const { as_of } = parse(z.object({ as_of: z.string().datetime({ offset: true }) }).strict(), body);
        const seen = store.markHomeSeen(viewer(), as_of);
        swr.forget("home:");
        store.events.emit("home");
        return { seen };
      },
    },
    {
      // Not now: a needs row is hidden from this account's Home until 08:00 on `date` in the board's timezone; `on: false` brings it back.
      // Home's own hide never moves the task: its date and bucket stay as they are.
      method: "POST",
      path: /^\/api\/home\/snooze$/,
      handle: async (_m, body) => {
        // `id`: a row's snooze key (an answer row's is its task and wait, home.ts). `date`: the day it comes back, after today.
        const { id, on, date } = parse(z.object({ id: z.string().min(1).max(120), on: z.boolean(), date: z.string().regex(DATE, "date must be YYYY-MM-DD").optional() }).strict(), body);
        if (on && date === undefined) throw new HttpError(400, "date: the day it comes back (YYYY-MM-DD) is required");
        const today = localDate(opts.timezone);
        if (on && date! <= today) throw new HttpError(400, `${date} is not after today (${today})`);
        const until = on ? eightOn(date!, opts.timezone) : undefined;
        if (on) store.snooze(viewer(), id, until!);
        else store.unsnooze(viewer(), id);
        swr.forget("home:");
        store.events.emit("home");
        return until ? { until } : {};
      },
    },
    // Approvals: the cards, open ones first, then the newest decided ones with their outcome, and the newest Tier 0 runs (made
    // at once, shown after the fact; read apart so they never crowd the cards out). A card is decided by its own
    // route below (one card or a batch; the kernel checks the session) or in a channel.
    {
      method: "GET",
      path: /^\/api\/approvals$/,
      handle: () => served("approvals", async () => {
        const names = await bylines();
        // Live records (`approved`, and `claimed` ones an executor holds) are read apart from the capped history, in their own
        // read with no tier filter (a Tier 0 merge held on review is claimed too), paged to the last one: a hundred newer writes
        // must never push a blocked merge out of the list the owner watches, and neither may the kernel's own page size. The
        // wider recent list adds the ended Tier 0 audit rows.
        // The kernel not answering is "unavailable" (the strict reads throw; the page keeps its last good response), never an empty list.
        // A page of the live read that fails (the kernel restarting) is not "no live records": it fails the read, and the page keeps its
        // last complete response (marked stale) rather than publishing a short list that would drop an old blocked merge off the cards.
        // Every undecided card (owner or reviewer) is read apart too, page by page: an old one must not fall off behind newer records.
        const [cards, all, live, undecided] = await Promise.all([
          cardsOf("recent", { limit: 100, strict: true }),
          cardsOf("recent", { limit: 100, tier0: true, strict: true }),
          records.live().then((rows) => Promise.all(rows.map(named))),
          records.allOf("pending").then((rows) => Promise.all(rows.map(named))),
        ]);
        const held = [...live.filter((a) => isLive(a.state)), ...all.filter((a) => a.state === "auto" || isLive(a.state)), ...undecided];
        // The reads are not one snapshot: a card moved on between them is shown as its newest record.
        const byId = new Map<string, Approval>();
        for (const a of [...cards, ...held]) {
          const had = byId.get(a.id);
          if (!had || newer(a, had)) byId.set(a.id, a);
        }
        return { approvals: [...byId.values()].map((a) => shownApproval(names, a)) };
      }, APPROVALS_WAIT_MS),
    },
    {
      // A new chat: with the agent named (body.agent or a leading @name), else Aiden.
      method: "POST",
      path: /^\/api\/chats$/,
      handle: async (_m, body, _u, req) => {
        const input = parse(z.object({ text: z.string().trim().min(1).max(8000), agent: z.string().max(200).optional() }).strict(), body);
        await requireModel();
        return startChat(input.text, input.agent, req, true);
      },
    },
    // The fast chat lane's agents and their chats (lane.ts): each agent's chat task.
    { method: "GET", path: /^\/api\/lane$/, handle: async () => { const { is } = teammates(); return { agents: (await laneAgents(pc, opts.lane)).filter(is) }; } },
    { method: "GET", path: /^\/api\/lane\/([^/]+)\/messages$/, handle: async (m, _b, url) => laneMessages(pc, opts.lane, dec(m[1]!), url.searchParams.get("after") ?? "") },
    {
      method: "POST",
      path: /^\/api\/lane\/([^/]+)\/messages$/,
      handle: async (m, body, _u, req) => {
        const { text } = parse(z.object({ text: z.string().trim().min(1).max(8000) }).strict(), body);
        await requireModel();
        if (!teammates().keys.has(dec(m[1]!))) throw new HttpError(400, `${dec(m[1]!)} isn't a teammate; hidden agents work through their teammate`);
        return { ok: true, message: await laneSend(pc, opts.lane, dec(m[1]!), text, await laneByline(req)) };
      },
    },
    {
      // Not right: one line from the person, recorded as a correction; the chat reopens.
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/not-right$/,
      handle: async (m, body) => {
        const own = await editableIssue(dec(m[1]!), "this task isn't yours");
        const { ctx } = own;
        const { issue } = own;
        const { text } = parse(z.object({ text: z.string().trim().min(1).max(500) }).strict(), body);
        const label = await labelNamed(ctx, "correction", "#dc2626");
        await pc.addComment(issue.id, `Not right: ${maskSecrets(text)}\n\n<!-- aidenhq-correction -->`);
        const labelIds = [...new Set([...(issue.labelIds ?? issue.labels?.map((l) => l.id) ?? []), label.id])];
        // Back to the chat's agent, so the correction wakes it (agents often hand a chat back to the owner).
        const agentId = issue.assigneeAgentId ? undefined : chatAgent(issue);
        await pc.updateIssue(issue.id, { status: "todo", labelIds, ...(agentId ? { assigneeAgentId: agentId, assigneeUserId: null } : {}) });
        return issueView(issue.id);
      },
    },
    // The Tasks page's search (search.ts, docs/design/task-search.md): the warehouse module's ranked hit ids, and the closed ones the
    // 48-hour inventory doesn't hold as Done cards. A failure is a 503: the page then shows every task, with its note.
    {
      method: "GET",
      path: /^\/api\/search$/,
      handle: async (_m, _b, url) => {
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q || q.length > 500) throw new HttpError(400, "send ?q= (1 to 500 characters)");
        const after = url.searchParams.get("after") ?? undefined;
        if (after !== undefined && after.length > 200) throw new HttpError(400, "bad after");
        if (!opts.search) throw new HttpError(503, "task search is off");
        // A later page keeps the first page's mode (`keyword=1`: it was keyword only), so its cursor never skips a meaning hit.
        const page = { closedBefore: new Date(Date.now() - RECENT_MS).toISOString(), limit: SEARCH_DONE_PAGE, ...(after ? { after } : {}), ...(url.searchParams.get("keyword") === "1" ? { keyword: true } : {}) };
        const [answer, ctx] = await Promise.all([
          opts.search.search(q, page).catch((e: Error) => { log.warn({ err: String(e.message).slice(0, 200) }, "task search failed"); throw new HttpError(503, "task search is unavailable"); }),
          context(),
        ]);
        return searchView(answer, { me: ctx.me, labels: ctx.labels, assignees: ctx.assignees, logs: logTasks() });
      },
    },
    // The Flow page (flow.ts): the period's bottlenecks, DORA and idle items in one read; one item's waterfall; the code host's history import.
    {
      method: "GET",
      path: /^\/api\/flow$/,
      handle: async (_m, _b, url) => {
        const days = [7, 30, 90].includes(Number(url.searchParams.get("days"))) ? Number(url.searchParams.get("days")) : 7;
        const scope = url.searchParams.get("scope") ?? "all", journey = url.searchParams.get("journey") ?? undefined;
        if (!/^[a-z0-9-]{1,63}$/.test(scope)) throw new HttpError(400, "bad scope");
        if (journey !== undefined && !/^[a-z0-9-]{1,63}$/.test(journey)) throw new HttpError(400, "bad journey");
        const now = Date.now();
        const flow = opts.flow;
        if (!flow) return { summary: null, idle: { items: [], truncated: false } };
        const [summary, idle] = await Promise.all([flow.summary({ since: new Date(now - days * 864e5).toISOString(), to: new Date(now).toISOString(), scope, journey }), flow.idle()]);
        return { summary, idle };
      },
    },
    // The journeys (the Timeline tab): which ones modules declare, and one's items over the period, filtered and sorted by the
    // kernel. A task's title is the task's own, from what Paperclip lists (open tasks, and those changed in the period); the
    // fact log keeps none.
    {
      method: "GET",
      path: /^\/api\/flow\/journeys$/,
      handle: async () => ({ journeys: (await opts.flow?.journeys()) ?? [] }),
    },
    {
      method: "GET",
      path: /^\/api\/flow\/journey$/,
      handle: async (_m, _b, url) => {
        const p = url.searchParams;
        const name = p.get("name") ?? "";
        if (!/^[a-z0-9-]{1,63}$/.test(name)) throw new HttpError(400, "bad journey");
        const days = [7, 30, 90].includes(Number(p.get("days"))) ? Number(p.get("days")) : 7;
        const author = (p.get("author") ?? "agent,owner,outside").split(",").filter((a): a is AuthorKind => a === "agent" || a === "owner" || a === "outside");
        const sort = (["recent", "slowest", "rounds"] as const).find((x) => x === p.get("sort")) ?? "recent";
        const now = Date.now();
        const since = new Date(now - days * 864e5).toISOString();
        const list = await opts.flow?.journey({ journey: name, since, to: new Date(now).toISOString(), author, sort, limit: 500 });
        if (list?.items.some((x) => x.task && !x.title)) {
          const tasks = [...(await pc.openIssues().catch(() => [])), ...(await pc.tasksSince(since).catch(() => []))];
          const title = new Map(tasks.map((i) => [i.id, i.title]));
          for (const x of list.items) if (x.task && !x.title) x.title = title.get(x.task) ?? null;
        }
        return list ?? null;
      },
    },
    {
      method: "GET",
      path: /^\/api\/flow\/item$/,
      handle: async (_m, _b, url) => {
        const id = url.searchParams.get("id") ?? "";
        if (!/^[\w:.#@/-]{1,200}$/.test(id)) throw new HttpError(400, "bad item");
        const item = await opts.flow?.item(id);
        if (!item) throw new HttpError(404, "Flow has no such item");
        return item;
      },
    },
    // The Costs tab's ledger views (cost-ledger.ts): aggregates over ?from&to&bucket, and one agent's or model's top runs and tasks.
    {
      method: "GET",
      path: /^\/api\/costs\/ledger$/,
      handle: async (_m, _b, url) => ledgerSummary({ report, timezone: opts.timezone, agents: () => pc.agents(), spend: () => spendSummary(opts.gateway), issues: (ids) => issuesOf(taskStates, ids), catalog: () => modelCatalogCached(opts.gateway) }, ledgerRange(url.searchParams)),
    },
    {
      method: "GET",
      path: /^\/api\/costs\/top$/,
      handle: async (_m, _b, url) =>
        ledgerTop({ report, agents: () => pc.agents(), issues: (ids) => issuesOf(taskStates, ids) }, ledgerRange(url.searchParams), { agentId: url.searchParams.get("agent") ?? undefined, model: url.searchParams.get("model") ?? undefined }),
    },
    // What each feature (a top-level task and its delegated tree) cost and how long it took (feature-cost.ts): the last 14 days...
    {
      method: "GET",
      path: /^\/api\/costs\/features$/,
      handle: async () => {
        const now = Date.now();
        const from = new Date(now - 14 * 864e5).toISOString();
        const [open, closed, approvals] = await Promise.all([pc.openIssues(), pc.closedSince(from, "500"), records.list("recent", { limit: 1000 })]);
        return recentFeatures([...open, ...closed], report, approvals, now);
      },
    },
    // ...and one task's own tree, for its page: null when nothing is delegated under it.
    {
      method: "GET",
      path: /^\/api\/issues\/([^/]+)\/feature-cost$/,
      handle: async (m) => {
        const { issue } = await ownIssue(dec(m[1]!));
        const tree = await pc.tree([issue.id], FEATURE_DEPTH, 0, goneSignal());
        const { tasks, truncated } = await descendants(issue, async (id) => tree.children.get(id) ?? []);
        if (!tasks.length) return { cost: null };
        const ids = [issue, ...tasks].flatMap((i) => [i.id, i.identifier]);
        const [usage, approvals] = await Promise.all([runsOf(report, ids), records.list("recent", { limit: 1000 })]);
        return { cost: featureCost(issue, tasks, usage.tasks, approvals, Date.now(), truncated || tree.truncated) };
      },
    },
    // Read-only module catalog (compiled config/modules.json), for Settings > Modules.
    // One module's page (web/src/ModulePage.tsx): its row, its agents, their open work, what it may do and who needs it.
    {
      method: "GET",
      // By its `id`: `name`, or `name@marketplace` for a third-party module (the client sends the @ encoded).
      path: /^\/api\/modules\/(?!browse$)([a-z0-9-]+(?:(?:@|%40)[a-z0-9-]+)?)$/,
      handle: async (m) => {
        const text = readFileSync(process.env.BOARD_MODULES_FILE ?? "/config/modules.json", "utf8");
        const id = m[1]!.replace("%40", "@");
        const module = moduleStates(text).find((r) => r.id === id);
        if (!module) throw new HttpError(404, "no such module");
        const ctx = await context();
        const [routines, open, activity] = await Promise.all([pc.routines().catch(() => []), pc.openIssues(), kernelActivity()]);
        const { compiled, catalog } = readSources(settingsFiles());
        const chat = ctx.labels.find((l) => l.name === "chat");
        // A browse listing has no live agents, work or routines: a same-named key belongs to something installed.
        const mine = module.browse ? [] : module.agents.flatMap((key) => { const a = agentByKey(ctx.agents, key); return a ? [{ key, a }] : []; });
        const owned = mine.map(({ a }) => tasksOf(open, a.id, chat?.id));
        const states = await stateRows(owned.flat().map((i) => i.id));
        const tasks = owned.map((list) => splitTasks(list, states, ctx.agents));
        const ongoing = tasks.flatMap((t) => [...t.needs, ...t.ongoing]).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return {
          module,
          agents: mine.map(({ key, a }) => agentProfile({ agent: a, agents: ctx.agents, routines, activity, effort: compiled?.agents?.[key]?.reasoning_effort ?? null, catalog })),
          ongoing,
          // Its routines: on or off as Paperclip runs them (setup creates one with its status; pause and resume are the live
          // controls after that), else as compiled, and whose. The live row is setup's for that key (grants.json routine_keys),
          // never a title match: an owner's recurring task may share a title. `waits`: the connections it needs while the kernel
          // holds its schedules off (kernel/src/routine-needs.ts).
          routines: module.browse ? [] : module.routines.flatMap((key) => { const r = compiled?.routines?.[key]; const id = Object.entries(routineKeys()).find(([, k]) => k === key)?.[0]; const live = id ? routines.find((x) => x.id === id && x.status !== "archived") : undefined; return r ? [{ key, title: r.title ?? key, agent: r.agent ?? "", ...(live ? { id: live.id } : {}), on: (live?.status ?? r.status) !== "paused", scheduled: Boolean(r.schedules?.length), ...(r.needs?.length && live && !(live.triggers ?? []).some((t) => t.kind === "schedule" && t.enabled) ? { waits: r.needs } : {}) }] : []; }),
          authority: moduleAuthority(text, module),
          neededBy: module.neededBy,
          requires: module.requires,
        };
      },
    },
    { method: "GET", path: /^\/api\/modules$/, handle: async () => ({ modules: moduleStates(readFileSync(process.env.BOARD_MODULES_FILE ?? "/config/modules.json", "utf8")), advisories: await records.advisories().catch(() => []) }) },
    // Browse, marketplaces and an agent's grants (lane E, src/marketplace.ts), read from the compiled catalog and config.
    // A recipe's schedule runs in the instance's zone (compile's default): the Library previews its first run there.
    { method: "GET", path: /^\/api\/modules\/browse$/, handle: async (_m, _b, url) => { const b = browseModules(readSources(settingsFiles()).catalog, url.searchParams.get("q") ?? "", url.searchParams.get("kind") ?? "", await connectedOf(), await library.states()); return { modules: b.modules.map((m) => (m.kind === "recipe" ? { ...m, timezone: opts.timezone } : m)) }; } },
    { method: "GET", path: /^\/api\/scheduled$/, handle: async () => ({ scheduled: await scheduledData() }) },
    // The Library (library-install.ts): an entry's install plan from the kernel, and the owner's install of the plan he read.
    {
      method: "GET",
      path: /^\/api\/library\/plan$/,
      // `settings`: JSON of the values the dialog asked for (a plan with settings it still needs says so instead of planning).
      handle: async (_m, _b, url) => records.libraryPlan(parse(z.string().regex(NAME_Q), url.searchParams.get("entry") ?? ""), parse(InstallSchema.shape.settings, (() => { try { return JSON.parse(url.searchParams.get("settings") ?? "null") ?? undefined; } catch { return null; } })())).catch((e: Error & { refused?: boolean; status?: number; retry_after_s?: number }) => { throw new HttpError(e.refused ? 422 : e.retry_after_s !== undefined ? 503 : 502, e.message, undefined, undefined, e.retry_after_s); }),
    },
    {
      method: "POST",
      path: /^\/api\/library\/install$/,
      handle: async (_m, body) => {
        const b = parse(InstallSchema.omit({ kind: true }), body);
        return library.install(b.entry, b.digest, b.settings).catch((e) => { throw e instanceof InstallBusy ? new HttpError(429, e.message) : e; });
      },
    },
    { method: "GET", path: /^\/api\/marketplaces$/, handle: async () => marketplacesOf(readSources(settingsFiles()).catalog, resolveCommit, descends) },
    // The commit a marketplace would be pinned at (the newest 7+ days old), for the owner to see before filing add or update.
    { method: "POST", path: /^\/api\/marketplaces\/resolve$/, handle: async (_m, body) => resolveCommit(parse(z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }).strict(), body).repo).catch((e) => Promise.reject(e instanceof CommitUnreadable ? new HttpError(422, e.message) : e)) },
    {
      method: "GET",
      path: /^\/api\/agents\/by-key\/([a-z0-9-]+)\/grants$/,
      handle: async (m) => {
        const { compiled, catalog } = readSources(settingsFiles());
        return agentGrants(compiled, catalog, m[1]!) ?? Promise.reject(new HttpError(404, "no such agent"));
      },
    },
    // The model picker's list (OpenRouter's text models, from the kernel's gateway); 503 when it can't be read: the picker then offers each engine's short list.
    { method: "GET", path: /^\/api\/model-catalog$/, handle: async (_m, _b, url) => { const models = await modelCatalog(opts.gateway, url.searchParams.get("provider") ?? undefined); if (!models) throw new HttpError(503, "The model list isn't available yet"); return { models, provider: modelCatalogProvider() ?? null }; } },
    // Module pages (module-views.ts): the Fleet sidebar's entries, a view's tool calls through the kernel, and the owner's Save of the
    // settings a view proposed (shown to him outside the view; only its own module's settings).
    { method: "GET", path: /^\/api\/pages$/, handle: async () => ({ pages: (opts.views?.pages() ?? []).map(({ id, title, icon, order, module, write_tools }) => ({ id, title, icon, order, module, write_tools: write_tools ?? [] })) }) },
    {
      method: "POST",
      path: /^\/api\/pages\/([a-z][a-z0-9-]{0,30})\/call$/,
      handle: async (m, body) => {
        const { name, arguments: args } = parse(ViewCallSchema, body);
        return viewCall(() => opts.views!.call(m[1]!, name, args));
      },
    },
    {
      method: "POST",
      path: /^\/api\/pages\/([a-z][a-z0-9-]{0,30})\/save$/,
      maxBody: 200_000,
      handle: async (m, body) => {
        const page = await viewCall(async () => opts.views!.page(m[1]!));
        const { changes } = parse(ChangesSchema, body);
        const { catalog } = readSources(settingsFiles());
        // Only a setting the page's module alone declares, or one its declaration lists (compile checked those): never another the kernel or a module uses.
        const owners = (key: string) => catalog.filter((x) => x.enabled && Object.hasOwn(x.settings ?? {}, key)).map((x) => x.name);
        if (changes.some((c) => c.kind !== "setting" || !mayPropose(page, c.key, owners(c.key)))) throw new HttpError(400, `a ${page.title} page saves only settings ${page.module} alone declares, or its declaration lists`);
        return fileSettingsChange(changes);
      },
    },
    // Settings (web/src/Settings.tsx): the compiled config, read-only, with what the board can see live. Edits go through git.
    { method: "GET", path: /^\/api\/settings$/, handle: async () => settingsData() },
    { method: "GET", path: /^\/api\/settings\/connections$/, handle: async (_m, _b, url) => connectionsData(url.searchParams.has("fresh")) },
    // Connections added from the form (listed-connections.ts), all forwarded to the kernel's /v1/connections/* with the board's key.
    // The signed-in admin only, like every route here; a save or removal also carries his own sign-in (fileConnection).
    {
      method: "GET",
      path: /^\/api\/connections$/,
      handle: async () => {
        // The roles ride along when Paperclip answers in time: a slow or stalled agent list never delays the connection list.
        const [data, fleet] = await Promise.all([viaKernel(() => listed.list()), Promise.race([pc.agents().catch(() => []), new Promise<never[]>((ok) => setTimeout(() => ok([]), 1500))])]);
        // Each agent's role (its teammate job) rides along so a picker reads "Rhea (Researcher)", not a bare persona name.
        const jobs = new Map(fleet.flatMap((a) => { const job = teammateOf(a)?.job; return job ? [[a.id, job] as const] : []; }));
        data.agents = data.agents.map((a) => (jobs.has(a.id) ? { ...a, job: jobs.get(a.id) } : a));
        await liveSignIns(true);
        const signIns = Object.fromEntries(await Promise.all(data.connections.filter((c) => c.origin === "form" && c.auth.mode === "oauth").map(async (c) => {
          const auth = allSignIns().find((x) => x.id === c.name)?.auth;
          const st = await auth?.status(0);
          // Its scopes on offer: Reconnect opens the picker rather than signing straight in, as a module's does; a first connect
          // opens it too when its recommended set includes a scope that changes things, so the owner can untick it.
          const firstPick = st?.state === "missing" && firstPicksScopes(await auth?.scopes());
          return [c.name, st ? { state: st.state, configured: st.configured, since: st.since, offer: (await auth!.offers()) || undefined, ...(firstPick ? { firstPick: true as const } : {}), ...(st.detail ? { detail: st.detail } : {}) } : null] as const;
        })));
        return { ...data, signIns };
      },
    },
    { method: "POST", path: /^\/api\/connections\/test$/, handle: async (_m, body) => viaKernel(() => listed.test(parse(TestSchema, body))) },
    { method: "POST", path: /^\/api\/connections\/refresh$/, handle: async (_m, body) => viaKernel(() => listed.refresh(parse(z.object({ name: RouteName }).strict(), body).name)) },
    {
      method: "POST",
      path: /^\/api\/connections\/save$/,
      maxBody: 400_000,
      handle: async (_m, body) => {
        const b = parse(SaveSchema, body) as SaveBody;
        const r = await fileConnection("Save", b.name, (task, credential) => listed.save({ ...b, task, credential }));
        await liveSignIns(true);
        store.events.emit("connections");
        return r;
      },
    },
    {
      method: "POST",
      path: /^\/api\/connections\/remove$/,
      handle: async (_m, body) => {
        const b = parse(z.object({ name: ConnName, revision: z.number().int() }).strict(), body);
        const r = await fileConnection("Remove", b.name, (task, credential) => listed.remove({ ...b, task, credential }));
        listedAuths.delete(b.name);
        await liveSignIns(true);
        store.events.emit("connections");
        return r;
      },
    },
    {
      // A typed settings change (docs/design/settings-changes.md): checked here, filed as the owner's own task with no
      // assignee, and handed to the kernel (POST /v1/settings/change), which checks it again, has the instance repo's code
      // host write exactly its files and files the kernel.apply on the task.
      method: "POST",
      path: /^\/api\/settings\/change$/,
      handle: async (_m, body) => fileSettingsChange(parse(ChangesSchema, body).changes),
    },
    {
      // The owner's Claude's build tools and the Build in Claude button (docs/design/build-in-claude.md): the copied prompt's template,
      // the agents that build (found by role), the instance's facts, and a few real rows of a source view.
      method: "GET",
      path: /^\/api\/build\/prompt$/,
      handle: async () => ({ template: promptTemplate() }),
    },
    {
      method: "GET",
      path: /^\/api\/apps\/([a-z][a-z0-9-]{1,30})\/logs$/,
      handle: async (m) => appsApi<{ logs: string }>(`/internal/apps/${m[1]}/logs?tail=100`, { auth: true, timeoutMs: 20_000 }).catch((e: Error) => { throw new HttpError(502, e.message); }),
    },
    {
      // The owner's Claude reports its stages (MCP app_build_update); the update is refused when another builder holds the name.
      method: "POST",
      path: /^\/api\/apps\/builds$/,
      handle: async (_m, body) => appsApi("/internal/builds", { auth: true, body: { ...(body as object), builder: "claude" } }).catch((e: Error) => { throw new HttpError(422, e.message.replace(/^refused: apps-mcp: (\{"error":")?/, "").replace(/"\}$/, "")); }),
    },
    {
      method: "GET",
      path: /^\/api\/build\/builders$/,
      handle: async () => {
        const { compiled, grants } = readSources(settingsFiles());
        return { app: agentWithRole("app-requests", grants as never, compiled as never), teammate: agentWithRole("kernel.architect", grants as never, compiled as never) };
      },
    },
    {
      method: "GET",
      path: /^\/api\/build\/facts$/,
      handle: async () => {
        const { compiled } = readSources(settingsFiles());
        const unavailable: string[] = [];
        const [base, sources, apps] = await Promise.all([
          records.moduleBase().catch((e: Error) => (unavailable.push(`base: ${e.message.slice(0, 120)}`), null)),
          appsApi<{ sources: unknown[] }>("/internal/source-views", { auth: true, timeoutMs: 15_000 }).then((r) => r.sources, (e: Error) => (unavailable.push(`sources: ${e.message.slice(0, 120)}`), [] as unknown[])),
          appsApi<{ name: string; owner?: string; state?: string }[]>("/internal/status").then((r) => r.map((a) => ({ name: a.name, owner: a.owner ?? null, state: a.state ?? null })), (e: Error) => (unavailable.push(`apps: ${e.message.slice(0, 120)}`), [])),
        ]);
        const connections = Object.entries((compiled?.mcp_servers ?? {}) as Record<string, { tools?: { read?: string[]; write?: string[]; destructive?: string[] } }>).map(([name, c]) => ({ name, read: c.tools?.read ?? [], write: [...(c.tools?.write ?? []), ...(c.tools?.destructive ?? [])] }));
        // The owner's board connections: a module names one as `name?` (docs/configuration.md "Connections added on the board").
        const board = await listed.list().then((d) => d.connections.filter((c) => c.origin === "form"), (e: Error) => (unavailable.push(`board connections: ${e.message.slice(0, 120)}`), []));
        for (const c of board) connections.push({ name: `${c.name}?`, read: c.tools.filter((t) => t.on && t.class === "read").map((t) => t.name), write: c.tools.filter((t) => t.on && t.class !== "read").map((t) => t.name) });
        return { base, sources, connections, apps, tokens: designTokens(), unavailable };
      },
    },
    {
      // The owner's Claude's starting files and the address to send its folder back to (MCP build_kit, build-transfer.ts): an app's
      // code is its repository at its head when it exists, else the app starter its new repository is seeded with; `app_base` names which.
      method: "POST",
      path: /^\/api\/build\/kit$/,
      handle: async (_m, body) => {
        const b = parse(z.object({ kind: z.enum(["app", "teammate"]), module: z.string().max(63).optional() }).strict(), body);
        const account = perRequest.getStore()?.session?.accountId ?? (() => { throw new HttpError(401, "sign in"); })();
        const files = (() => { try { return kitFiles(b.kind as Kind, b.module); } catch (e) { throw new HttpError(422, (e as Error).message); } })();
        let appBase: string | null = null;
        if (b.kind === "app") {
          const start = await records.appStart(b.module ? moduleAppRepo(b.module) : undefined).catch((e: Error) => { throw new HttpError(422, e.message); });
          appBase = start.base;
          files.push(...start.files.map((f) => ({ path: `app/${f.path}`, data: Buffer.from(f.text) })));
        }
        // Redeemed only while the account is still an admin, asked again the way it asked now (its MCP grant, else its board sign-in).
        const store = perRequest.getStore();
        const cred = store?.credential;
        const cookie = String(store?.req?.headers.cookie ?? "");
        const still = cred && "mcp" in cred ? async () => (await mcpAuth!.check(cred.mcp.token, true))?.session.role === "admin" : () => adminSignedIn({ headers: { cookie } } as IncomingMessage);
        return { ...transfers.mint(account, files, still), files: files.length, app_base: appBase };
      },
    },
    {
      method: "POST",
      path: /^\/api\/build\/sample$/,
      handle: async (_m, body) => {
        const b = parse(z.object({ source: z.string().min(1).max(40), view: z.string().min(1).max(60), limit: z.number().int().min(1).max(10).default(5) }).strict(), body);
        return appsApi("/internal/source-sample", { auth: true, timeoutMs: 20_000, body: b }).catch((e: Error) => { throw new HttpError(422, e.message.replace(/^refused: /, "")); });
      },
    },
    {
      // The owner's Claude's module proposal (MCP propose_module, docs/design/build-in-claude.md): the kernel checks and files it.
      method: "POST",
      path: /^\/api\/modules\/propose$/,
      handle: async (_m, body) => proposeModule(parse(ProposeSchema, body)),
    },
    {
      // A local module's share preview (docs/design/sharing.md): exactly what would leave the instance, where, and what blocks it.
      // Saving it is a settings change of kind share (above), bound to this answer's digest, source, repo, ref and base.
      method: "POST",
      path: /^\/api\/modules\/share\/preview$/,
      handle: async (_m, body) => {
        const b = parse(SharePreviewSchema, body);
        return records.sharePreview(b).catch((e: Error & { refused?: boolean }) => { throw new HttpError(e.refused ? 422 : 502, e.message); });
      },
    },
    {
      // The settings changes filed in the last two weeks, and where each stands (task, then its apply card).
      method: "GET",
      path: /^\/api\/settings\/changes$/,
      handle: async () => {
        const ctx = await context();
        const label = ctx.labels.find((l) => l.name === SETTINGS_LABEL);
        if (!label) return { changes: [] };
        const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
        const tasks = (await pc.labelled(label.id, "backlog,todo,in_progress,in_review,blocked,done,cancelled", "20")).filter((i) => i.createdAt >= since);
        // A list may cut descriptions short; the typed change is at the end of one, so read those in full.
        const full = await Promise.all(tasks.map((i) => (i.descriptionTruncated ? pc.issue(i.id) : i)));
        const changes = (
          await Promise.all(
            full.map(async (i) => {
              const kept = store.meta(`settings-change:${i.id}`);
              const items = kept ? (JSON.parse(kept) as Change[]) : changesOf(i.description);
              // ignore: an unreadable record list shows no stage
              return items ? [{ identifier: i.identifier, title: i.title, createdAt: i.createdAt, items, ...stageOf(i.status, await records.list("recent", { task: i.id, limit: 50, strict: true }).catch(() => undefined), i.createdAt) }] : [];
            }),
          )
        ).flat();
        return { changes: changes.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
      },
    },
    // Read-only view of the apps platform (apps-mcp's status), for the Apps tab.
    // Sessions (sessions.ts): the module's session tasks. `enabled: false` hides the page (no sessions module, or no kernel read).
    { method: "GET", path: /^\/api\/sessions$/, handle: async () => {
        const account = perRequest.getStore()?.session?.accountId;
        if (!terminals || !account) return { enabled: false, agent: null, sessions: [] };
        const sessions = await terminals.rows(account).catch((e: Error) => { throw new HttpError(502, `the kernel or Paperclip didn't answer: ${e.message}`); });
        // The Session agent's Paperclip id, from the compiled grants (the agent with profile `session`): Start assigns work to it.
        const agent = opts.lane ? sessionAgent(() => JSON.parse(readFileSync(opts.lane!.grantsFile, "utf8"))) : null;
        return { enabled: sessions !== null, agent, sessions: sessions ?? [] };
      },
    },
    // The creator's way into a session: signed, short-lived paths to its terminal and web view (sessions.ts).
    { method: "POST", path: /^\/api\/sessions\/([\w-]{1,64})\/open$/, handle: async (m) => {
        const account = perRequest.getStore()?.session?.accountId;
        if (!terminals || !account) throw new HttpError(404, "sessions are off");
        return terminals.open(account, m[1]!);
      },
    },
    { method: "GET", path: /^\/api\/apps$/, handle: async () =>
        // `node.login_url`: the apps' Tailscale node waiting for its one-time sign-in. A bearer secret, so only here behind the owner's sign-in, never in a notice.
        appsApi("/internal/status").then(
          // ignore: an apps node that can't be read shows no sign-in link
          async (apps) => ({
            apps,
            // ignore: builds that can't be read show no build cards
            builds: await appsApi<unknown[]>("/internal/builds?kind=app", { auth: true, timeoutMs: 5000 }).catch(() => []),
            // ignore: an apps node that can't be read shows no sign-in link
            node: await appsApi<{ up: boolean; login_url?: string }>("/internal/apps-node", { auth: true, timeoutMs: 5000 }).catch(() => undefined),
          }),
          (e: Error) => ({ apps: [], error: e.message }),
        ),
    },
    // New teammates being designed or just hired: the same record as an app's build (apps-mcp builds, kind teammate); plan = the design review document, live = the agent exists.
    { method: "GET", path: /^\/api\/teammate-builds$/, handle: async () =>
        // ignore: builds that can't be read show no hiring cards
        ({ builds: await appsApi<unknown[]>("/internal/builds?kind=teammate", { auth: true, timeoutMs: 5000 }).catch(() => []) }),
    },
    {
      method: "PATCH",
      path: /^\/api\/issues\/([^/]+)$/,
      handle: async (m, body) => {
        const { ctx, issue } = await editableIssue(dec(m[1]!));
        const parsed = parse(UpdateSchema, body);
        // Everything the owner typed on this route: the hand-off note, the title and the description.
        const update = { ...parsed, ...(parsed.note !== undefined ? { note: maskSecrets(parsed.note) } : {}), ...(parsed.title !== undefined ? { title: maskSecrets(parsed.title) } : {}), ...(parsed.description !== undefined ? { description: maskSecrets(parsed.description) } : {}) };
        // A hand-off: the task goes to someone else (an agent, or back to the owner).
        const holder = issue.assigneeAgentId ?? (issue.assigneeUserId ? "me" : null);
        const handOff = update.assignee !== undefined && update.assignee !== holder;
        if (handOff && closedIssue(issue)) throw new HttpError(409, "a finished task can't be reassigned");
        // A hand-off whose move landed but whose later steps failed leaves a marker: the retry sees the new holder (so it is no
        // longer a hand-off) and finishes the stop and note the first answer named.
        const pendingKey = `handoff:${issue.id}`;
        const pending = (() => {
          try {
            const p = JSON.parse(store.meta(pendingKey) ?? "null") as { to?: string; outgoing?: string | null; note?: string | null } | null;
            return p && typeof p.to === "string" ? { to: p.to, outgoing: p.outgoing ?? null, note: p.note ?? null } : undefined;
          } catch { return undefined; }
        })();
        // The retry's note is the owner's newest word: use it over the one the failed attempt recorded, and keep it for a further retry.
        const resume = !handOff && !closedIssue(issue) && update.assignee !== undefined && pending?.to === update.assignee && holder === update.assignee ? { ...pending, note: update.note ?? pending.note } : undefined;
        if (update.note !== undefined && !resume && (!handOff || update.assignee === "me")) throw new HttpError(400, "a note goes with a task handed to an agent");
        const patch = paperclipUpdate(issue, update, ctx);
        // The kernel's wake scan files "handed to you" only for a todo (or in-progress) task: a parked one starts when handed over.
        // A task still blocked by an open dependency stays blocked: the kernel's unblock path wakes its new holder when that closes.
        const open = (issue.blockedBy ?? []).some((b) => !["done", "cancelled"].includes(b.status));
        if (handOff && update.assignee !== "me" && ["backlog", "blocked", "in_review"].includes(issue.status) && !open) patch.status ??= "todo";
        // Written before the move: if the move or a later step fails, the retry can finish the hand-off instead of taking it for
        // a no-op (the assignee it asks for is the one the failed attempt already made).
        if (handOff) store.setMeta(pendingKey, JSON.stringify({ to: update.assignee, outgoing: issue.assigneeAgentId, note: update.note ?? null }));
        else if (resume) store.setMeta(pendingKey, JSON.stringify(resume));
        if (Object.keys(patch).length) await pc.updateIssue(issue.id, patch);
        log.info({ issue: issue.identifier, fields: Object.keys(patch) }, "task updated");
        const handoff = handOff ? { to: String(update.assignee), outgoing: issue.assigneeAgentId, note: update.note ?? null } : resume;
        if (handoff) {
          // Back to the owner: on top of Today.
          if (handoff.to === "me") store.move(issue.id, "today", "top");
          // The run of the agent that held it ends (after the move, so the kernel's "stopped" note is refused for it and never
          // reaches the new holder); the new agent's own wake is filed by the kernel's scan once that run has ended. The move is
          // already made when a later step fails, so the answer says so.
          const after = async (what: string, step: () => Promise<unknown>) => step().catch((e: Error) => { throw new HttpError(502, `${issue.identifier} did change hands, but ${what} failed (${e.message})`); });
          // Scoped to the outgoing agent: a job the new holder was admitted into between the move and this request stays.
          const outgoing = handoff.outgoing;
          if (outgoing) await after("stopping the previous run", () => work.stop({ task: issue.id, agent: outgoing }, stopper()));
          // The owner's words to the new agent, as a comment after the hand-off: they wake it through the usual comment wake.
          if (handoff.note) await after("posting your note", () => pc.addComment(issue.id, displayText(handoff.note!), true));
          store.delMeta(pendingKey);
          log.info({ issue: issue.identifier, to: handoff.to, note: Boolean(handoff.note), resumed: Boolean(resume) }, "task handed over");
        }
        // Done or cancelled closes the crew's open parts too, except one an agent is busy with or one waiting on its own trigger.
        if (update.status === "done" || update.status === "cancelled") {
          const [kids, busy] = await Promise.all([pc.children(issue.id), working(ctx)]);
          // Unread, the parked parts stay open (the sweep closes them later); the rest close now.
          const states = await statesOf(taskStates, kids.filter((k) => k.status === "backlog" || k.status === "blocked").map((k) => k.id)).catch((e: Error) => (log.warn({ err: e.message }, "parked parts' states unread"), new Map<string, StateRow>()));
          const open = kids.filter((k) => !["done", "cancelled"].includes(k.status) && !waitsOnItsOwn(k, states.get(k.id)) && !busy.map.has(k.identifier) && ctx.assignees.some((a) => a.kind !== "me" && a.key === k.assigneeAgentId));
          for (const k of open) await pc.updateIssue(k.id, { status: update.status });
        }
        return issueView(issue.id);
      },
    },
    {
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/comments$/,
      handle: async (m, body, _u, req) => {
        // `brief`: the chat's send, which refetches the chat itself, so the reply skips building the whole task view.
        // `send_id`: the browser's id for this message; a retry of a send whose first try was stored does not post it again.
        const { body: text, brief, send_id: sendId } = parse(z.object({ body: z.string().trim().min(1).max(30_000), answer: z.boolean().optional(), brief: z.boolean().optional(), send_id: z.string().min(1).max(64).optional() }).strict(), body);
        // Masked once here: the comment, the @-mentioned copy and the chat's opening all carry the same words.
        const words = maskSecrets(text);
        const ref = dec(m[1]!);
        // The send itself: a retry with the same send_id waits for an in-flight one and then reads its result, so the check and each
        // write happen once (the issue is read inside, after the wait, so a retry sees the state the first request left).
        const send = async () => {
          const { ctx, issue } = await editableIssue(ref);
          const sentKey = sendId ? `sent:${issue.id}:${sendId}` : undefined;
          // A chat's reply is model-backed like a new chat: refused before the message is stored or the chat reopened, so a message
          // nothing can answer never exists. A retry of a send already stored skips the check: it finishes the first try's reopen.
          if (isChat(issue, ctx) && !(sentKey && store.meta(sentKey))) await requireModel();
          // `message`: the id of the message this request created, which a caller waiting on its reply follows.
          const view = async (message?: string) => ({ ...(brief ? { identifier: issue.identifier } : await issueView(issue.id)), ...(message ? { message } : {}) });
          // @-mentions: the agents named, other than the one this chat is with, get the message on their part.
          const task = await userTaskOf(issue, ctx);
          const own = issue.id === task?.id ? ctx.assignees.find((a) => a.kind === "assistant")?.key : issue.assigneeAgentId;
          // Only teammates are @-mentioned: a hidden agent's name is plain text.
          const { is } = teammates();
          // A message to a finished or handed-back chat goes back to the chat's agent (below): only a teammate takes chats.
          const back = isChat(issue, ctx) && (!issue.assigneeAgentId || issue.status === "done" || issue.status === "cancelled") ? chatAgent(issue) : undefined;
          if (back && !is({ id: back })) throw new HttpError(409, `${ctx.agents.find((a) => a.id === back)?.name ?? "This agent"} isn't a teammate: hidden agents work through their teammate, so start a chat with that teammate instead`);
          const named = task ? mentionedAgents(words, ctx.assignees.filter((a) => a.kind !== "me" && is({ id: a.key }))) : [];
          const others = named.filter((a) => a.key !== own);
          // Hidden markers are machine-only: the runner ignores comments that carry its marker.
          let posted: { id: string } | undefined;
          // `sent:<…>` is a comment's id once written, `-` when this send posts none; `trying:<…>` is the instant of a post that
          // may have committed before its answer was lost (a timeout), so a retry reconciles that instead of posting it again.
          const tryingKey = sentKey && `trying:${issue.id}:${sendId}`;
          const toPost = !others.length || named.length > others.length ? displayText(words) : issue.id === task!.id ? `${displayText(words)}\n\n${FOR_OTHERS}` : undefined;
          const before = sentKey ? store.meta(sentKey) : undefined;
          if (before) posted = before === "-" ? undefined : { id: before };
          else {
            // A retry after a lost answer (a timeout after Paperclip committed): look for the comment it made before posting a
            // second. The marker is kept until the send is confirmed (never expires), so a much later retry still finds the comment;
            // and a read that itself fails refuses, while a read that answers "no comment" means the first attempt didn't commit.
            const since = tryingKey ? store.meta(tryingKey) : undefined;
            if (since && toPost) {
              const found = await pc.comments(issue.id).then(
                (cs) => ({ ok: true as const, at: cs.find((c) => c.authorType === "user" && c.body.trim() === toPost.trim() && Date.parse(c.createdAt) >= Date.parse(since)) }),
                () => ({ ok: false as const }),
              );
              if (!found.ok) throw new HttpError(503, "the board couldn't confirm whether that message was stored: send it again");
              if (found.at) {
                posted = { id: found.at.id };
                store.setMeta(sentKey!, found.at.id);
                store.delMeta(tryingKey!);
              }
            }
            if (!posted) {
              if (tryingKey && toPost) store.setMeta(tryingKey, new Date(Date.now() - 5_000).toISOString());
              if (toPost) posted = await pc.addComment(issue.id, toPost, true);
              if (sentKey) store.setMeta(sentKey, posted?.id ?? "-");
              if (tryingKey) store.delMeta(tryingKey);
            }
          }
          log.info({ issue: issue.identifier, mentions: named.map((a) => a.name) }, "comment added");
          // A message to a finished chat reopens it.
          // A chat keeps its agent: a message to a chat the agent handed back goes to that agent again.
          // Recorded as its own step: a retry that finds the message stored finishes an interrupted reopen, and never undoes a
          // completion that happened after the first request's reopen.
          const reopenKey = sentKey && `reopened:${issue.id}:${sendId}`;
          if (isChat(issue, ctx) && (!issue.assigneeAgentId || issue.status === "done" || issue.status === "cancelled") && !(reopenKey && store.meta(reopenKey))) {
            await pc.updateIssue(issue.id, { status: "todo", ...(back && !issue.assigneeAgentId ? { assigneeAgentId: back, assigneeUserId: null } : {}) });
            if (reopenKey) store.setMeta(reopenKey, "1");
          }
          const where = issue.id === task?.id ? "the team chat" : `${ctx.assignees.find((a) => a.key === issue.assigneeAgentId)?.name ?? "another agent"}'s chat`;
          const parts = [];
          for (const a of others) {
            const dk = sentKey && `${sentKey}:${a.key}`;
            const done = dk ? store.meta(dk) : undefined;
            if (done) {
              parts.push(JSON.parse(done));
              continue;
            }
            const part = await deliver(ctx, task!, a, words, { identifier: issue.identifier, commentId: posted?.id, note: `Written in ${where} on ${issue.identifier}.` });
            parts.push(part);
            if (dk) store.setMeta(dk, JSON.stringify({ identifier: part.identifier, message: part.message }));
          }
          // A message that left this chat for another agent's: the board opens that one.
          return { ...(await view(posted?.id ?? parts[0]?.message)), ...(!posted && parts[0] ? { movedTo: parts[0].identifier } : {}) };
        };
        return sendId ? exclusive(`send:${ref}:${sendId}`, send) : send();
      },
    },
    {
      // The owner's answer to a task's open question, bound to the wait it answers: claimed once at the kernel (the board and Telegram
      // share the claim), posted to this task only (no @mention routing), the claim released if the post fails.
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/answer$/,
      handle: async (m, body) => {
        const ref = dec(m[1]!);
        if (!REF.test(ref)) throw new HttpError(400, "bad task reference");
        const { body: text, wait_since: waitSince } = parse(z.object({ body: z.string().trim().min(1).max(30_000), wait_since: z.string().min(1) }).strict(), body);
        const [issue, ctx] = await Promise.all([pc.issue(ref), context()]);
        // A chat's answer is model-backed like its reply: refused before it is claimed or posted, so the kernel's one-shot claim is
        // not spent on words no model can run. An ordinary task's answer is the owner's own note there and needs no model.
        if (isChat(issue, ctx)) await requireModel();
        const claimed = await taskStates.claimAnswer(issue.id, waitSince);
        if (claimed !== "ok") throw new HttpError(409, "Already answered, or the question changed.");
        const started = Date.now() - 5000;
        const words = displayText(maskSecrets(text));
        try {
          const posted = await pc.addComment(issue.id, words, true);
          log.info({ issue: issue.identifier }, "question answered");
          return { identifier: issue.identifier, message: posted.id };
        } catch (err) {
          // A failure is not proof nothing was written (a timeout after Paperclip committed): the claim is given back only when
          // the comment is not there; when that can't be read it stays (it expires), so a retry can't post a second answer.
          const there = await pc.comments(issue.id).then((cs) => cs.find((c) => c.authorType === "user" && c.body === words && Date.parse(c.createdAt) >= Math.max(started, Date.parse(waitSince))), () => null);
          if (there) return { identifier: issue.identifier, message: there.id };
          if (there === null) throw err;
          await taskStates.releaseAnswer(issue.id, waitSince).catch((e: Error) => log.warn({ err: e.message, issue: issue.identifier }, "couldn't release an answer claim"));
          throw err;
        }
      },
    },
    {
      // Stop: the kernel ends the task's running job (cancelled), the task stays open with the kernel's own note.
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/stop$/,
      handle: async (m) => {
        const { issue } = await editableIssue(dec(m[1]!));
        const stopped = await work.stop({ task: issue.id }, stopper());
        log.info({ issue: issue.identifier, stopped }, "run stopped by the owner");
        store.events.emit("chat", issue.id);
        return { stopped: stopped.length };
      },
    },
    {
      // Bring an agent onto one of your tasks: a sub-task assigned to it, with your instructions.
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/agents$/,
      handle: async (m, body) => {
        const { ctx, issue } = await ownIssue(dec(m[1]!));
        if (issue.assigneeUserId !== ctx.me) throw new HttpError(403, "agents join your own tasks");
        const input = parse(AddAgentSchema, body);
        const agent = ctx.assignees.find((a) => a.key === input.agent && a.kind !== "me");
        if (!agent) throw new HttpError(400, "unknown agent");
        await addToCrew(ctx, issue, agent, maskSecrets(input.instructions), { model: input.model, effort: input.effort });
        return issueView(issue.id);
      },
    },
    {
      // A stuck agent's part goes to another: the user's instructions, plus a note that someone tried first.
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/handover$/,
      handle: async (m, body) => {
        const { ctx, issue } = await ownIssue(dec(m[1]!));
        if (issue.assigneeUserId !== ctx.me) throw new HttpError(403, "only your own tasks");
        const { from, to } = parse(HandOverSchema, body);
        if (!REF.test(from)) throw new HttpError(400, "bad task reference");
        const part = await pc.issue(from);
        if (part.parentId !== issue.id) throw new HttpError(400, "that isn't part of this task");
        // Only the user's own words travel as instructions: an agent's proposal needs approving first.
        if (!part.createdByUserId || part.createdByAgentId) throw new HttpError(400, "these instructions came from an agent, not from you: add the agent with your own instead");
        const fromAgent = ctx.assignees.find((a) => a.key === part.assigneeAgentId);
        const agent = ctx.assignees.find((a) => a.key === to && a.kind !== "me");
        if (!agent || !fromAgent || agent.key === fromAgent.key) throw new HttpError(400, "pick another agent");
        await addToCrew(ctx, issue, agent, handOverText(displayText(part.description), fromAgent.name), {});
        // A status change wakes nobody: a comment here would read as an instruction to the runner.
        await pc.updateIssue(part.id, { status: "cancelled" });
        log.info({ issue: issue.identifier, from: part.identifier, to: agent.name }, "handed over");
        return issueView(issue.id);
      },
    },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/files$/, maxBody: MAX_UPLOAD_BODY + 1024, handle: async (m, body) => attach(dec(m[1]!), body) },
    {
      method: "POST",
      path: /^\/api\/issues\/([^/]+)\/move$/,
      handle: async (m, body) => {
        const { issue } = await editableIssue(dec(m[1]!));
        const { bucket, position } = parse(z.object({ bucket: z.enum(BUCKETS), position: z.enum(["top", "bottom"]).default("top") }).strict(), body);
        store.move(issue.id, bucket, position);
        return { ok: true };
      },
    },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/schedule$/, handle: async (m, body) => schedule(dec(m[1]!), body) },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/recurring$/, handle: async (m, body) => recurringChange(dec(m[1]!), body) },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/merge$/, handle: async (m, body) => merge(dec(m[1]!), body) },
    { method: "GET", path: /^\/api\/issues\/([^/]+)\/lineage$/, handle: async (m) => lineage(dec(m[1]!)) },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/settle$/, handle: async (m, body) => settle(dec(m[1]!), body) },
    { method: "POST", path: /^\/api\/issues\/([^/]+)\/aside$/, maxBody: 100_000, handle: async (m, body) => aside(dec(m[1]!), body) },
    {
      method: "PUT",
      path: /^\/api\/buckets\/([a-z]+)$/,
      handle: async (m, body) => {
        const bucket = m[1];
        if (!isBucket(bucket)) throw new HttpError(404, "no such bucket");
        const { ids } = parse(z.object({ ids: z.array(z.string().regex(/^[0-9a-f-]{36}$/)).max(1000) }).strict(), body);
        // Only tasks the board shows can be ranked.
        const ctx = await context();
        const open = new Set(mine(await pc.openIssues(), ctx).map((i) => i.id));
        store.setOrder(bucket, ids.filter((id) => open.has(id)));
        return { ok: true };
      },
    },
    {
      method: "POST",
      path: /^\/api\/buckets\/today\/carried$/,
      handle: async (_m, body) => {
        // Today's carried-over tasks, all at once: keep them for today, or move them on.
        const { action } = parse(z.object({ action: z.enum(["keep", "tomorrow", "later"]) }).strict(), body);
        if (action === "keep") return { ok: true, count: store.keepCarried() };
        const ctx = await context();
        const open = new Set(mine(await pc.openIssues(), ctx).map((i) => i.id));
        const ids = store.carried().filter((id) => open.has(id));
        store.moveAll(ids, action);
        log.info({ moved: ids.length, to: action }, "carried-over tasks moved");
        return { ok: true, count: ids.length };
      },
    },
    {
      method: "POST",
      path: /^\/api\/issues$/,
      handle: async (_m, body) => {
        const input = parse(CreateSchema, body);
        const ctx = await context();
        const todo = ctx.labels.find((l) => l.name === "todo");
        const issue = await pc.createIssue({
          title: maskSecrets(input.title),
          description: maskSecrets(input.description),
          status: "todo",
          priority: "medium",
          assigneeUserId: ctx.me,
          ...(todo ? { labelIds: [todo.id] } : {}),
        });
        store.move(issue.id, input.bucket, "top");
        store.markSeen(issue.id, new Date(Date.now() + 5_000).toISOString());
        log.info({ issue: issue.identifier, bucket: input.bucket }, "task created");
        return { id: issue.id, identifier: issue.identifier };
      },
    },
    {
      // State and title of tasks referenced in text ("PEN-12"), so links show whether they're done.
      method: "GET",
      path: /^\/api\/refs$/,
      handle: async (_m, _body, url) => {
        const ids = [...new Set((url.searchParams.get("ids") ?? "").split(",").map((s) => s.trim().toUpperCase()))].filter((s) => /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(s)).slice(0, 100);
        const out: Record<string, { state: ShownState | null; title: string }> = {};
        for (let i = 0; i < ids.length; i += 6) {
          await Promise.all(
            ids.slice(i, i + 6).map(async (id) => {
              const ref = await refCache(id);
              if (ref) out[id] = ref;
            }),
          );
        }
        return out;
      },
    },
    {
      method: "GET",
      path: /^\/api\/models\/([0-9a-f-]{36})$/,
      handle: async (m) => {
        const ctx = await context();
        const a = ctx.assignees.find((x) => x.key === m[1] && x.kind === "engineer");
        if (!a) throw new HttpError(404, "not an Engineer");
        const models = [...new Set([...(a.defaultModel ? [a.defaultModel] : []), ...(a.models ?? [])])];
        return { default: a.defaultModel ?? null, models, efforts: a.efforts ?? [] };
      },
    },
  ];

  // Referenced tasks change rarely; a short cache keeps the brief cheap to render.
  const refs = new Map<string, { at: number; value: { state: ShownState | null; title: string } | null }>();
  async function refCache(id: string) {
    const hit = refs.get(id);
    if (hit && Date.now() - hit.at < 30_000) return hit.value;
    // From the kernel's issue mirror: a task it has never seen is no ref.
    const i = (await taskStates.issues([id])).find((r) => r.identifier === id || r.id === id);
    const value = i ? { state: (await stateRows([i.id])).get(i.id) ?? null, title: i.title ?? "" } : null;
    refs.set(id, { at: Date.now(), value });
    return value;
  }

  async function fleetCall<T>(req: IncomingMessage, run: (pc: Paperclip, caller: Agent) => Promise<T>, allowed = ["kernel.fleet-admin"]): Promise<T> {
    try {
      return await run(pc, await requireFleetRole(pc, req, allowed));
    } catch (err) {
      throw err instanceof Refused ? new HttpError(403, err.message) : err;
    }
  }

  async function handleInternal(req: IncomingMessage, res: ServerResponse, url: URL, internal: typeof routes) {
    const route = internal.find((r) => r.method === req.method && r.path.test(url.pathname));
    if (!route) throw new HttpError(404, "not found");
    const body = await readJson(req, route.maxBody);
    send(res, 200, JSON.stringify(await handled(route, req.method, url.pathname.match(route.path)!, body, url, req)), "application/json");
  }

  /** The organisation whose app a module's client is now (a pasted or own client clears it: setup-flows.ts). */
  const appliedOrganisation = (module: string) => opts.organisations?.find((o) => o.id === store.meta(appliedKey(module)));
  /** Account administration on the board: any admin, and never the owner's account. The kernel acts as that admin's session. */
  const RoleSchema = z.enum(["admin", "user"]);
  const setupFlows = opts.setupFlows?.flows.length && opts.accounts ? setupFlowRoutes({
    ...opts.setupFlows,
    accounts: opts.accounts,
    store,
    settings: () => readSources(settingsFiles()).compiled?.settings,
    file: fileSettingsChange,
    orgSecrets: (module) => appliedOrganisation(module)?.clients.filter((c) => c.module === module).map((c) => c.secret) ?? [],
    // "none": the connection needs no sign-in (Grafana with grafana_source: local), so its flow is done.
    onSetupChange: () => store.events.emit("setup"),
    // `fresh`, as the setup page's own read asks: not a cache that an earlier read may have written back after the sign-in landed.
    // Slack's grant names the app it signed in with: when the saved client is another app (the organisation's just applied, or a
    // new own one), the old grant does not sign in the saved app, so the flow must Connect again rather than read it as signed in.
    signedIn: async (id, fresh) => {
      const status = await allSignIns().find((x) => x.id === id)?.auth.status(fresh ? 0 : undefined);
      if (!["ok", "none"].includes(status?.state ?? "")) return false;
      const grant = id === "slack" ? (status?.accounts?.find((a) => a.primary) ?? status?.accounts?.[0])?.client_id : undefined;
      return !(grant && status?.client_id && grant !== status.client_id);
    },
    scopeChoice: async (id) => Boolean(await allSignIns().find((x) => x.id === id)?.auth.offers()),
    firstPick: async (id) => firstPicksScopes(await allSignIns().find((x) => x.id === id)?.auth.scopes()),
    signInMode: (id) => allSignIns().find((x) => x.id === id)?.mode ?? "redirect",
    connected: connectionSignedIn,
    boardUrl: (host) => httpsBoard?.origin ?? `http://${host}`,
    redirectUrl: async (signin, host) => {
      const s = allSignIns().find((x) => x.id === signin);
      if (!s) return undefined;
      const status = await s.auth.status();
      const route = await routeOf(s, host, false, {}, status);
      // The setup steps must show a redirect the client's list holds even where no start is possible from this host (a
      // sign-in finished at the board's sign-in name, opened over the tunnel): then it is the one it landed with.
      const origin = route.origin ?? redirectMemory(s, targetOf(status, {}), status) ?? httpsBoard?.origin ?? SIGNIN_LOOPBACK;
      return { url: `${origin}${s.callback}`, via: route.via === "callback" ? "callback" as const : "loopback" as const };
    },
    // A connect-path flow (Google) that isn't a board.signins entry: the steps show a Web client the board's own callback to
    // register (or the loopback address on a bare board), shown even while an organisation's Desktop app is applied and the owner
    // is replacing it (the save clears the marker). `redirect_via` is the path of the client in place now; the page treats its own
    // loopback browser as returning by itself too (SetupFlow.tsx).
    connectRedirect: (path, host) => {
      if (path !== "/google/connect") return undefined;
      // The same answer the start gives from this host, so the steps never show a redirect the sign-in won't use.
      const route = googleRoute(host);
      return { url: `${route.origin ?? SIGNIN_LOOPBACK}/google/callback`, via: route.via === "callback" ? "callback" as const : "loopback" as const };
    },
  }) : undefined;
  const hiring = createTeammates({
    pc, store, states: taskStates,
    sources: () => { const s = readSources(settingsFiles()); return { compiled: s.compiled, catalog: s.catalog as HireCatalogRow[], grants: s.grants as HireGrants }; },
    flowStates: async () => (await setupFlows?.states()) ?? [],
    // The kernel not answering is not "no model": the start goes on and fails where it always did.
    modelReady: async () => (opts.accounts ? opts.accounts.modelReady().then((r) => r.ready, () => true) : true),
  });
  const getStarted = opts.accounts && opts.welcomeMarker
    ? getStartedRoutes({ accounts: opts.accounts, store, marker: opts.welcomeMarker, teammates: hiring, reach: () => readSources(settingsFiles()).compiled?.settings?.notify_transports })
    : undefined;
  // The start Get started queued runs by itself once a model is connected and what it waits on is ready.
  if (getStarted) setInterval(() => void getStarted.dispatch().catch((err) => log.warn({ err: String(err).slice(0, 300) }, "get-started dispatch failed")), 30_000).unref();
  /** One call to the channel-push module as the owner; its status and message pass through. */
  async function pushCall(who: AccountSession, method: string, path: string, body?: unknown): Promise<{ error?: string }> {
    if (!who.account.owner) throw new HttpError(403, "only the owner manages push devices");
    if (!opts.kernel) throw new HttpError(503, "push notifications aren't set up on this server");
    // channel-push's board API, through the kernel (which sends the module's key).
    const res = await (opts.fetch ?? fetch)(`${opts.kernel.url}/v1/board-api/channel-push${path}`, { method, headers: { authorization: `Bearer ${opts.kernel.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) }).catch(() => { throw new HttpError(503, "push notifications aren't answering"); });
    const out = (await res.json().catch(() => ({}))) as { error?: string };
    // The kernel's 404 for the module is "not enabled here"; every other answer is channel-push's own.
    if (res.status === 404 && /has no board API/.test(out.error ?? "")) throw new HttpError(503, "push notifications aren't set up on this server");
    if (!res.ok) throw new HttpError(res.status, out.error ?? `push answered ${res.status}`);
    return out;
  }

  const accountRoutes: { method: string; path: RegExp; maxBody?: number; handle: (m: RegExpMatchArray, body: unknown, who: AccountSession, host: string, url?: URL) => Promise<unknown> }[] = [
    { method: "GET", path: /^\/api\/accounts$/, handle: async (_m, _b, who) => opts.accounts!.call("list", who) },
    // Your own signed-in browsers.
    { method: "GET", path: /^\/api\/accounts\/sessions$/, handle: async (_m, _b, who) => opts.accounts!.call("sessions", who) },
    { method: "POST", path: /^\/api\/accounts\/sessions\/([\w-]{1,64})\/revoke$/, handle: async (m, _b, who) => opts.accounts!.call("revoke_session", who, { id: m[1]! }) },
    // The Claude apps (MCP clients) this admin has signed in, and ending one.
    { method: "GET", path: /^\/api\/accounts\/mcp-clients$/, handle: async (_m, _b, who) => opts.accounts!.mcpGrants(who) },
    { method: "POST", path: /^\/api\/accounts\/mcp-clients\/([\w-]{1,64})\/revoke$/, handle: async (m, _b, who) => opts.accounts!.mcpRevoke(who, m[1]!) },
    {
      method: "POST",
      path: /^\/api\/accounts$/,
      handle: async (_m, body, who) => opts.accounts!.call("invite", who, parse(z.object({ email: z.string().email().max(200), name: z.string().max(100).default(""), role: RoleSchema }).strict(), body)),
    },
    { method: "POST", path: /^\/api\/accounts\/([\w-]{1,64})\/role$/, handle: async (m, body, who) => opts.accounts!.call("role", who, { id: m[1]!, role: parse(z.object({ role: RoleSchema }).strict(), body).role }) },
    { method: "POST", path: /^\/api\/accounts\/([\w-]{1,64})\/(disable|enable)$/, handle: async (m, _b, who) => opts.accounts!.call(m[2]!, who, { id: m[1]! }) },
    { method: "POST", path: /^\/api\/accounts\/([\w-]{1,64})\/link$/, handle: async (m, _b, who) => opts.accounts!.call("link", who, { id: m[1]! }) },
    ...(opts.accounts && opts.welcomeMarker ? [...getStarted!.routes, ...providerRoutes({ accounts: opts.accounts })] : []),
    // Hiring and a teammate's setup (teammates.ts): the list, its start and trial, each account's set-up-next queue.
    ...hiring.routes,
    // The phone app's push devices (channel-push, with the board's bearer): the owner's alone. The module's status passes through
    // (a decide on a card already decided answers 409); a module that is off answers 503.
    { method: "GET", path: /^\/api\/push$/, handle: async (_m, _b, who) => pushCall(who, "GET", "/devices") },
    { method: "POST", path: /^\/api\/push$/, maxBody: 20_000, handle: async (_m, body, who) => pushCall(who, "POST", "/devices", body) },
    { method: "DELETE", path: /^\/api\/push\/([\w-]{1,64})$/, handle: async (m, _b, who) => pushCall(who, "DELETE", `/devices/${m[1]}`) },
    { method: "POST", path: /^\/api\/push\/decide$/, maxBody: 2_000, handle: async (_m, body, who) => pushCall(who, "POST", "/decide", body) },
    // The push test (onboarding's reach screen): the kernel sends its fixed card to that one transport and answers as it did.
    {
      method: "POST",
      path: /^\/api\/notify\/test$/,
      handle: async (_m, body, who) => {
        if (!who.account.owner) throw new HttpError(403, "only the owner sends a push test");
        // Any channel module: the kernel answers 404 (not set up) for one that isn't an installed channel with a transport.
        const { transport } = parse(z.object({ transport: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) }).strict(), body);
        if (!opts.notifyTest) throw new HttpError(503, "the board can't reach the kernel's notify");
        return opts.notifyTest(transport);
      },
    },
    // A sign-in's per-install value (board.signins `secrets`), from its Connect dialog: the kernel checks it against the
    // declared pattern, writes it to the vault and recreates the proxy, which then reads it (the dialog waits for that).
    {
      method: "POST",
      path: /^\/api\/sign-ins\/([a-z0-9_-]{1,63})\/secret$/,
      handle: async (m, body, who) => {
        // A ready admin, as for the setup flows' saves; the kernel then lets only the owner write.
        if (!who.ready || who.account.role !== "admin") throw new HttpError(403, "totp");
        const s = allSignIns().find((x) => x.id === m[1]);
        const { secret, value } = parse(z.object({ secret: z.string().max(64), value: z.string().min(1).max(1000) }).strict(), body);
        if (!s?.fields.some((f) => f.secret === secret)) throw new HttpError(400, "not one of this sign-in's values");
        return opts.accounts!.call("save_secret", who, { module: s.id, secret, value });
      },
    },
    // A teammate's "How to reach" card (reach.ts): each declared way's real state, and whether its channel bot is connected. Only the
    // signed-in session's own reads; a read that fails leaves its part out rather than guessing.
    {
      method: "GET",
      path: /^\/api\/teammates\/([a-z0-9][a-z0-9_-]{0,62})\/reach$/,
      handle: async (m, _b, who) => {
        if (!teammates().keys.has(m[1]!)) throw new HttpError(404, `no teammate called ${m[1]}`);
        const stored = (module: string, secret: string) => opts.accounts!.call<{ keys: string[] }>("secret_keys", who, { module, secret }).then((r) => r.keys, () => null);
        // The instance's one Slack bot: the advanced Slack setup's secrets are all stored (the setup page's own rule for it).
        const advanced = opts.setupFlows?.flows.find((f) => f.module === "slack")?.advanced?.secrets ?? [];
        const present = advanced.length ? await opts.accounts!.call<{ secrets: Record<string, boolean> }>("setup_status", who, { module: "slack" }).then((r) => r.secrets, () => ({}) as Record<string, boolean>) : {};
        const reach = await teammateReach({ agent: m[1]!, points: opts.reach?.() ?? [], pages: opts.views?.pages() ?? [], settings: appliedSettings(), stored });
        return { ...reach, bot: advanced.length > 0 && advanced.every((s) => present[s]) };
      },
    },
    // A page's Sign-ins panel (board.pages secret_maps): which keys are set, never a value, and the owner's own Set / Replace / Clear
    // of one key. The values go to the kernel as the signed-in admin (its save_secret with `key`) and are never read back.
    {
      method: "GET",
      path: /^\/api\/pages\/([a-z][a-z0-9-]{0,30})\/secrets$/,
      handle: async (m, _b, who) => {
        const page = await viewCall(async () => opts.views!.page(m[1]!));
        const settings = appliedSettings();
        const maps = await Promise.all((page.secret_maps ?? []).map(async (sm) => {
          const stored = (await opts.accounts!.call<{ keys: string[] }>("secret_keys", who, { module: page.module, secret: sm.secret })).keys;
          const wanted = mapKeys(sm.keys_from, settings);
          // Every key the setting names, then any stored one it no longer names (an app taken off the list): that one can only be cleared.
          return { secret: sm.secret, fields: sm.fields, keys: [...wanted.map((key) => ({ key, set: stored.includes(key), listed: true })), ...stored.filter((k) => !wanted.includes(k)).map((key) => ({ key, set: true, listed: false }))] };
        }));
        return { maps };
      },
    },
    {
      method: "POST",
      path: /^\/api\/pages\/([a-z][a-z0-9-]{0,30})\/secrets\/([a-z][a-z0-9_]{1,63})\/([a-z0-9][a-z0-9_-]{0,62})$/,
      // An entry may hold up to 8 fields (pages.json), each at its declared ceiling of 65536; the body has to fit every one of them
      // JSON-escaped (two characters each, so twice the fields' total), plus the entry's own keys.
      maxBody: 2 * 1024 * 1024,
      handle: async (m, body, who) => {
        if (!who.ready || who.account.role !== "admin") throw new HttpError(403, "totp");
        const page = await viewCall(async () => opts.views!.page(m[1]!));
        const sm = (page.secret_maps ?? []).find((x) => x.secret === m[2]);
        if (!sm) throw new HttpError(404, "this page keeps no such sign-ins");
        // Each value is capped by the field's own maxLength (300 when it declares none), checked here before the kernel is called.
        const capOf = (name: string) => sm.fields.find((f) => f.name === name)?.maxLength ?? 300;
        const valuesSchema = z.object({ values: z.record(z.string(), z.string()).nullable() }).strict().superRefine((v, ctx) => {
          for (const [k, text] of Object.entries(v.values ?? {})) if (text.length > capOf(k)) ctx.addIssue({ code: "custom", message: `${k} is longer than ${capOf(k)} characters` });
        });
        const { values } = parse(valuesSchema, body);
        let value = "";
        if (values) {
          // Only the declared fields, blank ones dropped: Set and Replace write the whole entry.
          // A password and a key keep their whitespace exactly as typed (a key's trailing newline is part of the file); any other field is trimmed.
          const entry = Object.fromEntries(sm.fields.flatMap((f) => { const v = f.kind === "password" || f.kind === "key" ? values[f.name] : values[f.name]?.trim(); return v ? [[f.name, v]] : []; }));
          if (Object.keys(values).some((k) => !sm.fields.some((f) => f.name === k))) throw new HttpError(400, "not one of this page's fields");
          if (sm.fields.some((f) => f.kind !== "totp" && !entry[f.name])) throw new HttpError(400, "fill in every field (a TOTP seed is optional)");
          // A new entry only for a key the setting names; Clear works for any stored one.
          if (!mapKeys(sm.keys_from, appliedSettings()).includes(m[3]!)) throw new HttpError(400, "that isn't one of the keys this page lists");
          value = JSON.stringify(entry);
        }
        return opts.accounts!.call("save_secret", who, { module: page.module, secret: sm.secret, key: m[3]!, value });
      },
    },
    ...(opts.accounts && opts.organisations?.length ? organisationRoutes({
      orgs: opts.organisations,
      accounts: opts.accounts,
      store,
      fetchImpl: opts.setupFlows?.fetchImpl ?? opts.fetch,
      checkClientId: opts.setupFlows?.checkClientId,
      // The configured app the sign-in will use, never a workspace's grant: a grant names whatever app that workspace signed in
      // with, so an owner who saved their own app over an old organisation grant would be relabelled by the grant's value.
      savedClientId: async (module) => (await allSignIns().find((x) => x.id === module)?.auth.status())?.client_id,
      onApplied: () => store.events.emit("connections"),
    }) : []),
    ...((opts.signIns ?? []).length ? deviceRoutes({ signIns: opts.signIns!, onSignedIn: connected }) : []),
    // App admins (docs/design/access.md, Per-app roles): every shared app, its admins and default; name or remove one.
    ...(setupFlows?.routes ?? []),
    { method: "GET", path: /^\/api\/app-admins$/, handle: async (_m, _b, who) => opts.accounts!.call("app_admins", who) },
    {
      method: "POST",
      path: /^\/api\/app-admins\/([a-z][a-z0-9-]{1,30})$/,
      handle: async (m, body, who) => opts.accounts!.call("app_admin_set", who, { app: m[1]!, ...parse(z.object({ email: z.string().max(200), admin: z.boolean() }).strict(), body) }),
    },
  ];

  /**
   * The session gate for every API route on "lan" (reads and file downloads included). Open: /api/session and /api/sign-out;
   * signing in, claiming a link and enrolling happen on the kernel's admin listener (`adminUrl`), and the board's own session
   * comes from the kernel's handoff (/auth/start). Returns true when it answered the request, else the session the board
   * routes run under.
   */
  async function accountGate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<true | BoardSession> {
    const accounts = opts.accounts!;
    const path = url.pathname;
    if (path === "/api/sign-out" && req.method === "POST") {
      await accounts.signOut(req, res, SECURITY_HEADERS);
      return true;
    }
    const who = await accounts.sessionOf(req);
    if (path === "/api/session" && req.method === "GET") {
      const account = who ? { id: who.account.id, email: who.account.email, name: who.account.name, role: who.account.role, owner: who.account.owner } : null;
      send(res, 200, JSON.stringify({ mode, account, signInConnect: true, adminUrl: opts.adminUrl ?? null, build }), "application/json");
      return true;
    }
    if (!who) throw new HttpError(401, "sign in");
    const a = accountRoutes.find((r) => r.method === req.method && r.path.test(path));
    if (a) {
      const body = req.method === "GET" ? undefined : await readJson(req, a.maxBody);
      // Under the request's context, as routeApi's routes run: a setup flow's settings change carries this board session.
      const out = await perRequest.run({ session: accountSession(who), req }, () => a.handle(path.match(a.path)!, body, who, String(req.headers.host ?? "").toLowerCase(), url));
      send(res, 200, JSON.stringify(out), "application/json");
      return true;
    }
    // A ready admin: writes as the owner (through the kernel); `authored` records which account it was.
    const session = accountSession(who);
    if (!session) throw new HttpError(403, "this account has no board access");
    return session;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (opts.session) {
      const session = await opts.session(req);
      if (!session) throw new HttpError(401, "sign in");
      if (session.role !== "admin") throw new HttpError(403, "this account has no board access");
      return routeApi(req, res, url, session);
    }
    const session = await accountGate(req, res, url);
    if (session === true) return;
    return routeApi(req, res, url, session);
  }

  /** Every board route, once the listener's gate has let the request in: `session` is recorded on what it writes (see `pc`). */
  async function routeApi(req: IncomingMessage, res: ServerResponse, url: URL, session: BoardSession | null) {
    const path = url.pathname;
    return perRequest.run({ session, req, res }, async () => {
      const file = req.method === "GET" ? /^\/api\/issues\/([^/]+)\/files\/([0-9a-f-]{36})$/.exec(path) : null;
      if (file) return download(res, dec(file[1]!), file[2]!);
      const frame = req.method === "GET" ? /^\/api\/pages\/([a-z][a-z0-9-]{0,30})\/frame$/.exec(path) : null;
      if (frame) {
        const html = await viewCall(() => opts.views!.html(frame[1]!));
        res.writeHead(200, { ...SECURITY_HEADERS, "content-security-policy": FRAME_CSP, "x-frame-options": "SAMEORIGIN", "content-type": FRAME_TYPE, "cache-control": "private, no-store" });
        return void res.end(html);
      }
      // A teammate's shipped face (compile copies it to config/faces/<key>.<ext> after its SVG check): module-supplied, so
      // served sandboxed (no script runs even when opened directly) and only ever drawn as an <img>.
      const face = req.method === "GET" ? /^\/api\/faces\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path) : null;
      if (face) {
        const dir = process.env.BOARD_FACES_DIR ?? "/config/faces";
        for (const [ext, type] of [["svg", "image/svg+xml"], ["png", "image/png"]] as const) {
          // ignore: no face file with this extension: the next is tried
          const bytes = await readFile(join(dir, `${face[1]}.${ext}`)).catch(() => null);
          if (bytes) return void res.writeHead(200, { ...SECURITY_HEADERS, "content-type": type, "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "cache-control": "private, max-age=300" }).end(bytes);
        }
        throw new HttpError(404, "no face");
      }
      // An app's newest app_view screenshot, for its Live stage: a PNG, drawn only as an <img>.
      const shot = req.method === "GET" ? /^\/api\/apps\/([a-z][a-z0-9-]{1,30})\/shot$/.exec(path) : null;
      if (shot) {
        const png = await appShot(shot[1]!).catch((e: Error) => { throw new HttpError(502, e.message); });
        if (!png) throw new HttpError(404, "no screenshot yet");
        return void res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "image/png", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "private, no-cache" }).end(png);
      }
      // Live updates (events.ts): an event stream, behind the same gate.
      if (req.method === "GET" && path === "/api/events") {
        return store.events.stream(req, res, SECURITY_HEADERS);
      }
      const route = routes.find((r) => r.method === req.method && r.path.test(path));
      if (!route) throw new HttpError(404, "not found");
      const body = req.method === "GET" ? undefined : await readJson(req, route.maxBody);
      const result = await handled(route, req.method, path.match(route.path)!, body, url, req);
      await sendCompressed(req, res, 200, JSON.stringify(result), "application/json");
    });
  }

  /** Starting a Google or MCP sign-in: any ready admin (all admins act as the owner); the callbacks' single-use state is their proof. */
  const adminSignedIn = async (req: IncomingMessage) => {
    const s = opts.session ? await opts.session(req) : accountSession(await opts.accounts!.sessionOf(req));
    return s?.role === "admin";
  };
  const isConnect = (path: string) => path === "/google/connect" || /^\/connect\/[a-z0-9-]{1,63}$/.test(path) || allSignIns().some((s) => s.connect === path);
  /**
   * The one link the kernel gives the owner for a module (kernel connection-state.ts): to its sign-in's Connect, else its setup
   * flow's own connect path, else its setup page. Those handlers word what can't work from this address (an https-only vendor
   * on a plain-http board, a loopback flow away from the tunnel), so the link is the same in every exposure mode.
   */
  function connectLink(res: ServerResponse, module: string) {
    const to = allSignIns().find((s) => s.id === module)?.connect
      ?? opts.setupFlows?.flows.find((f) => f.module === module && f.connect_url)?.connect_url
      ?? `/#/setup/${module}`;
    res.writeHead(302, { ...SECURITY_HEADERS, location: to, "cache-control": "no-store" }).end();
  }
  /**
   * A connect path's connection (a setup flow's connect_url): signed in, "unknown" when the board serves the path but its state
   * couldn't be read (a sidecar restarting), undefined when the board serves no such path. The setup route keeps the flow's
   * Connect step (and its pending state) for "unknown", rather than dropping it as if there were no Connect at all.
   */
  async function connectionSignedIn(path: string, fresh = false): Promise<boolean | "unknown" | undefined> {
    const seen = async (read: () => Promise<{ ok: boolean } | undefined>) => {
      const s = await read();
      return s ? s.ok : "unknown";
    };
    if (path === "/google/connect") {
      if (!opts.google) return undefined;
      return seen(async () => {
        const st = await opts.google!.status(fresh ? 0 : undefined);
        return st ? { ok: st.accounts.some((a) => a.state === "ok") } : undefined;
      });
    }
    const s = allSignIns().find((x) => x.connect === path);
    if (!s) return undefined;
    return seen(async () => {
      const st = await s.auth.status(fresh ? 0 : undefined);
      return st ? { ok: st.state === "ok" } : undefined;
    });
  }

  /**
   * Connect a Google account, or reconnect an expired one: /google/connect sends the browser to Google's
   * consent screen and gets it back at /google/callback, where google-workspace-mcp stores the token. A Web client (the owner's
   * own, which setup asks for) returns to the board's own https callback by itself when the request reached it by that hostname;
   * a Desktop client (the organisation's, or a pasted one) can only return to the loopback address, so its tab ends on a page that
   * can't load and the address is pasted back, or a tunnel brings it here. `via=paste` asks for the loopback way explicitly (an
   * existing instance whose pasted client is a Desktop app). The callback needs no session (a cookie isn't sent on Google's
   * cross-site redirect): its single-use state, minted for the owner's session, is the proof.
   */
  async function handleGoogle(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!opts.google) throw new HttpError(404, "Google sign-in isn't set up on the board (the google module is off)");
    // The account this Connect reconnects (`account`), whose own client it keeps: the redirect follows that client, else the one in place.
    const account = url.pathname === "/google/connect" ? url.searchParams.get("account") || undefined : undefined;
    // The redirect the client can take, by the one route rule: the board's own https callback for a Web client reached by its
    // hostname (the tab comes back and connects by itself), the loopback address otherwise (local, a tunnel request, the paste way).
    const route = googleRoute(String(req.headers.host ?? ""), url.searchParams.get("via") === "paste", account);
    const callback = `${route.origin ?? SIGNIN_LOOPBACK}/google/callback`;
    try {
      if (url.pathname === "/google/connect") {
        // From a link (a banner, an old page): the Connect dialog, which opens this again (`go`) and takes the pasted address.
        if (!url.searchParams.has("go") && loopbackPort(req.headers.host) !== Number(new URL(SIGNIN_LOOPBACK).port)) {
          res.writeHead(302, { ...SECURITY_HEADERS, location: `/#/settings/connections?connect=google_workspace${account ? `&account=${encodeURIComponent(account)}` : ""}`, "cache-control": "no-store" }).end();
          return;
        }
        const { url: consent } = await opts.google.start(account, callback);
        // What this sign-in's client is, kept against its state until the callback lands: an attempt that is refused or abandoned
        // leaves the account's recorded client as it was.
        const kind = route.via === "callback" ? "web" : "desktop";
        const state = URL.canParse(consent) ? new URL(consent).searchParams.get("state") : null;
        if (state) store.setMeta(`google_client_by_state:${state}`, kind);
        log.info({ account: account ?? "(new)" }, "Google sign-in started");
        res.writeHead(302, { ...SECURITY_HEADERS, location: consent, "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === "/google/callback") {
        const state = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? undefined;
        // The client this attempt started with: kept for the account only once the sign-in lands, so an attempt that fails leaves
        // the account's own client as it was; either way the state's record is spent.
        const kind = store.meta(`google_client_by_state:${state}`) as "web" | "desktop" | undefined;
        let email: string;
        try {
          // Google's own error goes to the service, which explains it in words (the person refused, the project doesn't allow them).
          ({ email } = await opts.google.finish(state, code, code ? undefined : (url.searchParams.get("error") ?? "no_code").slice(0, 100)));
        } finally {
          if (kind) store.delMeta(`google_client_by_state:${state}`);
        }
        if (kind) store.setMeta(`google_client:${email}`, kind);
        log.info({ account: email }, "Google account connected");
        connected("google");
        res.writeHead(302, { ...SECURITY_HEADERS, location: "/#/settings/connections?connected=google_workspace", "cache-control": "no-store" }).end();
        return;
      }
    } catch (err) {
      log.warn({ err: String((err as Error).message ?? err).slice(0, 500) }, "Google sign-in failed");
      return signInFailed(res, "google", `Couldn't connect Google: ${err instanceof GoogleAuthFailed ? err.message : "google-workspace-mcp isn't answering"}`, err instanceof GoogleAuthFailed ? err.redo : undefined);
    }
    throw new HttpError(404, "not found");
  }

  /**
   * A module's sign-in (board.signins): /<id>/connect sends the browser to the service's sign-in, which sends it back to
   * the callback, and the proxy keeps the token. By default the redirect is loopback (SIGNIN_LOOPBACK plus the callback): the
   * owner pastes the address that tab ends on into Connect (POST /api/sign-ins/<id>/finish), or a tunnel lands it here.
   * The redirect is decided once (routeOf: the vendor's `redirect` capability, the exposure and the request's address):
   * the board's own https callback where the vendor takes it, else loopback; `?via=paste` forces loopback after a
   * callback that didn't work (a fresh start: its target and scopes ride along). The proxy registers its client for the
   * redirect it is given (or the owner's hand-made client lists it: the setup flow shows it). A vendor may permit only the
   * bare /callback shape.
   */
  const signInFor = (path: string) => allSignIns().find((s) => s.connect === path || s.callback === path);
  /** The setup flow (board.setup_flows) whose sign-in this is: Connect starts there while its secrets are missing. */
  const flowOf = (s: SignIn) => opts.setupFlows?.flows.find((f) => f.signin === s.id);
  /** The connection's dialog on Settings, Connections: its Connect asks for values, offers scopes, or says what failed. */
  const dialogOf = (id: string, error?: string, which = "") => `/#/settings/connections?connect=${id}${which}${error ? `&error=${encodeURIComponent(error)}` : ""}`;
  /**
   * Whether a Connect must open the flow first: it asks for secrets the vault hasn't got and the sign-in has never worked (a
   * Reconnect of an expired sign-in goes on: an upgraded instance can work with its values outside the vault).
   */
  async function needsSetup(req: IncomingMessage, s: SignIn): Promise<boolean> {
    const f = flowOf(s);
    const who = (f?.secrets?.length || f?.choose) && opts.accounts ? await opts.accounts.sessionOf(req) : null;
    if (!f || !who) return false;
    // A module with modes asks its choice first (setup-flows.ts); until it is made and live, Connect opens the flow.
    const chosen = store.meta(`setup_choice:${f.module}`);
    const unchosen = Boolean(f.choose) && (chosen == null || String(readSources(settingsFiles()).compiled?.settings?.[f.choose!.setting]?.value) !== chosen);
    const { secrets } = f.secrets?.length ? await opts.accounts!.call<{ secrets: Record<string, boolean> }>("setup_status", who, { module: f.module }) : { secrets: {} as Record<string, boolean> };
    return (unchosen || (f.secrets ?? []).some((x) => !secrets[x])) && (await s.auth.status())?.state === "missing";
  }

  /** The account or app a targeted sign-in started for, by its state, so a failed return opens the dialog on the same target (ten minutes, once), and its landing is kept for that client's own redirect memory. */
  const targets = new Map<string, { kept: string; key: string; expires: number }>();

  async function handleSignIn(req: IncomingMessage, res: ServerResponse, url: URL, s: SignIn) {
    const { label: name, connect, callback, auth } = s;
    // A callback lands only where a redirect can: the loopback board (a tunnel) or its https name.
    const host = String(req.headers.host ?? "");
    // Which of the sign-in's accounts this Connect is for (`account`: reconnect it) or which app to sign a new one in with
    // (`client_id`): passed on to the proxy, and kept when the dialog comes first.
    const pick = (key: string) => {
      const v = url.searchParams.get(key);
      if (v == null) return undefined;
      if (!/^[\w.-]{1,100}$/.test(v)) throw new McpAuthFailed(`that ${key.replace("_", " ")} doesn't look right`);
      return v;
    };
    let back = "";
    try {
      const which = { account: pick("account"), client_id: pick("client_id") };
      const kept = Object.entries(which).flatMap(([k, v]) => (v ? [`&${k}=${encodeURIComponent(v)}`] : [])).join("");
      // The redirect this target's own client returns to (signin-route.ts): one workspace's landing on the sign-in name never
      // decides another app's, so a new app's paste way still works. The state is read once and the target with it: the key it
      // lands under is the same one this start and its return use. A device or QR sign-in has no redirect to resolve.
      const device = s.mode === "device" || s.mode === "qr";
      const status = url.pathname === connect && !device ? await auth.status(0) : undefined;
      const target = status ? targetOf(status, which) : undefined;
      const route = url.pathname === connect && !device ? await routeOf(s, host, url.searchParams.get("via") === "paste", which, status) : undefined;
      const origin = route ? route.origin : vendorOrigin(host);
      if (!origin) return signInFailed(res, s.id, `Couldn't connect ${name}: ${route?.why ?? "sign in from the board's own address"}; ${httpsBoard ? `sign in from ${httpsBoard.origin}` : `sign in from ${TUNNEL}`}`, undefined, kept);
      // A device or QR sign-in has no redirect: its Connect dialog shows the code or the QR.
      if (url.pathname === connect && (s.mode === "device" || s.mode === "qr")) {
        res.writeHead(302, { ...SECURITY_HEADERS, location: dialogOf(s.id, undefined, kept), "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === connect && (await needsSetup(req, s))) {
        res.writeHead(302, { ...SECURITY_HEADERS, location: `/#/setup/${flowOf(s)!.module}`, "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === connect) {
        // The board's Connect asks for the sign-in's own values and offers its scopes before it comes here (owner, 2026-11-18);
        // a Connect from elsewhere (an old link) gets that dialog first: values missing, or a choice of scopes not yet made.
        const picked = url.searchParams.has("picked");
        // A normal Connect is "Change access" on a connection that has been connected; a first connect takes the recommended
        // scopes. When that set includes a scope that changes things (Jira's writes by default), a first connect opens the
        // picker too, so the owner can untick it before signing in: only the ticked set is then asked for.
        const first = status?.state === "missing";
        const offer = !picked && (await auth.offers()) ? await auth.scopes(which) : undefined;
        if ((s.fields.length && asksValues(status)) || (!picked && (first ? firstPicksScopes(offer) : Boolean(offer)))) {
          res.writeHead(302, { ...SECURITY_HEADERS, location: dialogOf(s.id, undefined, kept), "cache-control": "no-store" }).end();
          return;
        }
        back = kept; // a start that fails retries on the same target
        // A first connect takes the recommended scopes; where the vendor names none (its recommended list is every scope it
        // offers), the read-only ones only. If nothing classifies as read-only, ask for none — never the full set — so a first
        // connect can't silently grant writes; the owner adds access with "Change access" afterwards.
        let scopes = picked ? url.searchParams.getAll("scope") : undefined;
        if (!picked && first && offer && offer.supported.length > 1 && offer.recommended.length === offer.supported.length) scopes = readOnlyScopes(offer.supported);
        const { url: signIn } = await auth.start(`${origin}${callback}`, scopes, which);
        // Saved for every start, target or not: the callback files the landing under the key this Connect's app goes by (a later
        // landing under the sign-in's key would be read by no one once several apps are connected).
        const state = URL.canParse(signIn) ? new URL(signIn).searchParams.get("state") : null;
        if (state) {
          for (const [k, t] of targets) if (t.expires < Date.now()) targets.delete(k);
          targets.set(state, { kept, key: target?.key ?? "", expires: Date.now() + 600_000 });
        }
        log.info(`${name} sign-in started`);
        res.writeHead(302, { ...SECURITY_HEADERS, location: signIn, "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname === callback) {
        const state = url.searchParams.get("state") ?? "";
        const t = targets.get(state);
        targets.delete(state);
        if (t && t.expires > Date.now()) back = t.kept;
        const code = url.searchParams.get("code");
        if (!code) throw new McpAuthFailed(`${name} didn't grant access: ${refusalWords(name, url.searchParams.get("error") ?? "no_code", url.searchParams.get("error_description"), (await auth.status(0))?.blocked)}`);
        await auth.finish(state, code);
        log.info(`${name} connected`);
        // Kept for the client it returned to (the app this Connect named), never for the sign-in as a whole.
        signInLanded(s, host, t && t.expires > Date.now() ? t.key : "");
        // The tab that pressed Connect turns Connected now (events.ts); this one, opened for the sign-in, closes itself or shows it.
        connected(s.id);
        res.writeHead(302, { ...SECURITY_HEADERS, location: `/#/settings/connections?connected=${s.id}`, "cache-control": "no-store" }).end();
        return;
      }
    } catch (err) {
      log.warn({ err: String((err as Error).message ?? err).slice(0, 500) }, `${name} sign-in failed`);
      return signInFailed(res, s.id, `Couldn't connect ${name}: ${err instanceof McpAuthFailed ? err.message : `${name.toLowerCase()}-mcp isn't answering`}`, undefined, back);
    }
    throw new HttpError(404, "not found");
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
    const rel = normalize(dec(path)).replace(/^(\.\.[/\\])+/, "");
    let file = join(opts.staticDir, rel);
    if (!file.startsWith(opts.staticDir)) throw new HttpError(404, "not found");
    const isFile = await stat(file).then((s) => s.isFile()).catch(() => false);
    // A missing hashed asset is a 404, never the page: a tab from before a deploy then reloads itself (main.tsx).
    if (!isFile && rel.startsWith("/assets/")) throw new HttpError(404, "not found");
    if (!isFile) file = join(opts.staticDir, "index.html"); // client-side routes
    // ignore: an unreadable file is a 404 below
    const data = await readFile(file).catch(() => undefined);
    if (!data) throw new HttpError(404, "not found");
    const immutable = rel.startsWith("/assets/");
    const once = (enc: "br" | "gzip") => {
      const key = `${enc}:${file}`;
      if (!staticCompressed.has(key)) staticCompressed.set(key, compress(data, enc));
      return staticCompressed.get(key)!;
    };
    await sendCompressed(req, res, 200, data, TYPES[extname(file)] ?? "application/octet-stream", immutable ? "public, max-age=31536000, immutable" : "no-cache", once);
  }

  /**
   * A board route run in process (the MCP's tools): the same table and the same request context `routeApi` installs, as the
   * MCP's session, so a write carries the account's byline exactly as a tap does. Never HTTP to itself.
   */
  async function callRoute(method: string, path: string, body: unknown, session: BoardSession, req: IncomingMessage, credential: SettingsCredential) {
    const url = new URL(path, "http://board");
    const route = routes.find((r) => r.method === method && r.path.test(url.pathname));
    if (!route) throw new HttpError(404, `no such route ${method} ${url.pathname}`);
    return perRequest.run({ session, via: "mcp", credential }, () => handled(route, method, url.pathname.match(route.path)!, body, url, req));
  }
  const mcpAuth = opts.accounts && opts.adminUrl ? createMcpAuth(opts.accounts, opts.adminUrl) : undefined;
  /** The same dispatch with the bearer's own session (checked per request), for the tools' `callRoute`. */
  const sessions = new WeakMap<IncomingMessage, { session: BoardSession; credential: SettingsCredential }>();
  const mcp = mcpAuth && createMcp({ callRoute: (m, p, b, req) => { const s = sessions.get(req)!; return callRoute(m, p, b, s.session, req, s.credential); }, decide: (t, r, c) => opts.accounts!.mcpDecide(t, r, c), update: (t, r, to) => opts.accounts!.mcpUpdate(t, r, to), appSession: (t, r, app, role) => opts.accounts!.mcpAppSession(t, r, app, role), flows: () => opts.setupFlows?.flows ?? [], setupStates: async () => (await setupFlows?.states()) ?? [], pages: () => opts.views?.pages() ?? [], viewHtml: (id) => viewCall(() => opts.views!.html(id)),
    // An account route (onboarding's: hiring, a teammate's setup, the push test, the finish) as the MCP session's account, so each
    // keeps its one check (owner only, and the rest) and its one dispatch. The session carries only the account id: who it is
    // comes from the kernel's account list. Never HTTP to itself.
    accountRoute: async (method, path, body, req) => {
      const s = sessions.get(req)!;
      const url = new URL(path, "http://board");
      const a = accountRoutes.find((r) => r.method === method && r.path.test(url.pathname));
      if (!a) throw new HttpError(404, `no such route ${method} ${url.pathname}`);
      const account = (await opts.accounts!.names()).find((x) => x.id === s.session.accountId);
      if (!account) throw new HttpError(403, "this account has no board access");
      const who: AccountSession = { account: { ...account, role: "admin" }, session: { id: "mcp", expiresAt: "" }, ready: true, token: "" };
      return perRequest.run({ session: s.session, via: "mcp", credential: s.credential, req }, () => a.handle(url.pathname.match(a.path)!, body, who, String(req.headers.host ?? "").toLowerCase()));
    } });

  /** /mcp and its discovery document: bearer only (never a cookie), before the board's own request checks. */
  async function handleMcp(req: IncomingMessage, res: ServerResponse, url: URL) {
    const auth = mcpAuth!;
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!opts.allowedHosts.includes(host)) throw new HttpError(403, "unknown host");
    if (url.pathname === "/.well-known/oauth-protected-resource") return send(res, 200, JSON.stringify(auth.metadata()), "application/json");
    // A page in a browser (DNS rebinding, CSRF) carries an Origin that is not the board's own; a CLI carries none.
    const origin = req.headers.origin;
    if (origin && (origin === "null" || !URL.canParse(origin) || ![auth.board, new URL(auth.origin(req)).origin].includes(new URL(origin).origin))) throw new HttpError(403, "cross-origin");
    // Every 401 leaves one line (never the token): why, the kernel's own word if it gave one, and who asked.
    const unauthorized = (error?: string, why = "no bearer", code?: string) => {
      log.warn({ reason: why, ...(code ? { code } : {}), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 100) }, "/mcp answered 401");
      res.writeHead(401, { ...SECURITY_HEADERS, "content-type": "application/json", "cache-control": "no-store", "www-authenticate": auth.challenge(error) }).end(JSON.stringify({ error: error ?? "sign in" }));
    };
    const token = auth.bearer(req);
    if (!token) return unauthorized();
    if (req.method !== "POST") {
      res.writeHead(405, { ...SECURITY_HEADERS, allow: "POST" }).end();
      return;
    }
    const body = await readJson(req, 1_000_000);
    const calls = (Array.isArray(body) ? body : [body]) as { method?: string; params?: { name?: string } }[];
    const writes = calls.some((m) => m?.method === "tools/call" && (WRITE_TOOLS.has(String(m.params?.name)) || (opts.views?.pages() ?? []).some((p) => p.tools.includes(String(m.params?.name)))));
    let code: string | undefined;
    // The kernel restarts in every apply: a token it couldn't be asked about is not a token it refused. A 401 makes the client
    // sign the owner in again, a 503 makes it retry. Only the kernel being unavailable (no answer, a timeout, a 5xx) is a 503;
    // any other kernel answer is its verdict on this request.
    const checked = await auth.check(token, writes, (c) => (code = c)).then(
      (who) => ({ who }),
      (e: Error & { status?: number }) => {
        if (e.status !== undefined && e.status < 500) throw e;
        return { unavailable: String(e.message).slice(0, 100) };
      },
    );
    if ("unavailable" in checked) {
      log.warn({ err: checked.unavailable, userAgent: String(req.headers["user-agent"] ?? "").slice(0, 100) }, "/mcp answered 503: kernel unavailable");
      res.writeHead(503, { ...SECURITY_HEADERS, "content-type": "application/json", "cache-control": "no-store", "retry-after": "5" }).end(JSON.stringify({ error: "the kernel is restarting: retry" }));
      return;
    }
    const who = checked.who;
    if (!who) return unauthorized("invalid_token", "kernel refused", code);
    sessions.set(req, { session: who.session, credential: { mcp: { token, resource: auth.resource() } } });
    await mcp!(req, res, body, { token, resource: auth.resource(), origin: auth.board });
  }

  /** The build handover's one-time addresses (build-transfer.ts): the token is the credential, so no cookie and no bearer; the host as /mcp's. */
  async function handleFiles(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!opts.allowedHosts.includes(String(req.headers.host ?? "").toLowerCase())) throw new HttpError(403, "unknown host");
    // A page in a browser carries an Origin; curl carries none. Only a client outside the browser moves a folder here.
    if (req.headers.origin) throw new HttpError(403, "cross-origin");
    const t = url.pathname.slice("/mcp/files/".length);
    const gone = () => new HttpError(404, "this address was used, has expired or never existed: call build_kit for a new one");
    if (req.method !== "GET" && req.method !== "PUT") throw new HttpError(405, "GET or PUT");
    if (!(await transfers.live(t))) throw gone();
    if (req.method === "GET") {
      const archive = transfers.take(t) ?? (() => { throw gone(); })();
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "application/gzip", "content-length": archive.length, "cache-control": "no-store" }).end(archive);
      return;
    }
    if (!transfers.canPut(t)) throw gone();
    if (Number(req.headers["content-length"] ?? 0) > UPLOAD_LIMITS.gz) throw new HttpError(413, `over ${UPLOAD_LIMITS.gz >> 20} MB: leave out node_modules, dist and .git`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > UPLOAD_LIMITS.gz) throw new HttpError(413, `over ${UPLOAD_LIMITS.gz >> 20} MB: leave out node_modules, dist and .git`);
      chunks.push(c as Buffer);
    }
    let r;
    try { r = transfers.put(t, Buffer.concat(chunks)); } catch (e) { throw e instanceof TarRefused ? new HttpError(422, e.message) : e; }
    if (!r) throw gone();
    send(res, 200, JSON.stringify(r), "application/json");
  }

  /**
   * The owner's own Claude on an app (MCP app_session; docs/design/app-sessions.md): /mcp/apps/<app>/<path> goes through the
   * kernel to the gate, which checks the session's token (X-AidenHQ-App-Session) and decides. The token is the credential:
   * no cookie of the board's is read, and nothing here buffers or logs the request.
   */
  function handleAppSession(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!opts.allowedHosts.includes(String(req.headers.host ?? "").toLowerCase())) throw new HttpError(403, "unknown host");
    const m = /^\/mcp\/apps\/([a-z][a-z0-9-]{1,30})(\/.*)?$/.exec(url.pathname);
    if (!m) throw new HttpError(404, "not found");
    if (!req.headers["x-aidenhq-app-session"]) throw new HttpError(401, "send the app session's header: call app_session");
    if (!opts.kernel) throw new HttpError(503, "app sessions need the kernel");
    const k = new URL(opts.kernel.url);
    const headers = { ...req.headers, authorization: `Bearer ${opts.kernel.token}` };
    delete headers.host;
    const up = httpRequest({ host: k.hostname, port: Number(k.port) || 80, method: req.method, path: `/v1/app-session/${m[1]}${m[2] ?? "/"}${url.search}`, headers }, (r) => {
      // Never a page on the board's own origin: a sandbox (an opaque origin, no board cookie or API) beside the app's own CSP,
      // which the client drops when it serves the answer on the app's made-up origin.
      const headers: OutgoingHttpHeaders = { ...r.headers };
      headers["content-security-policy"] = [r.headers["content-security-policy"] ?? []].flat().concat("sandbox").join(", ");
      res.writeHead(r.statusCode ?? 502, headers);
      r.pipe(res);
      r.on("aborted", () => res.destroy());
    });
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    up.on("error", () => (res.headersSent ? res.destroy() : send(res, 503, JSON.stringify({ error: "the kernel isn't answering: retry" }), "application/json")));
    req.pipe(up);
  }

  const server = createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://board");
    } catch {
      return send(res, 400, "bad request", "text/plain");
    }
    if (url.pathname === "/healthz") return send(res, 200, "ok", "text/plain");
    if (mode === "internal") {
      try {
        // The monitoring module's routes (monitoring.ts): their own token, which opens nothing else.
        if (url.pathname === "/internal/metrics") {
          const token = monitoringToken();
          if (!token || !bearerMatches(req.headers.authorization, token)) throw new HttpError(401, "unauthorized");
          if (!String(req.headers.host ?? "") || !opts.allowedHosts.includes(String(req.headers.host).toLowerCase())) throw new HttpError(403, "unknown host");
          if (req.method !== "GET") throw new HttpError(405, "method not allowed");
          return send(res, 200, await metricsText(records, opts.timezone), "text/plain; version=0.0.4; charset=utf-8");
        }
        // Only the board's internal token.
        const token = opts.internalToken;
        if (!token || !bearerMatches(req.headers.authorization, token)) throw new HttpError(401, "unauthorized");
        if (!String(req.headers.host ?? "") || !opts.allowedHosts.includes(String(req.headers.host).toLowerCase())) throw new HttpError(403, "unknown host");
        await handleInternal(req, res, url, internal);
      } catch (err) {
        const status = statusOf(err);
        if (status >= 500 || status === 401) log[status === 401 ? "warn" : "error"]({ err: String((err as Error).message ?? err).slice(0, 500), path: loggedPath(url.pathname) }, "internal request failed");
        if (!res.headersSent) send(res, status, JSON.stringify({ error: messageOf(err) }), "application/json");
      }
      return;
    }
    // The owner's MCP: its own checks (host, origin, bearer), before the board's cookie-based ones; its folders' addresses too.
    if (mcp && (url.pathname === "/mcp" || url.pathname === "/.well-known/oauth-protected-resource" || url.pathname.startsWith("/mcp/files/") || url.pathname.startsWith("/mcp/apps/"))) {
      try {
        await (url.pathname.startsWith("/mcp/files/") ? handleFiles(req, res, url) : url.pathname.startsWith("/mcp/apps/") ? handleAppSession(req, res, url) : handleMcp(req, res, url));
      } catch (err) {
        const status = statusOf(err);
        if (status >= 500) log.error({ err: String((err as Error).message ?? err).slice(0, 500), path: loggedPath(url.pathname) }, "request failed");
        if (!res.headersSent) send(res, status, JSON.stringify({ error: messageOf(err) }), "application/json");
      }
      return;
    }
    // A session's page and its requests carry a signed path, not the board's cookie or header (sessions.ts checks the Host itself).
    const rejected = terminals && isSessionPath(url.pathname) ? undefined : checkRequest(req, opts.allowedHosts);
    if (rejected) {
      log.warn({ method: req.method, path: loggedPath(url.pathname), reason: rejected }, "request rejected");
      return send(res, 403, JSON.stringify({ error: rejected }), "application/json");
    }
    // Local mode (the kernel's sign-in is on localhost): a page opened at 127.0.0.1 moves to localhost first. Sign-in
    // crosses to the kernel's localhost origin and back, and a 127.0.0.1 board bookmarked before that dead-ends there.
    const host = String(req.headers.host ?? "").toLowerCase(), local = host.replace(/^127\.0\.0\.1/, "localhost");
    if (opts.mode === "lan" && (req.method === "GET" || req.method === "HEAD") && req.headers["sec-fetch-mode"] === "navigate" && local !== host && opts.allowedHosts.includes(local) && opts.adminUrl && new URL(opts.adminUrl).hostname === "localhost") {
      res.writeHead(308, { location: `http://${local}${req.url ?? "/"}`, "cache-control": "no-store" }).end();
      return;
    }
    try {
      // The listed connections' sign-ins are read live (kept five seconds) before a path that may be theirs is routed.
      if (url.pathname.startsWith("/connections/") || url.pathname.startsWith("/api/sign-ins/") || url.pathname === "/api/settings/connections") await liveSignIns();
      if (terminals && isSessionPath(url.pathname)) await terminals.http(req, res, url);
      else if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
      // The kernel's handoff (kernel-auth.ts): the board's own session, on its own origin.
      else if (url.pathname === "/auth/start" && req.method === "GET" && opts.accounts) opts.accounts.start(req, res);
      else if (url.pathname === "/auth/handoff" && req.method === "GET" && opts.accounts) await opts.accounts.finish(req, res, url);
      else if (isConnect(url.pathname) && !(await adminSignedIn(req))) throw new HttpError(403, "sign in as an admin to connect accounts");
      else if (url.pathname.startsWith("/connect/") && req.method === "GET") connectLink(res, url.pathname.slice("/connect/".length));
      else if (url.pathname.startsWith("/google/") && req.method === "GET") await handleGoogle(req, res, url);
      else if (signInFor(url.pathname) && req.method === "GET") await handleSignIn(req, res, url, signInFor(url.pathname)!);
      else if (req.method === "GET" || req.method === "HEAD") await serveStatic(req, res, url.pathname);
      else throw new HttpError(405, "method not allowed");
    } catch (err) {
      const status = statusOf(err);
      if (status >= 500) log.error({ err: String((err as Error).message ?? err).slice(0, 500), path: loggedPath(url.pathname) }, "request failed");
      if (!res.headersSent) send(res, status, JSON.stringify({ error: messageOf(err), ...(err instanceof HttpError && err.errors ? { errors: err.errors } : {}), ...(err instanceof HttpError && err.redo ? { redo: err.redo } : {}), ...(err instanceof HttpError && err.retryAfter !== undefined ? { retry_after_s: err.retryAfter } : {}), ...(err instanceof ViewConflict ? { current: err.current } : {}) }), "application/json", "no-store", err instanceof HttpError && err.retryAfter !== undefined ? { "retry-after": String(err.retryAfter) } : undefined);
    }
  });
  // A session's terminal and phone UI speak WebSocket: the same sign-in, origin and creator checks as its HTTP (sessions.ts).
  server.on("upgrade", (req, socket, head) => {
    const refuse = (status: number, why: string) => void socket.end(`HTTP/1.1 ${status} ${why}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://board");
    } catch {
      return refuse(400, "Bad Request");
    }
    if (!terminals || mode === "internal" || !isSessionPath(url.pathname)) return refuse(404, "Not Found");
    void terminals.upgrade(req, socket, head, url).catch((err) => refuse(err instanceof SessionError ? err.status : 502, "Refused"));
  });
  return Object.assign(server, { sweep, suggestRecipes: () => suggestRecipes().then(() => {}), library });
}

/** ops/setup.sh's welcome chat (the operator's key): written as the owner, and never an approver. */
const statusOf = (err: unknown) => (err instanceof HttpError || err instanceof SessionError || err instanceof AccountError ? err.status : err instanceof BadRequest ? 400 : err instanceof PaperclipError ? (err.status === 404 || err.status === 503 ? err.status : 502) : 500);
/** What the owner reads of an error: Paperclip restarting during an apply is one plain sentence, never the request's method, path and status. */
const messageOf = (err: unknown) => (err instanceof PaperclipError && err.status === 503 ? "AidenHQ is applying a change; give it a few seconds and try again." : (err as Error).message ?? "error");

/** A percent-decoded path part; a malformed escape is the caller's 400, not a thrown URIError. */
function dec(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, "bad request");
  }
}

function keyMatches(header: string | string[] | undefined, key: string): boolean {
  const given = Buffer.from(typeof header === "string" ? header : "");
  const want = Buffer.from(key);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The monitoring module's scrape and webhook token (modules/monitoring), read fresh; "" when the module is off. */
function monitoringToken(): string {
  try {
    return readFileSync(process.env.MONITORING_TOKEN_FILE ?? "/run/secrets/monitoring_token", "utf8").trim();
  } catch {
    return "";
  }
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(/^Bearer (.+)$/.exec(String(header ?? ""))?.[1] ?? "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

const ConnName = z.string().regex(/^[a-z][a-z0-9_]{1,30}$/, "a name is 2 to 31 lower-case letters, digits and underscores, starting with a letter");
/** The kernel's guide limit (parseDef): over it the docs are not dropped, the save is refused, so the form states the same limit. */
const GUIDE_MAX = 20_000;
/** A connection the connector serves: a form's name, or a compiled one's (a local module's `upstream:` may use `_`, or start with a digit). */
const RouteName = z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,62}$/, "that isn't a connection name");
const DraftAuthSchema = z.object({ mode: z.enum(["oauth", "header", "none"]), header: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).optional(), value: z.string().max(8000).optional(), client_id: z.string().max(500).optional(), client_secret: z.string().max(2000).optional() }).strict();
const ConnUrl = z.string().max(2000).refine((u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } }, "that isn't a web address");
const TestSchema = z.object({ name: ConnName, kind: z.enum(["mcp", "http"]), url: ConnUrl, auth: DraftAuthSchema, test_path: z.string().max(500).optional() }).strict();
const ClassSchema = z.enum(["read", "write", "destructive"]);
const SaveSchema = z.object({
  name: ConnName,
  label: z.string().max(80).optional(),
  kind: z.enum(["mcp", "http"]),
  url: ConnUrl,
  auth: DraftAuthSchema,
  tools: z.array(z.object({ name: z.string().max(200), class: ClassSchema, on: z.boolean() }).strict()).max(1000),
  guide: z.string().max(GUIDE_MAX).optional(),
  review_all: z.boolean().optional(),
  grants: z.record(z.string().max(100), z.object({ access: z.enum(["read", "write"]), destructive: z.array(z.string().max(200)).max(1000).optional() }).strict()),
  revision: z.number().int().optional(),
}).strict();

/** propose_module's body: the kernel checks every field again (kernel/src/module-proposal.ts); this only keeps the shape. */
const ProposeSchema = z.object({ name: z.string().max(60), base: z.string().max(64), upload: z.string().max(100), app_base: z.string().max(64).optional(), plan: z.string().max(20_000) }).strict();

/** A sent folder as propose_module's files: `module/…` the module's, `app/…` its app's repository; text only. */
function proposalFiles(sent: { path: string; data: Buffer }[]): { files: Record<string, string>; app_files?: Record<string, string> } {
  const text = new TextDecoder("utf-8", { fatal: true });
  const files: Record<string, string> = {}, app: Record<string, string> = {};
  for (const f of sent) {
    const [top, ...rest] = f.path.split("/");
    const into = top === "module" ? files : top === "app" ? app : undefined;
    if (!into || !rest.length) throw new HttpError(422, `${f.path.slice(0, 120)}: the folder holds module/ and, for an app, app/ only`);
    try { into[rest.join("/")] = text.decode(f.data); } catch { throw new HttpError(422, `${f.path.slice(0, 120)}: text only (a binary file can't be proposed)`); }
  }
  return { files, ...(Object.keys(app).length ? { app_files: app } : {}) };
}
function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequest(r.error.issues.map((i) => (i.path.join(".") === "guide" && i.code === "too_big" ? `guide: the pasted docs are over ${GUIDE_MAX.toLocaleString("en-US")} characters; shorten them` : `${i.path.join(".") || "body"}: ${i.message}`)).join("; "));
  return r.data;
}

async function readJson(req: IncomingMessage, max = 256_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("invalid JSON");
  }
}

/** A failed sign-in: back to its Connect dialog on Settings, Connections, which shows why and Try again (kept short: it rides in a header). */
function signInFailed(res: ServerResponse, id: string, message: string, redo?: Redo, target = "") {
  const why = message.length > 400 ? `${message.slice(0, 399)}…` : message;
  const step = redo ? `&redo=${encodeURIComponent(redo.step)}&redolink=${encodeURIComponent(redo.link)}` : "";
  res.writeHead(302, { ...SECURITY_HEADERS, location: `/#/settings/connections?connect=${id}${target}&error=${encodeURIComponent(why)}${step}`, "cache-control": "no-store" }).end();
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, cache = "no-store", headers: Record<string, string> = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": cache, ...headers });
  res.end(body);
}

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);
/** The encoding the browser takes, for a body worth compressing (text over 1 KB). */
function encodingFor(req: IncomingMessage, type: string, size: number): "br" | "gzip" | null {
  if (size < 1024 || !/^(text\/|application\/(json|javascript|manifest))/.test(type)) return null;
  const accepts = String(req.headers["accept-encoding"] ?? "");
  return /\bbr\b/.test(accepts) ? "br" : /\bgzip\b/.test(accepts) ? "gzip" : null;
}
/** Fast settings: API answers are compressed on every request; static files once each (staticCompressed). */
const compress = (body: Buffer, enc: "br" | "gzip") => (enc === "br" ? brotli(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipped(body, { level: 6 }));

/** `send`, compressed when the browser takes it: the chat and task JSON shrink to about a fifth. */
async function sendCompressed(req: IncomingMessage, res: ServerResponse, status: number, body: string | Buffer, type: string, cache = "no-store", encoded?: (enc: "br" | "gzip") => Promise<Buffer>) {
  const raw = typeof body === "string" ? Buffer.from(body) : body;
  const enc = encodingFor(req, type, raw.length);
  const headers = { ...SECURITY_HEADERS, ...(type.startsWith("text/html") ? { "content-security-policy": pageCsp(req) } : {}), "content-type": type, "cache-control": cache };
  if (!enc) return void res.writeHead(status, headers).end(raw);
  const out = await (encoded ?? ((e) => compress(raw, e)))(enc);
  res.writeHead(status, { ...headers, "content-encoding": enc, vary: "accept-encoding" });
  res.end(out);
}

/** The page may frame its own host name on any port: the Primer module door, at the board's host on its own port (the Studio's Plan pane). */
function pageCsp(req: IncomingMessage) {
  const host = new URL(`http://${String(req.headers.host ?? "localhost")}`).hostname;
  return SECURITY_HEADERS["content-security-policy"]!.replace("frame-ancestors", `frame-src 'self' ${host}:*; frame-ancestors`);
}

/** Each built file's compressed copies, made on first request (a deploy restarts the board, so they never go stale). */
const staticCompressed = new Map<string, Promise<Buffer>>();


const PR_URL = z.string().max(300).regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d{1,9}\/?$/, "a pull request link, like https://github.com/acme/payments/pull/42");
/** A card's decision on the board: against the digest it showed; a reason only with a reject. */
const DecideSchema = z.object({ digest: z.string().min(1).max(200), decision: z.enum(["approve", "reject"]), reason: z.string().max(500).optional() }).strict();
/** A module view's tool call: the tool and its arguments; the module, connection and view come from the page. */
const ViewCallSchema = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), arguments: z.record(z.string(), z.unknown()).optional() }).strict();
