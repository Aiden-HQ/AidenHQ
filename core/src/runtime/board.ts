import { z } from "zod";
import {
  allowedKeysOf,
  boardRoutes,
  buildIdOf,
  connectionRoutes,
  connectionStatusPort,
  moduleRoutes,
  mountBoard,
  ownerMcp,
  pageRoutes,
  reachRoutes,
  PROVIDER_CONNECTIONS,
  sseRoutes,
  startHub,
  startSearchIndexer,
  type ConnectionDecl,
  type McpPorts,
  type ModelsPort,
  type PageDecl,
  type PagesPort,
  type ProviderInfo,
  type ProviderSignin,
  type SearchPorts,
  type SecretsPort,
  type SourcesPort,
  type StreamBus,
} from "../board/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
import { KERNEL_DIGEST, libraryListings, resolveRoute, savedMarketplaces, seedKernelModule, type FetchOpts, type ModuleHost, type Registry } from "../modhost/index.ts";
import { EMBEDDING_MODEL } from "../models/index.ts";
import type { Settings, SettingsPorts, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { runAfterSetup, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

export type BoardOpts = {
  // The one workspace this Board serves (the module host's, when one runs).
  ws: WorkspaceId;
  // The kernel's one listener, which the Board shares with 3a's sign-in routes.
  listen: HttpOptions;
  // The board's public origin; absent, the listener's own.
  origin?: string;
  // The loop's live-text bus (`createLoop().stream`); absent, a task's stream carries only its journaled replies.
  stream?: StreamBus;
  // The model providers' labels and terms, in the order shown, and their plan sign-in.
  providers?: ProviderInfo[];
  provider?: ProviderSignin;
  // Agents › Modules and the Library: where fetched modules land and how git fetches them.
  library?: { root: string; fetch: FetchOpts };
  // Task search's embeddings (`models.embed`); absent, search is keyword-only.
  search?: { model?: string; embed?: SearchPorts["embed"] };
  // The models' catalog (`models.catalog`) for the role picker; absent, its route refuses `not_wired`.
  models?: ModelsPort;
  pingMs?: number;
};

type Parts = {
  store: Store;
  identity: Identity;
  settings: Settings;
  view: SettingsView;
  writes: Writes;
  billing: SearchPorts["billing"];
  work: WorkDeps;
  ports: SettingsPorts;
  secret(name: string): string;
  modules?: ModuleHost;
  sources?: Pick<SourcesPort, "resync">;
};

// The model providers' connections belong to the kernel: their rows hang off a module row with no folder.
const PROVIDERS_MODULE = "models";
/** Reserves the providers' module and connection names; runs before any module loads, so none can take them. */
export const seedProviders = (store: Store, ws: WorkspaceId) => seedKernelModule(store, ws, PROVIDERS_MODULE, PROVIDER_CONNECTIONS);

// What each module's manifest says of its connections and sign-ins. The route is the one for the board's own address;
// 3a's sign-in decides each attempt's own route from the request it starts with.
function declsOf(registry: Registry, board: URL | undefined): ConnectionDecl[] {
  return [...registry.modules.values()].flatMap((m) =>
    Object.entries(m.manifest.connections ?? {}).map(([name, c]): ConnectionDecl => {
      const s = (m.manifest.signins ?? []).find((x) => x.connection === name);
      if (!s) return { name, module: m.name, title: m.manifest.title, kind: "connection" };
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      const oauth = typeof auth === "object" && "oauth" in auth ? auth.oauth : undefined;
      const redirect = s.route.https_only ? "https" : s.route.loopback_only ? "loopback" : oauth?.register === "dynamic" ? "register" : "preregistered";
      const route = resolveRoute({ redirect, ...(s.route.named_host ? { namedHost: true } : {}), ...(board ? { board } : {}), host: board?.host ?? "", signedBefore: false, ...(s.route.also_loopback ? { alsoLoopback: true } : {}) });
      const mode = typeof auth === "object" && "pairing" in auth ? "qr" : oauth?.device ? "device" : oauth ? "redirect" : "none";
      return { name, module: m.name, title: m.manifest.title, kind: "connection", why: s.missing, signin: { id: s.id, label: s.label, callbackPath: s.callback_path ?? `/${s.id}/callback`, mode, route } };
    }),
  );
}

const ModRow = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), state: z.enum(["loaded", "refused"]), why: z.string().nullable() });
const ConnRow = z.object({ name: z.string(), module: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable() });

// The owner MCP's modules and connections: the rows the loader and `reportStatus` keep, titled from the manifests, and the
// saved marketplaces' modules to browse (the Library's listing).
function mcpPorts(store: Store, m: ModuleHost | undefined, library: BoardOpts["library"]): McpPorts {
  return {
    modules: {
      async list(ws) {
        const { rows } = await store.pool.query("select name, tier, enabled, state, why from core.modules where workspace_id = $1 and digest <> $2 order by name", [ws, KERNEL_DIGEST]);
        return rows.map((raw) => {
          const r = ModRow.parse(raw);
          return { name: r.name, description: m?.registry.modules.get(r.name)?.manifest.description ?? "", tier: r.tier === "third-party" ? "third_party" : r.tier, enabled: r.enabled, state: r.enabled ? r.state : "off", ...(r.why ? { why: r.why } : {}) };
        });
      },
      ...(library ? { browse: async (ws: WorkspaceId) => (await libraryListings(store, ws, library.fetch)).listings } : {}),
    },
    connect: {
      async tiles(ws) {
        const { rows } = await store.pool.query("select name, module, status, problem from core.connections where workspace_id = $1 order by name", [ws]);
        return rows.map((raw) => {
          const r = ConnRow.parse(raw);
          return { module: r.module, connection: r.name, title: m?.registry.modules.get(r.module)?.manifest.title ?? r.name, status: r.status, ...(r.problem ? { problem: r.problem } : {}) };
        });
      },
    },
  };
}

