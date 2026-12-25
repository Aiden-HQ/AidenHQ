import { createHash, createHmac, randomBytes } from "node:crypto";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { refuse, UserId, WorkspaceId, type AttemptId, type Refusal, type SandboxId, log } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { cookiesOf, makeAuth, makeOauth, type Oauth } from "./auth.ts";
import { newRecoveryCode, recoveryDigest } from "./recovery-code.ts";
export { SESSION_S } from "./auth.ts";
export { makeAuth, makeOauth } from "./auth.ts"; // test seam: the ADR 0011 guard reads the schema Better Auth derives from our exact options and pinned version
export { isOwner, ownerId } from "./owner.ts";
import { ownerId } from "./owner.ts";
import { agentTokens, capTokens, inviteTokens, sandboxTokens, type AgentTokenClaims, type CapClaims } from "./tokens.ts";
import { backoff } from "@aidenhq/core-sdk";

const SESSION_TTL_MS = 15_000;
const SESSION_CACHE_MAX = 256;
const NAME_CHECKS_MAX = 256;

export type Session = { user: UserId; workspace: WorkspaceId; role: "owner" | "member" };
// A request's session with the Board session's own id (auth.session), which what it hands out (an app session) lives and dies with.
type BoardSession = Session & { id: string };
export type Identity = ReturnType<typeof createIdentity>;
type SignInBody = { email: string; password: string } & ({ totp: string } | { backupCode: string });

const INVITE_MS = 72 * 3600_000;
// Failed sign-ins and enrolments per email before further tries are refused unchecked, within the window.
const TRIES = { max: 10, windowMs: 15 * 60_000 };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const SignIn = z.object({ twoFactorRedirect: z.literal(true).optional(), user: z.object({ id: UserId }).optional() });
const UserRow = z.object({ user: UserId, workspace: WorkspaceId, role: z.enum(["owner", "member"]), live: z.boolean() });
const DeviceRow = z.object({ device: z.uuid(), user: UserId, workspace: WorkspaceId });
const SessionRow = z.object({ id: z.uuid(), created: z.date(), seen: z.date(), expires: z.date(), agent: z.string().nullable() });
const ClientRow = z.object({ id: z.uuid(), client: z.string(), name: z.string(), last_used: z.date().nullable() });
const GrantRow = z.object({ user: UserId, workspace: WorkspaceId, client: z.string() });
const sha256url = (s: string) => createHash("sha256").update(s).digest("base64url");
// A device's key is shown once, to the device; only its hash is kept.
async function mintDevice(tx: Tx, ws: WorkspaceId, user: UserId, name: string): Promise<{ device: string; deviceKey: string }> {
  const deviceKey = `ahqd_${randomBytes(32).toString("base64url")}`;
  const { rows } = await tx.query("insert into core.devices (workspace_id, user_id, name, key_hash) values ($1, $2, $3, $4) returning id", [ws, user, name, sha256(deviceKey)]);
  return { device: z.string().parse(rows[0]?.id), deviceKey };
}
// A refused credential is Better Auth's APIError; anything else (the database down) stays an error.
const refused = (err: unknown): undefined => {
  if (err instanceof APIError) return undefined;
  throw err;
};
const bad = (): Refusal => refuse("invalid_credentials", "the email, password or code is wrong");

// Sign-in is password then TOTP (or a backup code); a user without a confirmed authenticator never holds a session.
// `https`: the board is served over https, so its cookies are `__Host-` prefixed.
/** Wraps the vault's data key under a password or a recovery code (docs/design/master-key.md): the vault's `wrapKey`. */
export type KeyWrapper = (kind: "password" | "recovery", secret: string) => Promise<unknown>;

