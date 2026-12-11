import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ErrorBoundary } from "./ErrorBoundary";
import { SettingsView } from "./Settings";
import { Invite } from "./Invite";
import { PasswordReset } from "./PasswordReset";
import { Consent, SignIn } from "./SignIn";
import { isCategory, type Category } from "./settings-layout";
import { clearCache, clearSession, load, setAccount } from "./cache";
import { useEvents } from "./events";
import { FreshnessStrip } from "./FreshnessStrip";
import type { C, Of } from "./kernel";
import type { AgentTab } from "./AgentPage";
import type { ModuleTab } from "./ModulePage";
import { NATIVE_PAGES } from "./modules/apps-platform/data";
import { QUERIES, VIEW_CHUNKS, hashPath, useQuery, useHome } from "./queries";
import { HomeView } from "./Home";
import { BriefDrawer } from "./Brief";
import { bootedBuild, recheckBuild } from "./build-check";
import { AskAiden, closeAsk, openAsk, toggleAsk } from "./AskAiden";
import { PoweredBy } from "./components";
import { ConnectionsView } from "./Connections";
import { ReconnectBanner } from "./ReconnectBanner";
import { TaskPage } from "./Drawer";
import { SetupFlow } from "./SetupFlow";
import { setTimeFormat, useMedia } from "./util";
import { setAppHosts } from "./markdown";
import { BottomBar, Palette, PhoneSub, SubNav, TopNav, hrefOf, reconnectLine, type NavView } from "./Shell";
import { TasksPage, TasksTabs, keepTab } from "./Tasks";
import { useTasks } from "./tasks-state";
import { dayOf } from "./own-tasks";
import { Icon } from "./ui/icons";
import { Banner, Button, EmptyState } from "./ui";
import { accountApi } from "./kernel-account";
import { keepDeviceKey } from "./phone";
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
const AppsPage = lazy(() => VIEW_CHUNKS.appsPage().then((m) => ({ default: m.AppsPage })));
const TeamView = lazy(() => VIEW_CHUNKS.teammates().then((m) => ({ default: m.TeamView })));
const TeammateView = lazy(() => VIEW_CHUNKS.teammate().then((m) => ({ default: m.TeammateView })));
const HireView = lazy(() => VIEW_CHUNKS.hire().then((m) => ({ default: m.Hire })));
const DesignView = lazy(() => VIEW_CHUNKS.design().then((m) => ({ default: m.DesignView })));
const DecisionsView = lazy(() => VIEW_CHUNKS.decisions().then((m) => ({ default: m.DecisionsView })));
/** A page's place while its code arrives (rarely seen: it is warmed early). No spinner: the page paints in a moment. */
const PageLoading = () => <main className="page wide" aria-busy="true" />;

export type Route =
  | { kind: "home"; /** One approval card (#/approvals/<id>), opened in Home's pane. */ card?: string }
  | { kind: "tasks"; /** The view a link names (#/tasks?view=mine|delegated|planning|all). */ view?: TasksView; /** You're waiting on's "View all": #/tasks?show=waiting (the waiting-on label). */ show?: "waiting" }
  | { kind: "scheduled" }
  | { kind: "teammates" }
  | { kind: "teammate"; key: string; chat?: string; /** Pre-fills the composer (#/agents/t/<key>?text=…). */ text?: string }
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
  | { kind: "sign-in" }
  | { kind: "consent" }
  | { kind: "invite"; code: string }
  | { kind: "reset"; code: string }
  | { kind: "task"; ref: string; focus?: string }
  | { kind: "run"; id: string }
  | { kind: "brief" }
  | { kind: "help" }
  /** #/design: the design kit's catalogue (fixture text only). */
  | { kind: "design" }
  /** `back`: where Done returns (#/connections/setup/<module>?return=library:<entry> from the Library's "Connect first"). */
  | { kind: "setup"; module: string; back?: string };
type TasksView = "mine" | "delegated" | "planning" | "all";

/** An address's path and its query (after the first `?`, still encoded). */
const splitQuery = (h: string): [string, string] => {
  const i = h.indexOf("?");
  return i < 0 ? [h, ""] : [h.slice(0, i), h.slice(i + 1)];
};

/** The Agents door's own pages (a teammate lives under t/<key>, so its key can be any word). */
const AGENT_PAGES = "all|hire|modules|library|costs|flow|decisions|m|t";
/**
 * The addresses this port moved (the path after `#/` → where it lives now), first match wins; the query rides along unless
 * the row drops it. `#/t/`, `#/approvals/` and `#/r/` never move: agents' messages link them.
 */
