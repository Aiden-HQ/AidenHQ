import { createHash, randomBytes } from "node:crypto";
import type { AttemptRef, SandboxId, WorkspaceId } from "../kinds/index.ts";
import type { Vault } from "../modhost/index.ts";
import { sandboxCaller } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import { agentSigner, IDENTITY_HEADER, READ_ONLY_MEMBER } from "./app-identity.ts";

// A box's session at one of the apps (legacy's test-user session at the gate's canary listener): a UI review pass of an
// AidenHQ app browses it signed in, as a member that may only read, the way app_view sees it. A module's box op asks for one
// (box-ops.ts `app_session`); the box gets only an opaque cookie for <app>.app-session.localhost, which the launcher's box
// listener sends here. Every request is checked against the kernel's records again: the cookie's box must still be a trusted
// session whose work item the same attempt holds, and the app must still run. The relay passes GET and HEAD only, adds the
// read-only identity itself (the box never holds it) and strips every AidenHQ credential both ways. Kept in memory: a
// kernel restart ends every one, and the toolkit signs in again.

export const APP_SESSION_COOKIE = "aidenhq-app-session";
const TTL_MS = 60 * 60_000;
const SIGNED_OUT = "sign in first";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "content-length"]);
// Board, gate and AidenHQ cookies, and the session's own: never to an app, and an app may set none.
const AUTH_COOKIE = /^(__secure-|__host-)?(better-auth\.|aidenhq-)/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

type Bound = { ws: WorkspaceId; sandbox: SandboxId; gen: number; attempt: string; agentKey: string; app: string; until: number };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const signedOut = () => new Response(`${SIGNED_OUT}\n`, { status: 401, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

export type BoxAppSessions = ReturnType<typeof boxAppSessions>;

export function boxAppSessions(d: { store: Store; vault: Pick<Vault, "get" | "put">; now?: () => number }) {
  const now = d.now ?? Date.now;
  const live = new Map<string, Bound>();
  const sign = agentSigner(d.vault, now);
  const sweep = () => {
    for (const [k, b] of live) if (b.until <= now()) live.delete(k);
  };
  const appOf = async (ws: WorkspaceId, app: string) => {
    const { rows } = await d.store.pool.query(
      `select a.address from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [ws, app],
    );
    return rows[0] ? { address: typeof rows[0].address === "string" ? rows[0].address : null } : undefined;
  };

  return {
    /** A session for the box `sandbox` (generation `gen`) of the attempt `ref`, at `app`: its cookie, or why not. */
    async mint(ref: AttemptRef, box: { sandbox: SandboxId; gen: number }, app: string): Promise<{ cookie: { name: string; value: string; expires: string } } | { refused: string }> {
      const a = await appOf(ref.ws, app);
      if (!a) return { refused: `no enabled app ${app}` };
      if (!a.address) return { refused: `${app} isn't running: deploy or restart it first` };
      const { rows } = await d.store.pool.query("select key from core.agents where workspace_id = $1 and id = $2", [ref.ws, ref.agent]);
      const agentKey = rows[0] ? String(rows[0].key) : "";
      if (!agentKey) return { refused: "this session acts for no agent" };
      sweep();
      const token = randomBytes(32).toString("base64url");
      const until = now() + TTL_MS;
      live.set(sha256(token), { ws: ref.ws, sandbox: box.sandbox, gen: box.gen, attempt: ref.attempt, agentKey, app, until });
      return { cookie: { name: APP_SESSION_COOKIE, value: token, expires: new Date(until).toISOString() } };
    },

    /** One request of a box's browser at `app` (the launcher's box listener sends it here): `path` is the app's own path. */
    async relay(req: Request, app: string, path: string): Promise<Response> {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("read-only: this session may only GET and HEAD\n", { status: 405, headers: { allow: "GET, HEAD", "content-type": "text/plain" } });
      const cookies = (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim()).filter(Boolean);
      const mine = cookies.filter((c) => c.startsWith(`${APP_SESSION_COOKIE}=`)).map((c) => c.slice(APP_SESSION_COOKIE.length + 1));
      const token = mine.length === 1 ? (mine[0] ?? "") : "";
      const b = TOKEN.test(token) ? live.get(sha256(token)) : undefined;
      if (!b || b.app !== app || b.until <= now()) return signedOut();
      const c = await d.store.tx((tx) => sandboxCaller(tx, { id: b.sandbox, gen: b.gen }));
      if (!c || c.ws !== b.ws || c.kind !== "session" || c.untrusted || c.ref?.attempt !== b.attempt) {
        live.delete(sha256(token));
        return signedOut();
      }
      const a = await appOf(b.ws, app);
      if (!a?.address) return new Response("not found: the app isn't running\n", { status: 404, headers: { "content-type": "text/plain" } });
      const base = `http://${a.address}`;
      const u = new URL(req.url);
      const to = new URL(`${base}/${path.replace(/^\/+/, "")}${u.search}`);
      if (to.origin !== base) return new Response("not found\n", { status: 404 });
      const headers = new Headers();
      for (const [k, v] of req.headers) if (!HOP.has(k) && !k.startsWith("x-aidenhq-") && k !== "cookie") headers.set(k, v);
      const kept = cookies.filter((x) => !AUTH_COOKIE.test(x.split("=")[0] ?? ""));
      if (kept.length) headers.set("cookie", kept.join("; "));
      headers.set(IDENTITY_HEADER, sign(app, b.agentKey, READ_ONLY_MEMBER));
      let r: Response;
      try {
        r = await fetch(to, { method: req.method, headers, redirect: "manual" });
      } catch {
        return new Response("the app isn't reachable\n", { status: 502, headers: { "content-type": "text/plain" } });
      }
      const out = new Headers();
      for (const [k, v] of r.headers) if (!HOP.has(k) && k !== "set-cookie" && k !== "content-encoding") out.set(k, v);
      for (const sc of r.headers.getSetCookie()) if (!AUTH_COOKIE.test(sc.split("=")[0]?.trim() ?? "")) out.append("set-cookie", sc);
      return new Response(req.method === "HEAD" ? null : r.body, { status: r.status, headers: out });
    },
  };
}
