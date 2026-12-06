import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { CardView, PlusIcon, PoweredBy, SortableCard } from "./components";
import { ReconnectBanner } from "./ReconnectBanner";
import { CrewPicker, Drawer } from "./Drawer";
import { SetupFlow } from "./SetupFlow";
import { Markdown, setSlackTeams } from "./markdown";
import { BUCKETS, BUCKET_NAMES, type Board, type Bucket, type Card } from "./types";
import { ago, dayDate, setTimeFormat, parkBucket, todayIn, clockOpts, useMedia } from "./util";
import { BottomBar, Palette, PhoneSub, SubNav, TopNav, hrefOf, reconnectLine, type NavView } from "./Shell";
import { NOTE_TEXT, useTaskSearch } from "./search";
import { BoardTabs, FilterChips, FilterSheet, useTaskBoard } from "./TaskTools";
import { AssignPicker } from "./AssignPicker";
import { assignable } from "./AssignTrigger";
import { LayoutSwitch, useLayoutMode } from "./DelegatedBoard";
import { TaskFilters, TaskKeys, TasksList } from "./Tasks";
import { cardsOf, chipOf, delegatedCount, delegatedOf, hintOf, mineCount, mineOf, type Buckets } from "./own-tasks";
import { applyFilters, cardMatches, isEmpty } from "./filters";
import { Banner } from "./ui";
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

type Items = Record<Bucket, Card[]>;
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
/** Tasks' tab for each `?view=` (TaskTools.tsx names Delegated "work" and All "day"). */
const TASK_TABS = { mine: "mine", delegated: "work", all: "day" } as const;

/** My day's Done column: cards shown before "Show more". */
const DONE_PAGE = 10;
const isBucket = (id: unknown) => (BUCKETS as string[]).includes(String(id));

/**
 * What a dragged card is over: a card under the pointer (closest one), else the column under the
 * pointer. closestCorners alone prefers a small card in the old column over a tall empty one.
 * Inside a column, the gaps between cards count as the nearest card, and anywhere below the last
 * card counts as the column itself, which means "the bottom".
 */
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (!hits.length) return rectIntersection(args);
  const cards = hits.filter((h) => !isBucket(h.id));
  if (cards.length) return closestCenter({ ...args, droppableContainers: args.droppableContainers.filter((d) => cards.some((c) => c.id === d.id)) });
  const column = hits.find((h) => isBucket(h.id));
  const pointer = args.pointerCoordinates;
  if (!column || !pointer) return hits;
  const inColumn = args.droppableContainers.filter((d) => d.data.current?.sortable?.containerId === column.id);
  const bottom = Math.max(...inColumn.map((d) => args.droppableRects.get(d.id)?.bottom ?? -Infinity));
  if (!inColumn.length || pointer.y > bottom) return [column];
  return closestCenter({ ...args, droppableContainers: inColumn });
};

/**
 * Mouse and pen only. Pointer events fire for touches too, and this sensor would claim them before
 * the TouchSensor saw them, turning every swipe that moved 6px into a drag instead of a scroll.
 */