export const MOVED: { from: RegExp; to: (m: RegExpExecArray, q: URLSearchParams) => string; dropQuery?: true }[] = [
  // The Apps page is a module page now (modules/apps-platform), with the Studio of an app and of a teammate being hired under it.
  { from: /^team\/hire\/([a-z0-9-]{1,64})$/, to: (m) => `agents/m/apps/hire/${m[1]}`, dropQuery: true },
  { from: /^apps$/, to: () => "agents/m/apps", dropQuery: true },
  { from: /^apps\/([a-z0-9-]{1,40})$/, to: (m) => `agents/m/apps/${m[1]}`, dropQuery: true },
  { from: /^team\/agents\/([a-z0-9-]+)(\/[a-z]+)?$/, to: (m) => `agents/all/${m[1]}${m[2] ?? ""}` },
  { from: /^team\/agents$/, to: () => "agents/all" },
  { from: new RegExp(`^team/(?!(?:agents|${AGENT_PAGES})(?:/|$))([a-z0-9-]+)(/c/[A-Za-z0-9-]{1,40})?$`), to: (m) => `agents/t/${m[1]}${m[2] ?? ""}` },
  { from: /^team(\/.*)?$/, to: (m) => `agents${m[1] ?? ""}` },
  // A teammate's page lived at #/agents/<key>; it is #/agents/t/<key> now, so no key can collide with a page name.
  { from: new RegExp(`^agents/(?!(?:${AGENT_PAGES})(?:/|$))([a-z0-9-]+)(/c/[A-Za-z0-9-]{1,40})?$`), to: (m) => `agents/t/${m[1]}${m[2] ?? ""}` },
  { from: /^(?:insight|tasks)\/(costs|flow|decisions)(\/[a-z]+)?$/, to: (m) => `agents/${m[1]}${m[2] ?? ""}` },
  { from: /^fleet\/library$/, to: () => "agents/library" },
  { from: /^settings\/connections(\/add)?$/, to: (m) => `connections${m[1] ?? ""}` },
  // The legacy Board's Code review page was #/reviews[/…]; saved bookmarks open its module page.
  { from: /^reviews(\/.*)?$/, to: (m) => `agents/m/code-review${m[1] ?? ""}` },
  { from: /^settings\/modules$/, to: () => "agents/modules" },
  { from: /^setup\/([a-z0-9-]{1,63})$/, to: (m) => `connections/setup/${m[1]}` },
  { from: /^tasks\/sessions(?:\/[A-Za-z0-9-]{1,40})?$/, to: () => "agents", dropQuery: true },
  { from: /^apps(?:\/.*)?$/, to: () => "agents", dropQuery: true },
  // Old links the legacy Board's pages answered: Settings > Agents, the one-word Board, Costs and Flow, Sessions, and a connection's Connect.
  { from: /^settings\/agents$/, to: () => "agents/all" },
  { from: /^board$/, to: () => "tasks" },
  { from: /^(costs|flow)(\/[a-z]+)?$/, to: (m) => `agents/${m[1]}${m[2] ?? ""}` },
  { from: /^sessions(?:\/.*)?$/, to: () => "agents", dropQuery: true },
  { from: /^connect\/([a-z0-9-]{1,63})$/, to: (m) => `connections?connect=${m[1]}` },
  // The old Ask link (#/c/?text=…) opens Ask Aiden with that text (parseRoute does it) and lands on Home; ?to=… was the team.
  { from: /^c\/?$/, to: (_m, q) => (q.has("to") ? "agents" : ""), dropQuery: true },
  { from: /^c\/lane:[A-Za-z0-9-]{1,64}$/, to: () => "agents", dropQuery: true },
  // A chat link an agent already sent (#/c/<task>) opens that task.
  { from: /^c\/([A-Za-z0-9-]{1,40})$/, to: (m) => `t/${m[1]}` },
];

/** Where a moved address (the hash after `#/`) lives now, or null when it hasn't moved. */
export function movedTo(h: string): string | null {
  const [path, query] = splitQuery(h);
  for (const row of MOVED) {
    const m = row.from.exec(path);
    if (m) {
      const to = row.to(m, new URLSearchParams(query));
      return `${to}${query && !row.dropQuery ? `${to.includes("?") ? "&" : "?"}${query}` : ""}`;
    }
  }
  return null;
}

