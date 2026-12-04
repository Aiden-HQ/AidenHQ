// The board's sign-in (lean 3g; docs/design/access.md): the board opens no accounts file. Admins sign in on the kernel's admin
// listener; the board, on its own origin, gets its own session through a one-time handoff:
//   GET /auth/start      sets a state nonce in this origin's cookie and sends the browser to the kernel's
//                        /auth/handoff?to=<this origin>&state=<nonce> (a ready admin there, an allowed module origin); a page the
//                        sign-in should come back to (`?to=#/approvals/<id>`) rides in a second short cookie;
//   GET /auth/handoff    ?code&state from the kernel: only in the browser that started it (its state cookie), the code is
//                        exchanged on the backplane (POST /v1/auth/exchange, the board's key) for the board's session token,
//                        kept in this origin's own host-only cookie;
//   every API request    the token is checked with the kernel (POST /v1/auth/session; cached a few seconds), so a sign-out,
//                        a disable, a role change or a reset there ends it here too.
// The kernel's own session cookie reaches this origin too (cookies ignore ports) and is never read here.
import { kernelCall } from "./kernel-client.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";

export type Role = "admin" | "user";
/** The signed-in admin behind a board request, and the board session token it presents. */
export interface AccountSession {
  account: { id: string; email: string; name: string; role: Role; owner: boolean };
  session: { id: string; expiresAt: string };
  ready: boolean;
  token: string;
}
/** The kernel's refusal of an account call, with its status. */
export class AccountError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Cause = { code?: string; errors?: Cause[]; cause?: Cause };
/** A connect staged failure on every address tried: the request never reached the kernel (Node's undici words it in `cause`). */
const CONNECT_FAILED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH"]);
const neverConnected = (c?: Cause): boolean => !!c && (c.errors?.length ? c.errors.every(neverConnected) : CONNECT_FAILED.has(String(c.code)));
const CONNECT_MESSAGE = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b/;
/**
 * A network-level fetch failure, split by phase: "connect" is the request never reaching the kernel (so a write it carried was
 * never applied), "dropped" is the connection opening and then dying (so a write may already have been applied). Node's undici
 * says "fetch failed" with the code in `cause`; Bun puts the code at the start of the message. A timeout is neither (it is its
 * own answer). Null for anything that is not a network failure.
 */
const networkFailure = (e: unknown): "connect" | "dropped" | null => {
  if (!(e instanceof TypeError)) return null;
  const message = String((e as Error).message);
  const cause = (e as Cause).cause;
  if (CONNECT_MESSAGE.test(message) || neverConnected(cause)) return "connect";
  if (message.startsWith("fetch failed") || cause !== undefined || /^(ECONNRESET|EPIPE)\b/.test(message)) return "dropped";
  return null;
};
/**
 * The kernel went down before answering (an apply restarts it). A read is a 503 "try again", so a page waits it out rather than
 * reading it as a fault; a write whose connection dropped mid-request is `WriteOutcomeUnknown` instead. Distinct from
 * AccountError so sign-in's handoff still shows its "can't reach the kernel" page, not a refusal.
 */
class KernelUnavailable extends AccountError {
  constructor() {
    super(503, "AidenHQ is applying a change; give it a few seconds and try again.");
  }
}
/** A write whose connection dropped after the kernel may have received it: the change may or may not have been made. */
class WriteOutcomeUnknown extends AccountError {
  constructor() {
    super(502, "The AidenHQ kernel restarted before it answered, so the change may or may not have been saved. Check it before trying again.");
  }
}
/** The account calls that only read: every other op writes, so a dropped connection on it may already have applied. */
const READ_OPS = new Set(["list", "sessions", "model_ready", "model_provider", "app_admins", "setup_status", "setup_addresses", "secret_keys"]);
/** A post to the kernel, its network failure read by phase: a read, and a write that never reached the kernel, are retryable. */
const answered = async <T>(r: Promise<T>, write = false): Promise<T> =>
  r.catch((e: unknown) => {
    const phase = networkFailure(e);
    if (phase === "connect" || (phase === "dropped" && !write)) throw new KernelUnavailable();
    if (phase === "dropped") throw new WriteOutcomeUnknown();
    throw e;
  });