export function createIdentity(store: Store, secret: (name: string) => string, https = false, wrapKey?: KeyWrapper) {
  const auth = makeAuth(store.pool, secret("auth_secret"), https);
  const tokens = agentTokens(secret("agent_token_key"));
  const caps = capTokens(secret("agent_token_key"));
  const boxes = sandboxTokens(secret("agent_token_key"));
  const invites = inviteTokens(secret("agent_token_key"));

  const userRow = async (id: UserId) => {
    const { rows } = await store.pool.query(
      // An owner the OIDC provider vouched for holds the second factor there, so a linked OIDC account counts as enrolled.
      `select u.id as user, u.workspace_id as workspace, u.role,
         (u.disabled_at is null and (u.two_factor_enabled or exists (select 1 from auth.account a where a."userId" = u.id and a."providerId" like 'oidc:%'))) as live
       from core.users u where u.id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : UserRow.parse(rows[0]);
  };
  // A code signs in once: Better Auth accepts it for its whole window, so the first claim wins and a replay is refused.
  const spend = async (user: UserId, code: string) => {
    const { rowCount } = await store.pool.query(
      `with gone as (delete from core.totp_spent where until < now())
       insert into core.totp_spent (workspace_id, user_id, code, until) select workspace_id, id, $2, now() + interval '3 minutes' from core.users where id = $1
       on conflict do nothing`,
      [user, code],
    );
    return rowCount === 1;
  };
  // A session is cached for seconds per cookie (one read for a burst of board requests); a revocation clears it here and, announced by pg_notify, in every other process, while a direct SQL change is seen within SESSION_TTL_MS.
  const known = new Map<string, { until: number; session: BoardSession }>();
  // A name check costs a password hash; the credential hash it was made against keys it, so a password change rechecks rather than
  // serving an answer about the old password.
  const nameChecks = new Map<string, Promise<boolean>>();
  // A "Your name" save that checks the password is a guess: its own per-process budget, keyed by the owner, so those tries never
  // lock sign-in and a sign-in success never clears them.
  const nameGuesses = new Map<UserId, number[]>();
  // A revocation bumps the epoch, so a read in flight across one is served once but never cached and cannot revive a revoked session.
  let epoch = 0;
  const forget = () => {
    epoch++;
    known.clear();
  };
  // Announce a revocation to every process, this one's listener included. In a transaction the notice fires at commit.
  const announce = () => store.pool.query("select pg_notify('identity', '')").catch((e: unknown) => log("error", "identity", "could not announce a revocation", e));
  const announceIn = (tx: Tx) => tx.query("select pg_notify('identity', '')");
  // A listener that failed to start is retried with backoff, so a revocation still reaches this process; the TTL bounds the gap meanwhile.
  const listening = async (tries = 0): Promise<void> => {
    try {
      await store.listen("identity", { notify: forget, reconnected: forget });
    } catch (e) {
      log("error", "identity", "could not listen for revocations", e);
      if (!store.pool.ended) setTimeout(() => void listening(tries + 1), backoff(tries, { firstMs: 1000, maxMs: 30_000 })).unref();
    }
  };
  void listening();
  const signOut = async (cookie: string) => {
    forget();
    const out = await auth.api.signOut({ headers: new Headers({ cookie }) }).catch(refused);
    await announce();
    forget();
    return out;
  };
  // The core API calls Better Auth directly, past its HTTP rate limiter, so password guesses are limited here.
  // Only existing accounts get a counter, so the table stays as small as the user list.
  const fails = new Map<string, number[]>();
  const recent = (key: string) => (fails.get(key) ?? []).filter((t) => Date.now() - t < TRIES.windowMs);
  const exists = async (key: string) => (await store.pool.query("select 1 from core.users where email = $1", [key])).rowCount === 1;
  // Each try is counted before the password is checked; a success clears the counter.
  // A refusal costs the same password hash Better Auth spends on an unknown address, so its timing names no account.
  const begin = async (key: string, pw: string): Promise<boolean> => {
    if (!z.email().safeParse(key).success) return false;
    if (!(await exists(key))) return true;
    const tries = recent(key);
    if (tries.length >= TRIES.max) {
      await (await auth.$context).password.hash(pw);
      return false;
    }
    fails.set(key, [...tries, Date.now()]);
    return true;
  };
  // Enrolment and sign-in for one address run one at a time, so a restarted enrolment can't race its confirmation;
  // a full queue refuses at once instead of holding more requests.
  const lanes = new Map<string, { tail: Promise<unknown>; waiting: number }>();
  const serial = <T>(email: string, refused: T, fn: (key: string) => Promise<T>): Promise<T> => {
    const key = email.toLowerCase();
    const lane = lanes.get(key) ?? { tail: Promise.resolve(), waiting: 0 };
    if (lane.waiting >= TRIES.max) return Promise.resolve(refused);
    lane.waiting++;
    lanes.set(key, lane);
    const run = lane.tail.then(() => fn(key), () => fn(key));
    lane.tail = run.finally(() => {
      lane.waiting--;
      if (lane.waiting === 0) lanes.delete(key);
    }).then(() => undefined, () => undefined);
    return run;
  };
  // Password step: the cookies it set, and whether the user already has a confirmed authenticator.
  const password = async (email: string, pw: string) => {
    const r = await auth.api.signInEmail({ body: { email, password: pw }, returnHeaders: true }).catch(refused);
    if (!r) return undefined;
    return { cookie: cookiesOf(r.headers), enrolled: SignIn.parse(r.response).twoFactorRedirect === true };
  };

  // The owner's password wrap, bound to the credential hash it was made for, in the transaction that writes or holds that hash.
  const putWrap = (tx: Tx, ws: WorkspaceId, user: UserId, hash: string, wrap: unknown) =>
    tx.query(
      `insert into core.key_wraps (workspace_id, kind, state, user_id, wrap, bound_to) values ($1, 'password', 'current', $2, $3, $4)
       on conflict (workspace_id, kind, state) do update set user_id = excluded.user_id, wrap = excluded.wrap, bound_to = excluded.bound_to, made_at = now()`,
      [ws, user, JSON.stringify(wrap), sha256(hash)],
    );
  // A password just accepted: an imported argon2id hash becomes Better Auth's own, so one
  // format remains and a failed sign-in's cost no longer differs by account; and the owner's password wrap is made when it is
  // missing or bound to another hash. Both are written against the hash checked here, only while it is still the stored one: a
  // password another process changed meanwhile stands. Answers whether the owner now holds a wrap bound to the stored hash.
  const settleCredential = async (ws: WorkspaceId, user: UserId, pw: string, owner: boolean): Promise<boolean> => {
    const wraps = owner && wrapKey !== undefined;
    const { rows } = await store.pool.query(
      `select a.password, (select bound_to from core.key_wraps where workspace_id = $2 and kind = 'password' and state = 'current' and user_id = a."userId") as bound
       from auth.account a where a."userId" = $1 and a."providerId" = 'credential'`,
      [user, ws],
    );
    const old: unknown = rows[0]?.password;
    if (typeof old !== "string") return false;
    const legacy = old.startsWith("$argon2id$");
    const bound = rows[0]?.bound === sha256(old);
    if (!legacy && (bound || !wraps)) return bound;
    const ctx = await auth.$context;
    if (!(await ctx.password.verify({ hash: old, password: pw }))) return false;
    const hash = legacy ? await ctx.password.hash(pw) : old;
    const wrap = wraps ? await wrapKey("password", pw) : undefined;
    return store.tx(async (tx) => {
      const still = await tx.query(`select 1 from auth.account where "userId" = $1 and "providerId" = 'credential' and password = $2 for update`, [user, old]);
      if (!still.rowCount) return false;
      if (legacy) await tx.query(`update auth.account set password = $2, "updatedAt" = now() where "userId" = $1 and "providerId" = 'credential'`, [user, hash]);
      if (wrap !== undefined) await putWrap(tx, ws, user, hash, wrap);
      return wrap !== undefined;
    });
  };

  // The password, just proved, is also what the account row holds as its name (first-run autofill once did that): the row takes
  // `fallback` (the "Your name" setting) when that isn't the password too, else "Owner". Plain comparison: the plaintext is in hand.
  const scrubName = async (user: UserId, pw: string, fallback: unknown): Promise<boolean> => {
    const same = (n: string) => n.trim().normalize("NFKC") === pw.trim().normalize("NFKC");
    const chosen = typeof fallback === "string" && fallback.trim() !== "" && !same(fallback) ? fallback.trim().slice(0, 500) : "Owner";
    const { rows } = await store.pool.query("select name from core.users where id = $1", [user]);
    const stored: unknown = rows[0]?.name;
    if (typeof stored !== "string" || !same(stored)) return false;
    const done = await store.pool.query("update core.users set name = $3 where id = $1 and name = $2", [user, stored, chosen]);
    return done.rowCount === 1;
  };

  /** Whether `name` is this account's password: first-run autofill once put the credential in the name box. */
  const nameIsCredential = async (user: UserId, name: string, q: { query: typeof store.pool.query } = store.pool): Promise<boolean> => {
    const { rows } = await q.query(`select password from auth.account where "userId" = $1 and "providerId" = 'credential'`, [user]);
    const hash: unknown = rows[0]?.password;
    if (typeof hash !== "string") return false;
    // Key the cache with a secret-keyed digest of the candidate, so a candidate that is the password is not recoverable from it.
    const key = JSON.stringify([sha256(hash), createHmac("sha256", secret("auth_secret")).update(name).digest("hex")]);
    let check = nameChecks.get(key);
    if (!check) {
      if (nameChecks.size >= NAME_CHECKS_MAX) nameChecks.clear();
      const made = Promise.resolve(auth.$context).then((ctx) => ctx.password.verify({ hash, password: name }));
      const guarded = made.catch((e: unknown) => {
        if (nameChecks.get(key) === guarded) nameChecks.delete(key);
        throw e;
      });
      nameChecks.set(key, guarded);
      check = guarded;
    }
    return check;
  };

  // Password checks in flight across every email: each costs a password hash, so a flood of addresses can't take the core.
  const MAX_CHECKS = 4;
  let checking = 0;
  const signInOnce = async (key: string, b: SignInBody, admit: (ws: WorkspaceId) => Promise<Refusal | undefined>, ownerName: ((ws: WorkspaceId) => unknown) | undefined): Promise<{ cookie: string; nameReplaced?: { ws: WorkspaceId; user: UserId } } | Refusal> => {
    const p = await password(b.email, b.password);
    if (!p) return bad();
    // The account's workspace and the login policy are checked before the second step, so a refused sign-in never spends
    // a backup code (and checked again once the session exists, below).
    const pre = await store.pool.query("select workspace_id from core.users where email = $1", [key]);
    const early = pre.rows[0] ? await admit(WorkspaceId.parse(pre.rows[0].workspace_id)) : undefined;
    if (early) {
      await signOut(p.cookie);
      return early;
    }
    // A backup code recovers an enrolled account only; an unenrolled one's cookie is a full session, never kept.
    if ("backupCode" in b && !p.enrolled) {
      await signOut(p.cookie);
      return bad();
    }
    // Enrolled: the cookie is the two-factor challenge. Not yet: it is a session that exists only to confirm enrolment.
    const headers = new Headers({ cookie: p.cookie });
    const r = await ("backupCode" in b
      ? auth.api.verifyBackupCode({ body: { code: b.backupCode }, headers, returnHeaders: true })
      : auth.api.verifyTOTP({ body: { code: b.totp }, headers, returnHeaders: true })
    ).catch(refused);
    if (!p.enrolled) await signOut(p.cookie);
    if (!r) return bad();
    const cookie = cookiesOf(r.headers);
    const u = SignIn.parse(r.response).user;
    const row = u ? await userRow(u.id) : undefined;
    if (!u || !row?.live || ("totp" in b && !(await spend(u.id, b.totp)))) {
      await signOut(cookie);
      return bad();
    }
    const no = await admit(row.workspace);
    if (no) {
      await signOut(cookie);
      return no;
    }
    fails.delete(key);
    await settleCredential(row.workspace, row.user, b.password, row.role === "owner");
    // The owner's name only: the "Your name" setting is no stand-in for a member's.
    const nameReplaced = row.role === "owner" && ownerName ? await scrubName(row.user, b.password, ownerName(row.workspace)) : false;
    return nameReplaced ? { cookie, nameReplaced: { ws: row.workspace, user: row.user } } : { cookie };
  };

  const bounded = async <T>(fn: () => Promise<T | Refusal>): Promise<T | Refusal> => {
    if (checking >= MAX_CHECKS) return refuse("rate_limited", "too many sign-ins at once; try again in a moment");
    checking++;
    try {
      return await fn();
    } finally {
      checking--;
    }
  };
  // Every check of an account's password: one at a time per account, within the cap on checks in flight, and counted
  // toward the account's guess limit. `fail` is the answer to a locked account, the same as to a wrong password.
  const passwordGate = <T>(email: string, pw: string, fail: Refusal, fn: (key: string) => Promise<T | Refusal>): Promise<T | Refusal> =>
    serial(email, fail, (key) => bounded(async () => ((await begin(key, pw)) ? fn(key) : fail)));
  const lengthProblem = async (pw: string): Promise<Refusal | undefined> => {
    const { minPasswordLength: min, maxPasswordLength: max } = (await auth.$context).password.config;
    return pw.length < min || pw.length > max ? refuse("weak_password", `the password must be ${min} to ${max} characters`) : undefined;
  };

  // A revocation: remembered sessions are dropped before it, announced to every process at its commit, and dropped again
  // after it, so a read that overlapped it is not kept.
  const revoking = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
    forget();
    const out = await store.tx(async (tx) => {
      const r = await fn(tx);
      await announceIn(tx);
      return r;
    });
    forget();
    return out;
  };
  // One client's grant: every consent row of it (Better Auth may have stored two for overlapping first approvals), its tokens
  // and its unredeemed authorization codes (kept as verification values), so none is exchanged even once it is allowed again.
  const endClient = async (tx: Tx, user: string, client: string) => {
    await tx.query(`delete from auth.oauth_consent where "userId" = $1 and "clientId" = $2`, [user, client]);
    await tx.query(`delete from auth.oauth_access_token where "userId" = $1 and "clientId" = $2`, [user, client]);
    await tx.query(`delete from auth.oauth_refresh_token where "userId" = $1 and "clientId" = $2`, [user, client]);
    await tx.query(
      `delete from auth.verification where case when value like '{"type":"authorization_code"%'
         then value::jsonb ->> 'userId' = $1::text and value::jsonb -> 'query' ->> 'client_id' = $2 else false end`,
      [user, client],
    );
  };
  // The client a browser's OAuth request is for: the authorize query's, or the consent body's own query.
  const clientOf = async (req: Request): Promise<string | null> => {
    const direct = new URL(req.url).searchParams.get("client_id");
    if (direct || req.method !== "POST") return direct;
    // ignore: a body that is not JSON names no client, and Better Auth answers it itself.
    const body = z.object({ oauth_query: z.string() }).safeParse(await req.clone().json().catch(() => undefined));
    return body.success ? new URLSearchParams(body.data.oauth_query).get("client_id") : null;
  };
  const endMcp = async (tx: Tx, user: string) => {
    await tx.query(`delete from auth.oauth_access_token where "userId" = $1`, [user]);
    await tx.query(`delete from auth.oauth_refresh_token where "userId" = $1`, [user]);
    await tx.query(`delete from auth.oauth_consent where "userId" = $1`, [user]);
    await tx.query(`delete from auth.verification where case when value like '{"type":"authorization_code"%' then value::jsonb ->> 'userId' = $1::text else false end`, [user]);
  };
  // What a credential reset ends besides sessions: the account's paired devices and every MCP grant
  // (tokens, consents and unredeemed authorization codes), so each device pairs and each MCP client consents again. The
  // account's row is taken first, as a device's issue takes it (holdSession), so a device issued by a session this ends is
  // either revoked here or refused there. An owner's push subscriptions carried over by an import have no device and go too.
  // It runs in the caller's transaction, beside the credential write it belongs to; `revoking` wraps it with the cache and notice.
  const revokeIn = async (tx: Tx, ws: WorkspaceId, user: UserId) => {
    const { rows } = await tx.query("select role from core.users where workspace_id = $1 and id = $2 for no key update", [ws, user]);
    if (rows[0]?.role === "owner") await tx.query("delete from core.push_subscriptions where workspace_id = $1 and device_id is null", [ws]);
    await endMcp(tx, user);
    await tx.query("update core.devices set revoked_at = now() where workspace_id = $1 and user_id = $2 and revoked_at is null", [ws, user]);
  };

  const oauths = new Map<string, Oauth>();
  // One authorization server per board origin (its issuer and the /mcp resource are that origin's).
  const oauthFor = (origin: string): Oauth => {
    const hit = oauths.get(origin);
    if (hit) return hit;
    const made = makeOauth(store.pool, secret("auth_secret"), origin, https);
    oauths.set(origin, made);
    return made;
  };

  return {
    // The workspace's one owner at first run, or a member the owner adds; each enrols an authenticator before signing in.
    async signUp(
      ws: WorkspaceId,
      b: { email: string; name: string; password: string },
      role: "owner" | "member" = "owner",
      guard?: (tx: Tx) => Promise<Refusal | undefined>,
      after?: (tx: Tx, id: UserId) => Promise<void>,
    ): Promise<UserId | Refusal> {
      if (!z.email().safeParse(b.email).success) return refuse("invalid_email", "that is not an email address");
      // Better Auth hashes passwords NFKC-normalized, so compare the name the way the verifier will.
      if (b.name.trim().normalize("NFKC") === b.password.normalize("NFKC")) return refuse("invalid", "the name is the password: choose a name that is not your password");
      const weak = await lengthProblem(b.password);
      if (weak) return weak;
      const hash = await (await auth.$context).password.hash(b.password);
      const wrap = role === "owner" && wrapKey ? await wrapKey("password", b.password) : undefined;
      try {
        return await store.tx(async (tx) => {
          const refused = await guard?.(tx);
          if (refused) return refused;
          const { rows } = await tx.query("insert into core.users (workspace_id, email, name, role) values ($1, $2, $3, $4) returning id", [ws, b.email.toLowerCase(), b.name, role]);
          const id = UserId.parse(rows[0]?.id);
          await tx.query(`insert into auth.account ("accountId", "providerId", "userId", password, "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`, [id, hash]);
          if (wrap !== undefined) await putWrap(tx, ws, id, hash, wrap);
          await after?.(tx, id);
          return id;
        });
      } catch (err) {
        if (err instanceof Error && "constraint" in err && err.constraint === "users_one_owner") return refuse("owner_exists", "this workspace already has an owner");
        if (err instanceof Error && "constraint" in err && err.constraint === "users_email_key") return refuse("email_taken", "that email already has an account");
        throw err;
      }
    },

    // The password step alone, limited like a sign-in: whether the password is right and whether the account already has a
    // confirmed authenticator. No session is kept. First run uses it to resume a half-finished account.
    checkPassword: (b: { email: string; password: string }): Promise<{ enrolled: boolean } | Refusal> => passwordGate(b.email, b.password, bad(), async (key) => {
      const p = await password(b.email, b.password);
      if (!p) return bad();
      await signOut(p.cookie);
      fails.delete(key);
      return { enrolled: p.enrolled };
    }),

    nameIsCredential,

    /** Whether `name` is the owner's password, under a guess budget: `limited` once it is spent, without checking the candidate. */
    async ownerNameGuess(user: UserId, name: string, q: { query: typeof store.pool.query } = store.pool): Promise<"password" | "other" | "limited"> {
      const tries = (nameGuesses.get(user) ?? []).filter((t) => Date.now() - t < TRIES.windowMs);
      if (tries.length >= TRIES.max) return "limited";
      nameGuesses.set(user, [...tries, Date.now()]);
      // A padded spelling reads as the password too, as the Board's greeting does.
      for (const form of new Set([name, name.trim()])) if (await nameIsCredential(user, form, q)) return "password";
      return "other";
    },

    /** A portable backup's enrolment (`aidenhq key-wraps`): the owner's password, checked against the stored hash, wraps the data key
     *  when no wrap is bound to that hash. True when one now is. No session, and no sign-in lockout to count against: the verb is root's. */
    enrolOwner: async (ws: WorkspaceId, pw: string): Promise<boolean> => {
      const owner = await store.tx((tx) => ownerId(tx, ws));
      return owner ? settleCredential(ws, owner, pw, true) : false;
    },

    /** Whether the owner of an install that signs in through an identity provider still has no recovery code: a backup then cannot
     *  open, so the board asks for one. */
    async recoveryNeeded(ws: WorkspaceId, user: UserId): Promise<boolean> {
      const { rows } = await store.pool.query("select role from core.users where workspace_id = $1 and id = $2", [ws, user]);
      if (rows[0]?.role !== "owner" || !wrapKey) return false;
      return (await store.pool.query("select 1 from core.key_wraps where workspace_id = $1 and kind = 'recovery' and state = 'current'", [ws])).rowCount === 0;
    },

    /** A new recovery code for the owner, shown once: only its digest is kept until the owner types it back, so an unconfirmed code
     *  opens nothing and the current one keeps working. A newer offer replaces an unconfirmed one. */
    async offerRecovery(ws: WorkspaceId, user: UserId): Promise<{ code: string } | Refusal> {
      const { rows } = await store.pool.query("select role from core.users where workspace_id = $1 and id = $2", [ws, user]);
      if (rows[0]?.role !== "owner" || !wrapKey) return refuse("not_owner", "only the owner has a recovery code");
      const code = newRecoveryCode();
      await store.pool.query(
        `insert into core.key_wraps (workspace_id, kind, state, user_id, pending_digest) values ($1, 'recovery', 'pending', $2, $3)
         on conflict (workspace_id, kind, state) do update set user_id = excluded.user_id, pending_digest = excluded.pending_digest, made_at = now()`,
        [ws, user, recoveryDigest(code)],
      );
      return { code };
    },

    /** The code typed back: it becomes the one that opens backups, replacing the old one, only if it is the code last shown. */
    async confirmRecovery(ws: WorkspaceId, user: UserId, code: string): Promise<{ ok: true } | Refusal> {
      const wrong = refuse("wrong_code", "that is not the code shown: check it and type it again");
      const digest = recoveryDigest(code);
      if (!digest || !wrapKey) return wrong;
      const wrap = await wrapKey("recovery", code);
      return store.tx(async (tx) => {
        const held = await tx.query("select pending_digest from core.key_wraps where workspace_id = $1 and kind = 'recovery' for update", [ws]);
        if (!held.rows.some((r) => r.pending_digest === digest)) return wrong;
        await tx.query(
          `insert into core.key_wraps (workspace_id, kind, state, user_id, wrap) values ($1, 'recovery', 'current', $2, $3)
           on conflict (workspace_id, kind, state) do update set user_id = excluded.user_id, wrap = excluded.wrap, made_at = now()`,
          [ws, user, JSON.stringify(wrap)],
        );
        await tx.query("delete from core.key_wraps where workspace_id = $1 and kind = 'recovery' and state = 'pending'", [ws]);
        return { ok: true as const };
      });
    },

    // An account's lost authenticator: its sessions end, its authenticator and backup codes go, and the sign-in lockout lifts. It
    // cannot sign in until it enrols again (a setup link bound to its email does that).
    /** Lifts an account's sign-in lockout in this process (a recovery link presented to the running kernel does it, since a CLI's own
     * instance cannot reach this one's counters). */
    liftLockout(email: string): void {
      fails.delete(email.toLowerCase());
    },

    async resetAuthenticator(email: string, after?: (tx: Tx, id: UserId) => Promise<void>): Promise<boolean> {
      const key = email.toLowerCase();
      const id = await revoking(async (tx) => {
        const { rows } = await tx.query("select id, workspace_id from core.users where email = $1 for update", [key]);
        if (!rows[0]) return undefined;
        const user = UserId.parse(rows[0].id);
        await tx.query(`delete from auth.session where "userId" = $1`, [user]);
        await tx.query(`delete from auth.two_factor where "userId" = $1`, [user]);
        await tx.query("update core.users set two_factor_enabled = false, updated_at = now() where id = $1", [user]);
        await revokeIn(tx, WorkspaceId.parse(rows[0].workspace_id), user);
        await after?.(tx, user);
        return user;
      });
      fails.delete(key);
      return id !== undefined;
    },

    // A link for one address to become a member: its holder picks their own name and password, once, within three days.
    // A newer link for the same address replaces the older one.
    async invite(ws: WorkspaceId, email: string, now = Date.now(), reset = false): Promise<{ code: string; expires: string } | Refusal> {
      if (!z.email().safeParse(email).success) return refuse("invalid_email", "that is not an email address");
      const until = now + INVITE_MS;
      const key = email.toLowerCase();
      const { rows } = await store.pool.query(
        `insert into core.invites (workspace_id, email, issued) values ($1, $2, $3)
         on conflict (workspace_id, email) do update set issued = greatest(core.invites.issued + 1, excluded.issued) returning issued`,
        [ws, key, now],
      );
      const issued = z.coerce.number().parse(rows[0]?.issued);
      return { code: invites.mint({ workspace: ws, email: key, until, issued, ...(reset ? { reset: true as const } : {}) }), expires: new Date(until).toISOString() };
    },

    // A one-time link for a member who lost their password: the same signed code as an invitation, for an address that already has
    // an account. A newer link for the address replaces the older one.
    async resetLink(ws: WorkspaceId, email: string, now = Date.now()): Promise<{ code: string; expires: string } | Refusal> {
      if (!(await exists(email.toLowerCase()))) return refuse("not_found", "no account has that address");
      return this.invite(ws, email, now, true);
    },

    // The holder sets a new password: their sessions, paired devices and MCP grants end, a sign-in lockout lifts, the
    // authenticator stays, and the link is spent.
    async acceptReset(ws: WorkspaceId, code: string, password: string, now = Date.now()): Promise<{ ok: true } | Refusal> {
      const claim = invites.read(code);
      const bad = refuse("invalid_invite", "this link is wrong, used or has expired: ask for a new one");
      if (!claim || claim.reset !== true || claim.workspace !== ws || claim.until < now) return bad;
      const weak = await lengthProblem(password);
      if (weak) return weak;
      return bounded(async () => {
        const hash = await (await auth.$context).password.hash(password);
        const out = await revoking(async (tx) => {
          const link = await tx.query("select 1 from core.invites where workspace_id = $1 and email = $2 and issued = $3 for update", [ws, claim.email, claim.issued]);
          if (!link.rowCount) return bad;
          const { rows } = await tx.query("select id from core.users where workspace_id = $1 and email = $2 and role = 'member' and disabled_at is null for update", [ws, claim.email]);
          if (!rows[0]) return bad;
          const user = UserId.parse(rows[0].id);
          await tx.query(`update auth.account set password = $2, "updatedAt" = now() where "userId" = $1 and "providerId" = 'credential'`, [user, hash]);
          await tx.query(`delete from auth.session where "userId" = $1`, [user]);
          await revokeIn(tx, ws, user);
          await tx.query("delete from core.invites where workspace_id = $1 and email = $2", [ws, claim.email]);
          return { ok: true as const };
        });
        if (!("kind" in out)) fails.delete(claim.email);
        return out;
      });
    },

    async acceptInvite(ws: WorkspaceId, code: string, b: { name: string; password: string }, now = Date.now()): Promise<UserId | Refusal> {
      const claim = invites.read(code);
      if (!claim || claim.reset === true || claim.workspace !== ws || claim.until < now) return refuse("invalid_invite", "this invitation is wrong or has expired");
      // The cheap check first; the account's own transaction takes the invitation's row (a replacement updates it) and checks again.
      const replaced = refuse("invalid_invite", "a newer invitation replaced this one: use the latest link");
      const latest = (q: Pick<Tx, "query">, lock = "") => q.query(`select 1 from core.invites where workspace_id = $1 and email = $2 and issued = $3${lock}`, [ws, claim.email, claim.issued]);
      if (!(await latest(store.pool)).rowCount) return replaced;
      // A spent invitation is refused before any password hashing, and the hashing shares sign-in's bound.
      if (await exists(claim.email)) return refuse("email_taken", "that email already has an account");
      return bounded(async () => this.signUp(claim.workspace, { email: claim.email, ...b }, "member", async (tx) => ((await latest(tx, " for share")).rowCount ? undefined : replaced)));
    },

    // Starts enrolment; the first signIn with a code from this authenticator confirms it. Refused once one is confirmed.
    // `admit` runs with the account's workspace once the password is checked, as sign-in's does; its password checks share
    // sign-in's cap on checks in flight.
    // A locked account answers like a wrong password, so the limit reveals nothing about which addresses exist.
    enrollTotp: (b: { email: string; password: string }, admit: (ws: WorkspaceId) => Promise<Refusal | undefined> = async () => undefined): Promise<{ uri: string } | Refusal> => passwordGate(b.email, b.password, bad(), async (key) => {
      const p = await password(b.email, b.password);
      // An enrolled account answers like a wrong password, so enrolment is no password oracle.
      if (!p || p.enrolled) {
        if (p) await signOut(p.cookie);
        return bad();
      }
      const own = await store.pool.query("select workspace_id from core.users where email = $1", [key]);
      const no = await admit(WorkspaceId.parse(own.rows[0]?.workspace_id));
      if (no) {
        await signOut(p.cookie);
        return no;
      }
      try {
        const r = await auth.api.enableTwoFactor({ body: { password: b.password }, headers: new Headers({ cookie: p.cookie }) });
        return { uri: z.object({ totpURI: z.string() }).parse(r).totpURI };
      } finally {
        await signOut(p.cookie);
      }
    }),

    // The second step is a TOTP code or one of the owner's single-use backup codes. `admit` runs once the session exists
    // and before it is handed out, with the account's workspace: a refusal there signs it out (the account is another
    // workspace's, or the login policy changed since the request was routed).
    // `ownerName` reads the "Your name" setting, the stand-in for a stored name that is the password (`nameReplaced` says it was replaced).
    signIn: (b: SignInBody, admit: (ws: WorkspaceId) => Promise<Refusal | undefined> = async () => undefined, ownerName?: (ws: WorkspaceId) => unknown) =>
      passwordGate(b.email, b.password, bad(), (key) => signInOnce(key, b, admit, ownerName)),


    // `renew`: the read may extend the session (at most once per `updateAge`), and `fresh` is then the cookie pairs Better Auth set,
    // which the caller must send on so the browser's cookie and the row expire together. Only the board's HTTP gate renews: any
    // other read (an open stream's liveness check, an app handoff, an OAuth authorize) could not deliver the cookie. A remembered
    // read never carries `fresh`.
    async session(cookie: string, renew = false): Promise<(BoardSession & { fresh?: string }) | undefined> {
      const hit = known.get(cookie);
      if (hit && hit.until > Date.now()) return hit.session;
      known.delete(cookie);
      // A revocation that runs while these reads are in flight must not leave a stale row remembered: serve this one
      // request, but cache the session only when no revocation has happened since the read began.
      const at = epoch;
      const read = await auth.api.getSession({ headers: new Headers({ cookie }), query: { disableRefresh: !renew }, returnHeaders: true }).catch(refused);
      const s = read?.response;
      if (!read || !s) return undefined;
      const u = await userRow(UserId.parse(s.user.id));
      if (!u?.live) return undefined;
      const session = { id: s.session.id, user: u.user, workspace: u.workspace, role: u.role };
      if (epoch === at) {
        if (known.size >= SESSION_CACHE_MAX) known.clear();
        known.set(cookie, { until: Date.now() + SESSION_TTL_MS, session });
      }
      const fresh = cookiesOf(read.headers);
      return fresh ? { ...session, fresh } : session;
    },

    signOut: async (cookie: string): Promise<void> => {
      await signOut(cookie);
    },

    // `cookie`: the request's own, whose session is marked current.
    async sessions(user: UserId, cookie = ""): Promise<{ id: string; created: string; seen: string; expires: string; agent: string | null; current: boolean }[]> {
      const mine = cookie ? await auth.api.getSession({ headers: new Headers({ cookie }) }).catch(refused) : undefined;
      const { rows } = await store.pool.query(
          `select id, "createdAt" as created, "updatedAt" as seen, "expiresAt" as expires, "userAgent" as agent from auth.session
           where "userId" = $1 and "expiresAt" > now() order by "createdAt"`,
          [user],
        );
      return rows.map((r) => SessionRow.parse(r)).map((r) => ({ id: r.id, created: r.created.toISOString(), seen: r.seen.toISOString(), expires: r.expires.toISOString(), agent: r.agent, current: r.id === mine?.session.id }));
    },

    // A deleted row ends that session on its next request (the remembered sessions are cleared here).
    async revokeSession(user: UserId, id: string, after?: (tx: Tx) => Promise<void>): Promise<boolean> {
      if (!z.uuid().safeParse(id).success) return false;
      return revoking(async (tx) => {
        const { rowCount } = await tx.query(`delete from auth.session where "userId" = $1 and id = $2`, [user, id]);
        if (rowCount !== 1) return false;
        await after?.(tx);
        return true;
      });
    },

    // New backup codes replace the old ones; the password is asked again, as Better Auth's endpoint requires.
    async backupCodes(cookie: string, password: string): Promise<{ codes: string[] } | Refusal> {
      const wrong = refuse("invalid_credentials", "the password is wrong");
      const s = await auth.api.getSession({ headers: new Headers({ cookie }) }).catch(refused);
      if (!s) return wrong;
      return passwordGate(s.user.email, password, wrong, async (key) => {
        const r = await auth.api.generateBackupCodes({ body: { password }, headers: new Headers({ cookie }) }).catch(refused);
        if (!r) return wrong;
        fails.delete(key);
        return { codes: z.object({ backupCodes: z.array(z.string()) }).parse(r).backupCodes };
      });
    },

    // A new password needs the current one (wrong tries count toward the account's limit, as sign-in's do). In one transaction
    // it replaces the password and ends every session of the account, its paired devices and its MCP grants; the answer is a new
    // session's cookie, which replaces this one.
    async changePassword(cookie: string, user: UserId, b: { current: string; password: string }): Promise<{ cookie: string } | Refusal> {
      const { rows } = await store.pool.query("select email, workspace_id, role from core.users where id = $1", [user]);
      const key = z.string().parse(rows[0]?.email);
      const ws = WorkspaceId.parse(rows[0]?.workspace_id);
      const owner = rows[0]?.role === "owner";
      const weak = await lengthProblem(b.password);
      if (weak) return weak;
      const wrong = refuse("invalid_credentials", "the password is wrong");
      return passwordGate(key, b.current, wrong, async () => {
        const ctx = await auth.$context;
        const { rows: held } = await store.pool.query(`select password from auth.account where "userId" = $1 and "providerId" = 'credential'`, [user]);
        const old: unknown = held[0]?.password;
        if (typeof old !== "string" || !(await ctx.password.verify({ hash: old, password: b.current }))) return wrong;
        const s = await auth.api.getSession({ headers: new Headers({ cookie }) }).catch(refused);
        if (s?.user.id !== user) return wrong;
        const hash = await ctx.password.hash(b.password);
        // The owner's new password wrap commits with the new hash: the data key never changes, so the old password is not needed.
        const wrap = owner && wrapKey ? await wrapKey("password", b.password) : undefined;
        // The replacement session is made first and kept only if the change commits; a revocation after it ends it too.
        const made = await auth.api.newSession({ body: { user }, returnHeaders: true });
        const fresh = z.object({ session: z.string() }).parse(made.response).session;
        let changed = false;
        try {
          changed = await revoking(async (tx) => {
            // The account's row first, as every revocation and a device's issue take it; then the session and the password are
            // checked again, as either may have changed while this waited.
            await tx.query("select 1 from core.users where id = $1 for no key update", [user]);
            if (!(await tx.query(`select 1 from auth.session where id = $1 and "expiresAt" > now() for update`, [s.session.id])).rowCount) return false;
            const set = await tx.query(`update auth.account set password = $2, "updatedAt" = now() where "userId" = $1 and "providerId" = 'credential' and password = $3`, [user, hash, old]);
            if (!set.rowCount) return false;
            if (wrap !== undefined) await putWrap(tx, ws, user, hash, wrap);
            await tx.query(`delete from auth.session where "userId" = $1 and id <> $2`, [user, fresh]);
            await revokeIn(tx, ws, user);
            return true;
          });
        } finally {
          if (!changed) await store.pool.query("delete from auth.session where id = $1", [fresh]);
        }
        if (!changed) return wrong;
        fails.delete(key);
        return { cookie: cookiesOf(made.headers) };
      });
    },

    // The owner the OIDC provider vouched for (issuer and subject already matched to the settings): a Better Auth
    // session for the workspace's one owner, bound to that pair by an account row.
    // `admit` rechecks the login policy under the owner's lock, before the account row (which makes the owner live) exists.
    async oidcSession(ws: WorkspaceId, who: { issuer: string; subject: string }, admit: (tx: Tx) => Promise<boolean>): Promise<{ cookie: string } | Refusal> {
      const user = await store.tx(async (tx) => {
        const id = await ownerId(tx, ws, { lock: "update" });
        if (!id || !(await admit(tx))) return undefined;
        // The owner is bound to one issuer and subject; another pair is never adopted onto the same account.
        const other = await tx.query(`select 1 from auth.account where "userId" = $1 and "providerId" like 'oidc:%' and ("providerId" <> $3 or "accountId" <> $2)`, [id, who.subject, `oidc:${who.issuer}`]);
        if (other.rowCount) return undefined;
        await tx.query(
          `insert into auth.account ("accountId", "providerId", "userId", "updatedAt")
           select $2, $3, $1, now() where not exists (select 1 from auth.account where "userId" = $1 and "providerId" = $3 and "accountId" = $2)`,
          [id, who.subject, `oidc:${who.issuer}`],
        );
        return id;
      });
      if (!user) return refuse("forbidden", "this account can't sign in here");
      const r = await auth.api.newSession({ body: { user }, returnHeaders: true });
      return { cookie: cookiesOf(r.headers) };
    },

    // Better Auth writes a consent or an authorization code after it reads the session. What a browser's request wrote for its
    // client, when a revocation ended that session meanwhile, is withdrawn, so no grant outlives the session that gave it.
    oauth: (origin: string) => ({
      handler: async (req: Request): Promise<Response> => {
        const s = req.headers.get("cookie") ? await auth.api.getSession({ headers: req.headers }).catch(refused) : undefined;
        const client = s ? await clientOf(req) : null;
        const res = await oauthFor(origin).handler(req);
        if (!s || !client) return res;
        // The account's row first, so a revocation still in flight is waited for and its ended session seen.
        await store.tx(async (tx) => {
          await tx.query("select 1 from core.users where id = $1 for share", [s.user.id]);
          if (!(await tx.query("select 1 from auth.session where id = $1", [s.session.id])).rowCount) await endClient(tx, s.user.id, client);
        });
        return res;
      },
    }),

    // The MCP clients the user allowed: one per consent, with when it last got a token.
    async mcpClients(user: UserId): Promise<{ id: string; client: string; name: string; lastUsed: string | null }[]> {
      const { rows } = await store.pool.query(
        `select g.id, g."clientId" as client, coalesce(c.name, g."clientId") as name,
           (select max(t."createdAt") from auth.oauth_access_token t where t."userId" = g."userId" and t."clientId" = g."clientId") as last_used
         from auth.oauth_consent g left join auth.oauth_client c on c."clientId" = g."clientId" where g."userId" = $1 order by g."createdAt"`,
        [user],
      );
      return rows.map((r) => ClientRow.parse(r)).map((r) => ({ id: r.id, client: r.client, name: r.name, lastUsed: r.last_used?.toISOString() ?? null }));
    },

    // The name an MCP client registered under (its own claim: the consent page shows it as text beside where Allow sends the browser).
    async clientName(clientId: string): Promise<string | null> {
      const { rows } = await store.pool.query(`select name from auth.oauth_client where "clientId" = $1`, [clientId]);
      const name = z.string().nullable().safeParse(rows[0]?.name);
      // Control and bidirectional-control characters would reorder what sits beside the name (joiners stay: they spell names).
      const plain = name.success ? name.data?.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "").trim() : undefined;
      return plain ? plain.slice(0, 100) : null;
    },

    // Its tokens end at once and the client must ask again.
    async revokeMcpClient(user: UserId, id: string, after?: (tx: Tx) => Promise<void>): Promise<boolean> {
      if (!z.uuid().safeParse(id).success) return false;
      return store.tx(async (tx) => {
        // The account's row first, as an account-wide revocation takes it, so the two never wait on each other in opposite orders.
        await tx.query("select 1 from core.users where id = $1 for no key update", [user]);
        const { rows } = await tx.query(`delete from auth.oauth_consent where id = $1 and "userId" = $2 returning "clientId"`, [id, user]);
        if (!rows[0]) return false;
        await endClient(tx, user, z.string().parse(rows[0].clientId));
        await after?.(tx);
        return true;
      });
    },

    // An opaque access token (stored as Better Auth's sha256 base64url hash) for exactly this resource, unrevoked,
    // unexpired, of an enabled client the owner still allows, whose user is still a live owner. A sender-bound token (DPoP) needs a proof this bearer-only door can't check.
    async bearer(token: string, resource: string): Promise<{ user: UserId; ws: WorkspaceId; client: string } | undefined> {
      const { rows } = await store.pool.query(
        `select t."userId" as user, u.workspace_id as workspace, t."clientId" as client from auth.oauth_access_token t join core.users u on u.id = t."userId"
           join auth.oauth_client c on c."clientId" = t."clientId"
         where t.token = $1 and t.revoked is null and t."expiresAt" > now() and t.resources @> jsonb_build_array($2::text) and u.role = 'owner'
           and (t.confirmation is null or t.confirmation = 'null'::jsonb) and c.disabled is not true
           and exists (select 1 from auth.oauth_consent g where g."userId" = t."userId" and g."clientId" = t."clientId")`,
        [sha256url(token), resource],
      );
      if (!rows[0]) return undefined;
      const g = GrantRow.parse(rows[0]);
      return (await userRow(g.user))?.live ? { user: g.user, ws: g.workspace, client: g.client } : undefined;
    },

    /** Holds the account against a credential revocation for the rest of the caller's transaction, and says whether the
     * request's own session still stands. A device is issued only after it, so none outlives a revocation of its session. */
    async holdSession(tx: Tx, s: BoardSession): Promise<boolean> {
      await tx.query("select 1 from core.users where id = $1 for share", [s.user]);
      return (await tx.query(`select 1 from auth.session where id = $1 and "userId" = $2 and "expiresAt" > now()`, [s.id, s.user])).rowCount === 1;
    },

    /** A paired device for the owner's own session (a phone turning on notifications), in the caller's transaction, after holdSession. */
    issueDevice: (tx: Tx, ws: WorkspaceId, user: UserId, name: string): Promise<{ device: string; deviceKey: string }> => mintDevice(tx, ws, user, name),

    async device(key: string): Promise<{ device: string; user: UserId; workspace: WorkspaceId } | undefined> {
      const { rows } = await store.pool.query(
        `update core.devices d set last_used_at = now() from core.users u
         where d.key_hash = $1 and d.revoked_at is null and u.workspace_id = d.workspace_id and u.id = d.user_id and u.disabled_at is null
         returning d.id as device, d.user_id as user, d.workspace_id as workspace`,
        [sha256(key)],
      );
      return rows[0] === undefined ? undefined : DeviceRow.parse(rows[0]);
    },

    /** Everything an account holds, ended inside the caller's transaction: its sessions, MCP grants and devices. */
    async revokeAll(tx: Tx, ws: WorkspaceId, user: UserId): Promise<void> {
      forget();
      await tx.query(`delete from auth.session where "userId" = $1`, [user]);
      await revokeIn(tx, ws, user);
      // Fires when the caller's transaction commits, so no other process accepts the account after it is disabled.
      await announceIn(tx);
    },

    mintAgentToken: (attempt: AttemptId, fence: number): string => tokens.mint(attempt, fence),
    verifyAgentToken: (tx: Tx, token: string): Promise<AgentTokenClaims | undefined> => tokens.verify(tx, token),
    mintCapToken: (worker: string, gen: number): string => caps.mint(worker, gen),
    verifyCapToken: (token: string): CapClaims | undefined => caps.verify(token),
    mintSandboxToken: (id: SandboxId, gen: number): string => boxes.mint(id, gen),
    readSandboxToken: (token: string): { id: SandboxId; gen: number } | undefined => boxes.read(token),
  };
}

export { createOidc, type OidcSettings } from "./oidc.ts";
export { recoveryBytes } from "./recovery-code.ts";
