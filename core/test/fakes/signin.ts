import { randomBytes } from "node:crypto";
import type { SigninPort } from "../../src/board/index.ts";
import type { WorkspaceId } from "../../src/kinds/index.ts";

// Phase 3a's sign-in, faked: each declared sign-in serves the connection of the same id, and each state completes once.
export function fakeSignin(declared: { id: string; callbackPath: string }[]) {
  const states = new Map<string, string>();
  const status = new Map<string, string>();
  const known = (c: string) => declared.some((x) => x.id === c);
  const port: SigninPort = {
    routes: (_ws: WorkspaceId) => declared,
    async start(_ws, connection, o) {
      if (!known(connection)) return { kind: "refused", code: "unknown_connection", why: "no such connection" };
      const state = randomBytes(12).toString("base64url");
      states.set(state, connection);
      return { url: `https://vendor.test/authorize?state=${state}&return=${encodeURIComponent(o.returnTo)}` };
    },
    async callback(_ws, id, url) {
      const state = url.searchParams.get("state") ?? "";
      if (states.get(state) !== id) return { kind: "refused", code: "invalid_state", why: "this sign-in link expired or was already used" };
      states.delete(state);
      status.set(id, "connected");
      return { returnTo: "/#/connections" };
    },
    check: async (_ws, c) => ({ status: status.get(c) ?? "needs_connect" }),
    status: async (_ws, c) => (known(c) ? { status: status.get(c) ?? "needs_connect" } : { kind: "refused", code: "unknown_connection", why: "no such connection" }),
    async disconnect(_ws, c) {
      status.set(c, "needs_connect");
      return { ok: true };
    },
  };
  return port;
}