const COOKIE = "aidenhq-board";
const STATE = "aidenhq-board-state";
const RETURN = "aidenhq-board-return";
/** A board page to land on after sign-in: a hash route only, so it can never name another site. */
const PAGE = /^#\/[\w./%?&=:@~+,-]{0,400}$/;
/** How long a checked session is believed without asking the kernel again. */
const CHECK_MS = 5_000;

/** The scheme the browser used: the front door says so in X-Forwarded-Proto; direct requests are plain http. */
export function forwardedProto(req: Pick<IncomingMessage, "headers">): "https" | "http" {
  return String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase() === "https" ? "https" : "http";
}
const https = (req: Pick<IncomingMessage, "headers">) => forwardedProto(req) === "https";
/** The cookie's name on this request's scheme: `__Host-` (host-only, Secure, Path=/) on https. */
const named = (req: Pick<IncomingMessage, "headers">, n: string) => (https(req) ? `__Host-${n}` : n);
function cookie(req: Pick<IncomingMessage, "headers">, n: string): string | undefined {
  const want = named(req, n);
  const hits = String(req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c.startsWith(`${want}=`));
  // Two of one name (one planted beside the real one): neither counts.
  try {
    return hits.length === 1 ? decodeURIComponent(hits[0]!.slice(want.length + 1)) : undefined;
  } catch {
    return undefined;
  }
}
const setCookie = (req: Pick<IncomingMessage, "headers">, n: string, v: string, maxAge?: number) =>
  `${named(req, n)}=${encodeURIComponent(v)}; Path=/; HttpOnly; SameSite=Lax${https(req) ? "; Secure" : ""}${maxAge !== undefined ? `; Max-Age=${maxAge}` : ""}`;
const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

interface KernelAuthOptions {
  /** The kernel's backplane (AIDENHQ_KERNEL_URL) and the board's key there (gateway_board_key). */
  kernel: { url: string; token: string };
  /** The kernel's admin listener at its front door (AIDENHQ_ADMIN_URL). */
  adminUrl: string;
  now?: () => number;
  log?: Pick<Logger, "error">;
}

export type KernelAuth = ReturnType<typeof createKernelAuth>;

