// The board's pages, in one table: each row says which addresses it reads (`match`), what it is called, where it sits in the
// nav, which code and reads to warm when its tab is hovered, and how it draws. The address parser, the nav, the phone's title,
// the lazy chunks and the page chain of App.tsx all come from it. A row with no `view` is an overlay or a sign-in screen:
// it has an address and no page of its own.
import { Suspense, lazy, type ComponentType, type ReactNode } from "react";
import { prefetch, type AnyQuery } from "./cache";
import { HomeView } from "./Home";
import { SettingsView } from "./Settings";
import { ConnectionsView } from "./Connections";
import { TasksPage, TasksTabs, keepTab } from "./Tasks";
import { dayOf } from "./own-tasks";
import type { TasksState } from "./tasks-state";
import { NATIVE_PAGES } from "./modules/apps-platform/data";
import { QUERIES } from "./queries";
import { hashPath } from "./route";
import { openAsk } from "./AskAiden";
import { isCategory, type Category } from "./settings-layout";
import type { AgentTab } from "./AgentPage";
import type { ModuleTab } from "./ModulePage";
import type { C, Of } from "./kernel";
import type { IconName } from "./ui/icons";
import { Button, EmptyState } from "./ui";

type TasksView = "mine" | "delegated" | "planning" | "all";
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

/** Ask Aiden's text from an old `#/c/?text=…` link: opened once the navigation (which closes the phone's sheet) is done. */
let pendingAsk: { text?: string } | null = null;
/** Opens Ask Aiden for the old Ask link parseRoute found, if any. */
export function openPendingAsk(): void {
  if (!pendingAsk) return;
  const ask = pendingAsk;
  pendingAsk = null;
  openAsk(ask);
}

type PageRow = Of<typeof C.PageRow>;
/** What a page draws from: the page's route, and the frame's own state (the board's inventory, the phone, the pages modules serve). */
type PageCtx = { page: Route; front: boolean; mobile: boolean; name?: string; timezone: string; tasks: TasksState; creating: boolean; created: () => void; pages: PageRow[] };
type Row = {
  view?: string;
  /** The route kinds this page shows (default: its own name). */
  kinds?: readonly Route["kind"][];
  match: (path: string, q: URLSearchParams) => Route | null;
  title?: string;
  nav?: { name: string; icon: IconName; href: string };
  /** The page's main chunk, fetched when its tab is hovered. */
  chunk?: () => Promise<unknown>;
  /** What the page reads first, warmed with its chunk. */
  warm?: readonly AnyQuery[];
  render?: (c: PageCtx) => ReactNode;
};

/** A page's place while its code arrives (rarely seen: it is warmed early). No spinner: the page paints in a moment. */
export const PageLoading = () => <main className="page wide" aria-busy="true" />;

// Pages off the first screen load as their own chunks (warmed on hover and when the browser is idle).
const CHUNKS: (() => Promise<unknown>)[] = [];
const chunk = <M, P extends object>(load: () => Promise<M>, pick: (m: M) => ComponentType<P>) => {
  CHUNKS.push(load);
  return { load, View: lazy(() => load().then((m) => ({ default: pick(m) }))) };
};
const Costs = chunk(() => import("./Costs"), (m) => m.CostsView);
const Flow = chunk(() => import("./Flow"), (m) => m.FlowView);
const Crew = chunk(() => import("./Agents"), (m) => m.CrewView);
const Library = chunk(() => import("./Library"), (m) => m.LibraryView);
const Scheduled = chunk(() => import("./Scheduled"), (m) => m.ScheduledView);
const Modules = chunk(() => import("./Modules"), (m) => m.ModulesView);
const AgentPage = chunk(() => import("./AgentPage"), (m) => m.AgentPage);
const ModulePage = chunk(() => import("./ModulePage"), (m) => m.ModulePage);
const ModuleView = chunk(() => import("./ModuleView"), (m) => m.ModuleView);
const AppsPage = chunk(() => import("./modules/apps-platform/page"), (m) => m.AppsPage);
const Team = chunk(() => import("./Team"), (m) => m.TeamView);
const Teammate = chunk(() => import("./Teammate"), (m) => m.TeammateView);
const Hire = chunk(() => import("./Hire"), (m) => m.Hire);
const Decisions = chunk(() => import("./Decisions"), (m) => m.DecisionsView);
const Design = chunk(() => import("./Design"), (m) => m.DesignView);
export const RunPage = chunk(() => import("./Run"), (m) => m.RunPage).View;

