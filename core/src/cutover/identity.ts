import { z } from "zod";
import { UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { pickOwner, type LegacyAccount } from "./decide.ts";
import { KIND, listed, upsertMapped } from "./idmap.ts";
import { legacyTime, withSqlite, type LegacySources } from "./legacy.ts";

// Board auth (plan "Legacy store mapping"): only the owner is imported, with the password hash and TOTP rows copied as
// they are. The TOTP secret and backup codes stay ciphertext under legacy `auth.secret`, which the cutover verb copies
// into the vault as `auth_secret`. No session of any kind is carried.

const AUTH_DB = "data/kernel/auth/auth.db";
const flag = z.number().int().nullable().transform((v) => v === 1);

const User = z.object({
  id: z.string().min(1),
  name: z.string(),
  email: z.string().min(1),
  emailVerified: flag,
  image: z.string().nullable(),
  createdAt: legacyTime,
  updatedAt: legacyTime,
  banned: flag,
  banExpires: legacyTime.nullable(),
  twoFactorEnabled: flag,
  owner: flag,
});
const Credential = z.object({ userId: z.string(), password: z.string().min(1), createdAt: legacyTime, updatedAt: legacyTime });
const OtherAccount = z.object({ userId: z.string(), providerId: z.string() });
const TwoFactor = z.object({
  userId: z.string(),
  secret: z.string().min(1),
  backupCodes: z.string(),
  // Better Auth refuses a sign-in only on `false`; null (rows from before the column) counts as verified.
  verified: z.number().int().nullable().transform((v) => (v === null ? null : v === 1)),
  failedVerificationCount: z.number().int().nullable(),
  lockedUntil: legacyTime.nullable(),
});
type Rows = { users: z.infer<typeof User>[]; credentials: z.infer<typeof Credential>[]; others: z.infer<typeof OtherAccount>[]; twoFactors: z.infer<typeof TwoFactor>[] };

const read = (root: string): Promise<Rows> =>
  withSqlite(root, [AUTH_DB], async (dbs) => {
    const db = dbs.get(AUTH_DB);
    if (!db) throw new Error(`identity: ${AUTH_DB} is missing, so legacy has no owner to import`);
    return {
      users: db.rows(User, `select id, name, email, emailVerified, image, createdAt, updatedAt, banned, banExpires, twoFactorEnabled, owner from "user" order by id`),
      credentials: db.rows(Credential, `select userId, password, createdAt, updatedAt from account where providerId = 'credential' and password is not null`),
      others: db.rows(OtherAccount, `select userId, providerId from account where providerId <> 'credential' or password is null`),
      twoFactors: db.rows(TwoFactor, `select userId, secret, backupCodes, verified, failedVerificationCount, lockedUntil from twoFactor`),
    };
  });

// The part of the import step's context this step reads (index.ts's StepCtx fits it).
type IdentityCtx = { owner: Store; ws: WorkspaceId; src: LegacySources; stage: "pre" | "final" | "tail"; now(): Date; ownerEmail?: string };

export async function importIdentity(ctx: IdentityCtx): Promise<{ legacy: number; imported: number; dropped: Record<string, number> }> {
  const { users, credentials, others, twoFactors } = await read(ctx.src.root);
  const now = ctx.now().getTime();
  const one = <T extends { userId: string }>(rows: T[], user: string): T | undefined => {
    const mine = rows.filter((r) => r.userId === user);
    return mine.length === 1 ? mine[0] : undefined;
  };
  const accounts: LegacyAccount[] = users.map((u) => {
    const tf = one(twoFactors, u.id);
    return {
    id: u.id,
    email: u.email,
    owner: u.owner,
    // Legacy's own rule (kernel accounts.ts): banned with no expiry, or an expiry still ahead.
    disabled: u.banned && (!u.banExpires || u.banExpires.getTime() > now),
    password: one(credentials, u.id) !== undefined,
    totp: u.twoFactorEnabled && tf !== undefined && tf.verified !== false,
  };
  });
  const picked = pickOwner(accounts, ctx.ownerEmail);
  if ("kind" in picked) throw new Error(`identity: ${picked.why}`);
  const user = users.find((u) => u.id === picked.id);
  const credential = one(credentials, picked.id);
  const totp = one(twoFactors, picked.id);
  if (!user || !credential || !totp) throw new Error("identity: the picked owner's rows changed while reading");

  await ctx.owner.tx(async (tx) => {
    await upsertMapped(tx, ctx.ws, KIND.user, user.id, async () => {
      const { rows } = await tx.query(
        `insert into core.users (workspace_id, email, name, role, email_verified, image, two_factor_enabled, created_at, updated_at)
         values ($1, $2, $3, 'owner', $4, $5, true, $6, $7) returning id`,
        [ctx.ws, user.email.toLowerCase(), user.name, user.emailVerified, user.image, user.createdAt, user.updatedAt],
      );
      const id = UserId.parse(rows[0]?.id);
      // A credential account's accountId is its user id (Better Auth's own convention, as signUpOwner writes it).
      await tx.query(
        `insert into auth.account ("accountId", "providerId", "userId", password, "createdAt", "updatedAt") values ($1::text, 'credential', $1::uuid, $2, $3, $4)`,
        [id, credential.password, credential.createdAt, credential.updatedAt],
      );
      await tx.query(
        `insert into auth.two_factor (secret, "backupCodes", "userId", verified, "failedVerificationCount", "lockedUntil") values ($1, $2, $3, $4, $5, $6)`,
        [totp.secret, totp.backupCodes, id, totp.verified, totp.failedVerificationCount, totp.lockedUntil],
      );
      return id;
    });
    for (const u of users) if (u.id !== user.id) await listed(tx, ctx.ws, ctx.stage, { kind: "account", ref: u.email, why: "dropped: not carried" });
    // An OIDC or other provider row would count as an enrolled second factor in the new core, so only the password row goes.
    for (const a of others) if (a.userId === user.id) await listed(tx, ctx.ws, ctx.stage, { kind: "account", ref: `${user.email}:${a.providerId}`, why: "dropped: not carried" });
    await listed(tx, ctx.ws, ctx.stage, { kind: "sessions", ref: AUTH_DB, why: "not carried: the owner signs in once with the same password and TOTP" });
  });
  return { legacy: users.length, imported: 1, dropped: users.length > 1 ? { "not carried": users.length - 1 } : {} };
}
