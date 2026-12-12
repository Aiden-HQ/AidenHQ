// The gate's one source of truth: the kernel, over the compose network, with the gate secret. The route table (which host is
// which app, where it runs, how people sign in) is read again every few seconds; who a visitor is and their role on an app
// is the kernel's answer, cached briefly. Whatever the kernel can't answer refuses the request (503), never a stale pass.
import { createHash } from "node:crypto";
import { z } from "zod";

export const GATE_HEADER = "x-aidenhq-gate";
const TABLE_MS = 5000;
// A table the kernel last served this long ago is still used while the kernel restarts; past it, every request refuses.
const TABLE_STALE_MS = 60_000;
// A role change or a revoked session reaches the gate within this.
const WHO_MS = 5000;
const WHO_MAX = 1000;

// `frame`: origins that may frame it beside itself (the module door: the board's, for the Studio's Plan pane).
// `parent`: a pull request preview's host, opened with its parent app's access.
const Site = z.object({ app: z.string(), origin: z.string(), aud: z.string().optional(), door: z.literal(true).optional(), module: z.literal(true).optional(), frame: z.array(z.string()).optional(), parent: z.string().optional() });
export const Table = z.object({
  login: z.enum(["password", "access", "header-jwt"]),
  signin: z.string(),
  access: z.object({ issuer: z.string(), certs_url: z.string() }).optional(),
  identity: z.object({ header: z.string(), issuer: z.string(), jwks_url: z.string(), auth_method: z.string().optional() }).optional(),
  // The My apps host (setting my_apps), absent when none is set.
  my_apps: z.object({ host: z.string(), aud: z.string().optional() }).optional(),
  hosts: z.record(z.string(), Site),
  // Every enabled app's launcher address (`ip:port` on its own network), null while it isn't running.
  apps: z.record(z.string(), z.object({ address: z.string().nullable() })),
});
export type Table = z.infer<typeof Table>;
export type Site = z.infer<typeof Site>;
// The kernel's one decision: who, their role, and on which app (so a host moved to another app can't carry a cached role).
const Who = z.object({ email: z.string(), name: z.string(), role: z.string(), app: z.string() });
export type Who = z.infer<typeof Who>;
const Refused = z.object({ why: z.string() }).catch({ why: "forbidden" });
type WhoAnswer = Who | { status: 401 | 403; why: string };
const Mine = z.object({ email: z.string(), name: z.string(), apps: z.array(z.object({ host: z.string(), app: z.string(), role: z.string() })) });
export type Mine = z.infer<typeof Mine>;
// A pass's holder: the owner's own Claude (a person and role), or an agent that may only read (a box's browser, a page render),
// signed here with the apps key. `address`: the one generation a render looks at, when the kernel names it.
const AppSession = z.union([
  z.object({ app: z.string(), email: z.string(), name: z.string(), role: z.string(), origin: z.string(), until: z.number() }),
  z.object({ app: z.string(), agent: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), origin: z.string(), until: z.number(), read_only: z.literal(true), address: z.string().optional() }),
]);
export type AppSession = z.infer<typeof AppSession>;
// A canary's test-user session: what it may do on the live app (`read` or `test-write`), and until when.
const TestSession = z.object({ email: z.string(), app: z.string(), expires: z.string(), mode: z.enum(["read", "test-write"]).catch("read") });
type TestSession = z.infer<typeof TestSession>;

export class KernelUnavailable extends Error {}

