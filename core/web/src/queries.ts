// The board's cached reads (cache.ts): one place names each read's cache key, whether it may be kept on the device and the live
// events that change it, so a page and the tab that prefetches it share the same entry.
import { homeApi, type Home, type HomePainted } from "./kernel-home";
import { adoptStoredAccount, load, prefetch, useQuery, type Query } from "./cache";
import { chatApi } from "./kernel-chat";
import { frameApi } from "./kernel-frame";
import { agentsApi } from "./kernel-agents";
import { modulesApi } from "./kernel-modules";
import { HttpStatusError } from "./kernel";
import { connectionsApi } from "./kernel-connections";
import { tasksApi } from "./kernel-tasks";
import { settingsApi } from "./kernel-settings";
import { opsApi } from "./kernel-ops";
import { pushApi } from "./kernel-push";

/** The address after `#/`: its path decoded, its query (after the first `?`) left encoded for URLSearchParams to read (an encoded `&` or `?` in a value stays in it); a malformed escape stays raw. */
export function hashPath(): string {
  const raw = location.hash.replace(/^#\/?/, "");
  const q = raw.indexOf("?");
  const path = q < 0 ? raw : raw.slice(0, q);
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  // ignore: a malformed escape keeps the raw path
  } catch {}
  return q < 0 ? decoded : `${decoded}${raw.slice(q)}`;
}

/** A read: memory only unless `persist` says otherwise. */
const q = <T,>(key: string, fetch: () => Promise<T>, o: Partial<Omit<Query<T>, "key" | "fetch">> = {}): Query<T> => ({ key, fetch, persist: false, ...o });

/** Today's events only while the day they were read for is still the day in their zone. */
const stillToday = (today: Home["today"], asOf: string) => {
  if (!today) return undefined;
  const day = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: today.timezone }).format(new Date(iso));
  return day(asOf) === day(new Date().toISOString()) ? today : undefined;
};

/** The part of Home a device keeps: the count, the team and today's events. */
export function paintedOf(d: Home | HomePainted): HomePainted {
  const today = stillToday(d.today, d.asOf);
  return { painted: true, asOf: d.asOf, greeting: d.greeting, team: d.team, ...(today ? { today } : {}), ...(d.todayRead ? { todayRead: d.todayRead } : {}) };
}

export const QUERIES = {
  // Who is signed in: a 401 shows sign-in (kernel.ts onSignedOut). Memory only.
  // The sign-in setting moves `login` and `recoveryNeeded`: a switch to the identity provider shows the recovery step at once.
  session: q("session", frameApi.session, { on: ["settings"] }),
  // The one Home entry: Home, the top bar's badge and the notifications read it (one event, one server build). The device keeps only what
  // paints a reload (`paintedOf`); Home shows it as such until the live read lands.
  home: q<Home | HomePainted>("home", homeApi.read, { persist: paintedOf, on: ["home", "approvals", "tasks"], settleMs: 2_000 }),
  // The board: Tasks' inventory, and the Agents door's live dot and today's spend.
  board: q("board", tasksApi.board, { persist: true, on: ["tasks", "fleet", "settings"], settleMs: 1_000 }),
  // Connections that worked and stopped: the phone's More sheet names the first under Connections. Memory only.
  reconnect: q("connections.banner", connectionsApi.banner, { on: ["connections"] }),
  // The roster and its attention strip (failed, idle, behind): Agents, the sidebar's faces, @-mentions.
  roster: q("agents.roster", agentsApi.read, { persist: true, on: ["fleet", "tasks", "settings"], settleMs: 1_000 }),
  // The Connections door, a module's Set up and Connect: the tiles and what each needs. Memory only.
  connections: q("connections", connectionsApi.list, { on: ["connections", "settings"] }),
  // What each warehouse source last brought in (Connections). Memory only.
  sources: q("connections.sources", connectionsApi.sources, { on: ["connections"] }),
  modules: q("modules", modulesApi.list, { persist: true, on: ["settings", "fleet"] }),
  // Official modules that fit what is connected (Connections). Memory only.
  suggestions: q("library.suggestions", modulesApi.suggestions, { on: ["connections", "settings"] }),
  // The Library's saved sources. Memory only.
  marketplaces: q("marketplaces", modulesApi.marketplaces, { on: ["settings"] }),
  // The enabled modules' pages: the Agents sidebar lists them. Before the kernel serves the route, a 404 is no pages.
  pages: q("pages", () => modulesApi.pages().catch((e: unknown) => {
    if (e instanceof HttpStatusError && e.status === 404) return { pages: [] };
    throw e;
  }), { persist: true, on: ["settings", "fleet"] }),
  // The roster the chat reads: who `@` offers (agents with a chat). Memory only.
  chatAgents: q("chat.agents", agentsApi.read),
};

