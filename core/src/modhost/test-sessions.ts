import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Http } from "../http/index.ts";
import { AgentId, refuse, TaskId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

// The test user's sessions (app_page_canary; ported from legacy kernel/src/test-session.ts and its routes). One non-owner
// identity the owner names (setting test_user: { email, apps }), signed in only by the kernel, only for the open task of the
// agent whose `app_page_canary` call is in flight, at one of the named apps, for 15 minutes, in a live-app mode the gate's test
// door enforces on every request. It is no account: there is no `core.users` row, Board session or gate session for it, so
// no other surface holds anything to accept, and `visitorOf` refuses its email on the visitor door, My apps and Access.
// The handoff code is spent once at the test door, and only then is the session token made. No code, token or cookie is
// stored or logged: the rows (hashes only) are the audit.

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** How long a canary's session lives (legacy: app_page_canary's is always 15 minutes). */
const SESSION_MS = 15 * 60_000;
/**
 * How long a handoff code lives: single use, bound to its app and state, and as long as the session (legacy gave it a minute):
 * the launcher may still be pulling the browser's image when it is minted, and the run's revoke ends both.
 */
const CODE_MS = SESSION_MS;
const APP = /^[a-z][a-z0-9-]{1,30}$/;
const OPEN = ["open", "waiting_owner"];

/** Setting `test_user`: the test user's email (never an account's) and the shared apps it may open. */
export const TestUser = z.strictObject({
  email: z.string().trim().toLowerCase().max(200).regex(/^[^@\s]+@[^@\s]+$/),
  apps: z.array(z.string().regex(APP)).min(1).refine((a) => new Set(a).size === a.length, "an app is named twice"),
});
export type TestUser = z.infer<typeof TestUser>;
/** The setting as the settings view has it, or undefined when it is unset (the canary is off). */
export const testUserOf = (d: { setting(key: string): unknown }): TestUser | undefined => TestUser.optional().catch(undefined).parse(d.setting("test_user") ?? undefined);
/** The setting as committed now: every mint, handoff and check reads it here, so a removal counts on the next request. */
async function testUserNow(d: Db): Promise<TestUser | undefined> {
  const { rows } = await d.store.pool.query("select value from core.settings where workspace_id = $1 and key = 'test_user'", [d.ws]);
  return TestUser.optional().catch(undefined).parse(rows[0]?.value ?? undefined);
}

export type TestMode = "read" | "test-write";
type Db = { store: Store; ws: WorkspaceId };
type Deps = Db;
type Live = { email: string; app: string; expires: string; mode: TestMode };

/** Why a test user's email can't be used: it is an account's (the owner's or a member's). */
export async function accountEmail(d: Db, email: string): Promise<boolean> {
  return Boolean((await d.store.pool.query("select 1 from core.users where workspace_id = $1 and lower(email) = $2", [d.ws, email.toLowerCase()])).rowCount);
}

/** The app's shared host now (enabled app, a host on its access page), or undefined. */
async function sharedHost(d: Db, app: string): Promise<string | undefined> {
  const { rows } = await d.store.pool.query(
    `select x.host from core.apps p join core.app_access x on x.workspace_id = p.workspace_id and x.app = p.name and x.host is not null
      where p.workspace_id = $1 and p.name = $2 and p.enabled`,
    [d.ws, app],
  );
  return typeof rows[0]?.host === "string" ? rows[0].host : undefined;
}

