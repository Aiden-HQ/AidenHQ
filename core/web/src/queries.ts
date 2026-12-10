// The board's cached reads (cache.ts): one place names each route's cache key and whether it may be kept on the device,
// so a page and the tab that prefetches it share the same entry.
import { homeApi, type Home, type HomePainted } from "./kernel-home";
import { adoptStoredAccount, load, prefetch, useCached, type Persist } from "./cache";
import { chatApi } from "./kernel-chat";
import { frameApi } from "./kernel-frame";
import { agentsApi } from "./kernel-agents";
import { modulesApi } from "./kernel-modules";
import { HttpStatusError } from "./kernel";
import { connectionsApi } from "./kernel-connections";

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

export interface Query<T> {
  key: string;
  fetch: () => Promise<T>;
  /** Kept in localStorage across reloads (display data only); false keeps it in memory for this page load; a function keeps only what it returns. */
  persist: Persist;
  /** How long it stays in memory once no view reads it (the cache keeps entries for the page load by default). */
  gcTime?: number;
}
const q = <T,>(key: string, fetch: () => Promise<T>, persist: Persist = true, gcTime?: number): Query<T> => ({ key, fetch, persist, ...(gcTime === undefined ? {} : { gcTime }) });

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
  // Who is signed in: a 401 (SignInRequired) shows sign-in. Memory only.
  session: q("session", frameApi.session, false),
  // The one Home entry: Home, the top bar's badge and the notifications read it (one event, one server build). The device keeps only what
  // paints a reload (`paintedOf`); Home shows it as such until the live read lands.
  home: q<Home | HomePainted>("home", homeApi.read, paintedOf),
  // The board: Tasks' inventory, and the Agents door's live dot and today's spend.
  board: q("board", frameApi.board),
  // Connections that worked and stopped: the phone's More sheet names the first under Connections. Memory only.
  reconnect: q("connections.banner", frameApi.reconnect, false),
  // The roster and its attention strip (failed, idle, behind): Agents, the sidebar's faces, @-mentions.
  roster: q("agents.roster", agentsApi.read),
  // The Connections door, a module's Set up and Connect: the tiles and what each needs. Memory only.
  connections: q("connections", connectionsApi.list, false),
  // What each warehouse source last brought in (Connections). Memory only.
  sources: q("connections.sources", connectionsApi.sources, false),
  modules: q("modules", modulesApi.list),
  // Official modules that fit what is connected (Connections). Memory only.
  suggestions: q("library.suggestions", modulesApi.suggestions, false),
  // The Library's saved sources. Memory only.
  marketplaces: q("marketplaces", modulesApi.marketplaces, false),
  // The enabled modules' pages: the Agents sidebar lists them. Before the kernel serves the route, a 404 is no pages.
  pages: q("pages", () => modulesApi.pages().catch((e: unknown) => {
    if (e instanceof HttpStatusError && e.status === 404) return { pages: [] };
    throw e;
  })),
  // The roster the chat reads: who `@` offers (agents with a chat). Memory only.
  chatAgents: q("chat.agents", chatApi.agents, false),
};

/** One teammate's ways to reach it (its own Slack app, an address). Memory only. */
export const reachQuery = (agent: string) => q(`reach.${agent}`, () => modulesApi.reach(agent), false);

/** One agent's chat task and its earlier chats. Chats stay in memory: their text never goes to the device. */
export const chatsQuery = (agent: string) => q(`chat.${agent}`, () => chatApi.chats(agent), false);
/** One chat's thread (a task). */
export const threadQuery = (task: string) => q(`chat.thread.${task}`, () => chatApi.thread(task), false, 5 * 60_000);

/** Home as a page reads it: `data` is only ever a live read (a device's painted copy is `painted`, until the live one lands); `count` is the needs badge either way. */
export function useHome(onSignIn?: () => void) {
  const q = useQuery(QUERIES.home, onSignIn);
  const live = q.data && !("painted" in q.data) ? q.data : undefined;
  // A copy kept before midnight shows no events of a day that has ended.
  const painted = q.data && "painted" in q.data ? paintedOf(q.data) : undefined;
  return { ...q, data: live, painted, count: q.data?.greeting.needs ?? 0 };
}

export const useQuery = <T,>(query: Query<T>, onSignIn?: () => void) => useCached(query.key, query.fetch, { persist: query.persist, onSignIn, ...(query.gcTime === undefined ? {} : { gcTime: query.gcTime }) });

/** What each tab reads first, warmed when the tab is hovered or focused. */
const VIEW_QUERIES: Record<string, Query<unknown>[]> = {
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
  for (const x of VIEW_QUERIES[view] ?? []) prefetch(x.key, x.fetch, x.persist);
}

/** The page this device opens on is Tasks (or a task over it): the only one that needs the board's inventory at once. */
export function landsOnBoard(): boolean {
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
  quiet(load(QUERIES.session.key, QUERIES.session.fetch, false));
  if (landsOnBoard()) quiet(load(QUERIES.board.key, QUERIES.board.fetch));
  const h = hashPath();
  if (!h || h.startsWith("approvals/")) quiet(load(QUERIES.home.key, QUERIES.home.fetch, QUERIES.home.persist));
  // The other pages' code once the first screen is up, so a tab never waits on a download.
  const idle = globalThis.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 2_000));
  // ignore: a failed prefetch loads when the view opens
  setTimeout(() => idle(() => Object.values(VIEW_CHUNKS).forEach((f) => void f().catch(() => {}))), 3_000);
}