const AGENT_TABS = "overview|activity|handbook|settings";
const KEY = "[a-z0-9-]+";
const isTasksView = (v: string | null): v is TasksView => v === "mine" || v === "delegated" || v === "planning" || v === "all";

/** Ask Aiden's text from an old `#/c/?text=…` link: opened once the navigation (which closes the phone's sheet) is done. */
let pendingAsk: { text?: string } | null = null;
/** Opens Ask Aiden for the old Ask link parseRoute found, if any. */
export function openPendingAsk(): void {
  if (!pendingAsk) return;
  const ask = pendingAsk;
  pendingAsk = null;
  openAsk(ask);
}

export function parseRoute(): Route {
  let h = hashPath();
  const moved = movedTo(h);
  if (moved !== null) {
    // The old Ask link opens Ask Aiden with its text.
    const ask = /^c\/?(?:\?([\s\S]*))?$/.exec(h);
    if (ask) {
      const p = new URLSearchParams(ask[1] ?? "");
      if (!p.has("to")) pendingAsk = { text: p.get("text") ?? undefined };
    }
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
    const found = { ...v("setup", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?:[a-z0-9-]{1,63}$/), ...v("install", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?$/) } as { setup?: string; install?: string };
    // #/agents/hire?install=<module> opens that module's install: the Library's install dialog for it.
    if (found.install && !found.setup) {
      history.replaceState(null, "", `#/agents/library?entry=${encodeURIComponent(found.install)}`);
      return { kind: "library", entry: found.install };
    }
    return { kind: "hire", ...found };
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
  // #/agents/t/<key>[/c/<chat>][?text=…]: a teammate's page.
  const mate = new RegExp(`^agents/t/(${KEY})(?:/c/([A-Za-z0-9-]{1,40}))?$`).exec(path);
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
    return { kind: "setup", module: setup[1]!, ...(back ? { back } : {}) };
  }
  if (path === "settings" || path.startsWith("settings/")) {
    const cat = path.slice("settings/".length);
    return { kind: "settings", cat: isCategory(cat) ? cat : null };
  }
  if (path === "sign-in") return { kind: "sign-in" };
  if (path === "consent") return { kind: "consent" };
  const invite = /^invite\/(ahqi_[\w-]+\.[\w-]+)$/.exec(path);
  if (invite) return { kind: "invite", code: invite[1]! };
  const reset = /^reset\/(ahqi_[\w-]+\.[\w-]+)$/.exec(path);
  if (reset) return { kind: "reset", code: reset[1]! };
  if (path === "brief") return { kind: "brief" };
  if (path === "help") return { kind: "help" };
  if (path === "design") return { kind: "design" };
  return { kind: "home" };
}
const go = (hash: string) => {
  if (location.hash !== hash) location.hash = hash;
};

/** The page a route shows; "page" is a module's page (under Agents). */
/** "design" (#/design, the kit's catalogue) has no section of its own. */
export type View = NavView | "page" | "design";
/** The phone's top bar title for each page. */
const TITLES: Record<View, string> = { home: "Home", tasks: "Tasks", scheduled: "Scheduled", teammates: "Agents", agents: "All agents", hire: "Hire", modules: "Modules", library: "Library", costs: "Costs", flow: "Flow", decisions: "Decisions", page: "Agents", connections: "Connections", settings: "Settings", design: "Design" };
/** The page under a route; null for an overlay (a task, a run, help, a setup flow), which keeps the page under it. */
function viewOf(r: Route): View | null {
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

/** `f`, run once a burst of calls has been quiet for `ms`, and at least every `most` while a burst goes on. */
function useSettled(f: () => unknown, ms = 2_000, most = 6_000) {
  const ref = useRef(f);
  ref.current = f;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const first = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    clearTimeout(timer.current);
    first.current ||= Date.now();
    const run = () => ((first.current = 0), void ref.current());
    timer.current = setTimeout(run, Math.max(0, Math.min(ms, first.current + most - Date.now())));
  }, [ms, most]);
}

type SessionView = Of<typeof C.SessionView>;

