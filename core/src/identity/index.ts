import { createHash, randomBytes } from "node:crypto";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { refuse, UserId, WorkspaceId, type AttemptId, type Refusal } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { cookiesOf, makeAuth } from "./auth.ts";
import { agentTokens, type AgentTokenClaims } from "./tokens.ts";

export type Session = { user: UserId; workspace: WorkspaceId; role: "owner" | "member" };
export type Identity = ReturnType<typeof createIdentity>;
export type { AgentTokenClaims };

const PAIR_MS = 10 * 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const SignIn = z.object({ twoFactorRedirect: z.literal(true).optional(), user: z.object({ id: UserId }).optional() });
const UserRow = z.object({ user: UserId, workspace: WorkspaceId, role: z.enum(["owner", "member"]), live: z.boolean() });
const DeviceRow = z.object({ device: z.uuid(), user: UserId, workspace: WorkspaceId });
// A refused credential is Better Auth's APIError; anything else (the database down) stays an error.
const refused = (err: unknown): undefined => {
  if (err instanceof APIError) return undefined;
  throw err;
};
const bad = (): Refusal => refuse("invalid_credentials", "the email, password or code is wrong");

// Sign-in is password then TOTP; a user without a confirmed authenticator never holds a session.
export function createIdentity(store: Store, secret: (name: string) => string) {
  const auth = makeAuth(store.pool, secret("auth_secret"));
  const tokens = agentTokens(secret("agent_token_key"));

  const userRow = async (id: UserId) => {
    const { rows } = await store.pool.query(
      "select id as user, workspace_id as workspace, role, (disabled_at is null and two_factor_enabled) as live from core.users where id = $1",
      [id],
    );
    return rows[0] === undefined ? undefined : UserRow.parse(rows[0]);
  };
  const signOut = (cookie: string) => auth.api.signOut({ headers: new Headers({ cookie }) }).catch(refused);
  // Password step: the cookies it set, and whether the user already has a confirmed authenticator.
  const password = async (email: string, pw: string) => {
    const r = await auth.api.signInEmail({ body: { email, password: pw }, returnHeaders: true }).catch(refused);
    if (!r) return undefined;
    return { cookie: cookiesOf(r.headers), enrolled: SignIn.parse(r.response).twoFactorRedirect === true };
  };

  return {
    async signUpOwner(ws: WorkspaceId, b: { email: string; name: string; password: string }): Promise<UserId | Refusal> {
      const ctx = await auth.$context;
      if (b.password.length < ctx.password.config.minPasswordLength) return refuse("weak_password", "the password is too short");
      const hash = await ctx.password.hash(b.password);
      try {
        return await store.tx(async (tx) => {
          const { rows } = await tx.query("insert into core.users (workspace_id, email, name, role) values ($1, $2, $3, 'owner') returning id", [ws, b.email.toLowerCase(), b.name]);
          const id = UserId.parse(rows[0]?.id);
          await tx.query(`insert into auth.account ("accountId", "providerId", "userId", password, "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`, [id, hash]);
          return id;
        });
      } catch (err) {
        if (err instanceof Error && "constraint" in err && err.constraint === "users_one_owner") return refuse("owner_exists", "this workspace already has an owner");
        if (err instanceof Error && "constraint" in err && err.constraint === "users_email_key") return refuse("email_taken", "that email already has an account");
        throw err;
      }
    },

    // Starts enrolment; the first signIn with a code from this authenticator confirms it. Refused once one is confirmed.
    async enrollTotp(b: { email: string; password: string }): Promise<{ uri: string } | Refusal> {
      const p = await password(b.email, b.password);
      if (!p) return bad();
      if (p.enrolled) return refuse("totp_enrolled", "this account already has an authenticator");
      try {
        const r = await auth.api.enableTwoFactor({ body: { password: b.password }, headers: new Headers({ cookie: p.cookie }) });
        return { uri: z.object({ totpURI: z.string() }).parse(r).totpURI };
      } finally {
        await signOut(p.cookie);
      }
    },

    async signIn(b: { email: string; password: string; totp: string }): Promise<{ cookie: string } | Refusal> {
      const p = await password(b.email, b.password);
      if (!p) return bad();
      // Enrolled: the cookie is the two-factor challenge. Not yet: it is a session that exists only to confirm enrolment.
      const r = await auth.api.verifyTOTP({ body: { code: b.totp }, headers: new Headers({ cookie: p.cookie }), returnHeaders: true }).catch(refused);
      if (!p.enrolled) await signOut(p.cookie);
      if (!r) return bad();
      const cookie = cookiesOf(r.headers);
      const u = SignIn.parse(r.response).user;
      if (!u || (await userRow(u.id))?.live !== true) {
        await signOut(cookie);
        return bad();
      }
      return { cookie };
    },

    async session(cookie: string): Promise<Session | undefined> {
      const s = await auth.api.getSession({ headers: new Headers({ cookie }) }).catch(refused);
      if (!s) return undefined;
      const u = await userRow(UserId.parse(s.user.id));
      return u?.live ? { user: u.user, workspace: u.workspace, role: u.role } : undefined;
    },

    async pairCode(s: Session): Promise<string> {
      const code = randomBytes(16).toString("base64url");
      await store.tx((tx) =>
        tx.query("insert into core.pair_codes (workspace_id, code_hash, user_id, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))", [s.workspace, sha256(code), s.user, PAIR_MS / 1000]),
      );
      return code;
    },

    async pairDevice(code: string, name: string): Promise<{ deviceKey: string } | Refusal> {
      const deviceKey = `ahqd_${randomBytes(32).toString("base64url")}`;
      const paired = await store.tx(async (tx) => {
        const { rows } = await tx.query(
          `update core.pair_codes p set used_at = now() from core.users u
           where p.code_hash = $1 and p.used_at is null and p.expires_at > now() and u.workspace_id = p.workspace_id and u.id = p.user_id and u.disabled_at is null
           returning p.workspace_id, p.user_id`,
          [sha256(code)],
        );
        if (!rows[0]) return false;
        await tx.query("insert into core.devices (workspace_id, user_id, name, key_hash) values ($1, $2, $3, $4)", [rows[0].workspace_id, rows[0].user_id, name, sha256(deviceKey)]);
        return true;
      });
      return paired ? { deviceKey } : refuse("invalid_code", "the pairing code is wrong, used or expired");
    },

    async device(key: string): Promise<{ device: string; user: UserId; workspace: WorkspaceId } | undefined> {
      const { rows } = await store.pool.query(
        `update core.devices d set last_used_at = now() from core.users u
         where d.key_hash = $1 and d.revoked_at is null and u.workspace_id = d.workspace_id and u.id = d.user_id and u.disabled_at is null
         returning d.id as device, d.user_id as user, d.workspace_id as workspace`,
        [sha256(key)],
      );
      return rows[0] === undefined ? undefined : DeviceRow.parse(rows[0]);
    },

    async revokeDevice(ws: WorkspaceId, id: string): Promise<void> {
      await store.pool.query("update core.devices set revoked_at = now() where workspace_id = $1 and id = $2 and revoked_at is null", [ws, id]);
    },

    mintAgentToken: (attempt: AttemptId, fence: number): string => tokens.mint(attempt, fence),
    verifyAgentToken: (tx: Tx, token: string): Promise<AgentTokenClaims | undefined> => tokens.verify(tx, token),
  };
}
