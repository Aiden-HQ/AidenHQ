import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, type Session } from "./api";
import { ErrorBoundary } from "./ErrorBoundary";
import { SettingsView } from "./Settings";
import { isCategory, type Category } from "./settings-layout";
import { clearCache, load, peek, setAccount, subscribe as cacheSubscribe } from "./cache";
import { useEvents } from "./events";
import type { C, Of } from "./kernel";
import type { AgentTab } from "./AgentPage";
import type { ModuleTab } from "./ModulePage";
import { QUERIES, VIEW_CHUNKS, hashPath, landsOnBoard, useQuery } from "./queries";
import { HomeView } from "./Home";
import { AskAiden, closeAsk, toggleAsk } from "./AskAiden";
import { PoweredBy } from "./components";
import { ReconnectBanner } from "./ReconnectBanner";
import { TaskPage } from "./Drawer";
import { SetupFlow } from "./SetupFlow";
import { Markdown, setSlackTeams } from "./markdown";
import type { Board } from "./types";
import { setTimeFormat, useMedia } from "./util";
import { BottomBar, Palette, PhoneSub, SubNav, TopNav, hrefOf, reconnectLine, type NavView } from "./Shell";
import { TasksPage, TasksTabs, keepTab } from "./Tasks";
import { useTasks } from "./tasks-state";
import { dayOf } from "./own-tasks";
import { Icon } from "./ui/icons";
import { setBoardTimezone } from "./ui/TaskState";
import "./shell.css";

// Pages off the first screen load as their own chunks (warmed on hover and when the browser is idle: queries.ts).
const CostsView = lazy(() => VIEW_CHUNKS.costs().then((m) => ({ default: m.CostsView })));
const FlowView = lazy(() => VIEW_CHUNKS.flow().then((m) => ({ default: m.FlowView })));
const CrewView = lazy(() => VIEW_CHUNKS.agents().then((m) => ({ default: m.CrewView })));
const LibraryView = lazy(() => VIEW_CHUNKS.library().then((m) => ({ default: m.LibraryView })));
const ScheduledView = lazy(() => VIEW_CHUNKS.scheduled().then((m) => ({ default: m.ScheduledView })));
const ModulesView = lazy(() => VIEW_CHUNKS.modules().then((m) => ({ default: m.ModulesView })));
const AgentPage = lazy(() => VIEW_CHUNKS.agentPage().then((m) => ({ default: m.AgentPage })));
const ModulePage = lazy(() => VIEW_CHUNKS.modulePage().then((m) => ({ default: m.ModulePage })));
const RunPage = lazy(() => VIEW_CHUNKS.run().then((m) => ({ default: m.RunPage })));
const ModuleView = lazy(() => VIEW_CHUNKS.moduleView().then((m) => ({ default: m.ModuleView })));
const DesignView = lazy(() => VIEW_CHUNKS.design().then((m) => ({ default: m.DesignView })));
const TeamView = lazy(() => VIEW_CHUNKS.teammates().then((m) => ({ default: m.TeamView })));
const TeammateView = lazy(() => VIEW_CHUNKS.teammate().then((m) => ({ default: m.TeammateView })));
const HireView = lazy(() => VIEW_CHUNKS.hire().then((m) => ({ default: m.Hire })));
const DecisionsView = lazy(() => VIEW_CHUNKS.decisions().then((m) => ({ default: m.DecisionsView })));
/** A page's place while its code arrives (rarely seen: it is warmed early). No spinner: the page paints in a moment. */
const PageLoading = () => <main className="page wide" aria-busy="true" />;

export type Route =
  | { kind: "home"; /** One approval card (#/approvals/<id>), opened in Home's pane. */ card?: string }
  | { kind: "tasks"; /** The view a link names (#/tasks?view=mine|delegated|all). */ view?: TasksView; /** You're waiting on's "View all": #/tasks?show=waiting (the waiting-on label). */ show?: "waiting" }
  | { kind: "scheduled" }
  | { kind: "teammates" }
  | { kind: "teammate"; key: string; chat?: string; /** Pre-fills the composer (#/agents/<key>?text=…). */ text?: string }
  | { kind: "agents" }
  | { kind: "agent"; key: string; tab: AgentTab }
  /** Hiring (#/agents/hire): `setup` opens that teammate's setup (a ref), `install` a module id's. */
  | { kind: "hire"; setup?: string; install?: string }
  | { kind: "modules" }
  | { kind: "module"; name: string; tab: ModuleTab }
  /** The Library (#/agents/library); `entry` opens that entry's install dialog. */
  | { kind: "library"; entry?: string }
  | { kind: "costs" }
  | { kind: "flow" }
  | { kind: "decisions" }
  | { kind: "page"; id: string; sub?: string }
  | { kind: "connections"; add?: true }
  | { kind: "settings"; cat: Category | null }
  | { kind: "design" }
  | { kind: "sign-in" }
  | { kind: "consent" }
  | { kind: "task"; ref: string; focus?: string }
  | { kind: "run"; id: string }
  | { kind: "brief" }
  | { kind: "help" }
  /** `back`: where Done returns (#/connections/setup/<module>?return=library:<entry> from the Library's "Connect first"). */
  | { kind: "setup"; module: string; change?: boolean; path?: "advanced"; back?: string };