export function createKernelAuth(o: KernelAuthOptions) {
  const now = o.now ?? Date.now;
  const checked = new Map<string, { at: number; who: AccountSession | null }>();

  async function post<T>(path: string, body: unknown, timeout = 15_000): Promise<T> {
    const r = await kernelCall(o.kernel, path, { body, ms: timeout });
    const j = (await r.json().catch(() => ({}))) as { error?: { message?: string } } & T;
    if (!r.ok) throw new AccountError(r.status, j.error?.message ?? `the kernel answered ${r.status}`);
    return j;
  }
  const origin = (req: Pick<IncomingMessage, "headers">) => `${forwardedProto(req)}://${String(req.headers.host ?? "").toLowerCase()}`;
  const redirect = (res: ServerResponse, to: string, cookies: string[] = []) => void res.writeHead(303, { location: to, "cache-control": "no-store", ...(cookies.length ? { "set-cookie": cookies } : {}) }).end();
  /** A failure's page: text, never cached, no type sniffing, and the state cookie cleared. */
  const text = (res: ServerResponse, status: number, said: string, cookies: string[] = []) =>
    void res
      .writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(cookies.length ? { "set-cookie": cookies } : {}) })
      .end(said);
  /** The browser's answer when the kernel can't be reached: a page that says so, not a redirect into the sign-in loop. */
  const unreachable = (res: ServerResponse, cookies: string[] = []) =>
    text(res, 502, "The board can't reach the AidenHQ kernel, so sign-in didn't finish.\n\nCheck the host firewall: it must allow this container to reach the kernel's backplane at " + o.kernel.url + " (the default is 10.231.0.1:3130). Setup adds that rule when ufw is active and warns when it can't. The kernel or its address may also be down; check the board's log for the error.\n", cookies);
  /** The browser's answer when the kernel answered but failed the exchange: what it said, and nothing secret. */
  const refused = (res: ServerResponse, said: string, cookies: string[] = []) => text(res, 502, `${said}\n`, cookies);

  const auth = {
    /** The signed-in admin behind the request's board cookie, or null (none, ended, or not a ready admin any more). */
    async sessionOf(req: Pick<IncomingMessage, "headers">): Promise<AccountSession | null> {
      const token = cookie(req, COOKIE);
      if (!token || !token.startsWith("ahqu_") || token.length > 200) return null;
      const hit = checked.get(token);
      if (hit && now() - hit.at < CHECK_MS) return hit.who;
      const who = await answered(post<{ account: AccountSession["account"]; session: AccountSession["session"] }>("/v1/auth/session", { token })).then(
        (j) => ({ account: j.account, session: j.session, ready: true, token }),
        (e: AccountError) => { if (e.status === 401) return null; throw e; },
      );
      if (checked.size > 1000) for (const [k, v] of checked) if (now() - v.at >= CHECK_MS) checked.delete(k);
      checked.set(token, { at: now(), who });
      return who;
    },

    /** GET /auth/start: a fresh state nonce in this origin's cookie, then the kernel's handoff for this origin. */
    start(req: IncomingMessage, res: ServerResponse): void {
      const state = randomBytes(24).toString("base64url");
      const page = new URL(req.url ?? "/", "http://board").searchParams.get("to") ?? "";
      redirect(res, `${o.adminUrl}/auth/handoff?${new URLSearchParams({ to: origin(req), state })}`, [setCookie(req, STATE, state, 300), setCookie(req, RETURN, PAGE.test(page) ? page : "", PAGE.test(page) ? 300 : 0)]);
    },

    /** GET /auth/handoff?code&state: in the browser that started it, the code → the board's session cookie; then the board. */
    async finish(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
      const state = url.searchParams.get("state") ?? "", code = url.searchParams.get("code") ?? "";
      const mine = cookie(req, STATE);
      const page = cookie(req, RETURN) ?? "";
      const clear = setCookie(req, STATE, "", 0);
      const back = `/${PAGE.test(page) ? page : ""}`;
      const cleared = [clear, setCookie(req, RETURN, "", 0)];
      if (!mine || !state || !same(mine, state) || !code) return redirect(res, "/", cleared);
      let r: { token: string; expires: string };
      try {
        r = await post<{ token: string; expires: string }>("/v1/auth/exchange", { code, origin: origin(req), state });
      } catch (e) {
        // A code the kernel rejected as spent, expired or foreign (400) still goes quietly back to the sign-in screen.
        if (e instanceof AccountError && e.status === 400) return redirect(res, "/", cleared);
        // Anything else leaves sign-in unfinished, so say so instead of looping. A kernel that answered with an error
        // (a 401 on the board's key, a 5xx) is a different failure from one that couldn't be reached at all.
        const err = String((e as Error)?.message ?? e).slice(0, 300);
        if (e instanceof AccountError) {
          o.log?.error({ err, status: e.status, kernel: o.kernel.url }, "sign-in: the kernel refused the exchange");
          const said = e.status === 401
            ? "The AidenHQ kernel refused the board's key, so sign-in can't finish. Signing in again won't help; check the board's key on the kernel."
            : e.status === 403
              ? "The AidenHQ kernel refused this sign-in exchange, so it didn't finish. Check the kernel's policy for this board's origin; signing in again won't help."
              : "The AidenHQ kernel failed the sign-in exchange, so it didn't finish. Try again; if it keeps failing, check the kernel's log.";
          return refused(res, said, [clear]);
        }
        // A kernel that just went down (an apply) is the unreachable page too, never a refusal.
        if (e instanceof KernelUnavailable) return unreachable(res, [clear]);
        // A timeout is the kernel being slow, not the firewall dropping it; say which, so the operator checks the right thing.
        if ((e as Error)?.name === "TimeoutError") {
          o.log?.error({ err, kernel: o.kernel.url }, "sign-in: the kernel didn't answer the exchange in time");
          return refused(res, "The AidenHQ kernel didn't answer the sign-in exchange in time, so sign-in didn't finish. Try again; if it keeps timing out, check the kernel's load and log.", [clear]);
        }
        o.log?.error({ err, kernel: o.kernel.url }, "sign-in: the board can't reach the kernel");
        return unreachable(res, [clear]);
      }
      const maxAge = Math.max(0, Math.floor((new Date(r.expires).getTime() - now()) / 1000));
      redirect(res, back, [...cleared, setCookie(req, COOKIE, r.token, maxAge)]);
    },

    /** POST /api/sign-out: the board's session ends (the kernel's own stays: sign out there for that). */
    async signOut(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): Promise<void> {
      const token = cookie(req, COOKIE);
      if (token) {
        // The session ends only once the kernel confirms it; a failed revocation keeps this origin's cookie, so the browser can
        // retry (clearing it is not a sign-out: the kernel would still accept the token after it comes back up).
        try {
          await post("/v1/auth/sign_out", { token });
        } catch (e) {
          checked.delete(token);
          const status = e instanceof AccountError ? (e.status >= 500 ? 503 : 502) : 503;
          res.writeHead(status, { ...headers, "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: e instanceof AccountError ? `the kernel refused the sign-out (${e.status}): ${String((e as Error).message).slice(0, 200)}` : "the kernel couldn't be reached, so sign-out didn't finish; try again" }));
          return;
        }
        checked.delete(token);
      }
      res.writeHead(200, { ...headers, "content-type": "application/json", "set-cookie": setCookie(req, COOKIE, "", 0) }).end('{"ok":true}');
    },

    /** An account admin call as the signed-in admin (the kernel checks the session again and acts as that admin). */
    // The kernel restarts in every apply. A read, and a write that never reached it, is "try again" (a 503 a page waits out); a
    // write whose connection dropped mid-request may already have applied, so it says the outcome is unknown instead of inviting
    // a duplicate retry. A timeout is its own answer and stays one.
    call: <T = unknown>(op: string, who: AccountSession, body: Record<string, unknown> = {}) => answered(post<T>(`/v1/accounts/${op}`, { ...body, token: who.token }), !READ_OPS.has(op)),
    /** Whether a model is connected (the board's key alone: no admin session needed). */
    modelReady: () => answered(post<{ ready: boolean; model_state: "ready" | "quota" | "auth"; provider?: string }>("/v1/accounts/model_ready", {})),
    /** Every account's id, name, email and whether it is the owner's (labels; no session needed). */
    names: () => post<{ accounts: { id: string; name: string; email: string; owner: boolean }[] }>("/v1/accounts/names", {}).then((j) => j.accounts),
    /** An MCP client's bearer, checked by the kernel for this resource: the account behind it, or null (expired, revoked, another audience, no longer a ready admin). */
    mcpGrant: (token: string, resource: string, refused?: (why: string) => void) =>
      post<{ account: AccountSession["account"]; client: string; expires: string }>("/v1/auth/mcp", { token, resource }).catch((e: AccountError) => (e.status === 401 ? (refused?.(String(e.message).slice(0, 100)), null) : Promise.reject(e))),
    /** Cards decided as the bearer's account (the kernel derives who from the grant; each card stands alone). */
    mcpDecide: (token: string, resource: string, cards: { id: string; digest: string; decision: "approve" | "reject"; reason?: string; stale?: boolean }[]) =>
      post<{ outcomes: { id: string; ok: boolean; state?: string; identifier?: string; error?: string }[] }>("/v1/owner/decide", { token, resource, cards }),
    /** One card decided as the admin whose board session this is (a card's Approve or Reject on the board): the kernel checks the session. */
    boardDecide: (session: string, card: { id: string; digest: string; decision: "approve" | "reject"; reason?: string }) =>
      post<{ outcomes: { id: string; ok: boolean; state?: string; identifier?: string; error?: string }[] }>("/v1/owner/decide", { board: session, cards: [card] }).then((r) => r.outcomes[0]!),
    /** The release install moved to a main commit as the bearer's account: the updater verifies it first (git and GitHub's API, so up to two minutes) and answers with what it did, or why not. */
    mcpUpdate: (token: string, resource: string, to: string) => post<{ said: string }>("/v1/owner/update", { token, resource, to }, 120_000),
    /** A session on one app for the bearer's account (kernel app-sessions.ts): its token, the origin to name the app by, and when it ends. */
    mcpAppSession: (token: string, resource: string, app: string, role?: string) => post<{ token: string; origin: string; role: string; expires_at: string }>("/v1/owner/app_session", { token, resource, app, ...(role ? { role } : {}) }),
    /** The MCP clients an admin has signed in, and ending one. */
    mcpGrants: (who: AccountSession) => post<{ grants: { id: string; client: string; lastUsed: string | null }[] }>("/v1/auth/mcp/grants", { token: who.token }),
    mcpRevoke: (who: AccountSession, grant: string) => post<{ ok: true }>("/v1/auth/mcp/revoke", { token: who.token, grant }),
    /** The owner's own chat words, filed as his in-app request on an app (the kernel checks they name it). */
    ownerRequest: (app: string, words: string) => post<{ id: string; status: string }>("/v1/accounts/owner_request", { app, words }),
  };
  return auth;
}