/** One teammate's ways to reach it (its own Slack app, an address). Memory only. */
export const reachQuery = (agent: string) => q(`reach.${agent}`, () => modulesApi.reach(agent));

/** One agent's chat task and its earlier chats. Chats stay in memory: their text never goes to the device. */
export const chatsQuery = (agent: string) => q(`chat.${agent}`, () => chatApi.chats(agent), { on: ["chat"] });
/** One chat's thread (a task): its own chat and task events, and its approvals. */
export const threadQuery = (task: string) => q(`chat.thread.${task}`, () => tasksApi.task(task), { gcTime: 5 * 60_000, on: ["chat", "tasks", "approvals"], scoped: (t) => [task, t.id] });

/** One task (the task page): its own events, and its sub-tasks' and lineage's, whose changes name them. `find` looks a reference up under the board's prefix. */
export const taskQuery = (ref: string, find?: string) =>
  q(`task.${find === undefined ? ref : `${find}:${ref}`}`, () => (find === undefined ? tasksApi.task(ref) : tasksApi.find(ref, find)), {
    on: ["tasks", "approvals"],
    scoped: (t) => [t.id, ...t.children.map((c) => c.id), ...(t.lineage?.rows.map((r) => r.task.id) ?? [])],
  });
// A view that may have no task reads this: it never lands.
const NO_TASK: ReturnType<typeof taskQuery> = { key: "task.none", fetch: () => new Promise(() => {}), persist: false };
/** `taskQuery(ref)`, or a read that never lands while there is no task to read (a hook cannot be skipped). */
export const maybeTaskQuery = (ref: string | undefined, find?: string) => (ref ? taskQuery(ref, find) : NO_TASK);
/** One agent's page (a teammate's too): its runs, settings, handbook and memory. */
export const agentPageQuery = (key: string) => q(`agents.page.${key}`, () => agentsApi.page(key), { on: ["fleet", "tasks", "settings"] });
/** One agent's week: its scorecard. */
export const scorecardQuery = (key: string) => q(`agents.scorecard.${key}`, () => agentsApi.scorecard(key), { on: ["tasks", "fleet"] });
/** The teammates the owner can hire or has (Hire). */
export const teammatesQuery = q("teammates", agentsApi.teammates, { on: ["settings", "fleet", "connections"] });
/** A new teammate's first look: a run's progress is a task event. */
export const trialQuery = (ref: string) => q(`teammates.trial.${ref}`, () => agentsApi.trial(ref), { on: ["tasks"] });
/** What one module brings: its connections, routines, agents and README. */
export const moduleContentsQuery = (name: string) => q(`modules.contents.${name}`, () => modulesApi.contents(name), { on: ["connections", "settings", "fleet"] });
/** One settings scope (`core`, or a module's) with its recent revisions. */
export const settingsQuery = (scope: string) => q(`settings.${scope}`, () => settingsApi.read(scope), { on: ["settings"] });
/** One module's own on/off revisions, beside its settings scope's. */
export const moduleRevisionsQuery = (name: string) => q(`settings.revisions.module:${name}`, () => settingsApi.revisions(`module:${name}`), { on: ["settings"] });
/** The latest writes and their decisions (Decisions). */
export const decisionsQuery = (limit: number) => q(`decisions.${limit}`, () => opsApi.decisions(limit), { on: ["approvals"] });
/** The running release, a newer one, and the updater's last run (Settings > Updates). Saving the automatic-updates setting changes
 * what it promises; a release that settled or a problem an update found changes it too. */