type TasksView = "mine" | "delegated" | "all";

/** An address's path and its query (after the first `?`, still encoded). */
const splitQuery = (h: string): [string, string] => {
  const i = h.indexOf("?");
  return i < 0 ? [h, ""] : [h.slice(0, i), h.slice(i + 1)];
};

/**
 * The addresses this port moved (the path after `#/` → where it lives now), first match wins; the query rides along unless
 * the row drops it. `#/t/`, `#/approvals/` and `#/r/` never move: agents' messages link them.
 */
export const MOVED: { from: RegExp; to: (m: RegExpExecArray) => string; dropQuery?: true }[] = [
  { from: /^team\/agents\/([a-z0-9-]+)(\/[a-z]+)?$/, to: (m) => `agents/all/${m[1]}${m[2] ?? ""}` },
  { from: /^team\/agents$/, to: () => "agents/all" },
  { from: /^team(\/.*)?$/, to: (m) => `agents${m[1] ?? ""}` },
  { from: /^(?:insight|tasks)\/(costs|flow|decisions)(\/[a-z]+)?$/, to: (m) => `agents/${m[1]}${m[2] ?? ""}` },
  { from: /^fleet\/library$/, to: () => "agents/library" },
  { from: /^settings\/connections(\/add)?$/, to: (m) => `connections${m[1] ?? ""}` },
  { from: /^setup\/([a-z0-9-]{1,63})$/, to: (m) => `connections/setup/${m[1]}` },
  { from: /^tasks\/sessions(?:\/[A-Za-z0-9-]{1,40})?$/, to: () => "agents", dropQuery: true },
  { from: /^apps(?:\/.*)?$/, to: () => "agents", dropQuery: true },
];

/** Where a moved address (the hash after `#/`) lives now, or null when it hasn't moved. */
export function movedTo(h: string): string | null {
  const [path, query] = splitQuery(h);
  for (const row of MOVED) {
    const m = row.from.exec(path);
    if (m) return `${row.to(m)}${query && !row.dropQuery ? `?${query}` : ""}`;
  }
  return null;
}

const AGENT_TABS = "overview|activity|handbook|settings";
/** The Agents door's own pages, which a teammate's key can never be. */
const AGENT_PAGES = "all|hire|modules|library|costs|flow|decisions|m";
const KEY = "[a-z0-9-]+";
const isTasksView = (v: string | null): v is TasksView => v === "mine" || v === "delegated" || v === "all";

