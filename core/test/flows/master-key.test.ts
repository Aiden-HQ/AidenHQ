// The vault's data key, wrapped by the server key and by the owner's password (docs/design/master-key.md, N19c).
import { realPasswords } from "../password-gate.ts";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { createIdentity } from "../../src/identity/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { runKeyWraps, runOpenWraps, runServerRewrap } from "../../src/lifecycle/index.ts";
import { openServerWrap, openVault, openWrapsFile, parseWrapsFile, rewrapServer, serverWrap, Wrap } from "../../src/modhost/index.ts";
import { compose, pgTest } from "../gates.ts";
import { dbNameOf, withDb } from "../harness.ts";

let db: Awaited<ReturnType<typeof withDb>>;
let ws: WorkspaceId;
beforeAll(async () => {
  db = await withDb();
  ws = WorkspaceId.parse((await db.owner.pool.query("insert into core.workspaces (id) values (gen_random_uuid()) returning id")).rows[0].id);
});
afterAll(() => db.drop());
beforeEach(async () => {
  for (const t of ["core.key_wraps", "core.secrets", "core.setup_tokens", "core.settings", "core.totp_spent", "core.users"]) await db.owner.pool.query(`delete from ${t}`);
});

const keyOf = () => Buffer.from(randomBytes(32).toString("base64"), "base64");
const dir = () => mkdtempSync(join(tmpdir(), "ahq-mk-files-"));
const secretFn = (n: string) => `${n}-test-secret-0123456789abcdef0123456789`;
const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const rows = async () => (await db.owner.pool.query<{ name: string; key_version: number; box: Buffer }>("select name, key_version, box from core.secrets order by name")).rows;
const serverWrapRow = async () => Wrap.parse((await db.owner.pool.query("select wrap from core.key_wraps where kind = 'server'")).rows[0]?.wrap);
const passwordWrap = async () => (await db.owner.pool.query("select wrap, bound_to from core.key_wraps where kind = 'password'")).rows[0] as { wrap: unknown; bound_to: string } | undefined;
const codeFrom = (uri: string) => createOTP(base32.decode(new URL(uri).searchParams.get("secret") ?? "")).totp();

/** A secret sealed as a vault before the data key sealed it: directly under the server key, version 1. */
async function sealV1(server: Buffer, name: string, value: string) {
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", server, nonce);
  c.setAAD(Buffer.from(`${ws}\n${name}\n1`));
  const box = Buffer.concat([nonce, c.update(value, "utf8"), c.final(), c.getAuthTag()]);
  await db.owner.pool.query("insert into core.secrets (workspace_id, name, key_version, box) values ($1, $2, 1, $3)", [ws, name, box]);
}

/** A fresh install's vault and its data key (from the server wrap the open made). */
async function install() {
  const server = keyOf();
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  const data = openServerWrap(server, await serverWrapRow());
  if (!data) throw new Error("no data key");
  return { server, v, data };
}
const DUMP = "a".repeat(64);

test("wraps: a recovery code opens in any case and grouping, a password in any spelling Better Auth accepts, and nothing else", async () => {
  const { v, data } = await install();
  const code = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-2345-6723";
  const rec = v.wrapsFile(DUMP, [await v.wrapKey("recovery", code)]);
  expect(await openWrapsFile(rec, code.toLowerCase().replaceAll("-", " "))).toEqual(data);
  expect(await openWrapsFile(rec, "ZZZZ-EFGH-IJKL-MNOP-QRST-UVWX-2345-6723")).toBeUndefined();
  expect(await openWrapsFile(rec, "not a code")).toBeUndefined();
  // NFKC, as Better Auth's verifier normalises: the ligature and its letters are one password.
  const pw = v.wrapsFile(DUMP, [await v.wrapKey("password", "\ufb01ne password 123")]);
  expect(await openWrapsFile(pw, "fine password 123")).toEqual(data);
  expect(await openWrapsFile(pw, "fine password 124")).toBeUndefined();
  // A wrap never passes as another kind.
  const [r] = rec.wraps;
  if (r?.kind !== "recovery") throw new Error("no wrap");
  expect(await openWrapsFile({ ...rec, wraps: [{ ...r, kind: "password" }] }, code)).toBeUndefined();
  expect(openServerWrap(keyOf(), serverWrap(keyOf(), data))).toBeUndefined();
  await v.close();
});

