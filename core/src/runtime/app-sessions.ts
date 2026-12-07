import { createHash, randomBytes } from "node:crypto";
import type { AttemptRef, SandboxId } from "../kinds/index.ts";
import { GATE_HEADER, type Vault } from "../modhost/index.ts";
import { authorize, type LimitsOf } from "../policy/index.ts";
import { sandboxCaller } from "../sandbox/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { agentSigner, READ_ONLY_MEMBER } from "./app-identity.ts";

// A box's session at one of the apps (legacy's test-user session at the gate's canary listener): a UI review pass of an
// AidenHQ app browses it signed in, as a member that may only read, the way app_view sees it. A module's box op asks for one
// (box-ops.ts `app_session`); the box gets only an opaque cookie for <app>.app-session.localhost, which the launcher's box
// listener sends here, and the kernel relays it to the apps gate as <app>.app-session.internal (only the gate reaches an
// app's network). The gate asks the kernel about the token on every request (`check`), as it does an owner's app session,
// and gets the read-only identity the kernel signs: the box never holds it. A check needs the cookie's box to still be a
// trusted session whose work item the same attempt holds, the attempt's code_session and app_view grants, the module's own
// word again every half minute, and the app still running. GET and HEAD only, here and at the gate. Kept in memory: a
// kernel restart ends every one, and the toolkit signs in again.

export const APP_SESSION_COOKIE = "aidenhq-app-session";
const TTL_MS = 60 * 60_000;
const RECHECK_MS = 30_000;
const SIGNED_OUT = "sign in first";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "content-length"]);
// Board, gate and AidenHQ cookies, and the session's own: never to an app, and an app may set none.
const AUTH_COOKIE = /^(__secure-|__host-)?(better-auth\.|aidenhq-)/i;
const TOKEN = /^ahqb_[A-Za-z0-9_-]{43}$/;
const GRANTS = [
  { connection: "code", tool: "code_session" },
  { connection: "apps", tool: "app_view" },
];

/** The module's own word that this attempt's box may still have the session (box-ops.ts asks its box op again). */
export type Recheck = () => Promise<boolean>;
type Bound = { ref: AttemptRef; sandbox: SandboxId; gen: number; agentKey: string; app: string; until: number; recheck: Recheck; checked: number; asking?: Promise<boolean> };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const signedOut = () => new Response(`${SIGNED_OUT}\n`, { status: 401, headers: { "content-type": "text/plain", "cache-control": "no-store" } });

export type BoxAppSessions = ReturnType<typeof boxAppSessions>;