class MouseOrPenSensor extends PointerSensor {
  static activators = PointerSensor.activators.map((a) => ({
    ...a,
    handler: (e: Parameters<typeof a.handler>[0], opts: Parameters<typeof a.handler>[1]) => e.nativeEvent.pointerType !== "touch" && a.handler(e, opts),
  }));
}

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
  const [items, setItems] = useState<Items | null>(() => cachedBoard()?.buckets ?? null);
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
  const [showDone, setShowDone] = useState(false);
  // My day's Done column pages its cards (a search can bring hundreds); a new query starts it over.
  const [doneShown, setDoneShown] = useState(DONE_PAGE);
  const [showRecurring, setShowRecurring] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tab, setTab] = useState<Bucket>("today");
  // A column's quick-add draft lives here, not in the column: leaving the board unmounts the columns, and the draft stays.
  const [drafts, setDrafts] = useState<Record<Bucket, string>>(() => ({ triage: "", today: "", tomorrow: "", later: "", backlog: "" }));
  // The drafts as they are now, for a quick-add that failed after its column unmounted: it restores a title only into an empty box.
  // Read from the setter, so the check sees every write the parent has made, even before the next render.
  const draftsNow = useRef(drafts);
  draftsNow.current = drafts;
  const writeDraft = useCallback((bucket: Bucket, title: string) => {
    draftsNow.current = { ...draftsNow.current, [bucket]: title };
    setDrafts((d) => (d[bucket] === title ? d : { ...d, [bucket]: title }));
  }, []);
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
  const [creating, setCreating] = useState(false);
  const mobile = useMedia("(max-width: 860px)");
  const [palette, setPalette] = useState(false);
  const closePalette = useCallback(() => setPalette(false), []);
  const newTask = useCallback(() => setCreating(true), []);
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
  const holdUntil = useRef(0); // ignore polls briefly after a local change, so cards don't jump back
  const itemsRef = useRef<Items | null>(null);
  itemsRef.current = items;
  const dragFrom = useRef<Bucket | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLInputElement>(null);

  const toast = useCallback((text: string, action?: Toast["action"]) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, action }]);
    setTimeout(() => {
      setToasts((t) => t.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 160);
    }, action ? 7000 : 3500);
  }, []);
  // What Tasks shows: the layout, the filters (the search field is their text) and the saved boards (tabs once the session is confirmed).
  const tb = useTaskBoard({ ready: !!session?.account, routed: undefined, toast, go });
  // #/tasks?view=mine|delegated|all opens that view; the address then drops the query, so the tabs are the page's own.
  const tasksView = route.kind === "tasks" ? route.view : undefined;
  useEffect(() => {
    if (!tasksView) return;
    tb.setTab(TASK_TABS[tasksView]);
    location.replace("#/tasks");
  }, [tasksView]);
  // #/tasks?show=waiting: the waiting-on tasks on Mine (the owner's own tasks), filtered once the board's labels are known; the
  // address then drops the query, so the filter is the page's own to change.
  const show = route.kind === "tasks" ? route.show : undefined;
  useEffect(() => {
    if (show !== "waiting" || !board) return;
    const wait = board.labels.find((l) => l.name === "waiting-on")?.id;
    location.replace("#/tasks"); // replaces this address, so Back returns to Home
    tb.setTab("mine");
    tb.setFilters({ label: wait ? [wait] : [] });
  }, [show, !!board]);
  // Each tab remembers its own List | Board choice: Mine opens as a list, Delegated as a board.
  const [delegatedMode, setDelegatedMode] = useLayoutMode("aidenhq.tasks.delegated", "board");
  const [mineMode, setMineMode] = useLayoutMode("aidenhq.tasks.mine", "list");
  // The assign picker, open on one task under its trigger (one for every list, card and drawer).
  const [assigning, setAssigning] = useState<{ card: Card; anchor: HTMLElement } | null>(null);
  const openAssign = useCallback((card: Card, anchor: HTMLElement) => setAssigning((open) => (open?.anchor === anchor ? null : { card, anchor })), []);
  const query = tb.filters.text ?? "";
  const setQuery = (text: string) => tb.setFilters((f) => ({ ...f, text }));
  // The search field's answer (search.ts): the hits every filter's text term reads, and the closed hits Done shows.
  // Mine shows only the owner's and the crew's hits; Delegated shows every hit.
  const found = useTaskSearch(query, (c) => (tb.tab === "work" ? !!c.assignee && c.assignee !== "me" : c.mine !== false) && cardMatches(c, { ...tb.filters, text: "" }), view === "tasks", !tb.filters.state?.length || tb.filters.state.includes("done"));
  useEffect(() => setDoneShown(DONE_PAGE), [query]);
  const filtering = !isEmpty(tb.filters);

  const loaded = useRef(!!board); // a board is on hand (cached or read)
  const seq = useRef(0); // only the latest board request counts (an old 401 must not undo a sign-in)
  const refresh = useCallback(async (force = false) => {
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
      if (force || Date.now() > holdUntil.current) setItems(b.buckets);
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
    setItems((i) => i ?? cached.buckets);
  }, [session]);

  // A stale answer's retry (cache.ts) lands in the cache, not through refresh(): paint it unless an edit is being held.
  useEffect(() => cacheSubscribe("board", () => {
    const b = fresh(peek<Board>("board")?.data);
    if (!b || (b as { stale?: unknown }).stale === true) return;
    setBoard(b);
    if (!dragFrom.current && Date.now() > holdUntil.current) setItems(b.buckets);
  }), []);
  // The board moves with tasks and agents; a sign-in finished (in the tab Connect opened) drops its banner.
  // Off Tasks only the door's live dot and spend read it. Never while a card is being dragged (the drop writes its own order).
  const boardEvent = useSettled(() => void (!dragFrom.current && refresh()));
  useEvents(view === "tasks" ? ["tasks", "fleet", "connections"] : ["fleet"], boardEvent);
  useEffect(() => {
    if (view !== "tasks" || (loaded.current && Date.now() - boardAt.current < 10_000)) return;
    boardAt.current = Date.now();
    void refresh();
  }, [view, refresh]);

  useEffect(() => {
    // Tasks, or a first visit with nothing cached (the page waits for a board), needs the inventory now; any other landing paints the
    // cached board and reads it a few seconds later (its header only), so the page opened first gets the server.
    const first = landsOnBoard() || !loaded.current ? undefined : setTimeout(() => void refresh(true), 3_000);
    if (!first) void refresh(true);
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

  // On a phone, All starts on New when there's something to sort, else Today.
  const startedTab = useRef(false);
  useEffect(() => {
    if (items && !startedTab.current) {
      startedTab.current = true;
      setTab(items.triage.length ? "triage" : "today");
    }
  }, [items]);

  const hold = () => (holdUntil.current = Date.now() + 4000);
  const bucketOf = (id: string, src = itemsRef.current): Bucket | undefined => (src ? BUCKETS.find((b) => src[b].some((c) => c.id === id)) : undefined);

  // ---------------------------------------------------------------- actions

  async function moveCard(id: string, to: Bucket, position: "top" | "bottom" = "top") {
    const cur = itemsRef.current;
    const from = bucketOf(id);
    if (!cur || !from) return;
    const found = cur[from].find((c) => c.id === id)!;
    // A move by hand replaces the task's scheduled one (the board does it too).
    const card = { ...found, scheduled: undefined };
    if (from !== to) {
      hold();
      setItems({ ...cur, [from]: cur[from].filter((c) => c.id !== id), [to]: position === "top" ? [card, ...cur[to]] : [...cur[to], card] });
    } else if (found.scheduled) setItems({ ...cur, [to]: cur[to].map((c) => (c.id === id ? card : c)) });
    try {
      await api.move(id, to, position);
      if (from !== to) toast(`Moved to ${BUCKET_NAMES[to]}`);
    } catch (e) {
      toast(`Couldn't move: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Snooze: parked by its date (`parkBucket`) now, back on top of Today on `date`. Undo puts it back where it was. */
  async function snoozeCard(id: string, date: string) {
    const cur = itemsRef.current;
    const from = bucketOf(id);
    const park = parkBucket(todayIn(board!.timezone), date);
    // Where the card already returns to Today, if it does: Undo restores that date, not just the column.
    const before = from ? cur?.[from].find((c) => c.id === id)?.scheduled : undefined;
    if (cur && from) {
      const card = { ...cur[from].find((c) => c.id === id)!, scheduled: { date, bucket: "today" as Bucket }, carried: undefined };
      hold();
      setItems(from === park ? { ...cur, [park]: cur[park].map((c) => (c.id === id ? card : c)) } : { ...cur, [from]: cur[from].filter((c) => c.id !== id), [park]: [card, ...cur[park]] });
    }
    try {
      await api.schedule(id, { date, bucket: "today", park });
      toast(`Snoozed until ${dayDate(date)}`, from ? { label: "Undo", run: () => void (before ? api.schedule(id, { date: before.date, bucket: before.bucket, park: from }) : api.move(id, from)).then(() => refresh(true), (e) => toast(`Couldn't undo: ${(e as Error).message}`)) } : undefined);
      void refresh(true);
    } catch (e) {
      toast(`Couldn't snooze: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Move a card up or down one place among `among` (the cards on screen, when others are filtered out), else its whole column. */
  async function reorder(id: string, delta: number, among?: Card[]) {
    const cur = itemsRef.current;
    const b = bucketOf(id);
    if (!cur || !b) return;
    const list = cur[b];
    const i = list.findIndex((c) => c.id === id);
    const shown = among ?? list;
    const peer = shown[Math.max(0, Math.min(shown.length - 1, shown.findIndex((c) => c.id === id) + delta))];
    const j = list.findIndex((c) => c.id === peer?.id);
    if (i === j) return;
    const next = arrayMove(list, i, j);
    hold();
    setItems({ ...cur, [b]: next });
    await api.order(b, next.map((c) => c.id)).catch(() => refresh(true));
  }

  /** Hand a task to an agent, or back to you: the one issue update, then a toast whose Undo hands it back the same way. */
  async function assignCard(card: Card, to: string, note?: string) {
    const from = card.assignee;
    const placed = bucketOf(card.id);
    const nameOf = (key: string | null) => (key === "me" ? "you" : board!.assignees.find((a) => a.key === key)?.name ?? "the agent");
    try {
      await api.update(card.id, { assignee: to, ...(note ? { note } : {}) });
      toast(
        to === "me" ? `${card.identifier} is back on your list` : `${card.identifier} handed to ${nameOf(to)}`,
        from ? { label: "Undo", run: () => void api.update(card.id, { assignee: from }).then(() => (from === "me" && placed ? (card.scheduled ? api.schedule(card.id, { date: card.scheduled.date, bucket: card.scheduled.bucket, park: placed }) : api.move(card.id, placed)) : undefined)).then(() => refresh(true), (e) => toast(`Couldn't undo: ${(e as Error).message}`)) } : undefined,
      );
      void refresh(true);
    } catch (e) {
      toast(`Couldn't assign: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  async function markDone(card: Card) {
    const cur = itemsRef.current;
    const b = bucketOf(card.id);
    if (cur && b) hold(), setItems({ ...cur, [b]: cur[b].filter((c) => c.id !== card.id) });
    try {
      await api.update(card.id, { status: "done" });
      toast(`${card.identifier} done`, {
        label: "Undo",
        run: () => void api.update(card.id, { status: card.status === "in_progress" ? "in_progress" : "todo" }).then(() => refresh(true), (e) => toast(`Couldn't undo: ${(e as Error).message}`)),
      });
      void refresh();
    } catch (e) {
      toast(`Couldn't update: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Dismiss: the task is cancelled (it stays in history), so it leaves its column. Undo reopens it. */
  async function dismissCard(card: Card) {
    const cur = itemsRef.current;
    const b = bucketOf(card.id);
    if (cur && b) hold(), setItems({ ...cur, [b]: cur[b].filter((c) => c.id !== card.id) });
    try {
      await api.update(card.id, { status: "cancelled" });
      toast(`${card.identifier} dismissed`, { label: "Undo", run: () => void api.update(card.id, { status: card.status === "in_progress" ? "in_progress" : "todo" }).then(() => refresh(true), (e) => toast(`Couldn't undo: ${(e as Error).message}`)) });
      void refresh();
    } catch (e) {
      toast(`Couldn't dismiss: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Merge a task into another of yours from the board: it's cancelled, so it leaves its column. */
  async function mergeCard(card: Card, into: Card) {
    const cur = itemsRef.current;
    const b = bucketOf(card.id);
    if (cur && b) hold(), setItems({ ...cur, [b]: cur[b].filter((c) => c.id !== card.id) });
    try {
      const r = await api.merge(card.id, into.identifier);
      toast(`${r.merged} merged into ${r.into}`, { label: "Open", run: () => go(`#/t/${r.into}`) });
      void refresh(true);
    } catch (e) {
      toast(`Couldn't merge: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** All of Today's carried-over tasks at once: keep them for today, or move them on. */
  async function carriedAction(action: "keep" | "tomorrow" | "later") {
    const cur = itemsRef.current;
    if (!cur) return;
    const carried = cur.today.filter((c) => c.carried);
    hold();
    if (action === "keep") setItems({ ...cur, today: cur.today.map((c) => ({ ...c, carried: undefined })) });
    else setItems({ ...cur, today: cur.today.filter((c) => !c.carried), [action]: [...carried.map((c) => ({ ...c, carried: undefined })), ...cur[action]] });
    try {
      const { count } = await api.carried(action);
      toast(action === "keep" ? "Kept for today" : `Moved ${count} to ${BUCKET_NAMES[action]}`);
      void refresh(true);
    } catch (e) {
      toast(`Couldn't update: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Whether the task was added: a failed add hands the typed title back to the quick-add. */
  async function addTask(title: string, bucket: Bucket): Promise<boolean> {
    try {
      const t = await api.create(title, bucket);
      toast(`Added ${t.identifier} to ${BUCKET_NAMES[bucket]}`);
    } catch (e) {
      toast(`Couldn't add: ${(e as Error).message}`);
      return false;
    }
    await refresh(true);
    return true;
  }

  // ---------------------------------------------------------------- drag and drop

  const sensors = useSensors(
    useSensor(MouseOrPenSensor, { activationConstraint: { distance: 6 } }),
    // touch: a deliberate long press drags, anything that moves first scrolls
    useSensor(TouchSensor, { activationConstraint: { delay: 350, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function onDragStart(e: DragStartEvent) {
    setActiveId(String(e.active.id));
    dragFrom.current = bucketOf(String(e.active.id)) ?? null;
    if (e.activatorEvent.type === "touchstart") navigator.vibrate?.(10);
  }

  function containerOf(id: string): Bucket | undefined {
    return (BUCKETS as string[]).includes(id) ? (id as Bucket) : bucketOf(id);
  }

  function onDragOver(e: DragOverEvent) {
    const over = e.over && String(e.over.id);
    const id = String(e.active.id);
    const cur = itemsRef.current;
    if (!over || !cur) return;
    const from = bucketOf(id);
    const to = containerOf(over);
    if (!from || !to) return;
    if (from === to) {
      // below the last card of its own column: show it at the bottom
      const list = cur[from];
      if (over === to && list[list.length - 1]?.id !== id) setItems({ ...cur, [from]: [...list.filter((c) => c.id !== id), list.find((c) => c.id === id)!] });
      return;
    }
    const card = cur[from].find((c) => c.id === id)!;
    const idx = cur[to].findIndex((c) => c.id === over);
    const target = [...cur[to]];
    target.splice(idx < 0 ? target.length : idx, 0, card);
    setItems({ ...cur, [from]: cur[from].filter((c) => c.id !== id), [to]: target });
  }

  function onDragEnd(e: DragEndEvent) {
    const id = String(e.active.id);
    const over = e.over && String(e.over.id);
    const from = dragFrom.current;
    setActiveId(null);
    dragFrom.current = null;
    let cur = itemsRef.current;
    if (!cur || !over) return void refresh(true);
    const b = bucketOf(id);
    if (!b) return;
    const list = cur[b];
    const oldIndex = list.findIndex((c) => c.id === id);
    const newIndex = over === b ? list.length - 1 : list.findIndex((c) => c.id === over);
    if (newIndex >= 0 && oldIndex !== newIndex) {
      cur = { ...cur, [b]: arrayMove(list, oldIndex, newIndex) };
      setItems(cur);
    }
    hold();
    void api.order(b, cur[b].map((c) => c.id)).catch(() => refresh(true));
    if (from && from !== b) toast(`Moved to ${BUCKET_NAMES[b]}`);
  }

  // ---------------------------------------------------------------- keyboard

  const visibleBuckets: Bucket[] = mobile ? [tab] : BUCKETS;
  const filtered = useMemo(() => {
    if (!items) return null;
    return Object.fromEntries(BUCKETS.map((b) => [b, applyFilters(items[b], tb.filters, found.hits)])) as Items;
  }, [items, tb.filters, found.hits]);
  // Mine: the owner's own tasks, narrowed by the page's filters (its Agent filter is who filed a task; Delegated's is who holds it).
  const mineTab = tb.tab === "mine";
  const mine = useMemo(() => (items ? mineOf(items) : null), [items]);
  const mineFound = useMemo(() => {
    if (!mine) return null;
    const { agent, ...rest } = tb.filters;
    return Object.fromEntries(BUCKETS.map((b) => [b, applyFilters(mine[b], rest, found.hits).filter((c) => !agent?.length || agent.includes(c.filedBy ?? ""))])) as Buckets;
  }, [mine, tb.filters, found.hits]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (palette) return;
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
      if (e.key === "Escape") {
        // A pane (Home's detail, Ask Aiden) already took this press.
        if (e.defaultPrevented) return;
        if (creating) return setCreating(false);
        if (typing) return el.blur();
        if (!viewOf(route)) return closeOverlay();
        if (query) return setQuery("");
        return setSelected(null);
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!viewOf(route)) return;
      const lists = filtered;
      if (!lists) return;
      const cols = visibleBuckets;
      const pos = () => {
        for (const b of cols) {
          const i = lists[b].findIndex((c) => c.id === selected);
          if (i >= 0) return { b, i };
        }
        return undefined;
      };
      const select = (card: Card | undefined) => {
        if (!card) return;
        setSelected(card.id);
        requestAnimationFrame(() => document.querySelector(`[data-card="${card.id}"]`)?.scrollIntoView({ block: "nearest" }));
      };
      const p = pos();
      const k = e.key;
      if (k === "/" && view === "tasks") return e.preventDefault(), searchRef.current?.focus();
      if (k === "c" || k === "n") return e.preventDefault(), setCreating(true);
      if (k === "b") return go("#/brief");
      if (k === "?") return go("#/help");
      // On Tasks A assigns the task the keys are on (Mine and Delegated have theirs in Tasks.tsx); elsewhere it opens Team.
      if (k === "a" && view !== "tasks") return go("#/agents");
      if (k === "a") {
        if (document.querySelector(".popover, .ap-scrim")) return;
        const card = tb.tab === "day" ? BUCKETS.flatMap((b) => lists[b]).find((c) => c.id === selected) : undefined;
        const el = card && document.querySelector<HTMLElement>(`[data-card="${CSS.escape(card.id)}"]`);
        if (card && el && assignable(card)) (e.preventDefault(), openAssign(card, el.querySelector<HTMLElement>(".ap-trigger") ?? el));
        return;
      }
      // All's own keys: Mine and Delegated have theirs in Tasks.tsx.
      if (view !== "tasks" || tb.tab !== "day") return;
      if (k === "d") return setShowDone((s) => !s);
      if (k === "r") return setShowRecurring((s) => !s);
      if (k === "j" || k === "ArrowDown") {
        e.preventDefault();
        if (e.shiftKey && p) return void reorder(lists[p.b][p.i]!.id, 1, lists[p.b]);
        if (!p) return select(cols.map((b) => lists[b][0]).find(Boolean));
        return select(lists[p.b][p.i + 1]);
      }
      if (k === "k" || k === "ArrowUp") {
        e.preventDefault();
        if (e.shiftKey && p) return void reorder(lists[p.b][p.i]!.id, -1, lists[p.b]);
        if (p) return select(lists[p.b][p.i - 1]);
        return;
      }
      if (k === "J" && p) return e.preventDefault(), void reorder(lists[p.b][p.i]!.id, 1, lists[p.b]);
      if (k === "K" && p) return e.preventDefault(), void reorder(lists[p.b][p.i]!.id, -1, lists[p.b]);
      if ((k === "h" || k === "ArrowLeft" || k === "l" || k === "ArrowRight") && !mobile) {
        e.preventDefault();
        const dir = k === "h" || k === "ArrowLeft" ? -1 : 1;
        let ci = p ? cols.indexOf(p.b) : 0;
        for (let n = 0; n < cols.length; n++) {
          ci += dir;
          if (ci < 0 || ci >= cols.length) return;
          const list = lists[cols[ci]!];
          if (list.length) return select(list[Math.min(p?.i ?? 0, list.length - 1)]);
        }
        return;
      }
      if (!p) return;
      const card = lists[p.b][p.i]!;
      if ((k === "Enter" && !el.closest("button,a")) || k === "o") return go(`#/t/${card.identifier}`);
      if (k === "m") return e.preventDefault(), document.querySelector<HTMLButtonElement>(`[data-card="${card.id}"] [aria-label="Merge into"]`)?.click();
      if (k === "e" || k === "x") {
        const next = lists[p.b][p.i + 1] ?? lists[p.b][p.i - 1];
        setSelected(next?.id ?? null);
        return void markDone(card);
      }
      const n = Number(k);
      if (n >= 1 && n <= BUCKETS.length) {
        const next = lists[p.b][p.i + 1] ?? lists[p.b][p.i - 1];
        if (BUCKETS[n - 1] !== p.b && mobile) setSelected(next?.id ?? null);
        return void moveCard(card.id, BUCKETS[n - 1]!);
      }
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

  if (!board || !items || !filtered)
    return error ? (
      <div className="splash">Can't reach the board: {error}</div>
    ) : (
      <div className={`app boot${mobile ? " mobile" : ""}`} aria-busy="true" aria-label="Loading">
        {!mobile && <div className="topnav" />}
        <div className="app-main" />
      </div>
    );

  const active = activeId ? BUCKETS.flatMap((b) => items[b]).find((c) => c.id === activeId) : undefined;
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, items[b].length])) as Record<Bucket, number>;
  const mergeTargets = BUCKETS.flatMap((b) => items[b]).filter((c) => c.assignee === "me" && !c.recurring);
  // Every section has its own address, so the hash and the page never disagree (a click on the page already shown is a no-op).
  const nav = (v: NavView) => go(hrefOf(v));
  const onBoard = view === "tasks";
  // A settings category open on a phone takes the whole screen (back arrow to the list).
  const fullPhone = mobile && view === "settings" && route.kind === "settings" && route.cat !== null;
  const local = ["localhost", "127.0.0.1"].includes(location.hostname); // a tunnel to 3121: the loopback sign-ins work
  const signInConnect = local || !!session?.signInConnect;
  const openCard = (c: Card) => {
    setSelected(c.id);
    go(`#/t/${c.identifier}`);
  };
  const work = tb.tab === "work";
  const day = tb.tab === "day";
  const tabCounts = { mine: mineCount(mine!), work: delegatedCount(delegatedOf(board.work)) };
  // The cards the filter menu counts over: the layout's own, unfiltered.
  const filterCards: Card[] = work ? board.work : [...BUCKETS.flatMap((b) => items[b]), ...board.recurring, ...board.done];
  // While a search is on, Done also holds the matching tasks closed before its 48 hours (the board doesn't hold those).
  // A search answer is in force (the first one for a query keeps the board as it was until it lands).
  const searching = !!query.trim() && found.hits !== undefined;
  const held = new Set([...board.work, ...board.done].map((c) => c.id));
  const older = searching ? found.done.filter((c) => !held.has(c.id)) : [];
  // Delegated's Agent dropdown is who holds the task (the row's agent); a saved board's chip also matches the agents on its sub-tasks.
  const { agent: holders, ...beside } = tb.filters;
  const workCards = tb.view || !holders?.length ? applyFilters([...board.work, ...older], tb.filters, found.hits) : applyFilters([...board.work, ...older], beside, found.hits).filter((c) => holders.includes(c.assignee ?? ""));
  const delegatedShown = delegatedOf(workCards, searching, !tb.view);
  const doneCards = applyFilters([...board.done, ...older.filter((c) => c.mine !== false && !c.recent)], tb.filters, found.hits);
  // My day's Done column: when asked for, or while a search answer has matches there.
  const doneColumn = showDone || (searching && (doneCards.length > 0 || found.hasMore));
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
          <a className="brand" href="#/" onClick={() => setQuery("")}>
            <img src="/icon.png" alt="" />
          </a>
          <span className="topbar-title">{TITLES[view]}</span>
          <div className="topbar-tools">
            {onBoard && (
              <div className={`search${found.busy ? " busy" : ""}`}>
                <input ref={searchRef} type="search" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
                {found.busy && <span className="search-busy" role="status" aria-label="Searching" />}
              </div>
            )}
            {onBoard && (
              <button className="btn primary" onClick={() => setCreating(true)} title="New task" aria-label="New task">
                <PlusIcon />
              </button>
            )}
            <button type="button" className="icon-btn" onClick={() => setPalette(true)} aria-label="Search and jump">
              <Icon name="search" size={20} />
            </button>
          </div>
        </header>
      )}
      {mobile && !fullPhone && <PhoneSub view={view} onNav={nav} />}
      {!mobile && onBoard && (
        <header className="page-tools tt-tools">
          <div className="tt-row">
            <h1>Tasks</h1>
            <BoardTabs tb={tb} ready={!!session?.account} mobile={false} saveSignal={0} counts={tabCounts} />
            {(mineTab || work) && !tb.view && <TaskFilters filters={tb.filters} onChange={tb.setFilters} board={board} />}
            <span className="spacer" />
            {(mineTab || work) && <TaskKeys />}
            {(mineTab || work) && <LayoutSwitch mode={mineTab ? mineMode : delegatedMode} onChange={mineTab ? setMineMode : setDelegatedMode} />}
            {work && <AsOf board={board} stale={!!error} />}
            <div className={`search${found.busy ? " busy" : ""}`}>
              <input ref={searchRef} type="search" placeholder="Search tasks" value={query} onChange={(e) => setQuery(e.target.value)} />
              {found.busy ? <span className="search-busy" role="status" aria-label="Searching" /> : <kbd>/</kbd>}
            </div>
            {day && board.recurring.length > 0 && (
              <button className={`btn${showRecurring ? " on" : ""}`} aria-pressed={showRecurring} onClick={() => setShowRecurring(!showRecurring)} title="Recurring tasks (r)">
                Recurring
              </button>
            )}
            {day && (
              <button className={`btn${showDone ? " on" : ""}`} aria-pressed={showDone} onClick={() => setShowDone(!showDone)} title="Recently done (d)">
                Done
              </button>
            )}
            <button className="btn primary" onClick={() => setCreating(true)} title="New task (c)" aria-label="New task">
              <PlusIcon /> <span className="tt-newlabel">New task</span>
            </button>
          </div>
          {(mineTab || work) && !tb.view ? (
            found.note && <p className="search-note">{NOTE_TEXT[found.note]}</p>
          ) : (
            <div className="tt-row tt-filters">
              <FilterChips tb={tb} board={board} cards={filterCards} />
              {found.note && <span className="search-note">{NOTE_TEXT[found.note]}</span>}
            </div>
          )}
        </header>
      )}
      {mobile && onBoard && (
        <header className="tt-tools phone">
          <div className="tt-row">
            <BoardTabs tb={tb} ready={!!session?.account} mobile saveSignal={0} counts={tabCounts} />
            {(mineTab || work) && <LayoutSwitch mode={mineTab ? mineMode : delegatedMode} onChange={mineTab ? setMineMode : setDelegatedMode} />}
            {work && <AsOf board={board} stale={!!error} />}
          </div>
          {(mineTab || work) && !tb.view ? (
            <div className="tt-row"><TaskFilters filters={tb.filters} onChange={tb.setFilters} board={board} /></div>
          ) : (
            <div className="tt-row">
              <FilterSheet tb={tb} board={board} cards={filterCards} />
            </div>
          )}
          {found.note && <p className="search-note">{NOTE_TEXT[found.note]}</p>}
        </header>
      )}

      {error && <div className="offline">Offline: {error}. Retrying…</div>}
      <ReconnectBanner can={{ signIn: signInConnect }} />

      {onBoard && work && board.incomplete && <Banner tone="warn">Showing the newest 2,000 tasks.</Banner>}
      {mobile && onBoard && day && (
        <nav className="bucket-tabs" aria-label="Buckets">
          {BUCKETS.map((b) => (
            <button key={b} aria-selected={b === tab} onClick={() => setTab(b)}>
              {BUCKET_NAMES[b]}
              {counts[b] > 0 && <span className="count">{counts[b]}</span>}
            </button>
          ))}
        </nav>
      )}

      <ErrorBoundary resetKey={`${view}:${JSON.stringify(route)}`}>
      {view === "home" && <HomeView card={page.kind === "home" ? page.card : undefined} name={session?.account?.name} onSignIn={signInNeeded} toast={toast} mobile={mobile} timezone={board.timezone} front={route.kind === "home"} day={{ today: mine!.today.map((c) => ({ id: c.id, identifier: c.identifier, title: c.title, carried: c.carried, chip: chipOf(c, board.projects) })), triage: mine!.triage.length, week: cardsOf(mine!, "upcoming").length, open: () => (tb.setTab("mine"), tb.setFilters({})) }} onDone={(id) => { const c = mine!.today.find((x) => x.id === id); if (c) void markDone(c); }} />}
      {view === "teammates" && page.kind === "teammate" && <Suspense fallback={<PageLoading />}><TeammateView key={page.key} agentKey={page.key} chat={page.chat} text={page.text} crew={mates} faces={board.assignees} prefix={board.prefix} go={go} onSignIn={signInNeeded} toast={toast} mobile={mobile} /></Suspense>}
      {view === "hire" && <Suspense fallback={<PageLoading />}><HireView key={page.kind === "hire" ? page.setup ?? page.install ?? "" : ""} setup={page.kind === "hire" ? page.setup : undefined} install={page.kind === "hire" ? page.install : undefined} owner={session?.account?.owner === true} onSignIn={signInNeeded} /></Suspense>}
      {view === "teammates" && page.kind !== "teammate" && <Suspense fallback={<PageLoading />}><TeamView go={go} onSignIn={signInNeeded} /></Suspense>}
      {view === "library" && <Suspense fallback={<PageLoading />}><LibraryView onSignIn={signInNeeded} entry={page.kind === "library" ? page.entry : undefined} /></Suspense>}
      {view === "scheduled" && <Suspense fallback={<PageLoading />}><ScheduledView onSignIn={signInNeeded} /></Suspense>}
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
      {view === "tasks" && (mineTab || work) && (
        <TasksList
          tab={mineTab ? "mine" : "work"}
          board={board}
          mine={mineFound!}
          delegated={delegatedShown}
          narrowed={filtering || !!query.trim()}
          mode={mineTab ? mineMode : delegatedMode}
          onAssign={openAssign}
          assigning={assigning?.card.id}
          mergeTargets={mergeTargets}
          onDone={markDone}
          onDismiss={dismissCard}
          onMove={(c, to) => void moveCard(c.id, to)}
          onSnooze={(c, date) => void snoozeCard(c.id, date)}
          onMerge={(c, into) => void mergeCard(c, into)}
          onChanged={() => void refresh(true)}
          toast={toast}
          closed={mineTab && searching ? doneCards : undefined}
          moreDone={searching && found.hasMore ? found.more : undefined}
        />
      )}
      {view === "tasks" && day && (
      <main className={`columns${doneColumn || showRecurring ? " extra" : ""}`}>
        <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={() => (setActiveId(null), (dragFrom.current = null), void refresh(true))}>
          {visibleBuckets.map((b) => (
            <Column
              key={b}
              bucket={b}
              cards={filtered[b]}
              total={counts[b]}
              board={board}
              selected={selected}
              dragDisabled={filtering}
              onOpen={openCard}
              onDone={markDone}
              onMove={(c, to) => void moveCard(c.id, to)}
              onSnooze={(c, date) => void snoozeCard(c.id, date)}
              onMerge={(c, into) => void mergeCard(c, into)}
              onAssign={openAssign}
              assigning={assigning?.card.id}
              mergeTargets={mergeTargets}
              onAdd={(title) => addTask(title, b)}
              onCarried={b === "today" && !filtering ? (action) => void carriedAction(action) : undefined}
              addRef={b === "triage" ? addRef : undefined}
              draft={drafts[b]}
              onDraft={(title) => writeDraft(b, title)}
              // A failed add restores the title against the draft as it is now (the column may have unmounted and come back with a new one).
              readDraft={() => draftsNow.current[b]}
              restoreDraft={(f) => setDrafts((d) => { const v = f(d[b]); draftsNow.current = { ...draftsNow.current, [b]: v }; return { ...d, [b]: v }; })}
              timezone={board.timezone}
            />
          ))}
          <DragOverlay dropAnimation={null}>{active && <CardView card={active} assignees={board.assignees} overlay onOpen={() => {}} />}</DragOverlay>
        </DndContext>
        {showRecurring && (
          <section className="column column-done">
            <header className="col-head">
              <h2>Recurring</h2>
              <span className="count">{board.recurring.length}</span>
              <span className="hint">Runs land on top of Today</span>
            </header>
            <div className="col-body">
              {applyFilters(board.recurring, tb.filters, found.hits).map((c) => (
                <CardView key={c.id} card={c} assignees={board.assignees} onOpen={openCard} />
              ))}
              {!board.recurring.length && <p className="empty">Nothing repeats yet. Open a task and use Repeats.</p>}
            </div>
          </section>
        )}
        {doneColumn && (
          <section className="column column-done">
            <header className="col-head">
              <h2>Done</h2>
              <span className="count">{searching ? `${doneCards.length}${found.hasMore ? "+" : ""}` : board.done.length}</span>
              <span className="hint">{searching ? "Any time" : "Last 48 hours"}</span>
            </header>
            <div className="col-body">
              {doneCards.slice(0, doneShown).map((c) => (
                <CardView key={c.id} card={c} assignees={board.assignees} closed onOpen={openCard} />
              ))}
              {(doneCards.length > doneShown || (searching && found.hasMore)) && (
                <button type="button" className="more-done" onClick={() => { setDoneShown(doneShown + DONE_PAGE * 2); if (doneCards.length <= doneShown + DONE_PAGE * 2) found.more(); }}>
                  {doneCards.length > doneShown ? `Show ${doneCards.length - doneShown} more` : "Show more"}
                </button>
              )}
              {!board.done.length && !searching && <p className="empty">Nothing closed recently.</p>}
            </div>
          </section>
        )}
      </main>
      )}
      </ErrorBoundary>

      <ErrorBoundary noun="panel" resetKey={`overlay:${JSON.stringify(route)}`}>
      {route.kind === "task" && (
        <Drawer
          key={route.ref}
          refId={route.ref}
          focus={route.focus}
          board={board}
          onClose={closeOverlay}
          onChanged={() => void refresh(true)}
          onMove={(id, b) => moveCard(id, b)}
          onSnooze={(id, date) => snoozeCard(id, date)}
          toast={toast}
        />
      )}
      {route.kind === "brief" && board.brief && (
        <div className="drawer-backdrop" onPointerDown={(e) => e.target === e.currentTarget && closeOverlay()}>
          <aside className="drawer brief" role="dialog" aria-label="Brief">
            <header className="drawer-head">
              <span className="ident">{board.brief.identifier}</span>
              <span className="spacer" />
              <button className="btn" onClick={() => void api.update(board.brief!.id, { status: "done" }).then(() => (closeOverlay(), refresh(true)), (e) => toast(`Couldn't update: ${(e as Error).message}`))}>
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
      {creating && (
        <NewTask
          board={board}
          onClose={() => setCreating(false)}
          onCreated={(identifier, agent) => {
            setCreating(false);
            toast(agent ? `Added ${identifier} · ${agent} is on it` : `Added ${identifier} to New`);
            if (mobile) setTab("triage"), go("#/tasks");
            void refresh(true);
          }}
          toast={toast}
        />
      )}
      </ErrorBoundary>

      {mobile && !fullPhone && route.kind !== "task" && <BottomBar view={view} needs={needsCount} working={boardQ.data?.agentsActive ?? 0} onNav={nav} pages={pages} page={route.kind === "page" ? route.id : undefined} go={go} reconnect={reconnectLine((reconnectQ.data?.rows ?? []).map((r) => r.name))} onPalette={() => setPalette(true)} />}
      </div>
      <AskAiden mobile={mobile} crew={mates} faces={board.assignees} prefix={board.prefix} go={go} onSignIn={signInNeeded} toast={toast} />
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
      {assigning && <AssignPicker key={assigning.card.id} card={assigning.card} anchor={assigning.anchor} board={board} mobile={mobile} onAssign={(to, note) => void assignCard(assigning.card, to, note)} onClose={() => setAssigning(null)} />}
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

interface ColumnProps {
  bucket: Bucket;
  cards: Card[];
  total: number;
  board: Board;
  selected: string | null;
  dragDisabled: boolean;
  onOpen: (c: Card) => void;
  onDone: (c: Card) => void;
  onMove: (c: Card, b: Bucket) => void;
  onSnooze: (c: Card, date: string) => void;
  onMerge: (c: Card, into: Card) => void;
  onAssign: (c: Card, anchor: HTMLElement) => void;
  assigning?: string;
  mergeTargets: Card[];
  onAdd: (title: string) => Promise<boolean>;
  onCarried?: (action: "keep" | "tomorrow" | "later") => void;
  addRef?: React.RefObject<HTMLInputElement | null>;
  /** The quick-add draft, kept by the board so it survives this column unmounting. */
  draft: string;
  onDraft: (title: string) => void;
  /** The board's current draft for this column (not this column's copy, which unmounting can make stale). */
  readDraft: () => string;
  /** Write that draft from a functional update of its current value (checked as it is written). */
  restoreDraft: (f: (cur: string) => string) => void;
  timezone: string;
}

/**
 * A quick-add that failed restores its title only when the draft is still empty: `getDraft` reads the board's draft now (a column
 * that unmounted and came back has a stale copy), checked and restored in one updater so a title typed meanwhile is never lost.
 */
export async function restoreFailedAdd(onAdd: (title: string) => Promise<boolean>, title: string, getDraft: () => string, setDraft: (f: (cur: string) => string) => void) {
  const ok = await onAdd(title);
  if (!ok) setDraft((cur) => (cur || getDraft() ? cur : title));
  return ok;
}

function Column({ bucket, cards, total, board, selected, dragDisabled, onOpen, onDone, onMove, onSnooze, onMerge, onAssign, assigning, mergeTargets, onAdd, onCarried, addRef, draft, onDraft, readDraft, restoreDraft, timezone }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: bucket });
  const [adding, setAdding] = useState(bucket === "triage");
  const hint = hintOf(bucket, board);
  const carried = onCarried ? cards.filter((c) => c.carried).length : 0;
  async function submit() {
    const t = draft.trim();
    if (!t) return;
    onDraft("");
    // A failed add hands the title back unless the box holds something typed since (the board's draft, not this column's stale copy).
    await restoreFailedAdd(onAdd, t, readDraft, (f) => restoreDraft(f));
  }
  return (
    <section className={`column column-${bucket}${isOver ? " over" : ""}${bucket === "triage" && total ? " has-items" : ""}`}>
      <header className="col-head">
        <h2>{BUCKET_NAMES[bucket]}</h2>
        <span className="count">{total}</span>
        <span className="hint">{hint}</span>
        <span className="spacer" />
        {bucket !== "triage" && (
          <button className="icon-btn subtle" title={`Add to ${BUCKET_NAMES[bucket]}`} aria-label={`Add to ${BUCKET_NAMES[bucket]}`} onClick={() => setAdding(!adding)}>
            <PlusIcon />
          </button>
        )}
      </header>
      {adding && (
        <form
          className="quick-add"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            ref={addRef}
            value={draft}
            placeholder={bucket === "triage" ? "Add a task…  c" : `Add to ${BUCKET_NAMES[bucket]}…`}
            onChange={(e) => onDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                onDraft("");
                (e.target as HTMLInputElement).blur();
                if (bucket !== "triage") setAdding(false);
              }
            }}
          />
        </form>
      )}
      <div className="col-body" ref={setNodeRef}>
        {carried > 0 && (
          <div className="carried-bar" title="Left unfinished from earlier days: keep them for today, or move them on">
            <span className="carried-text">
              <b>{carried}</b> carried over
            </span>
            <span className="carried-actions">
              <button className="btn" title="Keep them for today" onClick={() => onCarried!("keep")}>
                Keep
              </button>
              <button className="btn" title="Move them to Tomorrow" onClick={() => onCarried!("tomorrow")}>
                → Tomorrow
              </button>
              <button className="btn" title="Move them to This week" onClick={() => onCarried!("later")}>
                → This week
              </button>
            </span>
          </div>
        )}
        <SortableContext id={bucket} items={cards.map((c) => c.id)} strategy={verticalListSortingStrategy}>
          {cards.map((c) => (
            <SortableCard
              key={c.id}
              card={c}
              assignees={board.assignees}
              selected={c.id === selected}
              disabled={dragDisabled}
              onOpen={onOpen}
              onDone={onDone}
              onMove={onMove}
              onSnooze={onSnooze}
              onMerge={onMerge}
              onAssign={onAssign}
              assigning={assigning}
              targets={mergeTargets}
              timezone={timezone}
              current={bucket}
            />
          ))}
        </SortableContext>
        {!cards.length && <p className="empty">{total ? "No matches." : bucket === "triage" ? "All sorted." : "Nothing here."}</p>}
      </div>
    </section>
  );
}

/** "As of 10:42": the kernel snapshot the lanes show; after a failed read, how old that last good one is. */
function AsOf({ board, stale }: { board: Board; stale: boolean }) {
  if (!board.asOf) return null;
  const at = new Date(board.asOf).toLocaleTimeString(undefined, { ...clockOpts() });
  return (
    <span className={`tt-asof${stale ? " stale" : ""}`} title="Every lane is one kernel snapshot">
      As of {at}
      {stale && `, ${ago(board.asOf) === "now" ? "just now" : `${ago(board.asOf)} ago`}`}
    </span>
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
function NewTask({ board, onClose, onCreated, toast }: { board: Board; onClose: () => void; onCreated: (identifier: string, agent?: string) => void; toast: (text: string) => void }) {
  const [title, setTitle] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ id: string; identifier: string } | null>(null); // locks the title once the task exists
  const crew = board.assignees.filter((a) => a.kind !== "me");
  const agent = crew.find((a) => a.key === pick);
  const name = agent?.name;
  async function create() {
    const t = title.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      // A retry after addAgent failed reuses the task already made.
      const task = created ?? (await api.create(t, "triage"));
      setCreated(task);
      if (agent) await api.addAgent(task.id, agent.key, text.trim() || t);
      onCreated(task.identifier, name);
    } catch (e) {
      toast(`Couldn't add: ${(e as Error).message}`);
      setBusy(false);
    }
  }
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="new-task"
        role="dialog"
        aria-label="New task"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h2>New task</h2>
        <input className="new-title" autoFocus value={title} readOnly={busy || !!created} placeholder="What needs doing?" onChange={(e) => setTitle(e.target.value)} />
        <CrewPicker crew={crew} pick={pick} setPick={setPick} me />
        {agent && (
          <textarea
            value={text}
            placeholder={`Instructions for ${name}: links, repositories, what to report back. Leave empty to use the title.`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.preventDefault(), void create();
            }}
          />
        )}
        <div className="row-end">
          <span className="muted small new-where">Lands in New</span>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!title.trim() || busy}>
            {agent ? `Create and start ${name}` : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}

