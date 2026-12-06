import type { Refusal, WorkspaceId } from "../kinds/index.ts";

// Phase 3a's sign-in (`signin.start`, `callback`, `check`, `status`, `disconnect`), injected until it merges. Each
// declared sign-in's vendor callback is routed from its declaration (`callbackPath`), never derived from its name.
export type SigninStart = { url: string } | { device: { code: string; verifyUrl: string } } | { qr: string };
export type SigninPort = {
  routes(ws: WorkspaceId): { id: string; callbackPath: string }[];
  start(ws: WorkspaceId, connection: string, o: { account?: string; returnTo: string }): Promise<SigninStart | Refusal>;
  // Bound to its single-use PKCE state: a replayed or unknown state refuses.
  callback(ws: WorkspaceId, id: string, url: URL): Promise<{ returnTo: string } | Refusal>;
  check(ws: WorkspaceId, connection: string): Promise<{ status: string } | Refusal>;
  status(ws: WorkspaceId, connection: string): Promise<{ status: string; problem?: string | null } | Refusal>;
  disconnect(ws: WorkspaceId, connection: string): Promise<{ ok: true } | Refusal>;
};

// The core alone: no module declares a sign-in.
export const NO_SIGNIN: SigninPort = {
  routes: () => [],
  start: async () => ({ kind: "refused", code: "unknown_connection", why: "no module serves this connection" }),
  callback: async () => ({ kind: "refused", code: "not_found", why: "no such sign-in" }),
  check: async () => ({ kind: "refused", code: "unknown_connection", why: "no module serves this connection" }),
  status: async () => ({ kind: "refused", code: "unknown_connection", why: "no module serves this connection" }),
  disconnect: async () => ({ kind: "refused", code: "unknown_connection", why: "no module serves this connection" }),
};
