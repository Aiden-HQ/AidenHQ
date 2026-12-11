import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { newMasterKey, openVault, readMasterKey } from "../../src/modhost/index.ts";
import { withDb } from "../harness.ts";
import { until } from "../until.ts";

let db: Awaited<ReturnType<typeof withDb>>;
let ws: WorkspaceId;
beforeAll(async () => {
  db = await withDb();
  ws = WorkspaceId.parse((await db.owner.pool.query("insert into core.workspaces (id) values (gen_random_uuid()) returning id")).rows[0].id);
});
afterAll(() => db.drop());
// Each test is its own install: its own master key, so its own data key.
beforeEach(async () => {
  await db.owner.pool.query("delete from core.secrets");
  await db.owner.pool.query("delete from core.key_wraps");
});

const keyOf = () => Buffer.from(newMasterKey(), "base64");
const dir = () => mkdtempSync(join(tmpdir(), "ahq-vault-files-"));

test("secrets are sealed rows: read back under the key, never under another, and nothing in the table is plaintext", async () => {
  const key = keyOf();
  const files = dir();
  const v = await openVault({ store: db.store, ws, key, dir: files });
  await v.put("auth_secret", "the-auth-secret-0123456789");
  await v.put("connections/x/a.json", '{"access_token":"tok-a"}');
  // Seen at once, before the write commits; listed by name.
  expect(v.get("auth_secret")).toBe("the-auth-secret-0123456789");
  expect(v.list()).toEqual(["auth_secret", "connections/x/a.json"]);
  await v.close();
  const rows = (await db.owner.pool.query<{ name: string; key_version: number; box: Buffer }>("select name, key_version, box from core.secrets where workspace_id = $1 order by name", [ws])).rows;
  expect(rows.map((r) => [r.name, r.key_version])).toEqual([["auth_secret", 2], ["connections/x/a.json", 2]]);
  for (const r of rows as { box: Buffer }[]) expect(r.box.toString("latin1")).not.toContain("tok-a");
  expect(rows[0]?.box.toString("latin1")).not.toContain("the-auth-secret");

  const again = await openVault({ store: db.store, ws, key, dir: files });
  expect(again.get("connections/x/a.json")).toBe('{"access_token":"tok-a"}');
  await again.close();
  // Another key fails the open itself, before a file is taken in: the table stays as it was.
  writeFileSync(join(files, "newcomer"), "a file to take in");
  await expect(openVault({ store: db.store, ws, key: keyOf(), dir: files })).rejects.toThrow("the master key does not open this install's data key");
  expect((await db.owner.pool.query("select name from core.secrets where workspace_id = $1 order by name", [ws])).rows.map((r) => r.name)).toEqual(["auth_secret", "connections/x/a.json"]);
  // A row moved to another name does not open either (the name is bound into the seal).
  await db.owner.pool.query("update core.secrets set name = 'moved' where workspace_id = $1 and name = 'auth_secret'", [ws]);
  await expect(openVault({ store: db.store, ws, key, dir: files })).rejects.toThrow("secret moved does not decrypt");
  await db.owner.pool.query("delete from core.secrets where workspace_id = $1", [ws]);
});

test("a file with no row is taken in at open, a row is never replaced by a file, and only existing files are written", async () => {
  const key = keyOf();
  const files = dir();
  const v1 = await openVault({ store: db.store, ws, key, dir: files });
  await v1.put("kept", "from-the-vault");
  await v1.close();
  mkdirSync(join(files, "secrets/telegram"), { recursive: true });
  writeFileSync(join(files, "kept"), "a stale file");
  writeFileSync(join(files, "auth_secret"), "from-the-installer\n");
  writeFileSync(join(files, "secrets/telegram/telegram_api_id"), "");
  mkdirSync(join(files, "cutover-legacy"));
  writeFileSync(join(files, "cutover-legacy/slack_bot_token"), "legacy");
  const v = await openVault({ store: db.store, ws, key, dir: files });
  expect([v.get("auth_secret"), v.get("kept"), v.get("secrets/telegram/telegram_api_id"), v.get("cutover-legacy/slack_bot_token")]).toEqual(["from-the-installer", "from-the-vault", undefined, undefined]);
  // A container's file: written in place on a put, emptied (kept for its mount) when unset, made by `project`.
  const ino = statSync(join(files, "secrets/telegram/telegram_api_id")).ino;
  await v.put("secrets/telegram/telegram_api_id", "12345");
  expect([readFileSync(join(files, "secrets/telegram/telegram_api_id"), "utf8"), statSync(join(files, "secrets/telegram/telegram_api_id")).ino]).toEqual(["12345", ino]);
  await v.put("secrets/telegram/telegram_api_id", "");
  expect([readFileSync(join(files, "secrets/telegram/telegram_api_id"), "utf8"), v.get("secrets/telegram/telegram_api_id")]).toEqual(["", undefined]);
  await v.put("not_mounted", "x-value");
  expect(() => statSync(join(files, "not_mounted"))).toThrow();
  await v.project("gate/secret");
  expect(readFileSync(join(files, "gate/secret"), "utf8")).toBe("");
  await v.put("gate/secret", "gate-value");
  expect(readFileSync(join(files, "gate/secret"), "utf8")).toBe("gate-value");
  await v.remove("gate/secret");
  expect(() => statSync(join(files, "gate/secret"))).toThrow();
  expect(() => v.put("../escape", "x")).toThrow("bad secret name");
  // A link in a mounted name's place is never followed.
  const outside = join(dir(), "victim");
  writeFileSync(outside, "keep");
  symlinkSync(outside, join(files, "linked"));
  await expect(v.project("linked")).rejects.toThrow();
  expect(readFileSync(outside, "utf8")).toBe("keep");
  // Nor a linked folder: nothing under it is taken in, written or removed.
  const away = dir();
  writeFileSync(join(away, "x"), "keep");
  symlinkSync(away, join(files, "linkdir"));
  expect(() => v.project("linkdir/x")).toThrow("is not a folder");
  expect(() => v.remove("linkdir/x")).toThrow("is not a folder");
  await v.close();
  const reopened = await openVault({ store: db.store, ws, key, dir: files });
  expect(reopened.get("linkdir/x")).toBeUndefined();
  expect(readFileSync(join(away, "x"), "utf8")).toBe("keep");
  await reopened.close();
  await db.owner.pool.query("delete from core.secrets where workspace_id = $1", [ws]);
});