export type Kernel = ReturnType<typeof kernelClient>;
export function kernelClient(o: { url: string; secret: () => string; fetch?: typeof fetch; now?: () => number }) {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const call = async (method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 5000) => {
    try {
      return await f(new URL(path, o.url), {
        method,
        headers: { [GATE_HEADER]: o.secret(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new KernelUnavailable(`${path}: ${String(e)}`);
    }
  };
  let table: { at: number; value: Table } | undefined;
  let loading: Promise<Table> | undefined;
  const load = async () => {
    const r = await call("GET", "/v1/gate/routes");
    if (!r.ok) throw new KernelUnavailable(`routes answered ${r.status}`);
    const value = Table.parse(await r.json());
    table = { at: now(), value };
    return value;
  };
  const whos = new Map<string, { at: number; answer: WhoAnswer }>();
  return {
    /** The route table, at most a few seconds old; throws KernelUnavailable when the kernel has been unreachable too long. */
    async table(): Promise<Table> {
      if (table && now() - table.at < TABLE_MS) return table.value;
      loading ??= load().finally(() => (loading = undefined));
      try {
        return await loading;
      } catch (e) {
        if (table && now() - table.at < TABLE_STALE_MS) return table.value;
        throw e instanceof KernelUnavailable ? e : new KernelUnavailable(String(e));
      }
    },
    /** The visitor on `host`, named by a verified email (Access, header JWT) or the gate's own session cookie. */
    async who(q: { host: string; idp: string; email?: string; session?: string }): Promise<WhoAnswer> {
      const key = createHash("sha256").update(JSON.stringify([q.host, q.idp, q.email ?? "", q.session ?? ""])).digest("hex");
      const hit = whos.get(key);
      if (hit && now() - hit.at < WHO_MS) return hit.answer;
      const r = await call("POST", "/v1/gate/who", q);
      let answer: WhoAnswer;
      if (r.status === 401 || r.status === 403) answer = { status: r.status, why: Refused.parse(await r.json().catch(() => ({}))).why };
      else if (r.ok) answer = Who.parse(await r.json());
      else throw new KernelUnavailable(`who answered ${r.status}`);
      if (whos.size >= WHO_MAX) whos.clear();
      whos.set(key, { at: now(), answer });
      return answer;
    },
    /** The apps the visitor on the My apps host may open, with their role; named like `who`, by a verified email or the gate's session. Not cached. */
    async mine(q: { host: string; email?: string; session?: string }): Promise<Mine | { status: 401 | 403; why: string }> {
      const r = await call("POST", "/v1/gate/mine", q);
      if (r.status === 401 || r.status === 403) return { status: r.status, why: Refused.parse(await r.json().catch(() => ({}))).why };
      if (!r.ok) throw new KernelUnavailable(`mine answered ${r.status}`);
      return Mine.parse(await r.json());
    },
    /**
     * The Access page of one app (`page`), a person's role there (`role`, null removes it) or its default (`default`): the kernel
     * checks the visitor on the My apps host is an admin of that app and makes the change. Not cached.
     */
    async access(op: "page" | "role" | "default", body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
      const r = await call("POST", `/v1/gate/access/${op}`, body);
      if (r.status >= 500) throw new KernelUnavailable(`access ${op} answered ${r.status}`);
      return { status: r.status, body: await r.json().catch(() => ({})) };
    },
    /** A one-time handoff code, redeemed in the browser that started it, for this host's session token; undefined when refused. */
    async redeem(q: { code: string; host: string; state: string }): Promise<string | undefined> {
      const r = await call("POST", "/v1/gate/handoff", q);
      if (r.status >= 400 && r.status < 500) return undefined;
      if (!r.ok) throw new KernelUnavailable(`handoff answered ${r.status}`);
      return z.object({ token: z.string() }).parse(await r.json()).token;
    },
    async signOut(q: { host: string; session: string }): Promise<void> {
      whos.clear(); // every cached answer ends at once, not within WHO_MS
      const r = await call("POST", "/v1/gate/sign-out", q);
      if (r.status >= 500) throw new KernelUnavailable(`sign-out answered ${r.status}`);
    },
    /**
     * What a visitor asks of the app (`new`: an ask, an action, an access request or feedback) or reads of their own (`one`, `mine`).
     * The kernel decides who they are on this host from `host` and the verified email or session in the body.
     */
    async request(op: "new" | "one" | "mine", body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
      const r = await call("POST", `/v1/gate/app-request/${op}`, body, 35_000);
      if (r.status >= 500) throw new KernelUnavailable(`app-request ${op} answered ${r.status}`);
      return { status: r.status, body: await r.json().catch(() => ({})) };
    },
    /**
     * The test user's session behind a canary cookie, for `app` (pass-door.ts). Never cached: a revoke counts on the next
     * request. `other-app` is a live session for another app; `down` is no answer (a retryable 503, never "sign in").
     */
    async testSession(q: { token: string; app: string }): Promise<TestSession | "other-app" | "down" | undefined> {
      const r = await call("POST", "/v1/gate/test-session/check", q).catch(() => undefined);
      if (!r || r.status >= 500) return "down";
      if (r.status === 409) return "other-app";
      if (!r.ok) return undefined;
      const s = TestSession.safeParse(await r.json().catch(() => undefined));
      return s.success && s.data.app === q.app ? s.data : undefined;
    },
    /** A canary's one-time handoff code, spent for its session token; undefined when refused, "down" when not answered. */
    async testRedeem(q: { code: string; app: string; state: string }): Promise<{ token: string; expires: string } | "down" | undefined> {
      const r = await call("POST", "/v1/gate/test-session/redeem", q).catch(() => undefined);
      if (!r || r.status >= 500) return "down";
      if (!r.ok) return undefined;
      const t = z.object({ token: z.string(), expires: z.string() }).safeParse(await r.json().catch(() => undefined));
      return t.success ? t.data : undefined;
    },
    /** The pass behind a token (for `app` when the host names one); undefined when it is unknown, ended or another app's. */
    async appSession(q: { token: string; app?: string }): Promise<AppSession | undefined> {
      const r = await call("POST", "/v1/gate/app-session", q);
      if (r.status >= 400 && r.status < 500) return undefined;
      if (!r.ok) throw new KernelUnavailable(`app-session answered ${r.status}`);
      return AppSession.parse(await r.json());
    },
  };
}
