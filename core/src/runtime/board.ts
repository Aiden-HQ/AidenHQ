import { boardRoutes, buildIdOf, mountBoard, sseRoutes, startHub, startSearchIndexer, type ModelsPort, type SearchPorts, type SourcesPort, type StreamBus } from "../board/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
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
  sources?: Pick<SourcesPort, "resync">;
};

/** The Board on the kernel's listener: its routes, sign-in, sessions, the owner MCP's OAuth server and the live streams. */
export function startBoard(http: Http, p: Parts, o: BoardOpts): { close(): Promise<void> } {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const search: SearchPorts = { model: o.search?.model ?? EMBEDDING_MODEL, ...(o.search?.embed ? { embed: o.search.embed } : {}), billing: p.billing };
  const indexer = startSearchIndexer(store, search);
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
        ...(p.sources ? { sources: { resync: p.sources.resync } } : {}),
        ...(o.models ? { models: o.models } : {}),
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
  ];
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes, build: buildIdOf(o.listen.webDir) });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
