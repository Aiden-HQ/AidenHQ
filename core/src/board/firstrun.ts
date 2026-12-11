// First run (plan p7 Task 7): three steps bound to one single-use setup token, each resumable. The token, not the enrolment
// state, decides who may finish: a crash anywhere resumes with the same token and the same pending owner.
//   POST /v1/firstrun/account  { token, email, name, password }      the owner's account
//   POST /v1/firstrun/totp     { token, password }                   the authenticator's secret, as an otpauth URI
//   POST /v1/firstrun/finish   { token, password, totp_code, openrouter_key }   signs in, stores the key, closes the token
//   GET  /v1/firstrun/state?token=                                   the first unfinished step, for a reload
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Identity } from "../identity/index.ts";
import { UserId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { refuse } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { setCookies } from "./auth-routes.ts";
import type { AnyRoute } from "./route.ts";

const TTL_MS = 24 * 3_600_000;
export const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");
const HASH = /^[0-9a-f]{64}$/;

/** A new setup link: older unconsumed ones stop working. `hash` stores a hash the caller already holds (one-click), `email` binds the
 * account, `pendingUser` resumes an existing account (a reset). Returns the path to open, or none when the caller holds the token. */
export async function issueSetupLink(store: Store, ws: WorkspaceId, o: { now?: Date; email?: string; name?: string; hash?: string; pendingUser?: UserId } = {}): Promise<{ path?: string; expiresAt: Date }> {
  const raw = o.hash === undefined ? randomBytes(32).toString("base64url") : undefined;
  const hash = o.hash ?? hashToken(raw ?? "");
  if (!HASH.test(hash)) throw new Error("a token hash is 64 hex characters (sha256)");
  const expiresAt = new Date((o.now ?? new Date()).getTime() + TTL_MS);
  await store.tx(async (tx) => {
    // Replacing is serialised per workspace; the partial unique index backs it.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`setup-link:${ws}`]);
    // An owner whose first run was never finished (a password account with no authenticator, and no recovery link names it) goes
    // with the old link, in the same transaction, so a forgotten first-run password starts over, also after a crash between the
    // account and its link. An enrolled owner, a recovered one and an identity-provider owner (no password account) stay.
    if (o.pendingUser === undefined) await tx.query(
      `delete from core.users u where u.workspace_id = $1 and u.role = 'owner' and not u.two_factor_enabled
         and exists (select 1 from auth.account a where a."userId" = u.id and a."providerId" = 'credential')
         and not exists (select 1 from core.setup_tokens t where t.workspace_id = u.workspace_id and t.pending_user = u.id and t.recovery)`,
      [ws],
    );
    // A recovery link replaced by a plain one stays a recovery link for the same account: the account's state is not forgotten.
    const open = (await tx.query("select pending_user, email, name from core.setup_tokens where workspace_id = $1 and consumed_at is null and recovery limit 1", [ws])).rows[0];
    if (open && o.pendingUser === undefined) {
      o = { ...o, pendingUser: UserId.parse(open.pending_user), ...(o.email === undefined && typeof open.email === "string" ? { email: open.email } : {}), ...(o.name === undefined && typeof open.name === "string" ? { name: open.name } : {}) };
    }
    await tx.query("delete from core.setup_tokens where workspace_id = $1 and consumed_at is null", [ws]);
    await tx.query("insert into core.setup_tokens (workspace_id, hash, expires_at, email, name, pending_user, recovery) values ($1, $2, $3, $4, $5, $6, $7)", [ws, hash, expiresAt, o.email?.toLowerCase() ?? null, o.name?.trim() || null, o.pendingUser ?? null, o.pendingUser !== undefined]);
  });
  return { ...(raw === undefined ? {} : { path: `/setup?token=${raw}` }), expiresAt };
}

const TokenRow = z.object({ email: z.string().nullable(), name: z.string().nullable(), pending_user: z.uuid().nullable(), recovery: z.boolean(), expires_at: z.date(), consumed_at: z.date().nullable() });
type Token = z.infer<typeof TokenRow>;
const OwnerRow = z.object({ id: z.uuid(), email: z.string(), enrolled: z.boolean() });

export type FirstRunDeps = {
  store: Store;
  identity: Identity;
  ws: WorkspaceId;
  /** The vault, written in place (a container mounts each secret file, so a rename would leave it holding the old one). */
  vault: { put(name: string, value: string): void; get(name: string): string | undefined };
  /** OpenRouter accepts this key (false only when it rejects it; an unreachable service passes, so an offline install can finish). */
  verifyKey?(key: string): Promise<boolean>;
  /** The provider's own key path: checks the key, saves it and reports the connection. A refusal is `key_rejected`; an
   * unreachable provider saves the key, reports `problem`, and answers a state that is not `connected`. */
  setKey?(key: string): Promise<{ connected: true } | Refusal>;
  now?(): Date;
  /** The Board's fresh sign-in admission (the committed login policy), asked again at finish; absent, none. */
  admit?(ws: WorkspaceId): Promise<Refusal | undefined>;
  /** Tests only: called after each durable step so a crash can be injected there. */
  after?(step: "signUpOwner" | "pending" | "enrollTotp" | "signIn" | "vault"): void;
};

const json = (status: number, body: unknown, cookies: string[] = []) => {
  const h = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status, headers: h });
};
const no = (status: number, r: Refusal) => json(r.code === "busy" ? 409 : status, { code: r.code, why: r.why });
const bodyOf = async <S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S> | undefined> => {
  try {
    const r = schema.safeParse(await req.json());
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
};
const Account = z.strictObject({ token: z.string().min(16).max(200), email: z.email(), name: z.string().trim().min(1).max(200), password: z.string().min(1).max(1_000) });
const Totp = z.strictObject({ token: z.string().min(16).max(200), password: z.string().min(1).max(1_000) });
const Finish = z.strictObject({ token: z.string().min(16).max(200), password: z.string().min(1).max(1_000), totp_code: z.string().regex(/^\d{6}$/), openrouter_key: z.string().trim().min(8).max(500).optional() });

const USED = refuse("setup_link_used", "this setup link was already used or has expired: ask for a new one");
const WRONG = refuse("invalid_credentials", "the email, password or code is wrong");

export function firstRunRoutes(d: FirstRunDeps): AnyRoute[] {
  const now = () => d.now?.() ?? new Date();
  const hash = (raw: string) => hashToken(raw);
  const owner = async (tx: Tx) =>
    (await tx.query("select id, email, two_factor_enabled as enrolled from core.users where workspace_id = $1 and role = 'owner'", [d.ws])).rows.map((r) => OwnerRow.parse(r))[0];

  // The token row, locked for the whole step so concurrent submissions serialise; an expired, consumed or unknown one is refused.
  async function withToken<T>(raw: string, fn: (tx: Tx, t: Token, h: string) => Promise<T | Refusal>): Promise<T | Refusal> {
    const h = hash(raw);
    // A competing submission for the same token is refused at once instead of holding a pool connection while it waits.
    try {
      return await d.store.tx(async (tx) => {
        const { rows } = await tx.query("select email, name, pending_user, recovery, expires_at, consumed_at from core.setup_tokens where workspace_id = $1 and hash = $2 for update nowait", [d.ws, h]);
        const t = rows[0] ? TokenRow.parse(rows[0]) : undefined;
        if (!t || t.consumed_at || t.expires_at.getTime() <= now().getTime()) return USED;
        return fn(tx, t, h);
      });
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "55P03") return refuse("busy", "another request for this setup link is in progress: try again");
      throw e;
    }
  }

  // An owner that is not this token's own account closes the token: first run never touches an account it did not make.
  const foreign = (o: z.infer<typeof OwnerRow> | undefined, t: Token) => (o && o.id !== t.pending_user ? o : undefined);

  const state: AnyRoute = {
    method: "GET",
    path: "/v1/firstrun/state",
    auth: "none",
    raw: async (req) => {
      const raw = new URL(req.url).searchParams.get("token") ?? "";
      const r = await withToken(raw, async (tx, t) => {
        const o = await owner(tx);
        if (foreign(o, t) && !(o && t.pending_user === null && !o.enrolled)) return USED;
        // The first unfinished step: no account yet, an account without a confirmed authenticator, or one that only needs `finish`.
        return { step: t.pending_user === null ? "account" : o?.enrolled ? "finish" : "totp", email: t.email, name: t.name };
      });
      if ("kind" in r) return no(410, r);
      return json(200, r);
    },
  };

  const account: AnyRoute = {
    method: "POST",
    path: "/v1/firstrun/account",
    auth: "none",
    raw: async (req) => {
      const b = await bodyOf(req, Account);
      if (!b) return json(400, { code: "invalid_input", why: "the input doesn't match" });
      const r = await withToken(b.token, async (tx, t, h) => {
        const email = b.email.toLowerCase();
        // A recovery link presented to the running kernel lifts the account's sign-in lockout (the CLI's own counters are another process's).
        if (t.recovery) d.identity.liftLockout(email);
        if (t.email && t.email !== email) return refuse("email_bound", `this setup link is for ${t.email}`);
        const o = await owner(tx);
        if (foreign(o, t) && !(o && t.pending_user === null && !o.enrolled)) return USED;
        // A resumed account (a reload, a second tab, a crash after the owner was made): the password must verify.
        const own = t.pending_user !== null ? o : o && !o.enrolled ? o : undefined;
        if (own) {
          if (own.email !== email) return WRONG;
          const ok = await d.identity.checkPassword({ email, password: b.password });
          if ("kind" in ok) return ok.code === "rate_limited" ? ok : WRONG;
          if (t.pending_user === null) {
            await tx.query("update core.setup_tokens set pending_user = $3 where workspace_id = $1 and hash = $2", [d.ws, h, own.id]);
            d.after?.("pending");
          }
          return { enrolled: ok.enrolled };
        }
        const made = await d.identity.signUp(d.ws, { email, name: b.name, password: b.password }, "owner");
        if (typeof made !== "string") return made;
        d.after?.("signUpOwner");
        await tx.query("update core.setup_tokens set pending_user = $3 where workspace_id = $1 and hash = $2", [d.ws, h, made]);
        d.after?.("pending");
        return { enrolled: false };
      });
      if ("kind" in r) return no(r.code === "setup_link_used" ? 410 : r.code === "email_bound" ? 403 : r.code === "invalid_credentials" ? 401 : r.code === "rate_limited" ? 429 : 422, r);
      return json(200, { ok: true, enrolled: r.enrolled });
    },
  };

  const totp: AnyRoute = {
    method: "POST",
    path: "/v1/firstrun/totp",
    auth: "none",
    raw: async (req) => {
      const b = await bodyOf(req, Totp);
      if (!b) return json(400, { code: "invalid_input", why: "the input doesn't match" });
      const r = await withToken(b.token, async (tx, t) => {
        const o = await owner(tx);
        if (!o || o.id !== t.pending_user) return refuse("account_first", "make the account first");
        const ok = await d.identity.checkPassword({ email: o.email, password: b.password });
        if ("kind" in ok) return ok.code === "rate_limited" ? ok : WRONG;
        // Already enrolled (a reload after the scan): the page goes straight to finish.
        if (ok.enrolled) return { enrolled: true as const };
        const e = await d.identity.enrollTotp({ email: o.email, password: b.password });
        if ("kind" in e) return e;
        d.after?.("enrollTotp");
        return { enrolled: false as const, uri: e.uri };
      });
      if ("kind" in r) return no(r.code === "setup_link_used" ? 410 : r.code === "invalid_credentials" ? 401 : r.code === "rate_limited" ? 429 : 422, r);
      return json(200, r.enrolled ? { enrolled: true } : { enrolled: false, uri: r.uri });
    },
  };

  const finish: AnyRoute = {
    method: "POST",
    path: "/v1/firstrun/finish",
    auth: "none",
    raw: async (req) => {
      // It sets the session cookies, so a cross-site form post (text/plain JSON) must not reach it.
      if ((req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") return json(403, { code: "cross_site", why: "this request didn't come from the board's own page" });
      const b = await bodyOf(req, Finish);
      if (!b) return json(400, { code: "invalid_input", why: "the input doesn't match" });
      let cookie = "";
      const r = await withToken(b.token, async (tx, t, h) => {
        const o = await owner(tx);
        if (!o || o.id !== t.pending_user) return refuse("account_first", "make the account first");
        if (t.recovery) d.identity.liftLockout(o.email);
        // The model key: kept when the owner already has one (a recovery needs none), checked with OpenRouter before the code is spent.
        if (b.openrouter_key === undefined && d.vault.get("openrouter_key") === undefined) return refuse("key_needed", "paste your OpenRouter key");
        if (b.openrouter_key !== undefined && d.verifyKey && !(await d.verifyKey(b.openrouter_key))) return refuse("key_rejected", "OpenRouter rejected that key: check it and try again");
        // Sign-in first: it authenticates the caller, and its first success confirms the enrolment. A failure writes nothing.
        const s = await d.identity.signIn({ email: o.email, password: b.password, totp: b.totp_code }, d.admit);
        if ("kind" in s) return s.code === "rate_limited" || s.code === "oidc_only" ? s : WRONG;
        d.after?.("signIn");
        // The same path Settings uses: it saves the key and reports the connection, so the one key counts everywhere. An
        // unreachable provider is not a refusal: the key is kept, the row reads `problem`, and first run still finishes.
        // Without the provider's path (a build with no provider wired) the key still goes to the vault, as before.
        if (b.openrouter_key !== undefined && d.setKey) {
          const saved = await d.setKey(b.openrouter_key);
          // A refused key spends nothing; an unreachable provider saved it as `problem`, so first run still finishes. A key
          // not saved because a working one stays is told, not reported as done.
          if ("kind" in saved && (saved.code === "key_rejected" || d.vault.get("openrouter_key") !== b.openrouter_key)) {
            // The sign-in above already made a session; a refused key hands none out.
            await d.identity.signOut(s.cookie);
            return refuse(saved.code === "key_rejected" ? "key_rejected" : saved.code, saved.why);
          }
        } else if (b.openrouter_key !== undefined) await d.vault.put("openrouter_key", b.openrouter_key);
        // A key already in the vault (the installer seeded it, or an earlier run saved it) is recorded the same way, so Home's
        // model fact reads it (a recovery changes no key, so it waits on no provider). It is the owner's working key: a provider that refuses or cannot be reached never blocks finishing.
        else if (d.setKey && !t.recovery) {
          const kept = d.vault.get("openrouter_key");
          if (kept !== undefined) await d.setKey(kept);
        }
        d.after?.("vault");
        await tx.query("update core.setup_tokens set consumed_at = now() where workspace_id = $1 and hash = $2", [d.ws, h]);
        cookie = s.cookie;
        return { ok: true as const };
      });
      if ("kind" in r) return no(r.code === "setup_link_used" ? 410 : r.code === "invalid_credentials" ? 401 : r.code === "rate_limited" ? 429 : r.code === "oidc_only" ? 403 : 422, r);
      return json(200, { ok: true }, setCookies(cookie));
    },
  };

  return [state, account, totp, finish];
}
