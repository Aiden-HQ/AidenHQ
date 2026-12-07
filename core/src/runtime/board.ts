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
import type { Connection, Manifest } from "@aidenhq/core-sdk";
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

// The secret names an owner pastes for a connection: a header or path token, the credential the setup flow asks for.
const pastedSecret = (c: Connection): string | undefined => {
  const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : undefined;
  return typeof auth !== "object" ? undefined : "secret" in auth ? auth.secret : "path_token" in auth ? auth.path_token : undefined;
};

/**
 * What each module's manifest says of its connections and sign-ins. The route is the one for the board's own address;
 * 3a's sign-in decides each attempt's own route from the request it starts with. A connection needs a person when it has a
 * sign-in or a setup flow that pastes its credential; every other one (a module's own worker, a token the kernel holds)
 * is `internal` and has no tile, its health shows through its module.
 */
export function declsOf(modules: Iterable<{ name: string; manifest: Manifest }>, board: URL | undefined): ConnectionDecl[] {
  return [...modules].flatMap((m) =>
    Object.entries(m.manifest.connections ?? {}).map(([name, c]): ConnectionDecl => {
      const base = { name, module: m.name, title: c.title ?? m.manifest.title, kind: "connection" as const };
      const s = (m.manifest.signins ?? []).find((x) => x.connection === name);
      if (!s) {
        const secret = pastedSecret(c);
        const flow = secret ? (m.manifest.setup_flows ?? []).find((f) => f.steps.some((x) => x.kind === "paste" && x.secret === secret)) : undefined;
        return flow ? { ...base, ...(c.why ? { why: c.why } : {}), setup: { flow: flow.id, done: false } } : { ...base, internal: true };
      }
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      const adapter = c.transport.kind === "adapter";
      const oauth = typeof auth === "object" && "oauth" in auth ? auth.oauth : undefined;
      const redirect = s.route.https_only ? "https" : s.route.loopback_only ? "loopback" : oauth?.register === "dynamic" ? "register" : "preregistered";
      const route = resolveRoute({ redirect, ...(s.route.named_host ? { namedHost: true } : {}), ...(board ? { board } : {}), host: board?.host ?? "", signedBefore: false, ...(s.route.also_loopback ? { alsoLoopback: true } : {}) });
      const mode = adapter ? "qr" : oauth?.device ? "device" : oauth ? "redirect" : "none";
      return { ...base, why: s.missing, signin: { id: s.id, label: s.label, callbackPath: s.callback_path ?? `/${s.id}/callback`, mode, ...(s.phone ? { phone: true } : {}), route } };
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
          return { module: r.module, connection: r.name, title: m?.registry.modules.get(r.module)?.manifest.connections?.[r.name]?.title ?? m?.registry.modules.get(r.module)?.manifest.title ?? r.name, status: r.status, ...(r.problem ? { problem: r.problem } : {}) };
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
  // A JSON-map secret has no writer in the module host yet: page secret maps refuse.
  const secrets: SecretsPort = { keys: async () => [], put: async () => refuse("not_wired", "page secret maps aren't available on this install") };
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
    ...connectionRoutes({
      store,
      settings,
      ...(m ? { signin: m.signin, pairing: m.pairing } : {}),
      connections: { decls: () => (m ? declsOf(m.registry.modules.values(), https) : []) },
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