const KEY = "[a-z0-9-]+";
const AGENT_TAB_LIST: readonly AgentTab[] = ["overview", "activity", "handbook", "settings"];
const MODULE_TAB_LIST: readonly ModuleTab[] = ["overview", "contents", "settings", "changes"];
const AGENT_TABS = AGENT_TAB_LIST.join("|");
const isTasksView = (v: string | null): v is TasksView => v === "mine" || v === "delegated" || v === "planning" || v === "all";
/** A row's `match` for one address: the route `to` builds from its regex captures. */
const at = (rx: RegExp, to: (m: RegExpExecArray, q: URLSearchParams) => Route): Row["match"] => (path, q) => {
  const m = rx.exec(path);
  return m ? to(m, q) : null;
};
const exactly = (address: string, route: Route): Row["match"] => (path) => (path === address ? route : null);
const sub = (m: RegExpExecArray, i: number) => m[i] ?? "";

const PAGES = [
  {
    view: "home",
    match: at(/^approvals\/(k-[0-9a-f]{16}|[0-9a-f-]{36})$/, (m) => ({ kind: "home", card: sub(m, 1) })),
    title: "Home",
    nav: { name: "Home", icon: "brief", href: "#/" },
    warm: [QUERIES.home],
    render: (c) => <HomeView card={c.page.kind === "home" ? c.page.card : undefined} name={c.name} timezone={c.timezone} front={c.front} day={c.tasks.board ? { ...dayOf(c.tasks.board), open: () => keepTab("mine") } : undefined} onDone={(id) => { const card = c.tasks.board?.buckets.today.find((x) => x.id === id); if (card) void c.tasks.actions.done(card); }} />,
  },
  {
    view: "tasks",
    match: (path, q) => {
      if (path !== "tasks") return null;
      const view = q.get("view");
      return { kind: "tasks", ...(isTasksView(view) ? { view } : {}), ...(q.get("show") === "waiting" ? { show: "waiting" as const } : {}) };
    },
    title: "Tasks",
    nav: { name: "Tasks", icon: "tasks", href: "#/tasks" },
    render: (c) =>
      !c.tasks.board ? (
        c.tasks.error ? <EmptyState action={<Button onClick={() => void c.tasks.reload()}>Try again</Button>}><strong>Couldn't load your tasks.</strong> {c.tasks.error}</EmptyState> : <PageLoading />
      ) : (
        <TasksPage t={c.tasks} view={c.page.kind === "tasks" ? c.page.view : undefined} show={c.page.kind === "tasks" ? c.page.show : undefined} create={c.creating} onCreate={c.created} />
      ),
  },
  {
    view: "scheduled",
    match: exactly("tasks/scheduled", { kind: "scheduled" }),
    title: "Scheduled",
    nav: { name: "Scheduled", icon: "calendar", href: "#/tasks/scheduled" },
    chunk: Scheduled.load,
    render: (c) => (
      <>
        <header className={`page-tools tt-tools${c.mobile ? " phone" : ""}`}><div className="tt-row">{!c.mobile && <h1>Tasks</h1>}<TasksTabs tab="scheduled" /></div></header>
        <Suspense fallback={<PageLoading />}><Scheduled.View /></Suspense>
      </>
    ),
  },
  {
    view: "teammates",
    kinds: ["teammates", "teammate"],
    match: (path, q) => {
      if (path === "agents") return { kind: "teammates" };
      // #/agents/t/<key>[/c/<chat>][?text=…]: a teammate's page.
      const m = new RegExp(`^agents/t/(${KEY})(?:/c/([A-Za-z0-9-]{1,40}))?$`).exec(path);
      const text = q.get("text") ?? undefined;
      return m ? { kind: "teammate", key: sub(m, 1), ...(m[2] ? { chat: m[2] } : {}), ...(text ? { text } : {}) } : null;
    },
    title: "Agents",
    nav: { name: "Teammates", icon: "agents", href: "#/agents" },
    chunk: Team.load,
    warm: [QUERIES.roster],
    render: (c) => (c.page.kind === "teammate" ? <Teammate.View key={c.page.key} agentKey={c.page.key} chat={c.page.chat} text={c.page.text} /> : <Team.View />),
  },
  {
    view: "agents",
    kinds: ["agents", "agent"],
    match: (path) => {
      if (path === "agents/all") return { kind: "agents" };
      const m = new RegExp(`^agents/all/(${KEY})(?:/(${AGENT_TABS}))?$`).exec(path);
      return m ? { kind: "agent", key: sub(m, 1), tab: AGENT_TAB_LIST.find((t) => t === m[2]) ?? "overview" } : null;
    },
    title: "All agents",
    nav: { name: "All agents", icon: "agents", href: "#/agents/all" },
    chunk: Crew.load,
    warm: [QUERIES.roster],
    render: (c) => (c.page.kind === "agent" ? <AgentPage.View key={c.page.key} agentKey={c.page.key} tab={c.page.tab} /> : <Crew.View />),
  },
  {
    view: "hire",
    match: (path, q) => {
      if (path !== "agents/hire") return null;
      const param = (k: string, rx: RegExp) => { const v = q.get(k); return v !== null && rx.test(v) ? v : undefined; };
      const found = { setup: param("setup", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?:[a-z0-9-]{1,63}$/), install: param("install", /^[a-z0-9][a-z0-9-]{0,60}(@[a-z0-9][a-z0-9-]{0,60})?$/) };
      // #/agents/hire?install=<module> opens that module's install: the Library's install dialog for it.
      if (found.install && !found.setup) {
        history.replaceState(null, "", `#/agents/library?entry=${encodeURIComponent(found.install)}`);
        return { kind: "library", entry: found.install };
      }
      return { kind: "hire", ...(found.setup ? { setup: found.setup } : {}), ...(found.install ? { install: found.install } : {}) };
    },
    title: "Hire",
    nav: { name: "Hire", icon: "hire", href: "#/agents/hire" },
    chunk: Hire.load,
    render: (c) => <Hire.View key={c.page.kind === "hire" ? `${c.page.setup ?? ""}|${c.page.install ?? ""}` : ""} setup={c.page.kind === "hire" ? c.page.setup : undefined} install={c.page.kind === "hire" ? c.page.install : undefined} />,
  },
  {
    view: "modules",
    kinds: ["modules", "module"],
    match: (path) => {
      if (path === "agents/modules") return { kind: "modules" };
      const m = new RegExp(`^agents/modules/([a-z0-9-]+(?:@[a-z0-9-]+)?)(?:/(${MODULE_TAB_LIST.join("|")}))?$`).exec(path);
      return m ? { kind: "module", name: sub(m, 1), tab: MODULE_TAB_LIST.find((t) => t === m[2]) ?? "overview" } : null;
    },
    title: "Modules",
    nav: { name: "Modules", icon: "modules", href: "#/agents/modules" },
    chunk: Modules.load,
    warm: [QUERIES.modules],
    render: (c) => (c.page.kind === "module" ? <ModulePage.View key={c.page.name} name={c.page.name} tab={c.page.tab} /> : <Modules.View />),
  },
  {
    view: "library",
    match: (path, q) => {
      if (path !== "agents/library") return null;
      const entry = q.get("entry") ?? "";
      return { kind: "library", ...(/^[a-z0-9][a-z0-9-]{0,62}(@[a-z0-9][a-z0-9-]{0,62})?$/.test(entry) ? { entry } : {}) };
    },
    title: "Library",
    nav: { name: "Library", icon: "library", href: "#/agents/library" },
    chunk: Library.load,
    render: (c) => <Library.View entry={c.page.kind === "library" ? c.page.entry : undefined} />,
  },
  // Costs and Flow keep their own state after the path (a Flow tab, Costs' query).
  {
    view: "costs",
    match: at(/^agents\/costs(?:\/[a-z]+)?$/, () => ({ kind: "costs" })),
    title: "Costs",
    nav: { name: "Costs", icon: "costs", href: "#/agents/costs" },
    chunk: Costs.load,
    render: () => <Costs.View />,
  },
  {
    view: "flow",
    match: at(/^agents\/flow(?:\/[a-z]+)?$/, () => ({ kind: "flow" })),
    title: "Flow",
    nav: { name: "Flow", icon: "flow", href: "#/agents/flow" },
    chunk: Flow.load,
    render: () => <Flow.View />,
  },
  {
    view: "decisions",
    match: at(/^agents\/decisions(?:\/[a-z]+)?$/, () => ({ kind: "decisions" })),
    title: "Decisions",
    nav: { name: "Decisions", icon: "approvals", href: "#/agents/decisions" },
    chunk: Decisions.load,
    render: () => <Decisions.View />,
  },
  {
    // #/agents/m/<id>[/<sub>] opens a module's page (board.pages, ModuleView.tsx).
    view: "page",
    match: at(/^agents\/m\/([a-z][a-z0-9-]{0,30})(?:\/([\w./-]{1,220}))?$/, (m) => ({ kind: "page", id: sub(m, 1), ...(m[2] ? { sub: m[2] } : {}) })),
    title: "Agents",
    // A page the Board draws itself (modules/): its module serves no frame. A module turned off takes its page away either way.
    render: (c) => {
      const p = c.page;
      if (p.kind !== "page") return null;
      return NATIVE_PAGES.has(p.id) && c.pages.some((x) => x.id === p.id) ? <AppsPage.View key={p.id} sub={p.sub} /> : <ModuleView.View key={p.id} sub={p.sub} page={c.pages.find((x) => x.id === p.id)} />;
    },
  },
  {
    // #/connections/add[?name=&kind=&url=&header=&guide=]: the Add connection form, prefilled (Aiden's link); never a secret.
    view: "connections",
    match: (path) => (path === "connections" ? { kind: "connections" } : path === "connections/add" ? { kind: "connections", add: true } : null),
    title: "Connections",
    nav: { name: "Connections", icon: "plug", href: "#/connections" },
    render: (c) => <ConnectionsView add={c.page.kind === "connections" ? c.page.add : undefined} />,
  },
  {
    view: "settings",
    match: (path) => {
      if (path !== "settings" && !path.startsWith("settings/")) return null;
      const cat = path.slice("settings/".length);
      return { kind: "settings", cat: isCategory(cat) ? cat : null };
    },
    title: "Settings",
    nav: { name: "Settings", icon: "settings", href: "#/settings" },
    render: (c) => <SettingsView cat={c.page.kind === "settings" ? c.page.cat : null} />,
  },
  // #/design: the kit's catalogue has no section of its own.
  { view: "design", match: exactly("design", { kind: "design" }), title: "Design", chunk: Design.load, render: () => <Design.View /> },
  // Overlays keep the page under them; the rest replace the board.
  {
    // #/t/PEN-12 opens a task; #/t/PEN-12/PEN-15 opens it on the agent working in PEN-15.
    match: (path) => {
      if (!path.startsWith("t/")) return null;
      const [ref = "", focus] = path.slice(2).split("/");
      return { kind: "task", ref, ...(focus ? { focus } : {}) };
    },
  },
  // #/r/<run id> opens a run's trace.
  { match: at(/^r\/(j-[0-9a-f]{16}|[0-9a-f-]{36})$/, (m) => ({ kind: "run", id: sub(m, 1) })) },
  { match: exactly("brief", { kind: "brief" }) },
  { match: exactly("help", { kind: "help" }) },
  {
    match: at(/^connections\/setup\/([a-z0-9-]{1,63})$/, (m, q) => {
      const ret = q.get("return") ?? "";
      const back = ret === "scheduled" ? "#/tasks/scheduled" : /^library:[a-z0-9][a-z0-9@-]{0,126}$/.test(ret) ? `#/agents/library?entry=${encodeURIComponent(ret.slice(8))}` : undefined;
      return { kind: "setup", module: sub(m, 1), ...(back ? { back } : {}) };
    }),
  },
  { match: exactly("sign-in", { kind: "sign-in" }) },
  { match: exactly("consent", { kind: "consent" }) },
  { match: at(/^invite\/(ahqi_[\w-]+\.[\w-]+)$/, (m) => ({ kind: "invite", code: sub(m, 1) })) },
  { match: at(/^reset\/(ahqi_[\w-]+\.[\w-]+)$/, (m) => ({ kind: "reset", code: sub(m, 1) })) },
] as const satisfies readonly Row[];