test("a backup's wraps file opens only for its own dump, under its own data key, and a malformed one is refused before any derivation", async () => {
  const { v, data } = await install();
  const pw = await v.wrapKey("password", owner.password);
  const file = v.wrapsFile(DUMP, [pw]);
  expect(await openWrapsFile(parseWrapsFile(JSON.stringify(file)), owner.password)).toEqual(data);
  // Another dump's file, or a check no data key of this install made (another install's): refused.
  expect(await openWrapsFile({ ...file, dump: "b".repeat(64) }, owner.password)).toBeUndefined();
  expect(await openWrapsFile({ ...file, check: randomBytes(28).toString("base64") }, owner.password)).toBeUndefined();
  expect(await openWrapsFile(file, "the wrong password")).toBeUndefined();
  for (const bad of [
    { ...file, wraps: [pw, pw] },
    { ...file, wraps: [serverWrap(keyOf(), data)] },
    { ...file, wraps: [{ ...pw, kdf: { ...(pw.kind === "password" ? pw.kdf : {}), N: 1024 } }] },
    { ...file, wraps: [{ ...pw, nonce: `${pw.nonce.slice(0, -1)}=` }] },
    { ...file, extra: 1 },
  ])
    expect(() => parseWrapsFile(JSON.stringify(bad))).toThrow();
  expect(() => parseWrapsFile(" ".repeat(70_000))).toThrow("too large");
  await v.close();
});

test("an install from before the data key moves onto one at open: same values, version 2, opened by the unchanged master key", async () => {
  const server = keyOf();
  await sealV1(server, "auth_secret", "the-auth-secret-0123456789");
  await sealV1(server, "connections/x/a.json", '{"access_token":"tok-a"}');
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  expect(v.get("auth_secret")).toBe("the-auth-secret-0123456789");
  await v.close();
  expect((await rows()).map((r) => r.key_version)).toEqual([2, 2]);
  const data = openServerWrap(server, await serverWrapRow());
  expect(data?.length).toBe(32);
  // Neither key sits in the table, raw or base64.
  const all = JSON.stringify((await db.owner.pool.query("select * from core.key_wraps")).rows) + (await rows()).map((r) => r.box.toString("latin1")).join("");
  for (const k of [server, data ?? Buffer.alloc(0)]) for (const form of [k.toString("latin1"), k.toString("base64")]) expect(all).not.toContain(form);
  // The reboot: the same master key opens it again with nobody present.
  const again = await openVault({ store: db.store, ws, key: server, dir: dir() });
  expect(again.get("connections/x/a.json")).toBe('{"access_token":"tok-a"}');
  await again.close();
  // A row an older process wrote meanwhile (version 1) is read, then moved at the next open.
  await sealV1(server, "late", "from-an-older-process");
  const third = await openVault({ store: db.store, ws, key: server, dir: dir() });
  expect(third.get("late")).toBe("from-an-older-process");
  await third.close();
  expect((await rows()).map((r) => r.key_version)).toEqual([2, 2, 2]);
});

test("the move is all or nothing: a wrong master key, or a row that does not open, leaves version 1 and no data key", async () => {
  const server = keyOf();
  await sealV1(server, "auth_secret", "s1");
  const before = await rows();
  await expect(openVault({ store: db.store, ws, key: keyOf(), dir: dir() })).rejects.toThrow("does not decrypt");
  expect(await rows()).toEqual(before);
  expect((await db.owner.pool.query("select 1 from core.key_wraps")).rowCount).toBe(0);
  // Version-2 rows with no server wrap (it went missing): refused loudly, nothing made.
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  await v.close();
  await db.owner.pool.query("delete from core.key_wraps");
  await expect(openVault({ store: db.store, ws, key: server, dir: dir() })).rejects.toThrow("no server wrap");
  expect((await db.owner.pool.query("select 1 from core.key_wraps")).rowCount).toBe(0);
});

test("two first opens at once make one data key, and both read what the other wrote", async () => {
  const server = keyOf();
  await sealV1(server, "auth_secret", "s1");
  const [a, b] = await Promise.all([openVault({ store: db.store, ws, key: server, dir: dir() }), openVault({ store: db.owner, ws, key: server, dir: dir() })]);
  await a.put("from_a", "value-a");
  await a.close();
  expect((await db.owner.pool.query("select 1 from core.key_wraps where kind = 'server'")).rowCount).toBe(1);
  await b.close();
  const c = await openVault({ store: db.store, ws, key: server, dir: dir() });
  expect([c.get("auth_secret"), c.get("from_a")]).toEqual(["s1", "value-a"]);
  await c.close();
});

