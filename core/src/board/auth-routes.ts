import { z } from "zod";
import { readJson } from "../http/index.ts";
import { recordUserAction } from "../events/index.ts";
import { createOidc, type Identity, type OidcSettings } from "../identity/index.ts";
import { refuse, UserId, type WorkspaceId } from "../kinds/index.ts";
import { tapDecision } from "../notify/index.ts";
import { catalogOf, phoneDecides, type Catalog, type LoginPolicy } from "../settings/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import {
  BackupCodes,
  BackupCodesInput,
  ConsentClient,
  ConsentClientQuery,
  ConsentInput,
  Decided,
  DeviceDecision,
  Enrolled,
  EnrollInput,
  Invite,
  InviteAccept,
  PasswordReset,
  InviteCreate,
  PasswordChange,
  People,
  RecoveryCode,
  RecoveryConfirm,
  PersonAdd,
  PersonAdded,
  PersonChange,
  McpClients,
  Sessions,
  SessionView,
  SignInInput,
  SignInOptions,
  Ok,
} from "./contract.ts";
import { cleared, setCookies } from "./cookies.ts";
import { refused } from "./http.ts";
import { NoInput, route, WithCookies, type AnyRoute, type RawRoute } from "./route.ts";

export type AuthDeps = {
  store: Store;
  identity: Identity;
  writes: Pick<Writes, "decide">;
  ws: WorkspaceId;
  origin(): string;
  // Live settings (the coordinator binds `SettingsView.get`): `login` and `oidc_*` are read on every request.
  settingOf(ws: WorkspaceId, key: string): unknown;
  // The declared settings (their writer tools), for the Phone approvals check; absent, the core's alone.
  catalog?(ws: WorkspaceId): Catalog;
  // The same policy from its rows (`settings.login`), read again where a session is issued.
  login(tx: Tx, ws: WorkspaceId): Promise<LoginPolicy>;
  secret(name: string): string;
  // The running web build's id (`buildIdOf` the web directory); absent, "".
  build?: string;
  // openid-client request options (tests only: the fake issuer speaks http).
  oidcExecute?: Parameters<typeof createOidc>[0]["execute"];
};

// Asked again as a session is issued: a switch to OIDC committed after the gate read the policy still closes the door.
const OIDC_ONLY = refuse("oidc_only", "this install signs in with its OIDC provider only");
const NO_RECOVERY = refuse("not_found", "a recovery code is for an owner who signs in through an identity provider");
// The provider returns here, or to a shared relay that forwards `code` and `state` here (docs/design/access.md).
const OIDC_CALLBACK = "/auth/oidc/callback";
const Str = z.string().min(1);