async function taskHeld(d: Deps, task: TaskId, agent: AgentId): Promise<boolean> {
  const { rows } = await d.store.pool.query("select status, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [d.ws, task]);
  const t = rows[0];
  return Boolean(t && OPEN.includes(String(t.status)) && t.assignee_agent_id === agent);
}

/**
 * A session for `app` on the agent's own open task, in `mode`, and its one-time handoff code. Everything is checked against
 * the kernel's records now: the setting names the app, the app is shared at a host, the email is no account's, and the
 * task is open and assigned to the agent.
 */
export async function mintTestSession(d: Deps, a: { agent: AgentId; task: TaskId; app: string; mode: TestMode }): Promise<{ id: string; expires: string; code: string; state: string } | Refusal> {
  const tu = await testUserNow(d);
  if (!tu) return refuse("off", "the test user is off: the owner names it in setting test_user ({ email, apps })");
  if (!tu.apps.includes(a.app)) return refuse("not_allowed", `${a.app} isn't in setting test_user's apps`);
  const host = await sharedHost(d, a.app);
  if (!host) return refuse("not_shared", `${a.app} isn't a shared app (no host on its access page): there is no page to sign in to`);
  if (await accountEmail(d, tu.email)) return refuse("not_allowed", "setting test_user's email is an account's: the test user is never a real person");
  if (!(await taskHeld(d, a.task, a.agent))) return refuse("not_allowed", "the test user signs in only for the calling agent's own open task");
  // Sessions past their expiry that nothing ended (a kernel stopped mid-run) get their reason now, so every row says how it ended.
  await d.store.pool.query("update core.test_sessions set revoked_at = now(), revoke_reason = 'expired', code_hash = null, state = null, code_expires_at = null where workspace_id = $1 and revoked_at is null and expires_at <= now()", [d.ws]);
  const code = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("hex");
  const expires = new Date(Date.now() + SESSION_MS);
  const { rows } = await d.store.pool.query(
    `insert into core.test_sessions (workspace_id, code_hash, state, code_expires_at, agent_id, task_id, app, host, email, mode, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
    [d.ws, sha256(code), sha256(state), new Date(Date.now() + CODE_MS), a.agent, a.task, a.app, host, tu.email, a.mode, expires],
  );
  const id = String(rows[0]?.id);
  console.log(JSON.stringify({ msg: "test session minted", session: id, agent: a.agent, task: a.task, app: a.app, mode: a.mode, expires: expires.toISOString() }));
  return { id, expires: expires.toISOString(), code, state };
}

/** Ends one session (its code too); `reason` is kept on its row. */
export async function endTestSession(d: Db, id: string, reason: string): Promise<boolean> {
  const r = await d.store.pool.query(
    "update core.test_sessions set revoked_at = now(), revoke_reason = $3, code_hash = null, state = null, code_expires_at = null where workspace_id = $1 and id = $2 and revoked_at is null",
    [d.ws, id, reason],
  );
  if (r.rowCount) console.log(JSON.stringify({ msg: "test session revoked", session: id, reason }));
  return Boolean(r.rowCount);
}

/**
 * Whether the setting still names this session's app and email, and the app is still shared at the host it was minted for:
 * a removed app, a changed email, an unshare, a new host or an account made with that email ends it.
 */
const stillNamed = async (d: Deps, r: { app: string; email: string; host: string }) => {
  const tu = await testUserNow(d);
  return Boolean(tu && tu.email === r.email && tu.apps.includes(r.app)) && (await sharedHost(d, r.app)) === r.host && !(await accountEmail(d, r.email));
};

/** Spends a handoff code for its app and state: the session's token, made now. Undefined when refused. */
async function redeemTestCode(d: Deps, q: { code: string; app: string; state: string }): Promise<{ token: string; expires: string } | undefined> {
  const token = `ahqt_${randomBytes(32).toString("base64url")}`;
  // One use: the code goes whatever the answer, and the token exists only once the code was good.
  const { rows } = await d.store.pool.query(
    `update core.test_sessions s set code_hash = null, state = null, code_expires_at = null,
            token_hash = case when s.app = $3 and s.state = $4 and s.code_expires_at > now() and s.expires_at > now() and s.revoked_at is null then $5 end
      where s.workspace_id = $1 and s.code_hash = $2
      returning s.id, s.app, s.host, s.email, s.expires_at, s.token_hash is not null as ok`,
    [d.ws, sha256(q.code), q.app, sha256(q.state), sha256(token)],
  );
  const r = rows[0];
  if (!r?.ok) return undefined;
  const row = z.object({ id: z.string(), app: z.string(), host: z.string(), email: z.string(), expires_at: z.date() }).parse(r);
  // The setting that allowed this sign-in may have gone while the code waited: spent, and no cookie.
  if (!(await stillNamed(d, row))) {
    await endTestSession(d, row.id, "setting-removed");
    return undefined;
  }
  return { token, expires: row.expires_at.toISOString() };
}

/**
 * The test door asking whether a cookie's token is a live test session for `app`. Re-checked on every request: the setting
 * still names the app and email, and the task is still open and assigned to the agent that minted it (else it ends here).
 */
export async function checkTestSession(d: Deps, q: { token: string; app: string }): Promise<Live | { status: 401 | 409 }> {
  const { rows } = await d.store.pool.query(
    `select id, app, host, email, mode, agent_id, task_id, expires_at, (revoked_at is null and expires_at > now()) as live
       from core.test_sessions where workspace_id = $1 and token_hash = $2`,
    [d.ws, sha256(q.token)],
  );
  const r = rows[0] ? z.object({ id: z.string(), app: z.string(), host: z.string(), email: z.string(), mode: z.enum(["read", "test-write"]), agent_id: z.string(), task_id: z.string(), expires_at: z.date(), live: z.boolean() }).parse(rows[0]) : undefined;
  if (!r || !r.live) return { status: 401 };
  // A live session under another app's host is no page here (404 at the door), never "sign in again".
  if (r.app !== q.app) return { status: 409 };
  if (!(await stillNamed(d, r))) {
    await endTestSession(d, r.id, "setting-removed");
    return { status: 401 };
  }
  // A task read that fails throws: the route answers 503, so the door says "try again", never "sign in".
  if (!(await taskHeld(d, TaskId.parse(r.task_id), AgentId.parse(r.agent_id)))) {
    await endTestSession(d, r.id, "task-closed");
    return { status: 401 };
  }
  // A revoke or expiry that landed while the checks above ran ends it here: no request is served on a session already gone.
  const still = await d.store.pool.query("select 1 from core.test_sessions where workspace_id = $1 and id = $2 and revoked_at is null and expires_at > now()", [d.ws, r.id]);
  if (!still.rowCount) return { status: 401 };
  return { email: r.email, app: r.app, expires: r.expires_at.toISOString(), mode: r.mode };
}

/** The app a test door host names (`<app>.canary.localhost[:port]`), or undefined. */
export const canaryApp = (host: string) => /^([a-z][a-z0-9-]{1,30})\.canary\.localhost(?::\d{1,5})?$/.exec(host.toLowerCase())?.[1];

/** The gate's two test-session routes, behind the gate secret like every other gate route. */
export function mountTestSessions(http: Http, d: Deps, isGate: (req: Request) => boolean): void {
  const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const hidden = () => new Response("not found", { status: 404 });
  http.route("POST", "/v1/gate/test-session/redeem", async (req) => {
    if (!isGate(req)) return hidden();
    const q = z.object({ code: z.string().min(16).max(200), app: z.string().regex(APP), state: z.string().regex(/^[0-9a-f]{32}$/) }).safeParse(await req.json().catch(() => undefined));
    if (!q.success) return json(400, { why: "send code, app and state" });
    const r = await redeemTestCode(d, q.data);
    return r ? json(200, r) : json(401, { why: "this sign-in is used or expired" });
  });
  http.route("POST", "/v1/gate/test-session/check", async (req) => {
    if (!isGate(req)) return hidden();
    const q = z.object({ token: z.string().min(1).max(200), app: z.string().regex(APP) }).safeParse(await req.json().catch(() => undefined));
    if (!q.success) return json(400, { why: "send token and app" });
    try {
      const r = await checkTestSession(d, q.data);
      return "status" in r ? json(r.status, { why: r.status === 409 ? "that session is for another app" : "no test session" }) : json(200, r);
    } catch (e) {
      console.error("test session check failed", e);
      return json(503, { why: "the session could not be checked: try again" });
    }
  });
}
