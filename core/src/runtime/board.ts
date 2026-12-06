import { boardRoutes, buildIdOf, connectionRoutes, connectionStatusPort, moduleRoutes, mountBoard, PROVIDER_CONNECTIONS, sseRoutes, startHub, startSearchIndexer, type ConnectionDecl, type ModelsPort, type ProviderInfo, type ProviderSignin, type SearchPorts, type SetupPort, type SourcesPort, type StreamBus } from "../board/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
import { ADDED_MODULE, resolveRoute, savedMarketplaces, seedKernelModule, type FetchOpts, type ModuleHost, type Registry } from "../modhost/index.ts";
import { EMBEDDING_MODEL } from "../models/index.ts";
import type { Settings, SettingsView } from "../settings/index.ts";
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
  // Built on the kernel's store once it opens.
  provider?: (store: Store) => ProviderSignin;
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
      const many = { ...(c.accounts === "many" ? { many: true } : {}), ...(m.name === ADDED_MODULE ? { added: true } : {}) };
      if (!s) return { name, module: m.name, title: m.manifest.title, kind: "connection", ...many };
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      const oauth = typeof auth === "object" && "oauth" in auth ? auth.oauth : undefined;
      const redirect = s.route.https_only ? "https" : s.route.loopback_only ? "loopback" : oauth?.register === "dynamic" ? "register" : "preregistered";
      const route = resolveRoute({ redirect, ...(s.route.named_host ? { namedHost: true } : {}), ...(board ? { board } : {}), host: board?.host ?? "", signedBefore: false, ...(s.route.also_loopback ? { alsoLoopback: true } : {}) });
      const mode = typeof auth === "object" && "pairing" in auth ? "qr" : oauth?.device ? "device" : oauth ? "redirect" : "none";
      const groups = Object.keys(oauth?.scopes.optional ?? {});
      return { name, module: m.name, title: m.manifest.title, kind: "connection", ...many, why: s.missing, signin: { id: s.id, label: s.label, callbackPath: s.callback_path ?? `/${s.id}/callback`, mode, ...(groups.length ? { groups } : {}), route } };
    }),
  );
}

// A module's setup flows (its manifest's `setup_flows`): a step that names an op runs it in the module's worker; a paste
// step without one stores its secret, checked as any pasted secret is.
const SETUP_MS = 30_000;
function setupPort(m: ModuleHost, settings: Settings): SetupPort {
  const flowsOf = (module: string) => m.registry.modules.get(module)?.manifest.setup_flows;
  return {
    flows(_ws, module) {
      return flowsOf(module)?.map((f) => ({ id: f.id, label: f.label, steps: f.steps.map((s) => ({ id: s.id, kind: s.kind, ...(s.secret ? { secret: s.secret } : {}), ...(s.values ? { values: s.values } : {}) })) }));
    },
    async run(ws, module, flow, step, input) {
      const s = flowsOf(module)?.find((f) => f.id === flow)?.steps.find((x) => x.id === step);
      if (!s) return refuse("not_found", `${module} has no setup step ${flow}.${step}`);
      // A pasted value is the kernel's alone: it never reaches module code, whatever the step declares.
      if (s.kind !== "paste") {
        if (!s.op) return refuse("invalid", `${flow}.${step} has nothing to run here`);
        const r = await m.workers.invoke(module, s.op, input, SETUP_MS);
        return "ok" in r ? { ok: true, value: r.value } : refuse(r.error === "no_handler" ? "not_found" : "refused", r.why);
      }
      if (!s.secret) return refuse("invalid", `${flow}.${step} names no secret to store`);
      const value = typeof input.value === "string" ? input.value : "";
      if (!value) return refuse("invalid", `paste the ${s.secret} as value`);
      const bad = await settings.checkSecret(ws, { module, name: s.secret, op: "set", value });
      if (bad) return bad;
      const saved = await m.saveSecret(module, s.secret, value);
      return "kind" in saved ? saved : { ok: true, value: { saved: s.secret } };
    },
  };
}

/** The Board on the kernel's listener: its routes, sign-in, sessions, the owner MCP's OAuth server, the live streams, Connections and Modules. */
export async function startBoard(http: Http, p: Parts, o: BoardOpts): Promise<{ close(): Promise<void> }> {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const https = origin.startsWith("https:") ? new URL(origin) : undefined;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const search: SearchPorts = { model: o.search?.model ?? EMBEDDING_MODEL, ...(o.search?.embed ? { embed: o.search.embed } : {}), billing: p.billing };
  const indexer = startSearchIndexer(store, search);
  const m = p.modules;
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
        ...(p.sources ? { sources: { resync: p.sources.resync } } : {}),
        ...(o.models ? { models: o.models } : {}),
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...connectionRoutes({
      store,
      settings,
      ...(m ? { signin: m.signin } : {}),
      connections: { decls: () => (m ? declsOf(m.registry, https) : []) },
      providers: o.providers ?? [],
      ...(o.provider ? { provider: o.provider(store) } : {}),
      ...(m ? { added: m.added, setup: setupPort(m, settings), secrets: { save: (_ws, module, secret, value) => m.saveSecret(module, secret, value) } } : {}),
    }),
    ...(m && o.library ? moduleRoutes({ store, settings, modules: { registry: () => m.registry, marketplaces: (ws) => savedMarketplaces(store, ws) }, fetch: o.library.fetch, root: o.library.root }) : []),
  ];
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes, build: buildIdOf(o.listen.webDir) });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