/** The Board on the kernel's listener: its routes, sign-in, sessions, the owner MCP's OAuth server, the live streams, Connections, Modules, module pages and the owner MCP. */
export async function startBoard(http: Http, p: Parts, o: BoardOpts): Promise<{ close(): Promise<void> }> {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const https = origin.startsWith("https:") ? new URL(origin) : undefined;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const search: SearchPorts = { model: o.search?.model ?? EMBEDDING_MODEL, ...(o.search?.embed ? { embed: o.search.embed } : {}), billing: p.billing };
  const indexer = startSearchIndexer(store, search);
  const m = p.modules;
  // Pages wait on the manifest's strict `pages` schema (a key later phases own): none are offered yet.
  const pages: PagesPort = m
    ? {
        pages: () => [],
        invoke: (module, op, input, ms) => m.workers.invoke(module, op, input, ms),
        read: (connection, tool, args) => m.readOwner({ connection, tool, args }),
        registerOpNamespace: (prefix, schema) => m.registerOpNamespace(prefix, schema),
      }
    : {
        pages: () => [],
        invoke: async () => ({ error: "refused", why: "no module host runs in this build" }),
        read: async () => ({ kind: "refused", code: "not_wired", why: "no module host runs in this build" }),
      };
  const pageOf = (ws: WorkspaceId, id: string): PageDecl | undefined => pages.pages(ws).find((x) => x.id === id);
  // A module's JSON-map secret, in this workspace's vault; the page route has checked an entry before it is stored.
  const secrets: SecretsPort = m
    ? {
        keys: async (ws, module, secret) => (ws === m.registry.ws ? m.secretMaps.keys(module, secret) : []),
        put: async (ws, module, secret, key, entry) => {
          if (ws !== m.registry.ws) return refuse("not_found", "no such workspace");
          m.secretMaps.put(module, secret, key, entry);
          return { ok: true };
        },
      }
    : { keys: async () => [], put: async () => refuse("not_wired", "no module host runs in this build") };
  const routes = [
    ...boardRoutes({
      store,
      settings,
      writes: p.writes,
      work: p.work,
      ports: {
        search,
        status: connectionStatusPort(store),
        afterSetup: {
          async runAfterSetup(tx, ws) {
            await runAfterSetup({ ...p.work, tx, ws });
          },
        },
        pages: {
          keysOf(ws, id) {
            const page = pageOf(ws, id);
            return page ? allowedKeysOf(page, settings.catalog(ws), p.ports.modules(ws)) : undefined;
          },
        },
        ...(p.sources ? { sources: { resync: p.sources.resync } } : {}),
        ...(m ? { modules: { registry: (ws: WorkspaceId) => (ws === m.registry.ws ? m.registry : undefined) } } : {}),
        ...(o.models ? { models: o.models } : {}),
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...pageRoutes({ store, pages, settings, modules: p.ports.modules, writes: p.writes, secrets }),
    ...reachRoutes({
      store,
      pages,
      settings,
      secrets,
      // A module that offers reach and whose channel connection is connected: its bot takes messages naming any teammate.
      async bot(ws) {
        if (!m || ws !== m.registry.ws) return false;
        const { rows } = await store.pool.query("select distinct contributor from core.module_contributions where workspace_id = $1 and point = 'board.reach'", [ws]);
        const channels = rows.flatMap((r) => Object.entries(m.registry.modules.get(String(r.contributor))?.manifest.connections ?? {}).flatMap(([name, c]) => (c.channel ? [name] : [])));
        if (!channels.length) return false;
        return (await store.pool.query("select 1 from core.connections where workspace_id = $1 and name = any($2::text[]) and status = 'connected'", [ws, channels])).rowCount !== 0;
      },
    }),
    ...connectionRoutes({
      store,
      settings,
      ...(m ? { signin: m.signin } : {}),
      connections: { decls: () => (m ? declsOf(m.registry, https) : []) },
      providers: o.providers ?? [],
      ...(o.provider ? { provider: o.provider } : {}),
    }),
    ...(m && o.library ? moduleRoutes({ store, settings, modules: { registry: () => m.registry, marketplaces: (ws) => savedMarketplaces(store, ws) }, fetch: o.library.fetch, root: o.library.root }) : []),
  ];
  const mcp = ownerMcp({ store, routes, origin: () => origin, settings, ports: mcpPorts(store, m, o.library) });
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes: [...routes, ...mcp.routes], build: buildIdOf(o.listen.webDir) });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
