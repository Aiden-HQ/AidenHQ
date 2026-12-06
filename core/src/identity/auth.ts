import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins";
import type pg from "pg";

// Tables are placed by schema-qualified model names (ADR 0011); the DDL is checked in, never generated at runtime.
export function makeAuth(pool: pg.Pool, secret: string) {
  return betterAuth({
    database: pool,
    secret,
    logger: { level: "error" },
    emailAndPassword: { enabled: true, disableSignUp: true, autoSignIn: false },
    session: { modelName: "auth.session", expiresIn: 30 * 86_400, updateAge: 86_400 },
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
    advanced: { database: { generateId: "uuid" } },
    plugins: [
      twoFactor({
        issuer: "AidenHQ",
        twoFactorTable: "auth.two_factor",
        schema: { user: { fields: { twoFactorEnabled: "two_factor_enabled" } } },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof makeAuth>;

// The `name=value` pairs a response set, as a request's Cookie header.
export const cookiesOf = (h: Headers): string =>
  h.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !/=$/.test(c)).join("; ");
