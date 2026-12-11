import { afterEach, expect, setSystemTime, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { createIdentity } from "../../src/identity/index.ts";
import { AttemptId, SandboxId, WorkspaceId } from "../../src/kinds/index.ts";
import { verifySandboxToken } from "../../src/sandbox/index.ts";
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

const waitFor = async (ok: () => Promise<boolean>, ms = 2000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(await ok()).toBe(true);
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
    const user = await id.signUp(ws, owner);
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
    expect(await id.session(first.cookie)).toMatchObject({ user, workspace: ws, role: "owner" });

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

test("a revocation in another process clears this process's cached session", async () => {
  const { db, ws, id } = await setup();
  // A separate store and listener stand in for the kernel's other process (the owner's `aidenhq reset` runs its own).
  const other = createIdentity(db.owner, vault);
  try {
    const user = await id.signUp(ws, owner);
    if (typeof user !== "string") throw new Error(user.why);
    const enrolled = await id.enrollTotp(owner);
    if (!("uri" in enrolled)) throw new Error(enrolled.why);
    const first = await id.signIn({ ...owner, totp: await codeFrom(enrolled.uri) });
    if (!("cookie" in first)) throw new Error(first.why);
    // Remember it, so only an invalidation that reaches this process can end it.
    expect(await id.session(first.cookie)).toMatchObject({ user, workspace: ws, role: "owner" });

    expect(await other.resetAuthenticator(owner.email)).toBe(true);
    await waitFor(async () => (await id.session(first.cookie)) === undefined);
  } finally {
    await db.drop();
  }
});

test("a user without a confirmed authenticator gets no session", async () => {
  const { db, ws, id } = await setup();
  try {
    await id.signUp(ws, owner);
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
    expect(await id.signUp(ws, { ...owner, email: "not-an-email" })).toMatchObject({ kind: "refused", code: "invalid_email" });
    expect(await id.signUp(ws, { ...owner, password: "x".repeat(129) })).toMatchObject({ kind: "refused", code: "weak_password" });
    await id.signUp(ws, owner);
    expect(await id.signUp(ws, { ...owner, email: "second@example.com" })).toMatchObject({ kind: "refused", code: "owner_exists" });
  } finally {
    await db.drop();
  }
});

test("password guesses are limited", async () => {
  const { db, ws, id } = await setup();
  try {
    await id.signUp(ws, owner);
    for (let i = 0; i < 10; i++) expect(await id.signIn({ ...owner, password: `wrong password ${i}`, totp: "000000" })).toMatchObject({ code: "invalid_credentials" });
    // Locked: even the right password is refused, in the same words as a wrong one.
    expect(await id.enrollTotp(owner)).toMatchObject({ kind: "refused", code: "invalid_credentials" });
  } finally {
    await db.drop();
  }
});

test("a removed device decides nothing", async () => {
  const { db, ws, id } = await setup();
  try {
    const user = await id.signUp(ws, owner);
    if (typeof user !== "string") throw new Error(user.why);
    const paired = await db.owner.tx((tx) => id.issueDevice(tx, ws, user, "phone"));
    expect(await id.device(paired.deviceKey)).toMatchObject({ user, workspace: ws, device: paired.device });
    await db.owner.tx((tx) => tx.query("update core.devices set revoked_at = now() where id = $1", [paired.device]));
    expect(await id.device(paired.deviceKey)).toBeUndefined();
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

    // Why a call is refused, typed: a token that doesn't verify names no box; a verified one whose session is over is told so.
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

// Token bytes are a stored contract: these were minted by the code before the shared frame, and must still mint and open.
test("a token minted before the change opens after it, in every family", async () => {
  const { db, ws, id } = await setup();
  try {
    const attempt = AttemptId.parse("run-1");
    await db.owner.tx(async (tx) => {
      const agent = (await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id;
      const task = (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id;
      await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
      await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 's', 'w1', 'owner', 1)", [ws, attempt, agent, task]);
    });
    const agentToken = "ahqa_cnVuLTEuMQ.HIGSfs88aQI8OBIAN5wJP9US9TePxEqDzKrSx9x3c5I";
    expect(id.mintAgentToken(attempt, 1)).toBe(agentToken);
    expect(await db.store.tx((tx) => id.verifyAgentToken(tx, agentToken))).toMatchObject({ workspace: ws, attempt });

    const capToken = "ahqm_eyJ3b3JrZXIiOiJtb2Qtd29ya2VyIiwiZ2VuIjozfQ.USO453Jalolw1ikLu9yT8tClohd6Sr6rW1JDhXaVAMs";
    expect(id.mintCapToken("mod-worker", 3)).toBe(capToken);
    expect(id.verifyCapToken(capToken)).toEqual({ worker: "mod-worker", gen: 3 });

    const sbx = SandboxId.parse("sbx_0123456789abcdef01234567");
    const boxToken = "ahqs_c2J4XzAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Ny4x.u5hJODl6cHwKhYhFIBBkoEiOxjQIHrupqH_VIIFXpfk";
    expect(id.mintSandboxToken(sbx, 1)).toBe(boxToken);
    expect(id.readSandboxToken(boxToken)).toEqual({ id: sbx, gen: 1 });

    // An invitation is read only when it is accepted, so the pre-change one is accepted for its own workspace and address.
    const invited = WorkspaceId.parse("00000000-0000-4000-8000-000000000001");
    const invite =
      "ahqi_eyJ3b3Jrc3BhY2UiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJlbWFpbCI6Im5ld0BleGFtcGxlLmNvbSIsInVudGlsIjoyMDAwMDAwMDAwMDAwLCJpc3N1ZWQiOjE3MDAwMDAwMDAwMDB9.veIljJIYO0pqqev08CfOK65dC2el1pd8GOMjZgbxxqI";
    await db.owner.tx(async (tx) => {
      await tx.query("insert into core.workspaces (id) values ($1)", [invited]);
      await tx.query("insert into core.invites (workspace_id, email, issued) values ($1, 'new@example.com', 1700000000000)", [invited]);
    });
    // A body re-framed under another family's prefix never opens: each family's MAC covers its own domain.
    expect(id.verifyCapToken(`ahqm_${boxToken.slice(5)}`)).toBeUndefined();
    expect(id.readSandboxToken(`ahqs_${capToken.slice(5)}`)).toBeUndefined();
    expect(await id.acceptInvite(invited, `ahqi_${invite.slice(5, invite.lastIndexOf("."))}${capToken.slice(capToken.lastIndexOf("."))}`, { name: "New", password: owner.password })).toMatchObject({ code: "invalid_invite" });
    expect(await id.acceptInvite(invited, invite, { name: "New", password: owner.password }, 1_800_000_000_000)).toEqual(expect.any(String));
  } finally {
    await db.drop();
  }
});

// A running attempt on work item w1, the pending row naming it live, and a running session sandbox on that item.
async function sandboxWorld() {
  const { db, ws, id } = await setup();
  const attempt = AttemptId.parse("run-1");
  const sbx = SandboxId.parse("sbx_0123456789abcdef01234567");
  const ids = await db.owner.tx(async (tx) => {
    const agent = (await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id;
    const other = (await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'b', 'B', 'm') returning id", [ws])).rows[0].id;
    const task = (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id;
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
    await tx.query("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, 'w1', $4)", [ws, agent, task, attempt]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 's', 'w1', 'owner', 1)", [ws, attempt, agent, task]);
    await tx.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec) values ($1, $2, 'session', 'w1', $3, $4, $5, 'running', '{}')",
      [ws, sbx, attempt, agent, task],
    );
    return { agent, other, task };
  });
  const verify = (t: string) => db.store.tx((tx) => verifySandboxToken(tx, t, id.readSandboxToken));
  return { db, ws, id, attempt, sbx, verify, ...ids };
}

test("sandbox token dies with its generation", async () => {
  const { db, id, attempt, sbx, verify, other, agent } = await sandboxWorld();
  try {
    const token = id.mintSandboxToken(sbx, 1);
    expect(await verify(token)).toMatchObject({ sandbox: sbx, gen: 1, kind: "session", ref: { attempt, fence: 1 }, untrusted: false });
    // Bound to the sandbox, not the attempt's fence: a lease reclaim keeps it.
    await db.owner.tx((tx) => tx.query("update core.attempts set fence = 2"));
    expect(await verify(token)).toMatchObject({ ref: { attempt, fence: 2 } });

    const flipped = token.slice(0, -2) + (token.at(-2) === "A" ? "B" : "A") + token.slice(-1);
    expect(await verify(flipped)).toEqual({ refused: "token" });
    // Domain separation both ways: an agent token is never a sandbox token, and a sandbox token is never an agent token.
    const agentToken = id.mintAgentToken(attempt, 2);
    expect(await verify(agentToken)).toEqual({ refused: "token" });
    expect(await verify(`ahqs_${agentToken.slice("ahqa_".length)}`)).toEqual({ refused: "token" });
    expect(await db.store.tx((tx) => id.verifyAgentToken(tx, `ahqa_${token.slice("ahqs_".length)}`))).toBeUndefined();

    await db.owner.tx((tx) => tx.query("update core.sandboxes set gen = 2"));
    expect(await verify(token)).toEqual({ refused: "ended" });
    const next = id.mintSandboxToken(sbx, 2);
    expect(await verify(next)).toMatchObject({ gen: 2 });
    // Reassigned (P6): the item is no longer its agent's.
    await db.owner.tx((tx) => tx.query("update core.tasks set assignee_agent_id = $1", [other]));
    expect(await verify(next)).toEqual({ refused: "not_live" });
    await db.owner.tx((tx) => tx.query("update core.tasks set assignee_agent_id = $1", [agent]));
    expect(await verify(next)).toMatchObject({ gen: 2 });
    await db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
    expect(await verify(next)).toEqual({ refused: "ended" });
  } finally {
    await db.drop();
  }
});

test("a successor keeps the box's token", async () => {
  const { db, ws, id, sbx, verify, agent, task } = await sandboxWorld();
  try {
    const token = id.mintSandboxToken(sbx, 1);
    // P7 in one transaction: the successor takes the item's live run and the original is retired.
    await db.owner.tx(async (tx) => {
      await tx.query("update core.pending set live_run = 'run-2'");
      await tx.query("update core.attempts set state = 'superseded' where id = 'run-1'");
    });
    expect(await verify(token)).toMatchObject({ sandbox: sbx, ref: null });
    await db.owner.tx((tx) =>
      tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-2', $2, $3, 's2', 'w1', 'owner', 1)", [ws, agent, task]),
    );
    expect(await verify(token)).toMatchObject({ ref: { attempt: "run-2" } });
    // Fork provenance is task-wide and read on every call.
    await db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [ws, task]));
    expect(await verify(token)).toMatchObject({ untrusted: true });
  } finally {
    await db.drop();
  }
});

test("a password change's checks share the cap on checks in flight", async () => {
  const { db, ws, id } = await setup();
  try {
    // Accounts of their own, since one account's checks run one at a time and never meet the cap.
    const users = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const u = await id.signUp(ws, { email: `p${i}@example.com`, name: `P${i}`, password: "correct horse battery" }, "member");
      if (typeof u !== "string") throw new Error(u.why);
      return u;
    }));
    const change = (u: (typeof users)[number]) => id.changePassword("", u, { current: "not the password", password: "a brand new password" });
    // Four checks hold the cap: each waits inside its slot on the password table, which a transaction holds.
    const held = await db.owner.pool.connect();
    try {
      await held.query("begin");
      await held.query("lock table auth.account in access exclusive mode");
      const holding = users.slice(0, 4).map(change);
      await waitFor(async () => (await db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%from auth.account%'")).rowCount === 4, 30_000);
      const over = await Promise.all(users.slice(4).map(change));
      expect(over.map((t) => ("code" in t ? t.code : "ok"))).toEqual(["rate_limited", "rate_limited", "rate_limited", "rate_limited"]);
      await held.query("commit");
      expect((await Promise.all(holding)).map((t) => ("code" in t ? t.code : "ok"))).toEqual(["invalid_credentials", "invalid_credentials", "invalid_credentials", "invalid_credentials"]);
    } finally {
      await held.query("rollback").catch(() => undefined);
      held.release();
    }
  } finally {
    await db.drop();
  }
});

test("a legacy hash rehashed at sign-in never overwrites a password another process changed meanwhile", async () => {
  const { db, ws, id } = await setup();
  try {
    const user = await id.signUp(ws, owner);
    if (typeof user !== "string") throw new Error(user.why);
    const enrolled = await id.enrollTotp(owner);
    if (!("uri" in enrolled)) throw new Error(enrolled.why);
    // The hash a change in another process writes: another account's, made with the new password.
    const other = await id.signUp(ws, { email: "other@example.com", name: "Other", password: "a brand new password" }, "member");
    if (typeof other !== "string") throw new Error(other.why);
    const changed = (await db.owner.pool.query(`select password from auth.account where "userId" = $1`, [other])).rows[0].password;
    const legacy = await Bun.password.hash(owner.password, { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 });
    await db.owner.tx((tx) => tx.query(`update auth.account set password = $2 where "userId" = $1`, [user, legacy]));
    // The other process's change holds the account row while the sign-in's rehash waits on it, then commits.
    const held = await db.owner.pool.connect();
    try {
      await held.query("begin");
      await held.query(`update auth.account set password = $2 where "userId" = $1`, [user, changed]);
      const signing = id.signIn({ ...owner, totp: await codeFrom(enrolled.uri) });
      await waitFor(async () => (await db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'update auth.account%'")).rowCount === 1, 30_000);
      await held.query("commit");
      expect(await signing).toHaveProperty("cookie");
    } finally {
      await held.query("rollback").catch(() => undefined);
      held.release();
    }
    expect(await id.checkPassword({ email: owner.email, password: "a brand new password" })).toEqual({ enrolled: true });
    expect(await id.checkPassword(owner)).toMatchObject({ code: "invalid_credentials" });
  } finally {
    await db.drop();
  }
}, 60_000);