const ROWS: readonly Row[] = PAGES;
const PAGE_ROWS = ROWS.filter((r): r is Row & { view: View } => !!r.view);
type Page = Extract<(typeof PAGES)[number], { view: string }>;
/** A page of the board. "page" is a module's page (under Agents). */
export type View = Page["view"];
/** A page with a place in the nav. */
export type NavView = Extract<Page, { nav: object }>["view"];

/** The route an address reads as; an address no page claims is Home. A moved address is rewritten to where it lives now. */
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
  for (const row of ROWS) {
    const route = row.match(path, params);
    if (route) return route;
  }
  return { kind: "home" };
}

/** The page under a route; null for an overlay (a task, a run, help, a setup flow), which keeps the page under it. */
export const viewOf = (r: Route): View | null => PAGE_ROWS.find((p) => (p.kinds ?? [p.view]).includes(r.kind))?.view ?? null;
const rowOf = (view: string) => PAGE_ROWS.find((p) => p.view === view);
/** The phone's top bar title for a page. */
export const titleOf = (view: View) => rowOf(view)?.title ?? "";
/** The nav entry of each page that has one, in nav order. */
export const NAV = PAGE_ROWS.filter((p): p is Row & { view: NavView; nav: NonNullable<Row["nav"]> } => !!p.nav).map((p) => ({ view: p.view, ...p.nav }));
export const navOf = (view: NavView) => NAV.find((n) => n.view === view)!;
/** What a page draws, for the frame to place. */
export const renderPage = (view: View, c: PageCtx) => rowOf(view)?.render?.(c);

/** Fetches a page's code and first reads, so its tab opens at once. */
export function prefetchView(view: string) {
  const row = rowOf(view);
  // ignore: a failed prefetch loads when the view opens
  void row?.chunk?.().catch(() => {});
  for (const x of row?.warm ?? []) prefetch(x);
}

/** Once the first screen is up, every page's code, so a tab never waits on a download. */
export function warmPages() {
  const idle = globalThis.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 2_000));
  // ignore: a failed prefetch loads when the view opens
  setTimeout(() => idle(() => CHUNKS.forEach((f) => void f().catch(() => {}))), 3_000);
}