test("a vault on a database the migration has not reached keeps sealing under the master key, as an older kernel reads", async () => {
  const server = keyOf();
  await db.owner.pool.query("alter table core.key_wraps rename to key_wraps_away");
  try {
    const v = await openVault({ store: db.owner, ws, key: server, dir: dir() });
    await v.put("made_by_new_image", "for-the-old-kernel");
    await v.close();
    expect((await rows()).map((r) => r.key_version)).toEqual([1]);
  } finally {
    await db.owner.pool.query("alter table core.key_wraps_away rename to key_wraps");
  }
});

test("a restored database opens on a clean server only once its data key is wrapped under that server's key", async () => {
  const oldServer = keyOf();
  const v = await openVault({ store: db.store, ws, key: oldServer, dir: dir() });
  await v.put("auth_secret", "s1");
  await v.close();
  const data = openServerWrap(oldServer, await serverWrapRow());
  if (!data) throw new Error("no data key");
  const clean = keyOf();
  await expect(openVault({ store: db.store, ws, key: clean, dir: dir() })).rejects.toThrow("does not open this install's data key");
  // Another data key does not open the rows: refused, the old wrap stays.
  await expect(rewrapServer(db.store.pool, ws, clean, keyOf())).rejects.toThrow("does not decrypt");
  const keyFile = join(mkdtempSync(join(tmpdir(), "ahq-mk-key-")), "master.key");
  writeFileSync(keyFile, `${clean.toString("base64")}\n`);
  await runServerRewrap({ DATABASE_URL: db.url, AIDENHQ_MASTER_KEY_FILE: keyFile }, JSON.stringify(serverWrap(clean, data)));
  const after = await openVault({ store: db.store, ws, key: clean, dir: dir() });
  expect(after.get("auth_secret")).toBe("s1");
  await after.close();
  // A wrap made under another server's key is refused before the database is touched.
  await expect(runServerRewrap({ DATABASE_URL: db.url, AIDENHQ_MASTER_KEY_FILE: keyFile }, JSON.stringify(serverWrap(oldServer, data)))).rejects.toThrow("does not open");
});

