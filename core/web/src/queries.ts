// The board's cached reads (cache.ts): one place names each route's cache key and whether it may be kept on the device,
// so a page and the tab that prefetches it share the same entry.
import { api } from "./api";
import { homeApi } from "./kernel-home";
import { adoptStoredAccount, load, prefetch, useCached, type Persist } from "./cache";
import { chatApi } from "./kernel-chat";
import { frameApi } from "./kernel-frame";
import { agentsApi } from "./kernel-agents";
import { modulesApi } from "./kernel-modules";
import { HttpStatusError } from "./kernel";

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
}
const q = <T,>(key: string, fetch: () => Promise<T>, persist: Persist = true): Query<T> => ({ key, fetch, persist });

export const QUERIES = {
  // Who is signed in: a 401 (SignInRequired) shows sign-in. Memory only.
  session: q("session", frameApi.session, false),
  // The one Home entry: Home, the top bar's badge and the notifications read it (one event, one server build). Memory only.
  home: q("home", homeApi.read, false),
  // The board: Tasks' inventory, and the Agents door's live dot and today's spend.
  board: q("board", frameApi.board),
  // Connections that worked and stopped: the phone's More sheet names the first under Connections. Memory only.
  reconnect: q("connections.banner", frameApi.reconnect, false),
  // The roster and its attention strip (failed, idle, behind): the palette, the faces, @-mentions, Team.
  roster: q("agents.roster", agentsApi.read),
  // The legacy roster All agents still reads until the Agents door moves to the kernel (PR 5).
  legacyRoster: q("agents.roster.legacy", api.roster),
  agents: q("agents", api.agents),
  // The agents that build (the App builder, the Agent Architect), found by role: New app and New agent open their page.
  builders: q("build-builders", api.buildBuilders, false),
  modules: q("modules", api.modules),
  // The enabled modules' pages: the Agents sidebar lists them. Before the kernel serves the route, a 404 is no pages.
  pages: q("pages", () => modulesApi.pages().catch((e: unknown) => {
    if (e instanceof HttpStatusError && e.status === 404) return { pages: [] };
    throw e;
  })),
  // What the owner decides on is never read back from the device: memory only, refetched on every visit.
  approvals: q("approvals", api.approvals, false),
  needsYou: q("needs-you", api.needsYou, false),
  // The roster the chat reads: who `@` offers (agents with a chat). Memory only.
  chatAgents: q("chat.agents", chatApi.agents, false),
};

/** One agent's chat task and its earlier chats. Chats stay in memory: their text never goes to the device. */
export const chatsQuery = (agent: string) => q(`chat.${agent}`, () => chatApi.chats(agent), false);
/** One chat's thread (a task). */
export const threadQuery = (task: string) => q(`chat.thread.${task}`, () => chatApi.thread(task), false);

/** A teammate's "How to reach" card: live state, memory only. */
export const reachQuery = (key: string) => q(`agents.${key}.reach`, () => api.teammateReach(key), false);

export const scorecardQuery = (id: string) => q(`agents.${id}.scorecard`, () => api.scorecard(id));
export const agentProfileQuery = (key: string) => q(`agents.${key}.profile`, () => api.agentProfile(key).then((r) => r.profile));
/** Task titles stay off the device, like chats. */
export const agentOpenQuery = (key: string) => q(`agents.${key}.open`, () => api.agentOpenTasks(key), false);
/** The Activity tab: task titles and error text stay off the device. */
export const agentTimelineQuery = (key: string) => q(`agents.${key}.timeline`, () => api.agentTimeline(key).then((r) => r.entries), false);

export const useQuery = <T,>(query: Query<T>, onSignIn?: () => void) => useCached(query.key, query.fetch, { persist: query.persist, onSignIn });

/** What each tab reads first, warmed when the tab is hovered or focused. */
const VIEW_QUERIES: Record<string, Query<unknown>[]> = {
  home: [QUERIES.home],
  teammates: [QUERIES.roster],
  agents: [QUERIES.legacyRoster, QUERIES.agents],
  modules: [QUERIES.modules],
  decisions: [QUERIES.approvals],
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
  run: () => import("./Run"),
  design: () => import("./Design"),
  teammates: () => import("./Team"),
  teammate: () => import("./Teammate"),
  hire: () => import("./Hire"),
  decisions: () => import("./Decisions"),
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
  if (!h || h.startsWith("approvals/")) quiet(load(QUERIES.home.key, QUERIES.home.fetch, false));
  // The other pages' code once the first screen is up, so a tab never waits on a download.
  const idle = globalThis.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 2_000));
  // ignore: a failed prefetch loads when the view opens
  setTimeout(() => idle(() => Object.values(VIEW_CHUNKS).forEach((f) => void f().catch(() => {}))), 3_000);
}
