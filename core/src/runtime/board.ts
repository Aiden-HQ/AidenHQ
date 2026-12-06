import { z } from "zod";
import {
  allowedKeysOf,
  boardRoutes,
  connectionRoutes,
  connectionStatusPort,
  moduleRoutes,
  mountBoard,
  ownerMcp,
  pageRoutes,
  PROVIDER_CONNECTIONS,
  sseRoutes,
  startHub,
  startSearchIndexer,
  type ConnectionDecl,
  type McpPorts,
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
import { EMBEDDING_MODEL } from "../models/index.ts";
import { KERNEL_DIGEST, resolveRoute, seedKernelModule, type FetchOpts, type ModuleHost, type Registry } from "../modhost/index.ts";
import type { Settings, SettingsPorts, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkDeps } from "../work/index.ts";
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
  // Task search's embeddings (`models.embed`); absent, search is keyword-only.
  search?: { model?: string; embed?: SearchPorts["embed"] };
  // The model providers' labels and terms, in the order shown, and their plan sign-in.
  providers?: ProviderInfo[];
  provider?: ProviderSignin;
  // Agents › Modules and the Library: where fetched modules land and how git fetches them.
  library?: { root: string; fetch: FetchOpts };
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

// The owner MCP's modules and connections: the rows the loader and `reportStatus` keep, titled from the manifests.
function mcpPorts(store: Store, m: ModuleHost | undefined): McpPorts {
  return {
    modules: {
      async list(ws) {
        const { rows } = await store.pool.query("select name, tier, enabled, state, why from core.modules where workspace_id = $1 and digest <> $2 order by name", [ws, KERNEL_DIGEST]);
        return rows.map((raw) => {
          const r = ModRow.parse(raw);
          return { name: r.name, description: m?.registry.modules.get(r.name)?.manifest.description ?? "", tier: r.tier === "third-party" ? "third_party" : r.tier, enabled: r.enabled, state: r.enabled ? r.state : "off", ...(r.why ? { why: r.why } : {}) };
        });
      },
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

/** The Board on the kernel's listener: its routes, live streams, module pages, Connections, Modules and the owner MCP. */
export async function startBoard(http: Http, p: Parts, o: BoardOpts): Promise<{ close(): Promise<void> }> {
  const { store, settings } = p;
  await seedKernelModule(store, o.ws, PROVIDERS_MODULE, PROVIDER_CONNECTIONS);
  const origin = o.origin ?? http.url;
  const https = origin.startsWith("https:") ? new URL(origin) : undefined;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const search: SearchPorts = { model: o.search?.model ?? EMBEDDING_MODEL, ...(o.search?.embed ? { embed: o.search.embed } : {}), billing: p.billing };
  const indexer = startSearchIndexer(store, search);
  const m = p.modules;
  // Pages wait on the strict `pages` schema (the manifest still parks it typed-loose): none are offered yet.
  const pages: PagesPort = m
    ? { pages: () => [], invoke: (module, op, input, ms) => m.workers.invoke(module, op, input, ms), registerOpNamespace: (prefix, schema) => m.registerOpNamespace(prefix, schema) }
    : { pages: () => [], invoke: async () => ({ error: "refused", why: "no module host runs in this build" }) };
  const pageOf = (ws: WorkspaceId, id: string): PageDecl | undefined => pages.pages(ws).find((x) => x.id === id);
  // A JSON-map secret has no writer in the module host yet: page secret maps refuse.
  const secrets: SecretsPort = { keys: async () => [], put: async () => refuse("not_wired", "page secret maps aren't available on this install") };
  const routes = boardRoutes({
    store,
    settings,
    writes: p.writes,
    work: p.work,
    ports: {
      status: connectionStatusPort(store),
      search,
      pages: { keysOf: (ws, id) => ((page) => (page ? allowedKeysOf(page, settings.catalog(ws), p.ports.modules(ws)) : undefined))(pageOf(ws, id)) },
      ...(p.sources ? { sources: { resync: p.sources.resync } } : {}),
    },
  });
  const all = [
    ...routes,
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...pageRoutes({ store, pages, settings, modules: p.ports.modules, writes: p.writes, secrets }),
    ...connectionRoutes({
      store,
      settings,
      ...(m ? { signin: m.signin } : {}),
      connections: { decls: () => (m ? declsOf(m.registry, https) : []) },
      providers: o.providers ?? [],
      ...(o.provider ? { provider: o.provider } : {}),
    }),
    ...(m && o.library ? moduleRoutes({ store, settings, modules: { registry: () => m.registry, marketplaces: async () => [] }, pages, fetch: o.library.fetch, root: o.library.root }) : []),
  ];
  const mcp = ownerMcp({ store, routes: all, origin: () => origin, settings, ports: mcpPorts(store, m) });
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes: [...all, ...mcp.routes] });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
