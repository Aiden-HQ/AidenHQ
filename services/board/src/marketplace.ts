// The Library's browse and Sources, and an agent's grants (docs/design/agent-and-module-pages.md). Read from the compiled
// module catalog (config/modules.json) and compiled config (paperclip.yaml): compile already reads every configured
// marketplace at its pinned sha, so the board fetches no code. A third-party marketplace's whole listing is there: the
// modules the instance installs, and the rest as browse rows (scripts/compiler/sources.ts browseMarketplaces).
import { moduleId } from "./modules.js";
import type { Compiled } from "./settings.js";
import type { InstallState } from "./library-install.js";

interface Entry {
  name: string;
  description?: string;
  enabled?: boolean;
  requires?: string[];
  agents?: string[];
  routines?: string[];
  connections?: string[];
  apps?: string[];
  revision?: string;
  marketplace?: string;
  tier?: string;
  /** A third-party listing the instance doesn't install (compile's browse). */
  browse?: boolean;
  source?: { url?: string };
  /** Library fields (scripts/modules.ts): a recipe's kind, needs, group, sample and schedule text; an index listing's author. */
  kind?: string;
  needs?: string[];
  group?: string;
  sample?: string;
  schedule?: string;
  author?: string;
  /** The kernel's row: every marketplace the instance reads, the default library included. */
  marketplaces?: { name: string; url: string; path?: string; sha: string; builtin?: boolean }[];
  setup_flow?: { title?: string };
  /** Its display name ("GitHub"): its sign-in's label or setup flow's title (compile). */
  label?: string;
  /** Write kinds it declares (kind → floor, scripts/modules.ts) and the secret names it mounts. */
  writes?: Record<string, { floor: number; panel?: boolean }>;
  secrets?: string[];
  setup?: string;
  /** A marketplace module's services that build from its source (scripts/modules.ts): the Library saves their image digests. */
  builds?: string[];
  /** Its own agents' module.yaml values before the instance's overrides: a grant is "read", "write" or a list of tools. */
  defaults?: { agents?: Record<string, { connections?: Record<string, "read" | "write" | string[]> }> };
}

const KINDS = ["agents", "connections", "channels", "apps"] as const;

function kindsOf(m: Entry): string[] {
  return [...(m.agents?.length ? ["agents"] : []), ...(m.connections?.length ? ["connections"] : []), ...(m.name.startsWith("channel-") ? ["channels"] : []), ...(m.apps?.length ? ["apps"] : [])];
}

/**
 * The catalog as the Library lists it: every module and recipe, installed or not, with its tier, publisher, needs (each connected
 * or not, by the board's one readiness rule: app.ts connectedOf) and the state of its Library install. What an install hands out
 * is the kernel's plan (GET /api/library/plan), never computed here.
 */
export function browseModules(catalog: Entry[], q: string, kind: string, connected: (module: string) => boolean = () => false, installs: Record<string, InstallState> = {}) {
  const needle = q.trim().toLowerCase();
  const recipe = (m: Entry) => m.kind === "recipe";
  return {
    modules: catalog
      .filter((m) => m.name !== "kernel")
      .filter((m) => (kind === "recipes" ? recipe(m) : kind === "modules" ? !recipe(m) : !KINDS.includes(kind as never) || kindsOf(m).includes(kind)))
      .filter((m) => !needle || `${m.name} ${m.description ?? ""} ${m.marketplace ?? ""}`.toLowerCase().includes(needle))
      .map((m) => ({
        name: m.name,
        id: moduleId(m),
        browse: Boolean(m.browse),
        description: m.description ?? "",
        marketplace: m.marketplace ?? "aidenhq",
        tier: m.tier ?? "official",
        kind: recipe(m) ? ("recipe" as const) : ("module" as const),
        ...(m.author ? { author: m.author } : {}),
        ...(recipe(m) ? { ...(m.group ? { group: m.group } : {}), ...(m.sample ? { sample: m.sample } : {}), ...(m.schedule ? { schedule: m.schedule } : {}) } : {}),
        needs: (m.needs ?? []).map((n) => {
          const module = n.replace(/\?$/, "");
          const row = catalog.find((x) => x.name === module);
          return { module, ...(row?.label ? { title: row.label } : {}), optional: n.endsWith("?"), installed: Boolean(row?.enabled), ...(row && !row.enabled ? { entry: moduleId(row) } : {}), connected: connected(module) };
        }),
        installed: Boolean(m.enabled),
        ...(m.builds?.length ? { builds: m.builds } : {}),
        ...(installs[moduleId(m)] ? { install: installs[moduleId(m)] } : {}),
        ...(m.setup_flow?.title ? { setupFlow: { title: m.setup_flow.title } } : {}),
      })),
  };
}

