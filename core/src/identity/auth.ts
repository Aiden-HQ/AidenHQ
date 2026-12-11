import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { verifyPassword } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";
import type pg from "pg";
import { z } from "zod";

// A session for a user the core has already authenticated (an owner the OIDC provider vouched for, a password just changed):
// Better Auth makes and signs the cookie; server-only, no HTTP path.
const newSession = () => ({
  id: "aidenhq-new-session",
  endpoints: {
    newSession: createAuthEndpoint.serverOnly({ method: "POST", body: z.object({ user: z.uuid() }) }, async (ctx) => {
      const user = await ctx.context.internalAdapter.findUserById(ctx.body.user);
      if (!user) return ctx.json({ ok: false, session: null });
      const session = await ctx.context.internalAdapter.createSession(user.id);
      await setSessionCookie(ctx, { session, user });
      return ctx.json({ ok: true, session: session.id });
    }),
  },
});

// Tables are placed by schema-qualified model names (ADR 0011); the DDL is checked in, never generated at runtime.
// Over https every cookie is `__Host-` prefixed (Secure, Path=/, no Domain), so a cookie an app on a sibling host sets for the
// parent domain is never the session; plain http (loopback) keeps `better-auth.` names. Never Better Auth's `__Secure-`, which allows a Domain.
// A session ends after a year without use; each use extends it, at most once a day (`updateAge`), and the cookie is re-sent
// then. Under Chrome's 400-day cap on a cookie's Max-Age.
export const SESSION_S = 365 * 86_400;
const cookiePrefix = (https: boolean) => (https ? "__Host-better-auth" : "better-auth");
function options(pool: pg.Pool, secret: string, https: boolean) {
  return {
    database: pool,
    secret,
    logger: { level: "error" },
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      autoSignIn: false,
      // An owner imported from the legacy kernel keeps its argon2id hash until the next password change; new hashes stay
      // Better Auth's own.
      password: { verify: ({ hash, password }: { hash: string; password: string }) => (hash.startsWith("$argon2id$") ? Bun.password.verify(password, hash, "argon2id") : verifyPassword({ hash, password })) },
    },
    session: { modelName: "auth.session", expiresIn: SESSION_S, updateAge: 86_400 },
    account: { modelName: "auth.account" },
    verification: { modelName: "auth.verification" },
    user: {
      modelName: "core.users",
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
      additionalFields: {
        workspaceId: { type: "string", fieldName: "workspace_id", input: false, required: true },
        role: { type: "string", input: false, required: true },
      },
    },
    advanced: { database: { generateId: "uuid" }, useSecureCookies: false, cookiePrefix: cookiePrefix(https), defaultCookieAttributes: { sameSite: "strict", httpOnly: true, path: "/", secure: https } },
  } satisfies BetterAuthOptions;
}

const twoFactorPlugin = () =>
  twoFactor({
    issuer: "AidenHQ",
    twoFactorTable: "auth.two_factor",
    schema: { user: { fields: { twoFactorEnabled: "two_factor_enabled" } } },
  });

export function makeAuth(pool: pg.Pool, secret: string, https = false) {
  return betterAuth({ ...options(pool, secret, https), plugins: [twoFactorPlugin(), newSession()] });
}

const OAUTH_SCHEMA = {
  oauthClient: { modelName: "auth.oauth_client" },
  oauthResource: { modelName: "auth.oauth_resource" },
  oauthClientResource: { modelName: "auth.oauth_client_resource" },
  oauthRefreshToken: { modelName: "auth.oauth_refresh_token" },
  oauthAccessToken: { modelName: "auth.oauth_access_token" },
  oauthConsent: { modelName: "auth.oauth_consent" },
  oauthClientAssertion: { modelName: "auth.oauth_client_assertion" },
};

// The owner MCP's authorization server, rooted at the board's own origin so its issuer and metadata are that origin's.
// Opaque tokens bound to the one resource `<origin>/mcp` (an hour; refresh 30 days, rotated on use); clients by
// metadata document (CIMD) or open registration.
export function makeOauth(pool: pg.Pool, secret: string, origin: string, https = false) {
  return betterAuth({
    ...options(pool, secret, https),
    baseURL: origin,
    basePath: "/",
    plugins: [
      twoFactorPlugin(),
      oauthProvider({
        loginPage: "/#/sign-in",
        consentPage: "/#/consent",
        disableJwtPlugin: true,
        scopes: ["offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: 3600,
        refreshTokenExpiresIn: 30 * 86_400,
        resources: [`${origin}/mcp`],
        resourceSeedMode: "overwrite",
        clientRegistrationDefaultResources: [`${origin}/mcp`],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        schema: OAUTH_SCHEMA,
      }),
      cimd({ fetchClientMetadataResource }),
    ],
  });
}

export type Auth = ReturnType<typeof makeAuth>;
export type Oauth = ReturnType<typeof makeOauth>;

// The `name=value` pairs a response set, as a request's Cookie header.
export const cookiesOf = (h: Headers): string =>
  h.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !/=$/.test(c)).join("; ");
