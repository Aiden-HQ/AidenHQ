import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOTP } from "@better-auth/utils/otp";
import { makeSignature, symmetricEncrypt } from "better-auth/crypto";
import { identityStep, pgDumpSchema, pickOwner, type LegacyAccount, type StepCtx } from "../../src/cutover/index.ts";
import { createIdentity } from "../../src/identity/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { withDb } from "../harness.ts";

type TestDb = Awaited<ReturnType<typeof withDb>>;

const AUTH = "data/kernel/auth/auth.db";
const LEGACY_SECRET = "legacy-auth-secret-0123456789abcdefghijklmno";
const TOTP_SECRET = "abcdefghijklmnopqrstuvwxyz012345";
const PASSWORD = "correct horse battery";
const OWNER_ID = "legacyOwnerId0001";
const at = "2026-11-01T10:00:00.000Z";
const vault = (secret: string) => (n: string) => (n === "auth_secret" ? secret : `${n}-test-secret-0123456789abcdef0123456789`);

// Legacy hashed passwords with @node-rs/argon2 (argon2id, m=19456, t=2, p=1); Bun's argon2id gives the same PHC string.
const legacyHash = (pw: string) => Bun.password.hash(pw, { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 });

type User = { id: string; email: string; role?: string; owner?: boolean; banned?: boolean; password?: boolean; totp?: boolean };
async function seedUser(mini: LegacyMini, u: User) {
  mini.insert(AUTH, "user", {
    id: u.id, name: `Name of ${u.email}`, email: u.email, emailVerified: 1, image: null, createdAt: at, updatedAt: at, role: u.role ?? "user",
    banned: u.banned ? 1 : null, banReason: null, banExpires: null, twoFactorEnabled: u.totp ? 1 : 0, owner: u.owner ? 1 : 0,
  });
  if (u.password)
    mini.insert(AUTH, "account", { id: `acc-${u.id}`, accountId: u.id, providerId: "credential", userId: u.id, password: await legacyHash(PASSWORD), createdAt: at, updatedAt: at });
  if (u.totp)
    mini.insert(AUTH, "twoFactor", {
      id: `tf-${u.id}`, userId: u.id, verified: 1, failedVerificationCount: 0, lockedUntil: null,
      secret: await symmetricEncrypt({ key: LEGACY_SECRET, data: TOTP_SECRET }),
      backupCodes: await symmetricEncrypt({ key: LEGACY_SECRET, data: JSON.stringify(["AAAAA-BBBBB"]) }),
    });
}
const session = (mini: LegacyMini, id: string, user: string, token: string) =>
  mini.insert(AUTH, "session", { id, token, userId: user, expiresAt: "2099-01-01T00:00:00.000Z", createdAt: at, updatedAt: at, ipAddress: null, userAgent: null, impersonatedBy: null });

// The owner (role admin), a second admin, a non-admin, the test user, a disabled account, and a session for each kind.
async function seedAll(mini: LegacyMini) {
  await seedUser(mini, { id: OWNER_ID, email: "Owner@Example.com", role: "admin", owner: true, password: true, totp: true });
  await seedUser(mini, { id: "legacyAdmin", email: "admin@example.com", role: "admin", password: true, totp: true });
  await seedUser(mini, { id: "legacyMember", email: "member@example.com", password: true });
  await seedUser(mini, { id: "legacyTest", email: "test-user@example.com" });
  mini.insert(AUTH, "test_account", { email: "test-user@example.com", user_id: "legacyTest", at: Date.now() });
  await seedUser(mini, { id: "legacyGone", email: "gone@example.com", role: "admin", banned: true, password: true, totp: true });
  session(mini, "s-owner", OWNER_ID, "owner-session-token");
  session(mini, "s-handoff", OWNER_ID, "owner-handoff-token");
  mini.insert(AUTH, "handoff_session", { token: "owner-handoff-token", parent_id: "s-owner", host: "app.example.com" });
  session(mini, "s-test", "legacyTest", "test-user-session-token");
  session(mini, "s-gone", "legacyGone", "disabled-session-token");
}

const totpNow = () => createOTP(TOTP_SECRET).totp();
const count = async (db: TestDb, sql: string) => (await db.owner.tx((tx) => tx.query(sql))).rows[0].n;