export class CommitUnreadable extends Error {}

/** What a lookup answers: `path` limits it to commits touching that folder; `at` asks as of that commit (no 7-day floor). */
export type Resolve = (repo: string, opts?: { path?: string; at?: string }) => Promise<{ sha: string; date: string }>;
const MIN_AGE_MS = 7 * 24 * 3600_000;
const TTL_MS = 10 * 60_000;

/**
 * The commit the board pins a marketplace at: the newest on the repo's default branch (touching `path`, when the source is a
 * folder) that is at least 7 days old (the supply-chain rule), from GitHub's commit metadata only (unauthenticated). With `at`,
 * the newest commit touching `path` as of that commit instead. Cached about ten minutes.
 */
export function createResolver(fetchFn: typeof fetch, now: () => number = Date.now): Resolve {
  const cache = new Map<string, { at: number; value: Promise<{ sha: string; date: string }> }>();
  const lookup = async (repo: string, path?: string, at?: string) => {
    const until = new Date(now() - MIN_AGE_MS).toISOString().replace(/\.\d+Z$/, "Z");
    const q = new URLSearchParams({ per_page: "1", ...(at ? { sha: at } : { until }), ...(path ? { path } : {}) });
    // ignore: an unreachable commit read is refused below
    const res = await fetchFn(`https://api.github.com/repos/${repo}/commits?${q}`, { headers: { accept: "application/vnd.github+json", "user-agent": "aidenhq-board" } }).catch(() => null);
    if (!res?.ok) throw new CommitUnreadable("can't read that repository's commits; it must be public or reachable");
    const [c] = (await res.json()) as { sha?: string; commit?: { committer?: { date?: string }; author?: { date?: string } } }[];
    if (!c?.sha) throw new CommitUnreadable("that repository has no commit older than 7 days to pin");
    return { sha: c.sha, date: c.commit?.committer?.date ?? c.commit?.author?.date ?? "" };
  };
  return (repo, opts = {}) => {
    const key = `${repo}\0${opts.path ?? ""}\0${opts.at ?? ""}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < TTL_MS) return hit.value;
    const value = lookup(repo, opts.path, opts.at);
    cache.set(key, { at: now(), value });
    value.catch(() => cache.delete(key));
    return value;
  };
}

const repoOf = (url?: string) => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url ?? "")?.[1];

/** Whether `head` is ahead of `base` (GitHub's compare): false when it is behind, diverged or unreadable. */
export type Descends = (repo: string, base: string, head: string) => Promise<boolean>;
export const createDescends = (fetchFn: typeof fetch): Descends => async (repo, base, head) => {
  // ignore: an unreachable compare reads as not ahead
  const res = await fetchFn(`https://api.github.com/repos/${repo}/compare/${base}...${head}`, { headers: { accept: "application/vnd.github+json", "user-agent": "aidenhq-board" } }).catch(() => null);
  return res?.ok ? ((await res.json().catch(() => ({}))) as { status?: string }).status === "ahead" : false;
};

/** The sources that update with AidenHQ itself: the official modules and the instance's own (by name), and the default Library the product supplies (the kernel row says `builtin`; a `library` the instance lists itself is an ordinary source). */
export const BUILT_IN = ["aidenhq", "local"];
const builtIn = (m: { name: string; builtin?: boolean }) => BUILT_IN.includes(m.name) || Boolean(m.builtin);

/**
 * The third-party sources compile has read (the built-in ones update with AidenHQ and are not listed). `latest` is the newest
 * commit old enough to pin that touches the source's own folder; `newer` is whether the folder changed since the pin, so
 * commits elsewhere in the repository never read as an update.
 */
export async function marketplacesOf(catalog: Entry[], resolve: Resolve, descends: Descends = async () => false) {
  const by = new Map<string, { name: string; source: string; path: string; sha: string; modules: number; newer: boolean; latest?: { sha: string; date: string } }>();
  // Every marketplace the instance reads, listed even with nothing in it.
  const hidden = new Set<string>(BUILT_IN);
  for (const m of catalog.find((x) => x.name === "kernel")?.marketplaces ?? []) {
    if (builtIn(m)) { hidden.add(m.name); continue; }
    by.set(m.name, { name: m.name, source: m.url, path: m.path ?? "", sha: m.sha, modules: 0, newer: false });
  }
  for (const m of catalog.filter((x) => x.name !== "kernel" && !hidden.has(x.marketplace ?? "aidenhq"))) {
    const name = m.marketplace!;
    const row = by.get(name) ?? { name, source: "", path: "", sha: "", modules: 0, newer: false };
    row.modules++;
    row.source ||= m.source?.url ?? "";
    row.sha ||= m.revision ?? "";
    by.set(name, row);
  }
  const rows = [...by.values()];
  await Promise.all(rows.map(async (row) => {
    const repo = repoOf(row.source);
    if (!repo || !row.sha) return;
    const path = row.path || undefined;
    // ignore: an unreadable commit reads as none
    const [latest, held] = await Promise.all([resolve(repo, { path }).catch(() => undefined), resolve(repo, { path, at: row.sha }).catch(() => undefined)]);
    // An update only when the newest folder commit builds on what is pinned (a pin on a release branch is not moved sideways).
    if (latest && held) Object.assign(row, { latest, newer: latest.sha !== held.sha && (await descends(repo, held.sha, latest.sha)) });
  }));
  return { marketplaces: rows };
}

/** The tools its module grants an agent on one connection (module.yaml as written), or null for an agent its module doesn't list. */
function moduleGrant(catalog: Entry[], key: string, connection: string, tools: { read: string[]; write: string[] }): string[] | null {
  const g = catalog.find((m) => m.defaults?.agents?.[key])?.defaults!.agents![key]!.connections?.[connection];
  return g === "read" ? tools.read : g === "write" ? [...tools.read, ...tools.write] : Array.isArray(g) ? g : null;
}

/** One agent's tools per connection, with their class and whether the agent holds them now (compile's effective grants) and by default (its module's). */
export function agentGrants(compiled: Compiled | null, catalog: Entry[], key: string) {
  const agent = compiled?.agents?.[key];
  if (!agent) return null;
  const moduleOf = new Map(catalog.flatMap((m) => (m.connections ?? []).map((c) => [c, m.name] as const)));
  return {
    connections: Object.entries(agent.enabled_tools ?? {}).map(([id, held]) => {
      const t = compiled?.mcp_servers?.[id]?.tools ?? {};
      const classed = [...(t.read ?? []).map((n) => [n, "read"] as const), ...(t.write ?? []).map((n) => [n, "write"] as const), ...(t.destructive ?? []).map((n) => [n, "destructive"] as const)];
      const byDefault = moduleGrant(catalog, key, id, { read: t.read ?? [], write: t.write ?? [] });
      return {
        id,
        module: moduleOf.get(id) ?? "",
        tools: classed.map(([name, cls]) => ({ name, class: cls, granted: held.includes(name), default: (byDefault ?? held).includes(name) })),
      };
    }),
  };
}