test("one process's write reaches another's vault through its notification", async () => {
  const key = keyOf();
  const files = dir();
  const kernel = await openVault({ store: db.store, ws, key, dir: files, listen: true });
  const other = await openVault({ store: db.store, ws, key, dir: files });
  await other.put("adapter_x_key", "minted-elsewhere");
  await until("the kernel to see the minted key", async () => kernel.get("adapter_x_key") === "minted-elsewhere");
  await other.remove("adapter_x_key");
  await until("the kernel to see it removed", async () => kernel.get("adapter_x_key") === undefined);
  await Promise.all([kernel.close(), other.close()]);
});

test("writes awaited inside transactions that hold every pooled connection still land", async () => {
  const v = await openVault({ store: db.owner, ws, key: keyOf(), dir: dir() });
  const max = db.owner.pool.options.max ?? 10;
  await Promise.all(Array.from({ length: max + 2 }, (_, i) => db.owner.tx(async () => v.put(`held_${i}`, `v${i}`))));
  expect(v.list().filter((n) => n.startsWith("held_"))).toHaveLength(max + 2);
  await v.close();
  await db.owner.pool.query("delete from core.secrets where workspace_id = $1", [ws]);
}, 20_000);

test("a projection writes the committed value, never one whose row did not commit", async () => {
  const files = dir();
  const v = await openVault({ store: db.store, ws, key: keyOf(), dir: files });
  await v.put("gate/secret", "committed");
  // A write the database refuses (the table gone) must not reach the projected file, even when a projection is queued behind it.
  await db.owner.pool.query("alter table core.secrets rename to secrets_hidden");
  try {
    const failed = v.put("gate/secret", "never-committed");
    await v.project("gate/secret");
    await expect(failed).rejects.toThrow();
    expect(readFileSync(join(files, "gate/secret"), "utf8")).toBe("committed");
  } finally {
    await db.owner.pool.query("alter table core.secrets_hidden rename to secrets");
  }
  await v.close();
  await db.owner.pool.query("delete from core.secrets where workspace_id = $1", [ws]);
}, 20_000);

// Root writes through a read-only file: the failure is made only as another user.
test.skipIf(process.getuid?.() === 0)("a value saved whose file cannot be written stays the stored value", async () => {
  const files = dir();
  const key = keyOf();
  const v = await openVault({ store: db.store, ws, key, dir: files });
  await v.project("gate/secret");
  await v.put("gate/secret", "old");
  chmodSync(join(files, "gate/secret"), 0o400);
  await expect(v.put("gate/secret", "new")).rejects.toThrow();
  // The row committed: the cache says what the database holds, as a vault opened now does.
  const fresh = await openVault({ store: db.store, ws, key, dir: dir() });
  expect([v.get("gate/secret"), fresh.get("gate/secret")]).toEqual(["new", "new"]);
  // The next projection writes the file.
  chmodSync(join(files, "gate/secret"), 0o600);
  await v.project("gate/secret");
  expect(readFileSync(join(files, "gate/secret"), "utf8")).toBe("new");
  await fresh.close();
  await v.close();
  await db.owner.pool.query("delete from core.secrets where workspace_id = $1", [ws]);
});

test("the master key file must hold exactly 32 bytes of base64", () => {
  const d = dir();
  writeFileSync(join(d, "good"), `${newMasterKey()}\n`);
  writeFileSync(join(d, "short"), Buffer.alloc(16).toString("base64"));
  writeFileSync(join(d, "junk"), "not base64 at all!");
  expect(readMasterKey(join(d, "good"))).toHaveLength(32);
  expect(() => readMasterKey(join(d, "short"))).toThrow("does not hold a master key");
  expect(() => readMasterKey(join(d, "junk"))).toThrow("does not hold a master key");
  expect(() => readMasterKey(join(d, "missing"))).toThrow("is missing");
});