/** `origin(app)`: where the box's Chrome opens the app (the box listener's port); `gateUrl`: the gate's visitor door. */
export function boxAppSessions(d: { store: Store; vault: Pick<Vault, "get" | "put">; limits: LimitsOf; origin: (app: string) => string; gateUrl: string; gateSecret: () => string; now?: () => number }) {
  const now = d.now ?? Date.now;
  const live = new Map<string, Bound>();
  const sign = agentSigner(d.vault, now);
  const running = async (q: Tx["query"], ws: string, app: string) => {
    const { rows } = await q(
      `select a.address from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [ws, app],
    );
    return rows[0] ? { address: typeof rows[0].address === "string" ? rows[0].address : null } : undefined;
  };

  // One question to the module at a time per session: a page's parallel requests wait for the same answer.
  const again = (b: Bound) =>
    (b.asking ??= b
      .recheck()
      .catch(() => false)
      .then((ok) => {
        if (ok) b.checked = now();
        return ok;
      })
      .finally(() => delete b.asking));

  /** The binding behind `token` for `app` while every check holds; a failed check ends it. */
  async function bound(token: string, app: string): Promise<Bound | undefined> {
    const key = sha256(token);
    const b = TOKEN.test(token) ? live.get(key) : undefined;
    if (!b || b.app !== app) return undefined;
    const ok =
      b.until > now() &&
      (await d.store.tx(async (tx) => {
        const c = await sandboxCaller(tx, { id: b.sandbox, gen: b.gen });
        if (!c || c.ws !== b.ref.ws || c.kind !== "session" || c.untrusted || c.ref?.attempt !== b.ref.attempt) return false;
        const limits = await d.limits(tx, b.ref.ws);
        for (const g of GRANTS) if ((await authorize(tx, b.ref, g, limits)).kind === "refused") return false;
        return true;
      })) &&
      (now() - b.checked < RECHECK_MS || (await again(b)));
    if (!ok) live.delete(key);
    return ok ? b : undefined;
  }

  return {
    /** A session for the box `sandbox` (generation `gen`) of the attempt `ref`, at `app`: its cookie, or why not. */
    async mint(q: Tx["query"], ref: AttemptRef, box: { sandbox: SandboxId; gen: number }, app: string, recheck: Recheck): Promise<{ cookie: { name: string; value: string; expires: string } } | { refused: string }> {
      const a = await running(q, ref.ws, app);
      if (!a) return { refused: `no enabled app ${app}` };
      if (!a.address) return { refused: `${app} isn't running: deploy or restart it first` };
      const { rows } = await q("select key from core.agents where workspace_id = $1 and id = $2", [ref.ws, ref.agent]);
      const agentKey = rows[0] ? String(rows[0].key) : "";
      if (!agentKey) return { refused: "this session acts for no agent" };
      // One live session per attempt and app: a new sign-in replaces the last one, and the expired go.
      for (const [k, b] of live) if (b.until <= now() || (b.ref.attempt === ref.attempt && b.app === app)) live.delete(k);
      const token = `ahqb_${randomBytes(32).toString("base64url")}`;
      const until = now() + TTL_MS;
      live.set(sha256(token), { ref, sandbox: box.sandbox, gen: box.gen, agentKey, app, until, recheck, checked: now() });
      return { cookie: { name: APP_SESSION_COOKIE, value: token, expires: new Date(until).toISOString() } };
    },

    /** The gate's question about a token (`/v1/gate/app-session`): the identity to send the app, or undefined. */
    async check(token: string, app: string): Promise<{ identity: string; origin: string; until: number } | undefined> {
      const b = await bound(token, app);
      if (!b) return undefined;
      const a = await running(d.store.pool.query.bind(d.store.pool), b.ref.ws, app);
      if (!a?.address) return undefined;
      return { identity: sign(app, b.agentKey, READ_ONLY_MEMBER), origin: d.origin(app), until: b.until };
    },

    /** One request of a box's browser at `app` (the launcher's box listener sends it here): `path` is the app's own path. */
    async relay(req: Request, app: string, path: string): Promise<Response> {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("read-only: this session may only GET and HEAD\n", { status: 405, headers: { allow: "GET, HEAD", "content-type": "text/plain" } });
      const cookies = (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim()).filter(Boolean);
      const mine = cookies.filter((c) => c.startsWith(`${APP_SESSION_COOKIE}=`)).map((c) => c.slice(APP_SESSION_COOKIE.length + 1));
      const token = mine.length === 1 ? (mine[0] ?? "") : "";
      const stop = new AbortController();
      // The browser gone (now or while the session is checked) ends the request upstream and its watch.
      if (req.signal.aborted) stop.abort();
      else req.signal.addEventListener("abort", () => stop.abort(), { once: true });
      if (!(await bound(token, app))) return signedOut();
      if (stop.signal.aborted) return new Response(null, { status: 499 });
      const gate = new URL(d.gateUrl).origin;
      const u = new URL(req.url);
      const to = new URL(`${gate}/${path.replace(/^\/+/, "")}${u.search}`);
      if (to.origin !== gate) return new Response("not found\n", { status: 404 });
      const headers = new Headers();
      for (const [k, v] of req.headers) if (!HOP.has(k) && !k.startsWith("x-aidenhq-") && k !== "cookie") headers.set(k, v);
      const kept = cookies.filter((x) => !AUTH_COOKIE.test(x.split("=")[0] ?? ""));
      if (kept.length) headers.set("cookie", kept.join("; "));
      headers.set("host", `${app}.app-session.internal`);
      headers.set("x-aidenhq-app-session", token);
      // The gate takes a box's session only from the kernel.
      headers.set(GATE_HEADER, d.gateSecret());
      // A long answer (an event stream) ends when the session does: checked again every half minute, cut at its hour.
      const watch = setInterval(() => (stop.signal.aborted ? done() : void bound(token, app).then((b) => b || stop.abort(), () => stop.abort())), RECHECK_MS);
      const done = () => clearInterval(watch);
      stop.signal.addEventListener("abort", done, { once: true });
      let r: Response;
      try {
        r = await fetch(to, { method: req.method, headers, redirect: "manual", signal: stop.signal });
      } catch {
        done();
        return new Response("the app isn't reachable\n", { status: 502, headers: { "content-type": "text/plain" } });
      }
      const out = new Headers();
      for (const [k, v] of r.headers) if (!HOP.has(k) && !k.startsWith("x-aidenhq-") && k !== "set-cookie" && k !== "content-encoding") out.set(k, v);
      for (const sc of r.headers.getSetCookie()) if (!AUTH_COOKIE.test(sc.split("=")[0]?.trim() ?? "")) out.append("set-cookie", sc);
      // Never from the browser's cache: every load reaches the per-request check, so a revoked session sees nothing more.
      out.set("cache-control", "no-store");
      if (req.method === "HEAD" || !r.body) {
        done();
        return new Response(null, { status: r.status, headers: out });
      }
      const body = r.body.pipeThrough(new TransformStream({ flush: done }));
      return new Response(body, { status: r.status, headers: out });
    },
  };
}
