import type { ModuleHost } from "../modhost/index.ts";
import { setupGuide } from "./connections.ts";
import { boardListen } from "./serve.ts";
import { declsOf, setupFlows } from "./setup.ts";
import { startBoard } from "./start.ts";

/** The Board as the kernel composes it (`startCore`'s `parts.board`): its listener, and the chat's setup guide over the loaded modules. */
export const boardPart = {
  startBoard,
  listen: boardListen,
  setupGuide: (host: ModuleHost, https: string | undefined, origin: string | undefined) => (module: string) =>
    setupGuide({ flows: (m) => setupFlows(host, m), connection: (m) => declsOf(host.registry.modules.values(), https ? new URL(https) : undefined).find((c) => c.module === m && c.signin)?.name, status: host.signin.status }, module, new URL(origin ?? "http://localhost").host),
};
export type BoardPart = typeof boardPart;