export function parseRoute(): Route {
  let h = hashPath();
  const moved = movedTo(h);
  if (moved !== null) {
    history.replaceState(null, "", `#/${moved}`);
    h = hashPath();
  }
  const [path, query] = splitQuery(h);
  const params = new URLSearchParams(query);
  // #/t/PEN-12 opens a task; #/t/PEN-12/PEN-15 opens it on the agent working in PEN-15.
  if (path.startsWith("t/")) {
    const [ref = "", focus] = path.slice(2).split("/");
    return { kind: "task", ref, ...(focus ? { focus } : {}) };
  }
  // #/r/<run id> opens a run's trace.
  if (/^r\/(j-[0-9a-f]{16}|[0-9a-f-]{36})$/.test(path)) return { kind: "run", id: path.slice(2) };
  // #/approvals/<id>: Home, with that card's pane open.
  const card = /^approvals\/(k-[0-9a-f]{16}|[0-9a-f-]{36})$/.exec(path);
  if (card) return { kind: "home", card: card[1]! };
  if (path === "tasks") {
    const view = params.get("view");
    return { kind: "tasks", ...(isTasksView(view) ? { view } : {}), ...(params.get("show") === "waiting" ? { show: "waiting" as const } : {}) };
  }
  if (path === "tasks/scheduled") return { kind: "scheduled" };
  if (path === "agents") return { kind: "teammates" };
  if (path === "agents/all") return { kind: "agents" };
  const agent = new RegExp(`^agents/all/(${KEY})(?:/(${AGENT_TABS}))?$`).exec(path);
  if (agent) return { kind: "agent", key: agent[1]!, tab: (agent[2] as AgentTab | undefined) ?? "overview" };
  if (path === "agents/hire") {
    const v = (k: string, re: RegExp) => (re.test(params.get(k) ?? "") ? { [k]: params.get(k)! } : {});
    return { kind: "hire", ...v("setup", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?:[a-z0-9-]{1,63}$/), ...v("install", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?$/) };
  }
  if (path === "agents/modules") return { kind: "modules" };
  const mod = /^agents\/modules\/([a-z0-9-]+(?:@[a-z0-9-]+)?)(?:\/(overview|contents|settings|changes))?$/.exec(path);
  if (mod) return { kind: "module", name: mod[1]!, tab: (mod[2] as ModuleTab | undefined) ?? "overview" };
  if (path === "agents/library") {
    const entry = params.get("entry") ?? "";
    return { kind: "library", ...(/^[a-z0-9][a-z0-9-]{0,62}(@[a-z0-9][a-z0-9-]{0,62})?$/.test(entry) ? { entry } : {}) };
  }
  // Costs and Flow keep their own state after the path (a Flow tab, Costs' query).
  const report = /^agents\/(costs|flow|decisions)(?:\/[a-z]+)?$/.exec(path);
  if (report) return { kind: report[1] as "costs" | "flow" | "decisions" };
  // #/agents/m/<id>[/<sub>] opens a module's page (board.pages, ModuleView.tsx).
  const page = /^agents\/m\/([a-z][a-z0-9-]{0,30})(?:\/([\w./-]{1,220}))?$/.exec(path);
  if (page) return { kind: "page", id: page[1]!, ...(page[2] ? { sub: page[2] } : {}) };
  // #/agents/<key>[/c/<chat>][?text=…]: a teammate's page.
  const mate = new RegExp(`^agents/(?!(?:${AGENT_PAGES})(?:/|$))(${KEY})(?:/c/([A-Za-z0-9-]{1,40}))?$`).exec(path);
  if (mate) {
    const text = params.get("text") ?? undefined;
    return { kind: "teammate", key: mate[1]!, ...(mate[2] ? { chat: mate[2] } : {}), ...(text ? { text } : {}) };
  }
  // #/connections/add[?name=&kind=&url=&header=&guide=]: the Add connection form, prefilled (Aiden's link); never a secret.
  if (path === "connections") return { kind: "connections" };
  if (path === "connections/add") return { kind: "connections", add: true };
  const setup = /^connections\/setup\/([a-z0-9-]{1,63})$/.exec(path);
  if (setup) {
    const ret = params.get("return") ?? "";
    const back = ret === "scheduled" ? "#/tasks/scheduled" : /^library:[a-z0-9][a-z0-9@-]{0,126}$/.test(ret) ? `#/agents/library?entry=${encodeURIComponent(ret.slice(8))}` : undefined;
    return { kind: "setup", module: setup[1]!, ...(params.get("change") === "1" ? { change: true } : {}), ...(params.get("path") === "advanced" ? { path: "advanced" as const } : {}), ...(back ? { back } : {}) };
  }
  if (path === "settings" || path.startsWith("settings/")) {
    const cat = path.slice("settings/".length);
    return { kind: "settings", cat: isCategory(cat) ? cat : null };
  }
  if (path === "sign-in") return { kind: "sign-in" };
  if (path === "consent") return { kind: "consent" };
  if (path === "brief") return { kind: "brief" };
  if (path === "help") return { kind: "help" };
  if (path === "design") return { kind: "design" };
  return { kind: "home" };
}
const go = (hash: string) => {
  if (location.hash !== hash) location.hash = hash;
};

