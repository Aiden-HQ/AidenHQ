import type { SpeechVendor } from "../models/index.ts";
import { speechRoutes } from "./speech.ts";
import { allowedKeysOf, declaredPages, mcpPagesPort, pageRoutes, type PageDecl, type PagesPort } from "./pages.ts";
import { appAccessRoutes } from "./app-access.ts";
import { accessRoutes } from "./access.ts";
import { auditRoutes } from "./audit.ts";
import { appsOwnerTools } from "./apps-tools.ts";
import { connectionRoutes, connectionStatusPort, setupTripRoutes, type ConnectionDeps, type ProviderInfo, type SourceCoverageHint } from "./connections.ts";
import { contributed, flowChurnPort, taskLinesPort } from "./contributions.ts";
import { unboundOwnerRoutes, type AnyRoute } from "./route.ts";
import { boardRoutes } from "./routes.ts";
import { buildIdOf, mountBoard } from "./serve.ts";
import { mountSockets } from "./sockets.ts";
import { buildKit, proposeModule } from "./build-kit.ts";
import { moduleRoutes } from "./modules.ts";
import { ownerMcp, type AppSessionsPort } from "./mcp.ts";
import { pushRoutes } from "./push.ts";
import { reachRoutes } from "./reach.ts";
import { declsOf, setupPort } from "./setup.ts";
import { sharePort } from "./share-port.ts";
import { sourcesPort } from "./sources-port.ts";
import { sseRoutes, startHub, type StreamBus } from "./sse.ts";
import type { SearchPorts } from "../search/index.ts";
import { todayPort } from "./today.ts";
import type { BoxProofPort, ModelsPort, SecretsPort, SourcesPort, TelemetryPorts } from "./ports.ts";
import type { PrivacyState, UpdateStatus } from "./contract.ts";
import { appState } from "../code/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
import { KIT_KINDS, kitFiles, savedMarketplaces, type FetchOpts, type ModuleHost } from "../modhost/index.ts";
import type { ProviderSignin } from "../models/index.ts";
import { APP_BOUNDS, MODULE_BOUNDS, ownRepo, type AppCode, type OwnerTickets } from "../sandbox/index.ts";
import type { Settings, SettingsPorts, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { runAfterSetup, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import { isOwner } from "../identity/index.ts";

/** The update loop as the Board asks it (lifecycle `ownerUpdates`). */
export type OwnerUpdates = TelemetryPorts & { /** Settings › Privacy (lifecycle/telemetry.ts); absent before the kernel opened. */ privacy?(): Promise<PrivacyState>; updateNow(): Promise<string>; retryRefused(manifestSha256?: string): Promise<string>; refused(): Promise<{ release: string; manifestSha256: string; reason: string; at: Date } | undefined>; status(): Promise<NonNullable<UpdateStatus>> };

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
  // Built on the kernel's store once it opens.
  provider: (store: Store) => ProviderSignin;
  // Agents › Modules and the Library: where fetched modules land and how git fetches them.
  library: { root: string; fetch: FetchOpts };
  // The models' catalog (`models.catalog`) for the role picker.
  models: ModelsPort;
  // The speech vendor; absent, speech through OpenRouter reads as having no key.
  speech?: SpeechVendor;
  pingMs?: number;
  // More routes on the Board's gate (first run, today), beside sign-in's and the live streams.
  routes?: (p: Parts & { ws: WorkspaceId }) => AnyRoute[];
  // The update loop (Update now, Retry): absent where no updater runs (no updater socket), its routes and tool refuse.
  updates?: OwnerUpdates;
  // The release proof graduation asks for.
  boxProof: BoxProofPort;
};

type Parts = {
  store: Store;
  identity: Identity;
  settings: Settings;
  view: SettingsView;
  writes: Writes;
  billing: SearchPorts["billing"];
  /** Task search, which the runtime keeps indexed. */
  search: SearchPorts;
  work: WorkDeps;
  ports: SettingsPorts;
  secret(name: string): string;
  modules: ModuleHost;
  // The vault holding `vapid.json` and the notice queue, for the devices card.
  vault: { get(name: string): string | undefined; put(name: string, value: string): void };
  notices: { test(module: string): Promise<{ sent: boolean; off?: true; reason?: string }>; ready(): Promise<{ module: string; up: boolean }[]> };
  // The source runner's resync (absent where no runner runs) and the consumer's replay; the rest of `SourcesPort` is built here from the store.
  sources: { resync: SourcesPort["resync"]; scopesEmpty: NonNullable<ConnectionDeps["scopesEmpty"]>; replay: SourcesPort["replay"]; coverage: () => SourceCoverageHint[]; connectionOf: (source: string) => string | undefined };
  // The apps gate's app sessions, for the owner MCP's `app_session`.
  appSessions: AppSessionsPort;
  // The instance repository's main, for the owner MCP's `build_guide`; absent without an instance repository.
  instanceBase?: () => Promise<string | null>;
  // A local module's files at the instance repository's main, with that commit; and the module put at a commit that landed
  // (its pinned source). Absent without an instance repository.
  instanceModule?: (name: string) => Promise<{ base: string; files: { path: string; mode?: string; data?: Buffer }[] } | Refusal>;
  pin?: (name: string, sha: string) => Promise<string | undefined>;
  // An app's code for the owner MCP's build handover: the app starter and an app's repository, and where the agents' repositories live.
  appCode?: AppCode;
  appTickets?: OwnerTickets;
  agentsOrgs?: () => string[];
};


/** The Board on the kernel's listener: its routes, sign-in, sessions, the owner MCP's OAuth server, the live streams, Connections, Modules, module pages and the owner MCP. */
export async function startBoard(http: Http, p: Parts, o: BoardOpts): Promise<{ close(): Promise<void> }> {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const https = origin.startsWith("https:") ? new URL(origin) : undefined;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const { search } = p;
  const m = p.modules;
  const updates = o.updates;
  // Home's Today card: its slot is kept by the board's own pass, never by a request.
  const today = todayPort(store, m);
  today.start();
  // The pages of the modules running now: a module turned off leaves the registry, and its pages with it.
  const pages: PagesPort = {
    pages: () => declaredPages(m.registry.modules.values()),
    digestOf: (module) => m.registry.modules.get(module)?.digest,
    invoke: (module, op, input, ms) => m.workers.invoke(module, op, input, ms),
    read: (connection, tool, args) => m.readOwner({ connection, tool, args }),
    registerOpNamespace: (prefix, schema) => m.registerOpNamespace(prefix, schema),
  };
  const pageOf = (ws: WorkspaceId, id: string): PageDecl | undefined => pages.pages(ws).find((x) => x.id === id);
  // A module's secrets, in this workspace's vault.
  const secrets: SecretsPort = {
    save: async (ws, module, secret, value) => (ws === m.registry.ws ? m.secrets.ownerSave(module, secret, value) : refuse("not_found", "no such workspace")),
    keys: async (ws, module, secret) => (ws === m.registry.ws ? m.secrets.keys(module, secret) : []),
    putEntry: async (ws, module, secret, key, entry) => (ws === m.registry.ws ? m.secrets.ownerSaveEntry(module, secret, key, entry) : refuse("not_found", "no such workspace")),
  };
  // The connection declarations as the Board reads them, for its own routes and the owner MCP alike.
  const connectionDecls = (ws: WorkspaceId) => declsOf(m.registry.modules.values(), https, (module, key) => p.view.get(ws, key));
  const setup = setupPort(m, settings, p.writes, https, (ws, module, key) => p.view.get(ws, key));
  const routes = [
    ...boardRoutes({
      store,
      settings,
      writes: p.writes,
      work: p.work,
      ...(search.summaries ? { summary: { models: search.summaries.models, billing: p.billing } } : {}),
      ports: {
        search,
        // Home's Today card: the owner's calendar from the module that declares `board.reads` `calendar_today`.
        today,
        // Reach is set by a connected owner channel: a loaded module's connection that declares `channel`.
        status: connectionStatusPort(store, settings, { reach: () => [...m.registry.modules.values()].flatMap((x) => Object.entries(x.manifest.connections ?? {}).flatMap(([connection, c]) => (c.channel ? [{ connection, title: c.title ?? x.manifest.title }] : []))) }),
        afterSetup: {
          async runAfterSetup(tx, ws) {
            await runAfterSetup({ ...p.work, tx, ws });
          },
        },
        connects: m.signin,
        taskLines: taskLinesPort(store, m),
        flowChurn: flowChurnPort(store, m),
        pages: {
          keysOf(ws, id) {
            const page = pageOf(ws, id);
            return page ? allowedKeysOf(page, settings.catalog(ws), p.ports.modules(ws)) : undefined;
          },
        },
        sources: sourcesPort(p.work, p.sources),
        modules: { registry: (ws: WorkspaceId) => (ws === m.registry.ws ? m.registry : undefined), catalogue: () => m.catalogue() },
        skills: { list: (ws: WorkspaceId) => (ws === m.registry.ws ? [...m.skills().entries()].map(([id, s]) => ({ id, summary: s.summary })).sort((a, b) => a.id.localeCompare(b.id)) : []) },
        models: o.models,
        boxProof: o.boxProof,
        // The Settings page's Retry: the refused update itself, and the loop's re-run of it as the owner's request.
        ...(updates
          ? {
              updates: {
                refused: async () => {
                  const r = await updates.refused();
                  return r ? { release: r.release, manifestSha256: r.manifestSha256, reason: r.reason, at: r.at.toISOString() } : undefined;
                },
                retry: (manifestSha256: string) => updates.retryRefused(manifestSha256),
                status: () => updates.status(),
                updateNow: () => updates.updateNow(),
                ...(updates.privacy ? { privacy: updates.privacy } : {}),
                ...(updates.boardHealth ? { boardHealth: updates.boardHealth } : {}),
                ...(updates.prepareReport ? { prepareReport: updates.prepareReport } : {}),
                ...(updates.sendReport ? { sendReport: updates.sendReport } : {}),
              },
            }
          : {}),
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...pageRoutes({ store, pages, settings, modules: p.ports.modules, writes: p.writes, secrets }),
    ...appAccessRoutes({ store, origin: () => origin }),
    ...accessRoutes({ vault: p.vault }),
    ...auditRoutes({ store }),
    ...pushRoutes({ store, devices: p.identity, vault: p.vault, notices: p.notices }),
    ...reachRoutes({
      store,
      pages,
      settings,
      secrets,
      status: async (ws, module, view, agent) => (ws === m.registry.ws ? m.agentStatus(module, view, agent) : undefined),
      // A module that offers reach and whose channel connection is connected: its bot takes messages naming any teammate.
      async bot(ws) {
        if (ws !== m.registry.ws) return false;
        const offering = new Set((await contributed(store, ws, "board.reach")).map((r) => r.contributor));
        const channels = [...offering].flatMap((module) => Object.entries(m.registry.modules.get(module)?.manifest.connections ?? {}).flatMap(([name, c]) => (c.channel ? [name] : [])));
        if (!channels.length) return false;
        return (await store.pool.query("select 1 from core.connections where workspace_id = $1 and name = any($2::text[]) and status = 'connected'", [ws, channels])).rowCount !== 0;
      },
    }),
    ...connectionRoutes({
      store,
      settings,
      appState: (ws: WorkspaceId) => appState(store, ws, p.vault),
      scopesEmpty: p.sources.scopesEmpty,
      sourceCoverage: p.sources.coverage,
      sourceConnection: p.sources.connectionOf,
      signin: m.signin,
      pairing: m.pairing,
      connections: { decls: connectionDecls, organisations: () => m.organisations() },
      providers: o.providers ?? [],
      provider: o.provider(store),
      added: m.added,
      setup,
      secrets,
    }),
    ...setupTripRoutes({ setup }),
    ...speechRoutes({ store, setting: async (ws) => (await settings.read(ws, [{ kind: "setting", key: "speech" }]))[0]?.value, billing: p.billing, modules: m, vendor: o.speech }),
    ...(o.routes ? o.routes({ ...p, ws: o.ws }) : []),
    ...moduleRoutes({ store, settings, modules: { registry: () => m.registry, catalogue: () => m.catalogue(), consent: (dir, tier, alsoOn) => m.consent(dir, tier, alsoOn), marketplaces: (ws) => savedMarketplaces(store, ws), advisories: async () => { const got = await m.readOwner({ connection: "library_hub", tool: "advisories", args: {} }); return got.kind === "ok" ? got.result : []; } }, fetch: o.library.fetch, root: o.library.root, share: sharePort(m, p.writes) }),
  ];
  const mcp = ownerMcp({ store, routes, origin: () => origin, settings, ports: { appSessions: p.appSessions, ...(updates ? { updater: { update: async (_ws, to, _by, manifestSha256) => ({ said: to === "main" ? await updates.updateNow() : await updates.retryRefused(manifestSha256) }) } } : {}), pages: mcpPagesPort(routes, pages, () => origin) } });
  // The apps tools: their text is the apps platform's own files (its folder, wherever the loader found it), the base the instance's main.
  for (const t of appsOwnerTools({
    dir: () => m.registry.holder("apps_host")?.dir,
    ...(p.instanceBase ? { base: p.instanceBase } : {}),
    // Only the apps platform's own `apps` connection: another module that claims the name never gets these calls.
    tool: async (ws, user, c) =>
      ws !== m.registry.ws ? { kind: "refused" as const, code: "not_found", why: "no such workspace" }
      : !m.registry.holder("apps_host") || m.registry.connection("apps")?.module !== m.registry.holder("apps_host") ? { kind: "refused" as const, code: "not_wired", why: "the apps platform is not running" }
      : c.key ? p.writes.ownerWrite(ws, { connection: "apps", tool: c.tool, args: c.args, user, key: c.key })
      : m.readOwner({ connection: "apps", tool: c.tool, args: c.args }),
  }))
    mcp.registerOwnerTool(t);
  // The build handover: the owner's Claude downloads a kit (or a local module's files), edits it and proposes it back as the owner's own
  // `code.propose_module` write. The kits are the library hub's, the local module's files the loaded folder.
  const kit = buildKit({
    kit: (kind, name) => {
      const dir = m.registry.holder("hub")?.dir;
      const k = KIT_KINDS.find((x) => x === kind);
      const org = p.agentsOrgs?.()[0];
      return dir && k ? kitFiles(dir, k, name, org ? { org } : {}) : { refused: "this instance has no build kits (the library-hub module is off)" };
    },
    ...(p.appCode ? { app: { start: p.appCode.start, ownRepo, bounds: APP_BOUNDS } } : {}),
    kinds: KIT_KINDS,
    bounds: MODULE_BOUNDS,
    existing: async (name) => (p.instanceModule ? p.instanceModule(name) : refuse("no_instance_repo", "this install has no instance repository")),
    propose: proposeModule({ store, writes: p.writes, instanceBase: p.instanceBase, instanceModule: p.instanceModule, pin: p.pin, appCode: p.appCode, appTickets: p.appTickets }),
    stillOwner: (ws, user) => isOwner(store.pool, ws, user),
  });
  for (const t of kit.tools) mcp.registerOwnerTool(t);
  const mounted = mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), catalog: (ws) => settings.catalog(ws), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes: [...routes, ...mcp.routes, ...kit.routes], build: buildIdOf(o.listen.webDir) });
  mountSockets(http, { ws: o.ws, pool: store.pool, identity: p.identity, origin: () => origin, modules: m });
  // Every owner route of the contract has its handler, so a tool's call never finds one missing on the owner's first try.
  const unbound = unboundOwnerRoutes(mounted);
  if (unbound.length) throw new Error(`board: owner routes without a handler: ${unbound.join(", ")}`);
  return {
    async close() {
      today.stop();
      await hub.close();
    },
  };
}