/** A signed-in member on the owner's Board: Sign out is the one way on (the session ends once the kernel confirmed it). */
function NotOwner({ name }: { name: string }) {
  const [error, setError] = useState("");
  const signOut = () =>
    void accountApi.signOut().then(
      () => (clearSession(), location.reload()),
      (e: Error) => setError(`Sign-out didn't finish: ${e.message}. Try again.`),
    );
  return (
    <div className="splash">
      <EmptyState action={<Button variant="primary" onClick={signOut}>Sign out</Button>}>
        This Board is for the owner. {name ? `You're signed in as ${name}.` : "You're signed in with a member account."}
        {error && <><br />{error}</>}
      </EmptyState>
    </div>
  );
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function App() {
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [route, setRoute] = useState<Route>(parseRoute);
  // Signed out: the cache belonged to the account that was signed in.
  const signInNeeded = useCallback(() => (clearCache(), setNeedsSignIn(true)), []);
  const sessionQ = useQuery(QUERIES.session, signInNeeded);
  // Held in state: adopting the account (setAccount below) can clear the cache entry it came from.
  const [session, setSession] = useState<SessionView | null>(null);
  // The account whose device cache is in use (set once the session has been checked against it): nothing cached shows before that.
  const [adopted, setAdopted] = useState<string | null>(null);
  useEffect(() => void (sessionQ.data && setSession(sessionQ.data)), [sessionQ.data]);
  // Home's badge: the one Home entry Home itself reads (one event, one server build), refetched on Home's events.
  const homeQ = useHome(signInNeeded);
  // Events come in bursts (an agent's every step): one read after they settle.
  useEvents(["home", "approvals", "tasks"], useSettled(homeQ.reload));
  const needsCount = homeQ.count;
  // A deploy landed while this tab was open: the session read names the server's build.
  const [booted] = useState(bootedBuild);
  const reloadSession = sessionQ.reload;
  useEffect(() => recheckBuild(reloadSession), [reloadSession]);
  const newBuild = !!booted && !!sessionQ.data?.build && sessionQ.data.build !== booted;
  const reconnectQ = useQuery(QUERIES.reconnect, signInNeeded);
  useEvents(["connections"], reconnectQ.reload);
  const [view, setViewState] = useState<View>(() => viewOf(route) ?? "home");
  const viewRef = useRef(view);
  viewRef.current = view;
  /** The last address that wasn't an overlay: closing a task, a run or help goes back there (never history.back(),
   * which would leave the board when the overlay came from a Telegram or Slack link). */
  const underHash = useRef(viewOf(route) ? location.hash || "#/" : "#/");
  const closeOverlay = useCallback(() => go(underHash.current), []);
  /** The page under an overlay: the last route that is a page, so a task opened from a teammate's chat keeps that chat mounted. */
  const pageRef = useRef<Route>(viewOf(route) ? route : { kind: "home" });
  if (viewOf(route)) pageRef.current = route;
  const page = pageRef.current;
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
  // One board read for the whole frame (tasks-state.ts refreshes it on task and fleet events): Tasks, Home's day, the Agents door's
  // live dot and spend.
  const board = tasks.board;
  setTimeFormat(board?.timeFormat);
  setAppHosts(board?.appHosts ?? {});

  // The cache (cache.ts) belongs to the signed-in account; adopting another account empties it, so the board is read again.
  const reloadBoard = tasks.reload;
  useEffect(() => {
    if (!session) return;
    setNeedsSignIn(false);
    setAccount(session.role === "owner" ? session.user : null);
    setAdopted(session.user);
    void reloadBoard();
    // ignore: a phone without its key still gets notifications, only without Approve and Reject; the next start tries again
    if (session.role === "owner") void keepDeviceKey().catch(() => {});
  }, [session, reloadBoard]);


  useEffect(() => {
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
      openPendingAsk();
    };
    hash();
    window.addEventListener("hashchange", hash);
    return () => {
      window.removeEventListener("hashchange", hash);
    };
  }, []);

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
      if (e.key === "b" && homeQ.data?.brief) return go("#/brief");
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
  // Turning a module on or off adds or removes its page: the Agents door's Features follow the settings and fleet streams.
  useEvents(["settings", "fleet"], pagesQ.reload);
  if (route.kind === "consent") return <Consent />;
  if (route.kind === "invite") return <Invite code={route.code} />;
  if (route.kind === "reset") return <PasswordReset code={route.code} />;
  if (needsSignIn || route.kind === "sign-in") return <SignIn />;

  // A member's session is real but the Board is the owner's: the kernel answers its reads 403 not_owner, so say so (never a connectivity splash).
  if (session?.role === "member") return <NotOwner name={session.name} />;
  // Nothing of the board shows before the session is confirmed: a cached copy may be another account's or a revoked one's. The frame then
  // paints at once: the board's inventory (Tasks, the door's live dot and spend) fills in when it lands, from this device's copy first.
  const unreachable = session ? null : sessionQ.error;
  if (!session || adopted !== session.user)
    return unreachable ? (
      <div className="splash">
        Can't reach the board: {unreachable}
        <Button onClick={() => (void reloadSession(), void reloadBoard())}>Try again</Button>
      </div>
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
  return (
    <div className={`app${mobile ? " mobile" : ""}`}>
      {!mobile && (
        <TopNav
          view={view}
          needs={needsCount}
          working={board?.agentsActive ?? 0}
          onNav={nav}
          spend={board?.spend}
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

      <FreshnessStrip />
      {newBuild && <Banner action={<Button onClick={() => location.reload()}>Reload</Button>}>A new version is ready.</Banner>}
      {view !== "connections" && <ReconnectBanner />}


      <ErrorBoundary resetKey={`${view}:${JSON.stringify(route)}`}>
      {view === "home" && <HomeView card={page.kind === "home" ? page.card : undefined} name={session?.name} onSignIn={signInNeeded} toast={toast} mobile={mobile} timezone={board?.timezone ?? browserZone} front={route.kind === "home"} day={tasks.board ? { ...dayOf(tasks.board), open: () => keepTab("mine") } : undefined} onDone={(id) => { const c = tasks.board?.buckets.today.find((x) => x.id === id); if (c) void tasks.actions.done(c); }} />}
      {view === "teammates" && page.kind === "teammate" && <Suspense fallback={<PageLoading />}><TeammateView key={page.key} agentKey={page.key} chat={page.chat} text={page.text} go={go} onSignIn={signInNeeded} toast={toast} mobile={mobile} /></Suspense>}
      {view === "hire" && <Suspense fallback={<PageLoading />}><HireView key={page.kind === "hire" ? `${page.setup ?? ""}|${page.install ?? ""}` : ""} setup={page.kind === "hire" ? page.setup : undefined} install={page.kind === "hire" ? page.install : undefined} onSignIn={signInNeeded} /></Suspense>}
      {view === "teammates" && page.kind !== "teammate" && <Suspense fallback={<PageLoading />}><TeamView go={go} onSignIn={signInNeeded} /></Suspense>}
      {view === "library" && <Suspense fallback={<PageLoading />}><LibraryView onSignIn={signInNeeded} entry={page.kind === "library" ? page.entry : undefined} /></Suspense>}
      {view === "scheduled" && (
        <>
          <header className={`page-tools tt-tools${mobile ? " phone" : ""}`}><div className="tt-row">{!mobile && <h1>Tasks</h1>}<TasksTabs tab="scheduled" /></div></header>
          <Suspense fallback={<PageLoading />}><ScheduledView onSignIn={signInNeeded} /></Suspense>
        </>
      )}
      {view === "design" && <Suspense fallback={<PageLoading />}><DesignView /></Suspense>}
      {view === "decisions" && <Suspense fallback={<PageLoading />}><DecisionsView onSignIn={signInNeeded} /></Suspense>}
      {view === "settings" && <SettingsView cat={page.kind === "settings" ? page.cat : null} mobile={mobile} go={go} onSignIn={signInNeeded} />}
      {view === "connections" && <ConnectionsView add={page.kind === "connections" ? page.add : undefined} onSignIn={signInNeeded} />}
      {view === "modules" && page.kind !== "module" && <Suspense fallback={<PageLoading />}><ModulesView onSignIn={signInNeeded} /></Suspense>}
      {view === "modules" && page.kind === "module" && <Suspense fallback={<PageLoading />}><ModulePage key={page.name} name={page.name} tab={page.tab} go={go} onSignIn={signInNeeded} /></Suspense>}
      {/* A page the Board draws itself (modules/): its module serves no frame. A module turned off takes its page away either way. */}
      {view === "page" && page.kind === "page" && (NATIVE_PAGES.has(page.id) && pages.some((p) => p.id === page.id) ? (
        <Suspense fallback={<PageLoading />}><AppsPage key={page.id} sub={page.sub} onSignIn={signInNeeded} mobile={mobile} go={go} toast={toast} /></Suspense>
      ) : (
        <Suspense fallback={<PageLoading />}><ModuleView key={page.id} sub={page.sub} page={pages.find((p) => p.id === page.id)} onSignIn={signInNeeded} /></Suspense>
      ))}
      {view === "flow" && <Suspense fallback={<PageLoading />}><FlowView onSignIn={signInNeeded} /></Suspense>}
      {view === "costs" && <Suspense fallback={<PageLoading />}><CostsView onSignIn={signInNeeded} /></Suspense>}
      {view === "agents" && page.kind === "agent" && <Suspense fallback={<PageLoading />}><AgentPage key={page.key} agentKey={page.key} tab={page.tab} go={go} onSignIn={signInNeeded} /></Suspense>}
      {view === "agents" && page.kind !== "agent" && <Suspense fallback={<PageLoading />}><CrewView onSignIn={signInNeeded} /></Suspense>}
      {view === "tasks" && !tasks.board && (tasks.error ? <EmptyState action={<Button onClick={() => void reloadBoard()}>Try again</Button>}><strong>Couldn't load your tasks.</strong> {tasks.error}</EmptyState> : <PageLoading />)}
      {view === "tasks" && tasks.board && <TasksPage t={tasks} mobile={mobile} toast={toast} view={page.kind === "tasks" ? page.view : undefined} show={page.kind === "tasks" ? page.show : undefined} create={creating} onCreate={() => setCreating(false)} />}
      </ErrorBoundary>

      <ErrorBoundary noun="panel" resetKey={`overlay:${JSON.stringify(route)}`}>
      {route.kind === "task" && <TaskPage key={route.focus ?? route.ref} refId={route.focus ?? route.ref} t={tasks} onClose={closeOverlay} onSignIn={signInNeeded} toast={toast} mobile={mobile} />}
      {route.kind === "run" && <Suspense fallback={null}><RunPage key={route.id} id={route.id} onClose={closeOverlay} onSignIn={signInNeeded} /></Suspense>}
      {route.kind === "brief" && homeQ.data?.brief && <BriefDrawer key={homeQ.data.brief.task} brief={homeQ.data.brief} onClose={closeOverlay} onRead={() => void homeQ.reload()} onSignIn={signInNeeded} toast={toast} />}
      {route.kind === "help" && <Help onClose={closeOverlay} />}
      {route.kind === "setup" && <SetupFlow key={route.module} module={route.module} onDone={route.back ? () => go(route.back!) : closeOverlay} onSignIn={signInNeeded} />}
      </ErrorBoundary>

      {mobile && !fullPhone && route.kind !== "task" && <BottomBar view={view} needs={needsCount} working={board?.agentsActive ?? 0} onNav={nav} pages={pages} page={route.kind === "page" ? route.id : undefined} go={go} reconnect={reconnectLine((reconnectQ.data?.rows ?? []).map((r) => r.name))} onPalette={() => setPalette(true)} />}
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
          ...(homeQ.data?.brief ? [{ id: "brief", kind: "Go to", label: "Today's brief", hint: "b", icon: "brief" as const, run: () => go("#/brief") }] : []),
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

function Help({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["⌘K", "Search and jump to any page, agent or module"],
    ["b", "Today's brief"],
    ["⌘J", "Ask Aiden"],
    ["j / k  ↓ ↑", "Tasks (Mine, Delegated, All): select next / previous"],
    ["Enter", "Open the selected task"],
    ["e", "Done"],
    ["x", "Dismiss (it stays in history)"],
    ["a", "Tasks: assign the selected task. Elsewhere: Agents"],
    ["l", "Later"],
    ["⇧J / ⇧K", "Rank the task one place down / up its column"],
    ["← →", "Board: select the next column's task"],
    ["o", "Open the task page"],
    ["m", "Merge the task into another"],
    ["d", "All: show or hide the Done column"],
    ["1 – 5", "Move the task to that column of the view, left to right"],
    ["c", "New task"],
    ["/", "Search tasks"],
    ["J / K, E, S", "On Home: move through Needs you, done, later"],
    ["⌘↵", "Send"],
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
        <p className="muted small">In All and Mine's board, drag a card to another column to move it, or between cards to rank it; Tomorrow moves into Today at the start of the next workday, below what's left over. Open a task to bring it back on a date or make it repeat.</p>
        <PoweredBy />
      </div>
    </div>
  );
}

/**
 * A new task: just a todo for you, or someone from the crew starts on it with your
 * instructions. Either way it's your task, in New.
 */