/** The page a route shows; "page" is a module's page (under Agents); "design" (#/design, the kit's catalogue) has no door. */
export type View = NavView | "page" | "design";
/** The phone's top bar title for each page. */
const TITLES: Record<View, string> = { home: "Home", tasks: "Tasks", scheduled: "Scheduled", teammates: "Agents", agents: "All agents", hire: "Hire", modules: "Modules", library: "Library", costs: "Costs", flow: "Flow", decisions: "Decisions", page: "Agents", connections: "Connections", settings: "Settings", design: "Design" };
/** The page under a route; null for an overlay (a task, a run, the brief, help, a setup flow), which keeps the page under it. */
export function viewOf(r: Route): View | null {
  switch (r.kind) {
    case "home":
    case "tasks":
    case "scheduled":
    case "teammates":
    case "agents":
    case "hire":
    case "modules":
    case "library":
    case "costs":
    case "flow":
    case "decisions":
    case "page":
    case "connections":
    case "settings":
    case "design":
      return r.kind;
    case "teammate":
      return "teammates";
    case "agent":
      return "agents";
    case "module":
      return "modules";
    default:
      return null;
  }
}

interface Toast {
  id: number;
  text: string;
  /** Sliding out (shell.css .toast.leaving), removed a moment later. */
  leaving?: boolean;
  action?: { label: string; run: () => void };
}

/** A cached board from before Agent work (no `work`) waits for the first read instead of painting. */
const fresh = (b: Board | undefined) => (b && Array.isArray(b.work) ? b : undefined);
/** The board this device last saw (cache.ts), with its Slack hosts set for links. */
function cachedBoard(): Board | undefined {
  const b = fresh(peek<Board>("board")?.data);
  if (b) setSlackTeams(b.slackTeams ?? {});
  return b;
}

/** `f`, run once a burst of calls has been quiet for `ms`. */
function useSettled(f: () => unknown, ms = 2_000) {
  const ref = useRef(f);
  ref.current = f;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void ref.current(), ms);
  }, [ms]);
}

type SessionView = Of<typeof C.SessionView>;
/** The kernel's session as the pages not yet on the kernel API read it (Home's greeting, Settings, Hire). */
const asSession = (s: SessionView): Session => ({ mode: "lan", account: { id: s.user, email: "", name: s.name, role: s.role === "owner" ? "admin" : "user", owner: s.role === "owner" }, signInConnect: true });
/** Not signed in: either client's SignInRequired (api.ts, kernel.ts), matched by message as cache.ts does. */
const signedOut = (e: unknown) => e instanceof Error && e.message === "sign in";