// Only a path on this origin; anything else returns home.
const safeNext = (n: string | null | undefined) => (n && /^\/(?![/\\])[\w\-./?=&%#:~+]*$/.test(n) ? n : "/");
const redirect = (to: string, cookies: string[] = []) => {
  const h = new Headers({ location: to, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
};
// An account of another workspace, or a wrong password or code: one answer, so neither is told apart.
const WRONG = refuse("invalid_credentials", "the email, password or code is wrong");

/** Sign-in, sessions, devices, the owner MCP's OAuth server, and OIDC, all on the one origin (3a's sign-in routes share the listener). */
export function authRoutes(d: AuthDeps): AnyRoute[] {
  const audit = (ws: WorkspaceId, user: UserId, a: { kind: string; target: string; detail: string }) =>
    d.store.tx((tx) => recordUserAction(tx, ws, user, a));
  const oidcMode = (ws: WorkspaceId) => d.settingOf(ws, "login") === "oidc";
  // The committed sign-in policy, not the settings view (which follows a save a moment later): a recovery code is minted only for it.
  const committedOidc = async (ws: WorkspaceId) => (await d.store.tx((tx) => d.login(tx, ws))).oidc;
  const oidcSettings = (): OidcSettings | undefined => {
    const s = (k: string) => Str.safeParse(d.settingOf(d.ws, k)).data;
    const issuer = s("oidc_issuer");
    const clientId = s("oidc_client_id");
    const ownerSubject = s("oidc_owner_subject");
    const redirectUri = s("oidc_redirect_uri");
    if (!issuer || !clientId || !ownerSubject || !redirectUri) return undefined;
    return { issuer, clientId, ownerSubject, redirectUri, requireMfa: d.settingOf(d.ws, "oidc_require_mfa") !== false };
  };
  const oidc = createOidc({
    origin: () => d.origin(),
    settings: oidcSettings,
    secret: (n) => d.secret(n),
    signIn: (who) =>
      d.identity.oidcSession(d.ws, who, async (tx) => {
        const p = await d.login(tx, d.ws);
        return p.oidc && p.issuer === who.issuer && p.clientId === who.clientId && p.ownerSubject === who.subject && (who.mfa || !p.requireMfa);
      }),
    ...(d.oidcExecute ? { execute: d.oidcExecute } : {}),
  });
  const oauth = (req: Request, path: string) => {
    const url = new URL(req.url);
    return d.identity.oauth(d.origin()).handler(new Request(`${d.origin()}${path}${url.search}`, req));
  };
  const passthrough = (method: "GET" | "POST", path: string): RawRoute => ({ method, path, auth: "none", raw: (req) => oauth(req, path) });
  const resourceMeta = (): RawRoute["raw"] => async () =>
    Response.json({ resource: `${d.origin()}/mcp`, authorization_servers: [d.origin()], bearer_methods_supported: ["header"] });

  const routes: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/sign-in",
      auth: "none",
      input: NoInput,
      output: SignInOptions,
      // The committed policy, the one the doors read: the page offers the way in that is open.
      handle: async ({ ws }) => {
        const p = await d.store.tx((tx) => d.login(tx, ws));
        return { login: p.oidc ? "oidc" : "password", issuer: p.oidc ? (p.issuer ?? null) : null };
      },
    }),
    route({
      // Sign-in sets the session cookies, so a cross-site form (text/plain JSON) must not sign a browser in as someone else;
      // a client with no browser headers (a script) passes. Every refusal but a closed door or the rate limit is a wrong credential.
      method: "POST",
      path: "/api/sign-in",
      auth: "none",
      door: "password",
      csrf: "scripts",
      statuses: { "*": 401 },
      input: SignInInput,
      output: Ok,
      handle: async ({ ws, input }) => {
        // An account of another workspace answers like a wrong password: this listener signs in its own workspace only.
        const r = await d.identity.signIn(input, async (own) => (own !== ws ? WRONG : (await d.store.tx((tx) => d.login(tx, ws))).oidc ? OIDC_ONLY : undefined));
        return "kind" in r ? r : new WithCookies({ ok: true }, setCookies(r.cookie));
      },
    }),
    route({
      // A new account's first authenticator (a member the owner added): the answer's otpauth URI goes into an
      // authenticator app, and the first sign-in with its code confirms it. Refused once one is confirmed, and limited as
      // sign-in is.
      method: "POST",
      path: "/api/sign-in/enroll",
      auth: "none",
      door: "password",
      statuses: { "*": 401 },
      input: EnrollInput,
      output: Enrolled,
      // An account of another workspace answers like a wrong password; the committed login policy is read again.
      handle: ({ ws, input }) => d.identity.enrollTotp(input, async (own) => (own !== ws ? WRONG : (await d.store.tx((tx) => d.login(tx, ws))).oidc ? OIDC_ONLY : undefined)),
    }),
    route({
      // The committed policy is read again, as for backup codes: a switch to OIDC closes this at once.
      method: "POST",
      path: "/api/password",
      auth: "session",
      door: "password",
      // A wrong current password is 422, not 401: the web reads every 401 as signed out.
      statuses: { weak_password: 400 },
      input: PasswordChange,
      output: Ok,
      handle: async ({ ws, user, input, req }) => {
        const r = await d.identity.changePassword(req.headers.get("cookie") ?? "", user, input);
        if ("kind" in r) return r.code === "weak_password" || r.code === "rate_limited" ? r : refuse("wrong_password", r.why);
        // Better Auth owns the password change's transaction; the audit row follows its commit, as the change has taken effect.
        const { rows } = await d.store.pool.query("select email from core.users where id = $1", [user]);
        await audit(ws, user, { kind: "account.password_changed", target: z.string().parse(rows[0]?.email), detail: "Password changed" });
        return new WithCookies({ ok: true }, setCookies(r.cookie));
      },
    }),
    route({
      // The owner's recovery code (docs/design/master-key.md): a backup opens with it when the owner has no password. Shown once;
      // only a code typed back replaces the one that works.
      method: "POST",
      path: "/api/recovery-code",
      auth: "session",
      input: NoInput,
      output: RecoveryCode,
      // A password owner's backups open with the password: the code is for an owner the identity provider signs in.
      handle: async ({ ws, user }) => ((await committedOidc(ws)) ? d.identity.offerRecovery(ws, user) : NO_RECOVERY),
    }),
    route({
      method: "POST",
      path: "/api/recovery-code/confirm",
      auth: "session",
      input: RecoveryConfirm,
      output: Ok,
      handle: async ({ ws, user, input }) => {
        if (!(await committedOidc(ws))) return NO_RECOVERY;
        const r = await d.identity.confirmRecovery(ws, user, input.code);
        if ("kind" in r) return r;
        await audit(ws, user, { kind: "account.recovery_code", target: "recovery code", detail: "New recovery code saved" });
        return r;
      },
    }),
    route({
      method: "GET",
      path: "/api/people",
      auth: "session",
      input: NoInput,
      output: People,
      handle: async ({ ws, user }) => {
        const { rows } = await d.store.pool.query("select id, email, name, role, disabled_at is not null as disabled, two_factor_enabled as enrolled from core.users where workspace_id = $1 order by role desc, created_at", [ws]);
        return { people: rows };
      },
    }),
    route({
      method: "POST",
      path: "/api/people",
      auth: "session",
      door: "password",
      input: PersonAdd,
      output: PersonAdded,
      // The board's session is the owner's (the gate admits no other role), so only the owner adds people.
      handle: async ({ ws, user, input }) => {
        // A member signs in with a password and an authenticator, which `login: oidc` closes.
        const id = await d.identity.signUp(ws, input, "member", undefined, async (tx) => {
          await recordUserAction(tx, ws, user, { kind: "account.member_added", target: input.email.toLowerCase(), detail: "Member added" });
        });
        if (typeof id !== "string") return id;
        return { id };
      },
    }),
    route({
      // A member who lost their authenticator: their sessions end, the authenticator and backup codes go, and a sign-in lockout lifts.
      // They enrol again at the sign-in page with their password. (The owner's own recovery is a setup link from the host.)
      method: "POST",
      path: "/api/people/:id/reset",
      auth: "session",
      door: "password",
      input: NoInput,
      output: Ok,
      handle: async ({ ws, user, params }) => {
        const id = z.uuid().safeParse(params.id);
        if (!id.success) return refuse("not_found", "no such person");
        const { rows } = await d.store.pool.query("select email, role from core.users where workspace_id = $1 and id = $2", [ws, id.data]);
        if (!rows[0]) return refuse("not_found", "no such person");
        if (rows[0].role === "owner") return refuse("forbidden", "the owner's authenticator is recovered with a setup link from the host");
        const email = z.string().parse(rows[0].email);
        await d.identity.resetAuthenticator(email, async (tx) => {
          await recordUserAction(tx, ws, user, { kind: "account.authenticator_reset", target: email, detail: "Authenticator reset" });
        });
        d.identity.liftLockout(z.string().parse(rows[0].email));
        return { ok: true as const };
      },
    }),
    route({
      method: "POST",
      path: "/api/people/:id",
      auth: "session",
      input: PersonChange,
      output: Ok,
      // Owner only. A disabled account holds no session, device or pairing; the workspace's one owner can't be disabled.
      // (There is no role change: the workspace has exactly one owner, and handing that over needs its own design.)
      handle: async ({ ws, user, params, input }) => {
        const id = z.uuid().safeParse(params.id);
        if (!id.success) return refuse("not_found", "no such person");
        return d.store.tx(async (tx) => {
          // The gate checked the caller before this transaction: lock and check again.
          if (!(await tx.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null for update", [ws, user])).rowCount) return refuse("not_owner", "sign in as the owner");
          const { rows } = await tx.query("select role, email from core.users where workspace_id = $1 and id = $2 for update", [ws, id.data]);
          if (!rows[0]) return refuse("not_found", "no such person");
          if (rows[0].role === "owner") return refuse("forbidden", "the owner can't be disabled");
          await tx.query("update core.users set disabled_at = case when $3 then coalesce(disabled_at, now()) end, updated_at = now() where workspace_id = $1 and id = $2", [ws, id.data, input.disabled]);
          const email = z.string().parse(rows[0].email);
          await recordUserAction(tx, ws, user, { kind: input.disabled ? "account.disabled" : "account.enabled", target: email, detail: input.disabled ? "Turned off" : "Turned on" });
          // Disabling ends what the account held, so re-enabling brings none of it back: a fresh sign-in or pairing.
          if (input.disabled) await d.identity.revokeAll(tx, ws, UserId.parse(id.data));
          return { ok: true as const };
        });
      },
    }),
    route({
      method: "POST",
      path: "/api/invites",
      auth: "session",
      door: "password",
      input: InviteCreate,
      output: Invite,
      handle: async ({ ws, user, input }) => {
        const r = await d.identity.invite(ws, input.email);
        if ("kind" in r) return r;
        await audit(ws, user, { kind: "account.invited", target: input.email.toLowerCase(), detail: "Invitation link made" });
        return { link: `${d.origin()}/#/invite/${r.code}`, expires: r.expires };
      },
    }),
    route({
      // A member who lost their password: the owner hands them a one-time link (it also replaces any older one).
      method: "POST",
      path: "/api/people/:id/link",
      auth: "session",
      door: "password",
      input: NoInput,
      output: Invite,
      handle: async ({ ws, user, params }) => {
        const id = z.uuid().safeParse(params.id);
        if (!id.success) return refuse("not_found", "no such person");
        const { rows } = await d.store.pool.query("select email, role from core.users where workspace_id = $1 and id = $2", [ws, id.data]);
        if (!rows[0]) return refuse("not_found", "no such person");
        if (rows[0].role === "owner") return refuse("forbidden", "the owner's way back in is a setup link from the host");
        const r = await d.identity.resetLink(ws, z.string().parse(rows[0].email));
        if ("kind" in r) return r;
        await audit(ws, user, { kind: "account.password_link", target: z.string().parse(rows[0].email), detail: "Password link made" });
        return { link: `${d.origin()}/#/reset/${r.code}`, expires: r.expires };
      },
    }),
    route({
      // The member's own page posts here, with no session: the signed code carries the workspace and the address.
      method: "POST",
      path: "/api/password/reset",
      auth: "none",
      door: "password",
      input: PasswordReset,
      output: Ok,
      handle: async ({ ws, input }) => {
        return d.identity.acceptReset(ws, input.code, input.password);
      },
    }),
    route({
      // The invited person's own page posts here, with no session: the signed code carries the workspace and the address.
      method: "POST",
      path: "/api/invites/accept",
      auth: "none",
      door: "password",
      input: InviteAccept,
      output: PersonAdded,
      handle: async ({ ws, input }) => {
        const id = await d.identity.acceptInvite(ws, input.code, input);
        return typeof id === "string" ? { id } : id;
      },
    }),
    route({
      // Any signed-in person ends their own session here, a member too (the session gate admits only the owner), with the
      // same check the gate makes on a mutation that it came from the board's own page.
      method: "POST",
      path: "/api/sign-out",
      auth: "none",
      csrf: "strict",
      input: NoInput,
      output: Ok,
      handle: async ({ req }) => {
        const cookie = req.headers.get("cookie") ?? "";
        await d.identity.signOut(cookie);
        return new WithCookies({ ok: true }, cleared(cookie));
      },
    }),
    route({
      method: "GET",
      path: "/api/session",
      auth: "session",
      input: NoInput,
      output: SessionView,
      handle: async ({ ws, user }) => {
        const { rows } = await d.store.pool.query("select name, role from core.users where id = $1", [user]);
        // Every session the core holds is ready: TOTP confirmed at sign-in, or the OIDC provider's second factor.
        const oidc = oidcMode(ws);
        return { user, name: rows[0]?.name, role: rows[0]?.role, ready: true, login: oidc ? "oidc" : "password", build: d.build ?? "", recoveryNeeded: oidc && (await d.identity.recoveryNeeded(ws, user)) };
      },
    }),
    route({
      method: "GET",
      path: "/api/sessions",
      auth: "session",
      input: NoInput,
      output: Sessions,
      handle: async ({ user, req }) => ({ sessions: await d.identity.sessions(user, req.headers.get("cookie") ?? "") }),
    }),
    route({
      method: "DELETE",
      path: "/api/sessions/:id",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: async ({ ws, user, params }) =>
        (await d.identity.revokeSession(user, params.id ?? "", async (tx) => {
          const { rows } = await tx.query("select email from core.users where id = $1", [user]);
          await recordUserAction(tx, ws, user, { kind: "account.session_revoked", target: z.string().parse(rows[0]?.email), detail: "Session revoked" });
        }))
          ? { ok: true }
          : refuse("not_found", "no such session"),
    }),
    route({
      method: "GET",
      path: "/api/mcp-clients",
      auth: "session",
      input: NoInput,
      output: McpClients,
      handle: async ({ user }) => ({ clients: await d.identity.mcpClients(user) }),
    }),
    route({
      method: "DELETE",
      path: "/api/mcp-clients/:id",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: async ({ ws, user, params }) =>
        (await d.identity.revokeMcpClient(user, params.id ?? "", async (tx) => {
          const { rows } = await tx.query("select email from core.users where id = $1", [user]);
          await recordUserAction(tx, ws, user, { kind: "account.mcp_client_revoked", target: z.string().parse(rows[0]?.email), detail: "MCP client access revoked" });
        }))
          ? { ok: true }
          : refuse("not_found", "no such MCP client"),
    }),
    route({
      method: "POST",
      path: "/api/backup-codes",
      auth: "session",
      door: "password",
      input: BackupCodesInput,
      output: BackupCodes,
      handle: async ({ req, input }) => d.identity.backupCodes(req.headers.get("cookie") ?? "", input.password),
    }),
    route({
      method: "POST",
      path: "/api/decisions/:id",
      auth: "device",
      input: DeviceDecision,
      output: Decided,
      // A paired device's decision (a phone's Approve or Reject tap): held to the owner's Phone approvals setting, then
      // decided as that device on the digest it carried.
      handle: async ({ ws, device, params, input }) =>
        !z.uuid().safeParse(params.id).success
          ? refuse("not_found", "no such decision")
          : d.store.tx(async (tx) => {
              const id = params.id ?? "";
              // A push device's key decides only beneath the kernel's own words for this decision, never a look-alike another
              // push drew (a decided one is refused by the decision itself: the write may have changed as it was sent).
              const push = (await tx.query("select exists (select 1 from core.push_subscriptions p where p.workspace_id = $1 and p.device_id = $2) as push", [ws, device])).rows[0]?.push === true;
              const catalog = d.catalog?.(ws) ?? catalogOf([]).catalog;
              return tapDecision(tx, ws, { decide: d.writes.decide, covers: (t, call) => phoneDecides(t, ws, call, catalog) }, { id, digest: input.digest, decision: input.decision, by: { device }, via: "device", needShown: push, shown: input.shown, reason: input.reason, stale: input.stale });
            }),
    }),

    // The owner MCP's OAuth server. Client endpoints carry the client's own credentials and Better Auth's checks.
    {
      // Better Auth's metadata names introspection, which this listener doesn't serve, and DPoP, whose sender-bound
      // tokens the bearer-only `/mcp` refuses: those fields are dropped, so a client asks for a plain bearer.
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      auth: "none",
      raw: async (req) => {
        const res = await oauth(req, "/.well-known/oauth-authorization-server");
        if (!res.ok) return res;
        const meta = z.record(z.string(), z.unknown()).parse(await res.json());
        return Response.json(Object.fromEntries(Object.entries(meta).filter(([k]) => !k.startsWith("introspection_") && !k.startsWith("dpop_"))), { headers: { "cache-control": "no-store" } });
      },
    },
    passthrough("POST", "/oauth2/register"),
    passthrough("POST", "/oauth2/token"),
    passthrough("POST", "/oauth2/revoke"),
    { method: "GET", path: "/.well-known/oauth-protected-resource", auth: "none", raw: resourceMeta() },
    { method: "GET", path: "/.well-known/oauth-protected-resource/mcp", auth: "none", raw: resourceMeta() },
    {
      // A browser navigation from the MCP client: a missing session goes to sign-in and back, never a bare 401.
      method: "GET",
      path: "/oauth2/authorize",
      auth: "none",
      raw: async (req) => {
        const url = new URL(req.url);
        const here = url.pathname + url.search;
        const found = await d.identity.session(req.headers.get("cookie") ?? "");
        const s = found?.workspace === d.ws ? found : undefined;
        if (!s) {
          // Opened from another site, so the SameSite=Strict cookie wasn't sent: one same-site hop brings it.
          if (req.headers.get("sec-fetch-site") === "cross-site") {
            return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${here.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
          }
          return redirect(`/#/sign-in?next=${encodeURIComponent(here)}`);
        }
        if (s.role !== "owner") return refused(403, refuse("not_owner", "only the owner connects an MCP client"));
        return oauth(req, "/oauth2/authorize");
      },
    },
    route({
      // The consent page resolves the client's registered name here: the signed authorize query carries only its id.
      method: "GET",
      path: "/api/consent-client",
      auth: "session",
      input: ConsentClientQuery,
      output: ConsentClient,
      handle: async ({ input }) => ({ name: await d.identity.clientName(input.client_id) }),
    }),
    {
      // The web's consent page (`#/consent`) posts the signed authorize query back with the owner's answer.
      method: "POST",
      path: "/oauth2/consent",
      auth: "session",
      raw: async (req) => {
        const b = await readJson(req, ConsentInput);
        if (!b) return refused(400, refuse("invalid_input", "the input doesn't match"));
        const h = new Headers(req.headers);
        h.set("content-type", "application/json");
        h.delete("content-length");
        return d.identity.oauth(d.origin()).handler(new Request(`${d.origin()}/oauth2/consent`, { method: "POST", headers: h, body: JSON.stringify(b) }));
      },
    },

    {
      method: "GET",
      path: "/api/sign-in/oidc",
      auth: "none",
      door: "oidc",
      // The provider's discovery and code exchange take up to openid-client's 30 s.
      seconds: 45,
      raw: async (req) => {
        const r = await oidc.start(safeNext(new URL(req.url).searchParams.get("next")));
        if ("kind" in r) return refused(r.status, r);
        return redirect(r.url, [r.cookie]);
      },
    },
    {
      // No session and no Origin: bound to the state cookie, the signed state and the provider's single-use code.
      method: "GET",
      path: OIDC_CALLBACK,
      auth: "none",
      door: "oidc",
      seconds: 45,
      raw: async (req) => {
        const r = await oidc.finish(new URL(req.url).search, req.headers.get("cookie") ?? "");
        if ("kind" in r) {
          const res = refused(r.status, r);
          res.headers.append("set-cookie", oidc.clear());
          return res;
        }
        return redirect(safeNext(r.next), [...setCookies(r.cookie), oidc.clear()]);
      },
    },

  ];

  return routes;
}