describe("cutover identity", () => {
  let db: TestDb;
  let mini: LegacyMini;
  let ws: WorkspaceId;
  const ctx = (o: { ownerEmail?: string } = {}): StepCtx => ({
    store: db.store, owner: db.owner, ws, src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: db.url }, stage: "final", now: () => new Date(), dumpSchema: pgDumpSchema, settings: createSettings(db.store, NO_MODULES), ...o,
  });
  beforeEach(async () => {
    db = await withDb();
    mini = buildLegacyMini({ stores: [AUTH] });
    writeFileSync(join(mini.root, "data/kernel/auth/auth.secret"), `${LEGACY_SECRET}\n`);
    ws = WorkspaceId.parse(crypto.randomUUID());
    await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  });
  afterEach(async () => {
    mini.close();
    await db.drop();
  });

  test("owner signs in after import", async () => {
    await seedAll(mini);
    await identityStep.run(ctx());
    const id = createIdentity(db.store, vault(LEGACY_SECRET));
    const signed = await id.signIn({ email: "owner@example.com", password: PASSWORD, totp: await totpNow() });
    if (!("cookie" in signed)) throw new Error(signed.why);
    expect(await id.session(signed.cookie)).toMatchObject({ workspace: ws, role: "owner" });
    // The legacy argon2id hash became the new core's own at that sign-in, and the password still works.
    expect(await count(db, `select count(*)::int as n from auth.account where password like '$argon2id$%'`)).toBe(0);
    // Legacy refused backup codes, so none is carried: the old one signs nobody in.
    expect(await id.signIn({ email: "owner@example.com", password: PASSWORD, backupCode: "AAAAA-BBBBB" })).toMatchObject({ kind: "refused" });

    // With another auth_secret the copied TOTP ciphertext fails its tag, so the sign-in throws and makes no session.
    // Verification's own `totp` check, naming the owner, is Task 8 (PR C).
    const other = createIdentity(db.store, vault("a-different-auth-secret-0123456789abcdefgh"));
    const wrong = await other.signIn({ email: "owner@example.com", password: PASSWORD, totp: await totpNow() }).catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(Error);
    expect(wrong).toHaveProperty("message", "invalid tag");
    expect(await count(db, "select count(*)::int as n from auth.session")).toBe(1);
  });

  test("no legacy session reaches the new core", async () => {
    await seedAll(mini);
    await identityStep.run(ctx());
    expect(await count(db, "select count(*)::int as n from auth.session")).toBe(0);
    const id = createIdentity(db.store, vault(LEGACY_SECRET));

    // Present each legacy token in the exact cookie form the new core signs: learned from a real sign-in's cookie.
    const real = await id.signIn({ email: "owner@example.com", password: PASSWORD, totp: await totpNow() });
    if (!("cookie" in real)) throw new Error(real.why);
    const [name = "", value = ""] = real.cookie.split("=", 2);
    const [token = "", sig = ""] = decodeURIComponent(value).split(".");
    expect(await makeSignature(token, LEGACY_SECRET)).toBe(sig);
    const cookieFor = async (t: string) => `${name}=${encodeURIComponent(`${t}.${await makeSignature(t, LEGACY_SECRET)}`)}`;

    // Control: the same signer on the real token gives a session, so the refusals below are the missing rows.
    expect(await id.session(await cookieFor(token))).toBeDefined();
    for (const legacy of ["owner-session-token", "owner-handoff-token", "test-user-session-token", "disabled-session-token"])
      expect(await id.session(await cookieFor(legacy))).toBeUndefined();
  });

  test("owner is picked or the cutover stops", async () => {
    await seedAll(mini);
    await expect(identityStep.run(ctx({ ownerEmail: "admin@example.com" }))).rejects.toThrow(/not the legacy owner/);
    expect(await count(db, "select count(*)::int as n from core.users")).toBe(0);

    const counts = await identityStep.run(ctx({ ownerEmail: "OWNER@example.com" }));
    expect(counts).toEqual({ legacy: 5, imported: 1, dropped: { "not carried": 4 } });
    const users = await db.owner.tx((tx) => tx.query("select email, role from core.users"));
    expect(users.rows).toEqual([{ email: "owner@example.com", role: "owner" }]);
    const report = await db.owner.tx((tx) => tx.query("select ref, why from cutover.report where kind = 'account' order by ref"));
    expect(report.rows).toEqual(
      ["admin@example.com", "gone@example.com", "member@example.com", "test-user@example.com"].map((ref) => ({ ref, why: "dropped: not carried" })),
    );

    // The legacy text id is rewritten in every copied row: no column of any of them still holds it.
    const rows = await db.owner.tx((tx) =>
      tx.query(`select row_to_json(u)::text as r from core.users u union all select row_to_json(a)::text from auth.account a union all select row_to_json(t)::text from auth.two_factor t`),
    );
    expect(rows.rows).toHaveLength(3);
    for (const { r } of rows.rows) expect(r).not.toContain(OWNER_ID);
    const mappedId = await db.owner.tx((tx) => tx.query("select new_id from cutover.idmap where kind = 'user' and legacy_id = $1", [OWNER_ID]));
    const account = await db.owner.tx((tx) => tx.query(`select "accountId", "userId"::text as u from auth.account`));
    expect(account.rows).toEqual([{ accountId: mappedId.rows[0].new_id, u: mappedId.rows[0].new_id }]);

    // A re-run changes nothing.
    const snapshot = async () => (await db.owner.tx((tx) => tx.query("select (select json_agg(x) from core.users x)::text || (select json_agg(y) from auth.account y)::text || (select json_agg(z) from auth.two_factor z)::text || (select json_agg(i) from cutover.idmap i)::text as s"))).rows[0].s;
    const before = await snapshot();
    await identityStep.run(ctx());
    expect(await snapshot()).toBe(before);
  });

  test("an owner without enrolled TOTP stops the cutover", async () => {
    await seedUser(mini, { id: OWNER_ID, email: "owner@example.com", role: "admin", owner: true, password: true });
    await expect(identityStep.run(ctx())).rejects.toThrow(/no enrolled TOTP/);
    expect(await count(db, "select count(*)::int as n from core.users")).toBe(0);
  });
});

test("pickOwner names the gap", () => {
  const ok: LegacyAccount = { id: "o", email: "Owner@Example.com", owner: true, disabled: false, password: true, totp: true };
  const admin: LegacyAccount = { ...ok, id: "a", email: "admin@example.com", owner: false };
  expect(pickOwner([admin, ok])).toBe(ok);
  expect(pickOwner([admin, ok], "owner@example.com")).toBe(ok);
  expect(pickOwner([admin, ok], "admin@example.com")).toMatchObject({ code: "owner_mismatch" });
  expect(pickOwner([admin])).toMatchObject({ code: "owner_count" });
  expect(pickOwner([ok, { ...ok, id: "o2", email: "o2@example.com" }])).toMatchObject({ code: "owner_count" });
  expect(pickOwner([{ ...ok, disabled: true }])).toMatchObject({ code: "owner_disabled" });
  expect(pickOwner([{ ...ok, password: false }])).toMatchObject({ code: "owner_no_password" });
  expect(pickOwner([{ ...ok, totp: false }])).toMatchObject({ code: "owner_no_totp" });
});
