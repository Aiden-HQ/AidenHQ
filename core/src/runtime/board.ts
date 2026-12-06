import { mountBoard, sseRoutes, startHub, type AnyRoute, type StreamBus } from "../board/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
import type { Settings, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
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
  pingMs?: number;
  // More routes on the Board's gate (first run, today), beside sign-in's and the live streams.
  routes?: AnyRoute[];
};

type Parts = {
  store: Store;
  identity: Identity;
  settings: Settings;
  view: SettingsView;
  writes: Writes;
  secret(name: string): string;
};

/** The Board on the kernel's listener: sign-in, sessions, the owner MCP's OAuth server and the live streams. */
export function startBoard(http: Http, p: Parts, o: BoardOpts): { close(): Promise<void> } {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const routes = [...sseRoutes(store, hub, o.stream ?? createStream(), p.identity), ...(o.routes ?? [])];
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes });
  return {
    async close() {
      await hub.close();
    },
  };
}