test("the owner's password wraps the data key at first run, re-wraps at a change with every secret byte-identical, and a member never wraps", async () => {
  const server = keyOf();
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  await v.put("auth_secret", "s1");
  await v.put("connections/x/a.json", "tok");
  const id = createIdentity(db.store, secretFn, false, (k, pw) => v.wrapKey(k, pw));
  const user = await id.signUp(ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const data = openServerWrap(server, await serverWrapRow());
  const first = await passwordWrap();
  expect(await openWrapsFile(v.wrapsFile(DUMP, [Wrap.parse(first?.wrap)]), owner.password)).toEqual(data);
  const member = await id.signUp(ws, { email: "m@example.com", name: "M", password: "member password 1" }, "member");
  if (typeof member !== "string") throw new Error(member.why);
  expect((await db.owner.pool.query("select kind from core.key_wraps order by kind")).rows.map((r) => r.kind)).toEqual(["password", "server"]);
  // A member's reset leaves the wraps as they were.
  const link = await id.resetLink(ws, "m@example.com");
  if ("kind" in link) throw new Error(link.why);
  const wrapsBefore = (await db.owner.pool.query("select * from core.key_wraps order by kind")).rows;
  expect(await id.acceptReset(ws, link.code, "member password 2")).toEqual({ ok: true });
  expect((await db.owner.pool.query("select * from core.key_wraps order by kind")).rows).toEqual(wrapsBefore);

  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signed = await id.signIn({ ...owner, totp: await codeFrom(enrolled.uri) });
  if (!("cookie" in signed)) throw new Error(signed.why);
  const boxes = await rows();
  const changed = await id.changePassword(signed.cookie, user, { current: owner.password, password: "a brand new password" });
  expect(changed).toHaveProperty("cookie");
  expect(await rows()).toEqual(boxes);
  const second = Wrap.parse((await passwordWrap())?.wrap);
  expect(await openWrapsFile(v.wrapsFile(DUMP, [second]), "a brand new password")).toEqual(data);
  expect(await openWrapsFile(v.wrapsFile(DUMP, [second]), owner.password)).toBeUndefined();
  expect((await passwordWrap())?.bound_to).not.toBe(first?.bound_to);
  await v.close();
});

test("an owner with no wrap (an install from before it) enrols at the next sign-in, and a legacy hash is rehashed with its wrap", async () => {
  realPasswords();
  const server = keyOf();
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  const plain = createIdentity(db.store, secretFn);
  const user = await plain.signUp(ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await plain.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  expect(await passwordWrap()).toBeUndefined();
  // An owner imported with an argon2id hash: rehashed at the sign-in, and the wrap is bound to the new hash.
  const legacy = await Bun.password.hash(owner.password, { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 });
  await db.owner.pool.query(`update auth.account set password = $2 where "userId" = $1`, [user, legacy]);
  const id = createIdentity(db.store, secretFn, false, (k, pw) => v.wrapKey(k, pw));
  expect(await id.signIn({ ...owner, totp: await codeFrom(enrolled.uri) })).toHaveProperty("cookie");
  const hash: string = (await db.owner.pool.query(`select password from auth.account where "userId" = $1`, [user])).rows[0].password;
  expect(hash.startsWith("$argon2id$")).toBe(false);
  // Better Auth's own format (a 16-byte hex salt and a 64-byte hex key) that its verifier reads at the next sign-in.
  expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
  expect(await id.checkPassword(owner)).toEqual({ enrolled: true });
  realPasswords(false);
  expect((await passwordWrap())?.bound_to).toBe(new Bun.CryptoHasher("sha256").update(hash).digest("hex"));
  expect(await openWrapsFile(v.wrapsFile(DUMP, [Wrap.parse((await passwordWrap())?.wrap)]), owner.password)).toEqual(openServerWrap(server, await serverWrapRow()));
  await v.close();
});

test("a backup's export: it waits for first run, enrols an unwrapped owner from the password once, and binds its file to the dump", async () => {
  const server = keyOf();
  const keyFile = join(mkdtempSync(join(tmpdir(), "ahq-mk-key-")), "master.key");
  writeFileSync(keyFile, `${server.toString("base64")}\n`);
  const env = { DATABASE_URL: db.url, AIDENHQ_MASTER_KEY_FILE: keyFile, AIDENHQ_SECRETS: dir() };
  expect(await runKeyWraps(env, {})).toEqual({ need: "first-run" });
  const v = await openVault({ store: db.store, ws, key: server, dir: dir() });
  const plain = createIdentity(db.store, secretFn);
  const user = await plain.signUp(ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await plain.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  expect(await plain.signIn({ ...owner, totp: await codeFrom(enrolled.uri) })).toHaveProperty("cookie");
  for (const n of ["auth_secret", "agent_token_key"]) await v.put(n, secretFn(n));
  await v.close();
  expect(await runKeyWraps(env, {})).toEqual({ need: "password" });
  // One attempt: a wrong password writes nothing.
  expect(await runKeyWraps(env, { enrol: async () => "not the password" })).toEqual({ need: "wrong-password" });
  expect(await passwordWrap()).toBeUndefined();
  const enrolledNow = await runKeyWraps(env, { enrol: async () => owner.password });
  if ("need" in enrolledNow) throw new Error(enrolledNow.need);
  const dump = "c".repeat(64);
  const second = await runKeyWraps(env, { dump });
  if ("need" in second || !second.file) throw new Error("no file");
  expect(second.stamp).toBe(enrolledNow.stamp);
  const data = openServerWrap(server, await serverWrapRow());
  expect(await openWrapsFile(parseWrapsFile(JSON.stringify(second.file)), owner.password)).toEqual(data);
  // Restore's unwrap on a clean server: the password opens the file for its own dump only, and the answer is the data key
  // wrapped under the clean server's key.
  const clean = keyOf();
  const cleanFile = join(mkdtempSync(join(tmpdir(), "ahq-mk-key-")), "master.key");
  writeFileSync(cleanFile, `${clean.toString("base64")}\n`);
  const cleanEnv = { AIDENHQ_MASTER_KEY_FILE: cleanFile };
  const text = JSON.stringify(second.file);
  const opened = await runOpenWraps(cleanEnv, { file: text, dump, secret: owner.password });
  expect(opened && openServerWrap(clean, opened)).toEqual(data);
  expect(await runOpenWraps(cleanEnv, { file: text, dump: "d".repeat(64), secret: owner.password })).toBeUndefined();
  expect(await runOpenWraps(cleanEnv, { file: text, dump, secret: "not the password" })).toBeUndefined();
  // Neither key in what the export hands out.
  const out = JSON.stringify(second);
  for (const k of [server, data ?? Buffer.alloc(0)]) for (const form of [k.toString("base64"), k.toString("hex")]) expect(out).not.toContain(form);
  // A password change, a sign-in setting switched and switched back, or an authenticator reset and re-enrolment each move the
  // stamp, so a backup that straddles one is refused.
  const stampAfter = async (change: () => Promise<unknown>) => {
    await change();
    const now = await runKeyWraps(env, {});
    return "stamp" in now ? now.stamp : now.need;
  };
  const moved = [
    await stampAfter(() => db.owner.pool.query(`update auth.account set "updatedAt" = now() + interval '1 second' where "userId" = $1`, [user])),
    await stampAfter(() => db.owner.pool.query(`insert into core.subject_revs (workspace_id, subject_key, rev) values ($1, 'setting:login', 2)`, [ws])),
    await stampAfter(() => db.owner.pool.query("update core.users set updated_at = now() + interval '2 seconds' where id = $1", [user])),
  ];
  expect(new Set([enrolledNow.stamp, ...moved]).size).toBe(4);
  // An identity-provider owner with no recovery code is sent to the board.
  await db.owner.pool.query(`insert into core.settings (workspace_id, key, value) values ($1, 'login', '"oidc"')`, [ws]);
  expect(await runKeyWraps(env, {})).toEqual({ need: "recovery" });
  await db.owner.pool.query("delete from core.settings where key = 'login'");
}, 60_000);

pgTest("neither key, raw, base64 or hex (a bytea's dump form), is in the decoded dump of a database holding its wraps", async () => {
  const { server, v, data } = await install();
  await v.put("auth_secret", "s1");
  const id = createIdentity(db.store, secretFn, false, (k, pw) => v.wrapKey(k, pw));
  expect(typeof (await id.signUp(ws, owner))).toBe("string");
  await v.close();
  const r = Bun.spawnSync([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", dbNameOf(db.url), "--data-only"], { maxBuffer: 256 << 20 });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const dump = r.stdout.toString();
  expect(dump).toContain("key_wraps");
  for (const k of [server, data]) for (const form of [k.toString("base64"), k.toString("hex"), k.toString("latin1")]) expect(dump).not.toContain(form);
});

test("a recovery code: shown once and kept as a digest, it opens nothing until typed back, and a second one replaces the first", async () => {
  const { v, data } = await install();
  const id = createIdentity(db.store, secretFn, false, (k, pw) => v.wrapKey(k, pw));
  const user = await id.signUp(ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const recoveryRows = async () => (await db.owner.pool.query("select state, wrap, pending_digest from core.key_wraps where kind = 'recovery' order by state")).rows;
  const opens = async (code: string) => {
    const w = (await db.owner.pool.query("select wrap from core.key_wraps where kind = 'recovery' and state = 'current'")).rows[0]?.wrap;
    return w ? (await openWrapsFile(v.wrapsFile(DUMP, [Wrap.parse(w)]), code))?.equals(data) === true : false;
  };
  expect(await id.recoveryNeeded(ws, user)).toBe(true);
  const first = await id.offerRecovery(ws, user);
  if ("kind" in first) throw new Error(first.why);
  expect(first.code).toMatch(/^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
  // Only a digest while pending: no wrap, and the code itself is nowhere in the table.
  expect((await recoveryRows()).map((r) => [r.state, r.wrap])).toEqual([["pending", null]]);
  expect(JSON.stringify(await recoveryRows())).not.toContain(first.code);
  expect(await opens(first.code)).toBe(false);
  expect(await id.confirmRecovery(ws, user, "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")).toMatchObject({ code: "wrong_code" });
  expect(await id.confirmRecovery(ws, user, first.code.toLowerCase().replaceAll("-", " "))).toEqual({ ok: true });
  expect(await opens(first.code)).toBe(true);
  expect(await id.recoveryNeeded(ws, user)).toBe(false);
  // A second code: the first keeps working until the second is confirmed, then exactly one current wrap opens with the second.
  const second = await id.offerRecovery(ws, user);
  if ("kind" in second) throw new Error(second.why);
  expect(await opens(first.code)).toBe(true);
  expect(await opens(second.code)).toBe(false);
  expect(await id.confirmRecovery(ws, user, first.code)).toMatchObject({ code: "wrong_code" });
  expect(await id.confirmRecovery(ws, user, second.code)).toEqual({ ok: true });
  expect((await recoveryRows()).map((r) => r.state)).toEqual(["current"]);
  expect([await opens(second.code), await opens(first.code)]).toEqual([true, false]);
  // A member has none.
  const member = await id.signUp(ws, { email: "m@example.com", name: "M", password: "member password 1" }, "member");
  if (typeof member !== "string") throw new Error(member.why);
  expect(await id.offerRecovery(ws, member)).toMatchObject({ code: "not_owner" });
  await v.close();
});
