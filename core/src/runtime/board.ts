import { z } from "zod";
import {
  allowedKeysOf,
  boardRoutes,
  mountBoard,
  ownerMcp,
  pageRoutes,
  sseRoutes,
  startHub,
  startSearchIndexer,
  type McpPorts,
  type PageDecl,
  type PagesPort,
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
import type { ModuleHost } from "../modhost/index.ts";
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
  // Task search's embeddings (`models.embed`); absent, search is keyword-only.
  search?: { model?: string; embed?: SearchPorts["embed"] };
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

const ModRow = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), state: z.enum(["loaded", "refused"]), why: z.string().nullable() });
const ConnRow = z.object({ name: z.string(), module: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable() });

// The owner MCP's modules and connections: the rows the loader and the module host keep, titled from the manifests.
// A kernel-owned row (digest `kernel`, e.g. the model providers') is no module the owner installed.
function mcpPorts(store: Store, m: ModuleHost | undefined): McpPorts {
  return {
    modules: {
      async list(ws) {
        const { rows } = await store.pool.query("select name, tier, enabled, state, why from core.modules where workspace_id = $1 and digest <> 'kernel' order by name", [ws]);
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

/** The Board on the kernel's listener: its routes, sign-in, sessions, the live streams, module pages and the owner MCP. */
export function startBoard(http: Http, p: Parts, o: BoardOpts): { close(): Promise<void> } {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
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
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...pageRoutes({ store, pages, settings, modules: p.ports.modules, writes: p.writes, secrets }),
  ];
  const mcp = ownerMcp({ store, routes, origin: () => origin, settings, ports: mcpPorts(store, m) });
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes: [...routes, ...mcp.routes] });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