export function App() {
  // The device's last board (main.tsx adopted its account) paints at once; /api/board, already on its way, replaces it.
  const [board, setBoard] = useState<Board | null>(() => cachedBoard() ?? null);
  // Every view's state words read times in the board's timezone (ui/TaskState.tsx).
  setBoardTimezone(board?.timezone);
  setTimeFormat(board?.timeFormat);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route>(parseRoute);
  const signInNeeded = useCallback(() => setNeedsSignIn(true), []);
  const sessionQ = useQuery(QUERIES.session, signInNeeded);
  // Held in state: adopting the account (setAccount below) can clear the cache entry it came from.
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => void (sessionQ.data && setSession(asSession(sessionQ.data))), [sessionQ.data]);
  // Home's badge: the one Home entry Home itself reads (one event, one server build), refetched on Home's events.
  const homeQ = useQuery(QUERIES.home, signInNeeded);
  // Events come in bursts (an agent's every step): one read after they settle.
  useEvents(["home", "approvals", "tasks"], useSettled(homeQ.reload));
  const needsCount = homeQ.data?.greeting.needs ?? 0;
  // The Agents door's live dot and today's spend.
  const boardQ = useQuery(QUERIES.board, signInNeeded);
  const reconnectQ = useQuery(QUERIES.reconnect, signInNeeded);
  useEvents(["connections"], reconnectQ.reload);
  const [view, setViewState] = useState<View>(() => viewOf(route) ?? "home");
  const viewRef = useRef(view);
  viewRef.current = view;
  /** The last address that wasn't an overlay: closing a task, a run, the brief or help goes back there (never history.back(),
   * which would leave the board when the overlay came from a Telegram or Slack link). */
  const underHash = useRef(viewOf(route) ? location.hash || "#/" : "#/");
  const closeOverlay = useCallback(() => go(underHash.current), []);
  /** The page under an overlay: the last route that is a page, so a task opened from a teammate's chat keeps that chat mounted. */
  const pageRef = useRef<Route>(viewOf(route) ? route : { kind: "home" });
  if (viewOf(route)) pageRef.current = route;
  const page = pageRef.current;
  /** When the board was last asked for (the timer below); opening Tasks asks again when that is over 10s ago. */
  const boardAt = useRef(Date.now());
  /** Shows view `v` (and `next`, the route that led there, in the same commit, so no in-between page is drawn). */
  const setView = useCallback((v: View, next?: Route) => {
    const commit = () => {
      if (next) setRoute(next);
      setViewState(v);
    };
    // A new page cross-fades in (the View Transitions API, where the browser has it; never with reduced motion).
    if (v !== viewRef.current && document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      viewRef.current = v;
      document.startViewTransition(() => flushSync(commit));
    } else commit();
  }, []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  // The palette's New task: Tasks opens its dialog and clears this.
  const [creating, setCreating] = useState(false);
  const mobile = useMedia("(max-width: 860px)");
  const [palette, setPalette] = useState(false);
  const closePalette = useCallback(() => setPalette(false), []);
  const newTask = useCallback(() => (go("#/tasks"), setCreating(true)), []);
  // ⌘K / Ctrl K opens the palette and ⌘J / Ctrl J toggles Ask Aiden, from anywhere, typing included.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "k") (e.preventDefault(), setPalette((o) => !o));
      if (k === "j") (e.preventDefault(), toggleAsk());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const toast = useCallback((text: string, action?: Toast["action"]) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, action }]);
    setTimeout(() => {
      setToasts((t) => t.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 160);
    }, action ? 7000 : 3500);
  }, []);
  // Tasks' board and writes: the Tasks page, the task page and Home's "Your day" read the one copy.
  const tasks = useTasks(toast, signInNeeded);

  const loaded = useRef(!!board); // a board is on hand (cached or read)
  const seq = useRef(0); // only the latest board request counts (an old 401 must not undo a sign-in)
  const refresh = useCallback(async () => {
    const n = ++seq.current;
    try {
      // The first call shares the boot preload; later ones (after a change) fetch again once any running one lands.
      const b = await load(QUERIES.board.key, api.board, true, n > 1);
      if (n !== seq.current) return;
      setSlackTeams(b.slackTeams ?? {});
      setBoard(b);
      loaded.current = true;
      setError("");
      setNeedsSignIn(false);
    } catch (e) {
      if (n !== seq.current) return;
      if (signedOut(e)) (clearCache(), setNeedsSignIn(true));
      else setError((e as Error).message);
    }
  }, []);
  // The cache (cache.ts) belongs to the signed-in account; with one, the last board paints at once while /api/board loads.
  useEffect(() => {
    if (!session) return;
    setNeedsSignIn(false);
    const admin = session.account?.role === "admin";
    setAccount(admin ? session.account!.id : null);
    const cached = admin ? fresh(peek<Board>("board")?.data) : undefined;
    if (!cached) return;
    setSlackTeams(cached.slackTeams ?? {});
    setBoard((b) => b ?? cached);
  }, [session]);

  // A stale answer's retry (cache.ts) lands in the cache, not through refresh(): paint it unless an edit is being held.
  useEffect(() => cacheSubscribe("board", () => {
    const b = fresh(peek<Board>("board")?.data);
    if (!b || (b as { stale?: unknown }).stale === true) return;
    setBoard(b);
  }), []);
  // The board moves with tasks and agents; a sign-in finished (in the tab Connect opened) drops its banner.
  // Off Tasks only the door's live dot and spend read it.
  const boardEvent = useSettled(() => void refresh());
  useEvents(view === "tasks" ? ["tasks", "fleet", "connections"] : ["fleet"], boardEvent);
  useEffect(() => {
    if (view !== "tasks" || (loaded.current && Date.now() - boardAt.current < 10_000)) return;
    boardAt.current = Date.now();
    void refresh();
  }, [view, refresh]);

  useEffect(() => {
    // Tasks, or a first visit with nothing cached (the page waits for a board), needs the inventory now; any other landing paints the
    // cached board and reads it a few seconds later (its header only), so the page opened first gets the server.
    const first = landsOnBoard() || !loaded.current ? undefined : setTimeout(() => void refresh(), 3_000);
    if (!first) void refresh();
    const vis = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", vis);
    const hash = () => {
      const r = parseRoute();
      // A page's address shows that page; an overlay's keeps the page under it.
      const v = viewOf(r);
      if (v) {
        underHash.current = location.hash || "#/";
        setView(v, r);
      } else setRoute(r);
      // Below 1000px Ask Aiden is a full-screen sheet (shell.css): a link followed from it (a task, a run) shows at once.
      if (matchMedia("(max-width: 1000px)").matches) closeAsk();
    };
    hash();
    window.addEventListener("hashchange", hash);
    return () => {
      clearTimeout(first);
      document.removeEventListener("visibilitychange", vis);
      window.removeEventListener("hashchange", hash);
    };
  }, [refresh]);


  // The board's global keys; each page's own keys are its own (Tasks' map is task-keys.ts).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (palette) return;
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
      if (e.key === "Escape") {
        // A pane (Home's detail, Ask Aiden, the task page) already took this press.
        if (e.defaultPrevented) return;
        if (typing) return el.blur();
        if (!viewOf(route)) return closeOverlay();
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey || !viewOf(route)) return;
      if (e.key === "b") return go("#/brief");
      if (e.key === "?") return go("#/help");
      // On Tasks A assigns (task-keys.ts); elsewhere it opens Agents.
      if (e.key === "a" && view !== "tasks") return go("#/agents");
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---------------------------------------------------------------- render

  // A 401 or "totp" from any view means the session ended or changed: ask again which screen to show.
  useEffect(() => {
    if (needsSignIn) void load(QUERIES.session.key, QUERIES.session.fetch, false, true).then(() => setNeedsSignIn(false), () => {});
  }, [needsSignIn]);
  // Every hook runs before the early returns below (React needs the same hooks on every render).
  const pagesQ = useQuery(QUERIES.pages, signInNeeded);
  const rosterQ = useQuery(QUERIES.roster, signInNeeded);
  const pages = pagesQ.data?.pages ?? [];
  // Turning a module on or off adds or removes its page: the Agents door's Features follow the settings stream.
  useEvents(["settings"], pagesQ.reload);
  if (needsSignIn || route.kind === "sign-in" || route.kind === "consent") return <AuthPlaceholder consent={route.kind === "consent"} />;

  if (!board)
    return error ? (
      <div className="splash">Can't reach the board: {error}</div>
    ) : (
      <div className={`app boot${mobile ? " mobile" : ""}`} aria-busy="true" aria-label="Loading">
        {!mobile && <div className="topnav" />}
        <div className="app-main" />
      </div>
    );

  // Every section has its own address, so the hash and the page never disagree (a click on the page already shown is a no-op).
  const nav = (v: NavView) => go(hrefOf(v));
  // A settings category open on a phone takes the whole screen (back arrow to the list).
  const fullPhone = mobile && view === "settings" && route.kind === "settings" && route.cat !== null;
  const local = ["localhost", "127.0.0.1"].includes(location.hostname); // a tunnel to 3121: the loopback sign-ins work
  const signInConnect = local || !!session?.signInConnect;
  // The teammates only: what every composer offers for @-mentions (hidden agents work through their teammate).
  // An assignee's seed is its definition key, the roster's `key`.
  const mateKeys = new Set((rosterQ.data?.roster ?? []).filter((a) => a.teammate).map((a) => a.key));
  const mates = board.assignees.filter((a) => mateKeys.has(a.seed));

  return (
    <div className={`app${mobile ? " mobile" : ""}`}>
      {!mobile && (
        <TopNav
          view={view}
          needs={needsCount}
          working={boardQ.data?.agentsActive ?? 0}
          onNav={nav}
          spend={boardQ.data?.spend}
          onPalette={() => setPalette(true)}
        />
      )}
      <div className="app-row">
      {!mobile && route.kind !== "teammate" && <SubNav view={view} onNav={nav} pages={pages} page={route.kind === "page" ? route.id : undefined} go={go} />}
      <div className="app-main">
      {mobile && (
        <header className="topbar" hidden={fullPhone}>
          <a className="brand" href="#/">
            <img src="/icon.png" alt="" />
          </a>
          <span className="topbar-title">{TITLES[view]}</span>
          <div className="topbar-tools">
            <button type="button" className="icon-btn" onClick={() => setPalette(true)} aria-label="Search and jump">
              <Icon name="search" size={20} />
            </button>
          </div>
        </header>
      )}
      {mobile && !fullPhone && <PhoneSub view={view} onNav={nav} />}

      {error && <div className="offline">Offline: {error}. Retrying…</div>}
      <ReconnectBanner can={{ signIn: signInConnect }} />


      <ErrorBoundary resetKey={`${view}:${JSON.stringify(route)}`}>
      {view === "home" && <HomeView card={page.kind === "home" ? page.card : undefined} name={session?.account?.name} onSignIn={signInNeeded} toast={toast} mobile={mobile} timezone={board.timezone} front={route.kind === "home"} day={tasks.board ? { ...dayOf(tasks.board), open: () => keepTab("mine") } : undefined} onDone={(id) => { const c = tasks.board?.buckets.today.find((x) => x.id === id); if (c) void tasks.actions.done(c); }} />}
      {view === "teammates" && page.kind === "teammate" && <Suspense fallback={<PageLoading />}><TeammateView key={page.key} agentKey={page.key} chat={page.chat} text={page.text} crew={mates} faces={board.assignees} prefix={board.prefix} go={go} onSignIn={signInNeeded} toast={toast} mobile={mobile} /></Suspense>}
      {view === "hire" && <Suspense fallback={<PageLoading />}><HireView key={page.kind === "hire" ? page.setup ?? page.install ?? "" : ""} setup={page.kind === "hire" ? page.setup : undefined} install={page.kind === "hire" ? page.install : undefined} owner={session?.account?.owner === true} onSignIn={signInNeeded} /></Suspense>}
      {view === "teammates" && page.kind !== "teammate" && <Suspense fallback={<PageLoading />}><TeamView go={go} onSignIn={signInNeeded} /></Suspense>}
      {view === "library" && <Suspense fallback={<PageLoading />}><LibraryView onSignIn={signInNeeded} entry={page.kind === "library" ? page.entry : undefined} /></Suspense>}
      {view === "scheduled" && (
        <>
          <header className={`page-tools tt-tools${mobile ? " phone" : ""}`}><div className="tt-row">{!mobile && <h1>Tasks</h1>}<TasksTabs tab="scheduled" /></div></header>
          <Suspense fallback={<PageLoading />}><ScheduledView onSignIn={signInNeeded} /></Suspense>
        </>
      )}
      {view === "decisions" && <Suspense fallback={<PageLoading />}><DecisionsView onSignIn={signInNeeded} /></Suspense>}
      {view === "settings" && <SettingsView cat={page.kind === "settings" ? page.cat : null} add={undefined} mobile={mobile} session={session} go={go} onSignIn={signInNeeded} can={{ signIn: signInConnect }} />}
      {view === "connections" && <SettingsView cat="connections" add={page.kind === "connections" ? page.add : undefined} mobile={mobile} session={session} go={go} onSignIn={signInNeeded} can={{ signIn: signInConnect }} />}
      {view === "modules" && page.kind !== "module" && <Suspense fallback={<PageLoading />}><ModulesView onSignIn={signInNeeded} can={{ signIn: signInConnect }} /></Suspense>}
      {view === "modules" && page.kind === "module" && <Suspense fallback={<PageLoading />}><ModulePage key={page.name} name={page.name} tab={page.tab} go={go} onSignIn={signInNeeded} can={{ signIn: signInConnect }} /></Suspense>}
      {view === "design" && <Suspense fallback={<PageLoading />}><DesignView /></Suspense>}
      {view === "page" && page.kind === "page" && <Suspense fallback={<PageLoading />}><ModuleView key={page.id} sub={page.sub} page={pages.find((p) => p.id === page.id)} onSignIn={signInNeeded} /></Suspense>}
      {view === "flow" && <Suspense fallback={<PageLoading />}><FlowView onSignIn={signInNeeded} /></Suspense>}
      {view === "costs" && <Suspense fallback={<PageLoading />}><CostsView onSignIn={signInNeeded} /></Suspense>}
      {view === "agents" && page.kind === "agent" && <Suspense fallback={<PageLoading />}><AgentPage key={page.key} agentKey={page.key} tab={page.tab} go={go} onSignIn={signInNeeded} /></Suspense>}
      {view === "agents" && page.kind !== "agent" && <Suspense fallback={<PageLoading />}><CrewView crew={board.assignees} onSignIn={signInNeeded} /></Suspense>}
      {view === "tasks" && tasks.board && <TasksPage t={tasks} mobile={mobile} toast={toast} view={page.kind === "tasks" ? page.view : undefined} show={page.kind === "tasks" ? page.show : undefined} create={creating} onCreate={() => setCreating(false)} />}
      </ErrorBoundary>

      <ErrorBoundary noun="panel" resetKey={`overlay:${JSON.stringify(route)}`}>
      {route.kind === "task" && <TaskPage key={route.ref} refId={route.ref} t={tasks} onClose={closeOverlay} toast={toast} mobile={mobile} />}
      {route.kind === "brief" && board.brief && (
        <div className="drawer-backdrop" onPointerDown={(e) => e.target === e.currentTarget && closeOverlay()}>
          <aside className="drawer brief" role="dialog" aria-label="Brief">
            <header className="drawer-head">
              <span className="ident">{board.brief.identifier}</span>
              <span className="spacer" />
              <button className="btn" onClick={() => void api.update(board.brief!.id, { status: "done" }).then(() => (closeOverlay(), refresh()), (e) => toast(`Couldn't update: ${(e as Error).message}`))}>
                Mark read
              </button>
              <button type="button" className="icon-btn" onClick={closeOverlay} aria-label="Close">
                ✕
              </button>
            </header>
            <div className="drawer-scroll">
              <Markdown text={board.brief.description} prefix={board.prefix} className="brief-md" />
            </div>
          </aside>
        </div>
      )}
      {route.kind === "run" && <Suspense fallback={null}><RunPage key={route.id} id={route.id} onClose={closeOverlay} onSignIn={signInNeeded} /></Suspense>}
      {route.kind === "help" && <Help onClose={closeOverlay} />}
      {route.kind === "setup" && <SetupFlow key={`${route.module}:${route.path ?? ""}`} module={route.module} change={route.change} path={route.path} onDone={route.back ? () => go(route.back!) : closeOverlay} onSignIn={signInNeeded} />}
      </ErrorBoundary>

      {mobile && !fullPhone && route.kind !== "task" && <BottomBar view={view} needs={needsCount} working={boardQ.data?.agentsActive ?? 0} onNav={nav} pages={pages} page={route.kind === "page" ? route.id : undefined} go={go} reconnect={reconnectLine((reconnectQ.data?.rows ?? []).map((r) => r.name))} onPalette={() => setPalette(true)} />}
      </div>
      <AskAiden mobile={mobile} go={go} onSignIn={signInNeeded} toast={toast} />
      </div>
      <Palette
        open={palette}
        onClose={closePalette}
        go={go}
        roster={rosterQ.data?.roster ?? []}
        onNewTask={newTask}
        tasks={[
          { id: "t-mine", kind: "Go to", label: "My tasks", icon: "tasks", run: () => go("#/tasks?view=mine") },
          { id: "t-work", kind: "Go to", label: "Delegated", icon: "tasks", run: () => go("#/tasks?view=delegated") },
          { id: "t-all", kind: "Go to", label: "All tasks", icon: "tasks", run: () => go("#/tasks?view=all") },
        ]}
      />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.leaving ? " leaving" : ""}`} role="status">
            <span>{t.text}</span>
            {t.action && (
              <button
                onClick={() => {
                  t.action!.run();
                  setToasts((x) => x.filter((y) => y.id !== t.id));
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** #/sign-in and #/consent until their pages are ported (Task 16); any 401 lands here too. */
function AuthPlaceholder({ consent }: { consent?: boolean }) {
  return (
    <div className="splash" role="main">
      {consent ? "An app is asking to use AidenHQ as you. The consent page is on its way." : "Sign in to AidenHQ to continue."}
    </div>
  );
}
function Help({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["⌘K", "Search and jump to any page, agent, chat or module"],
    ["j / k  ↓ ↑", "Select next / previous"],
    ["h / l  ← →", "Previous / next column"],
    ["Enter", "Open task"],
    ["e", "Done"],
    ["1 – 5", "All: move to New, Today, Tomorrow, Upcoming, Later. Mine: 1 Today, 2 Upcoming, 3 Later"],
    ["x", "Mine: dismiss (cancel; it stays in history)"],
    ["m", "Merge into another task"],
    ["J / K  ⇧↓ ⇧↑", "Move down / up in the column"],
    ["c", "New task, for you or someone in the crew (lands in New)"],
    ["/", "Search"],
    ["b", "Today's brief"],
    ["d", "Show recently done"],
    ["r", "Show recurring tasks"],
    ["a", "Tasks: assign the selected task to an agent, or back to you. Elsewhere: Agents"],
    ["⌘J", "Ask Aiden"],
    ["J / K, E, S", "On Home: move through Needs you, done, snooze"],
    ["⌘↵", "Send reply / save description"],
    ["Esc", "Close"],
  ];
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="help" role="dialog" aria-label="Keyboard shortcuts">
        <h2>Keyboard</h2>
        <dl>
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>
                <kbd>{k}</kbd>
              </dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <p className="muted small">In All, drag cards to rank them; Tomorrow moves into Today at the start of the next workday, below what's left over. Open a task to bring it back on a date or make it repeat.</p>
        <PoweredBy />
      </div>
    </div>
  );
}

/**
 * A new task: just a todo for you, or someone from the crew starts on it with your
 * instructions. Either way it's your task, in New.
 */