export const updateQuery = q("updates.status", settingsApi.updateStatus, { on: ["settings", "updates"] });
/** Which installed channels can send now (Notifications). */
export const channelsQuery = q("notify.channels", pushApi.channels, { on: ["connections"] });

/** Home as a page reads it: `data` is only ever a live read (a device's painted copy is `painted`, until the live one lands); `count` is the needs badge either way. */
export function useHome() {
  const q = useQuery(QUERIES.home);
  const live = q.data && !("painted" in q.data) ? q.data : undefined;
  // A copy kept before midnight shows no events of a day that has ended.
  const painted = q.data && "painted" in q.data ? paintedOf(q.data) : undefined;
  return { ...q, data: live, painted, count: q.data?.greeting.needs ?? 0 };
}

/** What each tab reads first, warmed when the tab is hovered or focused. */
const VIEW_QUERIES: Record<string, Query<any>[]> = {
  home: [QUERIES.home],
  teammates: [QUERIES.roster],
  agents: [QUERIES.roster],
  modules: [QUERIES.modules],
};

/** Pages split off the first download (App.tsx loads them lazily); a hover, or an idle moment after boot, fetches them. */
export const VIEW_CHUNKS = {
  costs: () => import("./Costs"),
  flow: () => import("./Flow"),
  agents: () => import("./Agents"),
  modules: () => import("./Modules"),
  library: () => import("./Library"),
  scheduled: () => import("./Scheduled"),
  agentPage: () => import("./AgentPage"),
  modulePage: () => import("./ModulePage"),
  moduleView: () => import("./ModuleView"),
  appsPage: () => import("./modules/apps-platform/page"),
  run: () => import("./Run"),
  teammates: () => import("./Team"),
  teammate: () => import("./Teammate"),
  hire: () => import("./Hire"),
  decisions: () => import("./Decisions"),
  design: () => import("./Design"),
};

export function prefetchView(view: string) {
  // ignore: a failed prefetch loads when the view opens
  void VIEW_CHUNKS[view as keyof typeof VIEW_CHUNKS]?.().catch(() => {});
  for (const x of VIEW_QUERIES[view] ?? []) prefetch(x);
}

/** The page this device opens on is Tasks (or a task over it): the only one that needs the board's inventory at once. */
function landsOnBoard(): boolean {
  const h = hashPath();
  return h === "tasks" || h.startsWith("tasks?") || h.startsWith("t/");
}

/**
 * At boot, before React renders: the reads the first screen needs start together with the session check, instead of one
 * after another as each component mounts; meanwhile the device's last board paints (adoptStoredAccount).
 */
export function preloadBoot() {
  adoptStoredAccount();
  // ignore: a failed prefetch loads when the view opens
  const quiet = (p: Promise<unknown>) => void p.catch(() => {});
  quiet(load(QUERIES.session));
  if (landsOnBoard()) quiet(load(QUERIES.board));
  const h = hashPath();
  if (!h || h.startsWith("approvals/")) quiet(load(QUERIES.home));
  // The other pages' code once the first screen is up, so a tab never waits on a download.
  const idle = globalThis.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 2_000));
  // ignore: a failed prefetch loads when the view opens
  setTimeout(() => idle(() => Object.values(VIEW_CHUNKS).forEach((f) => void f().catch(() => {}))), 3_000);
}
