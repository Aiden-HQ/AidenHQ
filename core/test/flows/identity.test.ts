import { afterEach, expect, setSystemTime, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { createIdentity } from "../../src/identity/index.ts";
import { AttemptId, WorkspaceId } from "../../src/kinds/index.ts";
import { withDb } from "../harness.ts";

const vault = (n: string) => `${n}-test-secret-0123456789abcdef0123456789`;
const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };

async function setup() {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  return { db, ws, id: createIdentity(db.store, vault) };
}

const codeFrom = (uri: string) => {
  const secret = new URL(uri).searchParams.get("secret") ?? "";
  return createOTP(base32.decode(secret)).totp();
};

afterEach(() => setSystemTime());

test("TOTP matches the RFC 6238 SHA-1 vector at t=59", async () => {
  const secret = "12345678901234567890";
  expect(await createOTP(secret, { digits: 8 }).hotp(1)).toBe("94287082");
  setSystemTime(new Date(59_000));
  expect(await createOTP(secret).verify("287082", { window: 0 })).toBe(true);
  expect(await createOTP(secret).verify("287083", { window: 0 })).toBe(false);
});

test("owner signs in with password and TOTP", async () => {
  const { db, ws, id } = await setup();
  try {
    const user = await id.signUpOwner(ws, owner);
    if (typeof user !== "string") throw new Error(user.why);
    const enrolled = await id.enrollTotp(owner);
    if (!("uri" in enrolled)) throw new Error(enrolled.why);

    expect(await id.signIn({ ...owner, totp: "000000" })).toMatchObject({ kind: "refused" });
    expect(await id.signIn({ ...owner, password: "wrong password!", totp: await codeFrom(enrolled.uri) })).toMatchObject({ kind: "refused" });
    const code = await codeFrom(enrolled.uri);
    const first = await id.signIn({ ...owner, totp: code });
    if (!("cookie" in first)) throw new Error(first.why);
    // The confirming code just used cannot open a second session.
    expect(await id.signIn({ ...owner, totp: code })).toMatchObject({ kind: "refused" });
    expect(await id.session(first.cookie)).toEqual({ user, workspace: ws, role: "owner" });

    // Re-enrolling a confirmed authenticator is refused exactly like a wrong password.
    expect(await id.enrollTotp(owner)).toEqual(await id.enrollTotp({ ...owner, password: "wrong password!" }));
    expect(await id.enrollTotp(owner)).toMatchObject({ kind: "refused", code: "invalid_credentials" });
    expect(await id.signIn({ ...owner, totp: "000000" })).toMatchObject({ kind: "refused" });
    // Only sessions from a completed sign-in exist: the failed attempts left none behind.
    const sessions = await db.owner.tx((tx) => tx.query(`select count(*)::int as n from auth.session`));
    expect(sessions.rows[0].n).toBe(1);

    await db.owner.tx((tx) => tx.query("update core.users set disabled_at = now() where id = $1", [user]));
    expect(await id.session(first.cookie)).toBeUndefined();
  } finally {
    await db.drop();
  }
});

test("a user without a confirmed authenticator gets no session", async () => {
  const { db, ws, id } = await setup();
  try {
    await id.signUpOwner(ws, owner);
    expect(await id.signIn({ ...owner, totp: "123456" })).toMatchObject({ kind: "refused" });
    const sessions = await db.owner.tx((tx) => tx.query(`select count(*)::int as n from auth.session`));
    expect(sessions.rows[0].n).toBe(0);
  } finally {
    await db.drop();
  }
});

test("one owner per workspace", async () => {
  const { db, ws, id } = await setup();
  try {
    expect(await id.signUpOwner(ws, { ...owner, email: "not-an-email" })).toMatchObject({ kind: "refused", code: "invalid_email" });
    expect(await id.signUpOwner(ws, { ...owner, password: "x".repeat(129) })).toMatchObject({ kind: "refused", code: "weak_password" });
    await id.signUpOwner(ws, owner);
    expect(await id.signUpOwner(ws, { ...owner, email: "second@example.com" })).toMatchObject({ kind: "refused", code: "owner_exists" });
  } finally {
    await db.drop();
  }
});

test("password guesses are limited", async () => {
  const { db, ws, id } = await setup();
  try {
    await id.signUpOwner(ws, owner);
    for (let i = 0; i < 10; i++) expect(await id.signIn({ ...owner, password: `wrong password ${i}`, totp: "000000" })).toMatchObject({ code: "invalid_credentials" });
    // Locked: even the right password is refused, in the same words as a wrong one.
    expect(await id.enrollTotp(owner)).toMatchObject({ kind: "refused", code: "invalid_credentials" });
  } finally {
    await db.drop();
  }
});

test("a paired device decides only while paired", async () => {
  const { db, ws, id } = await setup();
  try {
    const user = await id.signUpOwner(ws, owner);
    if (typeof user !== "string") throw new Error(user.why);
    const code = await id.pairCode({ user, workspace: ws, role: "owner" });
    const paired = await id.pairDevice(code, "phone");
    if (!("deviceKey" in paired)) throw new Error(paired.why);
    expect(await id.pairDevice(code, "again")).toMatchObject({ kind: "refused" });
    const d = await id.device(paired.deviceKey);
    expect(d).toMatchObject({ user, workspace: ws });
    await id.revokeDevice(ws, d?.device ?? "");
    expect(await id.device(paired.deviceKey)).toBeUndefined();

    const late = await id.pairCode({ user, workspace: ws, role: "owner" });
    await db.owner.tx((tx) => tx.query("update core.pair_codes set expires_at = now() - interval '1 second'"));
    expect(await id.pairDevice(late, "late")).toMatchObject({ kind: "refused" });
  } finally {
    await db.drop();
  }
});

test("agent token dies with its attempt", async () => {
  const { db, ws, id } = await setup();
  try {
    const attempt = AttemptId.parse("run-1");
    await db.owner.tx(async (tx) => {
      const agent = (await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id;
      const task = (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id;
      await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
      await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 's', 'w1', 'owner', 1)", [ws, attempt, agent, task]);
    });
    const token = id.mintAgentToken(attempt, 1);
    const verify = (t: string) => db.store.tx((tx) => id.verifyAgentToken(tx, t));
    expect(await verify(token)).toMatchObject({ workspace: ws, attempt });

    const flipped = token.slice(0, -2) + (token.at(-2) === "A" ? "B" : "A") + token.slice(-1);
    expect(await verify(flipped)).toBeUndefined();
    expect(await verify(createIdentity(db.store, (n) => `other-${vault(n)}`).mintAgentToken(attempt, 1))).toBeUndefined();

    await db.owner.tx((tx) => tx.query("update core.attempts set fence = 2"));
    expect(await verify(token)).toBeUndefined();
    const next = id.mintAgentToken(attempt, 2);
    expect(await verify(next)).toMatchObject({ attempt });
    await db.owner.tx((tx) => tx.query("update core.attempts set state = 'done'"));
    expect(await verify(next)).toBeUndefined();
  } finally {
    await db.drop();
  }
});
