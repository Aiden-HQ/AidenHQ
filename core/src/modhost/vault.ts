// The secret vault: one row per secret in `core.secrets`, sealed with AES-256-GCM under the install's data key, which is stored
// only wrapped (docs/design/master-key.md): the server key in `master.key` opens its server wrap at boot. Every row is decrypted
// at open, so a wrong or missing key fails the open and a secret never reads as unset because it could not be read. Reads come from memory; a write changes memory at once and is
// committed in order (its promise settles once it is), with a notification other processes' vaults reload the name from.
// The files directory holds only what containers mount as single files: a write to a name whose file exists rewrites it in
// place (a rename would leave the container holding the old file), and `project` makes one. A file there whose name has no
// row is taken in at open: a secret written before the database existed (the installer's, a cutover's).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import type { WorkspaceId } from "../kinds/index.ts";
import { errText, isMap, log as kernelLog } from "../kinds/index.ts";
import { lockKeyWraps, type Store } from "../store/index.ts";
import { openServerWrap, secretWrap, serverWrap, Wrap, wrapsFile, type WrapsFile } from "./keywrap.ts";
import type { Vault } from "./moddb.ts";
import { backoff } from "@aidenhq/core-sdk";

/** Sealed under the data key. Version 1 is sealed directly under the server key: an install from before the data key, or a row an
 *  older process overlapping an update wrote. It is read with the server key and re-sealed at the next open. */
const KEY_VERSION = 2;
const SERVER_VERSION = 1;
/** `data` is absent only on a database the key wraps migration has not reached (docs/design/master-key.md). */
type Keys = { server: Buffer; data?: Buffer };
export const MASTER_KEY_FILE = "/var/lib/aidenhq/master.key";
const CHANNEL = "aidenhq_secrets";
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

export type DbVault = Vault & {
  /** The name's file made (empty when unset) and holding the stored value, for a container to mount. */
  project(name: string): Promise<void>;
  /** Resolves once every write so far is committed. */
  flush(): Promise<void>;
  /** The data key wrapped under a password or a recovery code, for `core.key_wraps` (the key itself never leaves the vault). */
  wrapKey(kind: "password" | "recovery", secret: string): Promise<Wrap>;
  /** A backup's `key-wraps.json` for the dump `dump` (its sha256): the wraps, with a check under the data key bound to it. */
  wrapsFile(dump: string, wraps: Wrap[]): WrapsFile;
  close(): Promise<void>;
};

/** No `.` or `..` segment: either maps two names to one file, and `..` would leave the folder. */
const valid = (name: string) => NAME.test(name) && !name.split("/").some((s) => s === "." || s === "..");
const checked = (name: string) => {
  if (!valid(name)) throw new Error(`bad secret name ${name}`);
  return name;
};

export function readMasterKey(file: string): Buffer {
  if (!existsSync(file)) throw new Error(`the master key ${file} is missing: the secrets cannot be read without it`);
  const text = readFileSync(file, "utf8").trim();
  const key = Buffer.from(text, "base64");
  if (key.length !== 32 || key.toString("base64") !== text) throw new Error(`${file} does not hold a master key (32 bytes, base64)`);
  return key;
}

const aad = (ws: string, name: string, version: number) => Buffer.from(`${ws}\n${name}\n${version}`);

function seal(keys: Keys, ws: string, name: string, value: string): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keys.data ?? keys.server, nonce);
  c.setAAD(aad(ws, name, versionOf(keys)));
  const body = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]);
}

const versionOf = (keys: Keys) => (keys.data ? KEY_VERSION : SERVER_VERSION);

function unseal(keys: Keys, ws: string, row: { name: string; key_version: number; box: Buffer }): string {
  const key = row.key_version === KEY_VERSION ? keys.data : row.key_version === SERVER_VERSION ? keys.server : undefined;
  if (!key) throw new Error(`secret ${row.name} is sealed with key version ${row.key_version}, which this release does not hold`);
  try {
    const d = createDecipheriv("aes-256-gcm", key, row.box.subarray(0, 12));
    d.setAAD(aad(ws, row.name, row.key_version));
    d.setAuthTag(row.box.subarray(row.box.length - 16));
    return Buffer.concat([d.update(row.box.subarray(12, row.box.length - 16)), d.final()]).toString("utf8");
  } catch {
    throw new Error(`secret ${row.name} does not decrypt under this master key: is it the key this install was made with?`);
  }
}

/** Every regular file under `dir` with its value; a link is never followed, so nothing outside the folder is read. */
function filesIn(dir: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(name);
      else if (e.isFile() && valid(name)) out.push([name, readFileSync(join(dir, name), "utf8")]);
    }
  };
  if (existsSync(dir)) walk("");
  return out;
}

/** The name's path in `dir`, refused when a folder on the way is a link: a write or removal never leaves the folder. */
export function secretPath(dir: string, name: string): string {
  checked(name);
  const parts = name.split("/");
  for (let i = 1; i < parts.length; i++) {
    const st = lstatSync(join(dir, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error(`${join(dir, ...parts.slice(0, i))} is not a folder`);
  }
  return join(dir, name);
}

/** In place and only into a regular file: a link in the name's place is never followed. */
function writeFile(path: string, value: string, create: boolean) {
  if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0), 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    if (readFileSync(fd, "utf8") === value) return;
    ftruncateSync(fd, 0);
    writeSync(fd, value, 0);
  } finally {
    closeSync(fd);
  }
}

const UPSERT = `with w as (
  insert into core.secrets (workspace_id, name, key_version, box) values ($1, $2, $3, $4)
  on conflict (workspace_id, name) do update set key_version = excluded.key_version, box = excluded.box, updated_at = now()
  returning name)
select pg_notify('${CHANNEL}', name) from w`;
const DELETE = `with d as (delete from core.secrets where workspace_id = $1 and name = $2 returning name) select pg_notify('${CHANNEL}', name) from d`;
/** A failure the next attempt can cure: a connection, a shutdown, an exhausted pool. Everything else (a full disk, a
 *  constraint, a missing column) is permanent, and is reported to the caller rather than acknowledged as saved. */
const pgCode = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "");
const retryable = (e: unknown) => /^(ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|08000|08001|08003|08004|08006|53300|57P01|57P02|57P03)$/.test(pgCode(e));
const ROWS = "select name, key_version, box from core.secrets where workspace_id = $1";
type Row = { name: string; key_version: number; box: Buffer };

/** One transaction on the key wraps at a time, across processes: two first opens never make two data keys. */
async function keyTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await lockKeyWraps(c);
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    // ignore: the connection is released either way, and the error that matters is `e`.
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Every row still sealed under the server key re-sealed under the data key, in place, in the caller's transaction. */
async function resealOld(c: pg.PoolClient, ws: string, keys: Keys) {
  const old = (await c.query<Row>("select name, key_version, box from core.secrets where workspace_id = $1 and key_version = $2 for update", [ws, SERVER_VERSION])).rows;
  for (const r of old) await c.query("update core.secrets set key_version = $3, box = $4 where workspace_id = $1 and name = $2", [ws, r.name, KEY_VERSION, seal(keys, ws, r.name, unseal(keys, ws, r))]);
}

/** The install's data key, opened from its server wrap. An install with no server wrap and nothing sealed under a data key (one from
 *  before it, or a new one) gets one now, in the transaction that moves its rows onto it, so a crash leaves it as it was. */
async function dataKeyOf(pool: pg.Pool, ws: string, server: Buffer): Promise<Buffer | undefined> {
  // A newer image opening a database it will hand back to an older kernel (Kubernetes' rollback provisions with its own image):
  // nothing moves until the migration has made the table.
  if ((await pool.query("select to_regclass('core.key_wraps') is null as old")).rows[0]?.old) return undefined;
  return keyTx(pool, async (c) => {
    const held: unknown = (await c.query("select wrap from core.key_wraps where workspace_id = $1 and kind = 'server' and state = 'current'", [ws])).rows[0]?.wrap;
    let data: Buffer | undefined;
    if (held !== undefined) {
      data = openServerWrap(server, Wrap.parse(held));
      if (!data) throw new Error("the master key does not open this install's data key: is it the key this install was made with?");
    } else {
      const sealed = await c.query("select 1 from core.secrets where workspace_id = $1 and key_version = $2 union all select 1 from core.key_wraps where workspace_id = $1 limit 1", [ws, KEY_VERSION]);
      if (sealed.rowCount) throw new Error("this install's secrets are sealed under a data key it holds no server wrap for: restore the backup again, or put back the master key it was made with");
      data = randomBytes(32);
      await c.query("insert into core.key_wraps (workspace_id, kind, state, wrap) values ($1, 'server', 'current', $2)", [ws, JSON.stringify(serverWrap(server, data))]);
    }
    await resealOld(c, ws, { server, data });
    return data;
  });
}

/** A restored database's data key wrapped again under this server's key (`aidenhq key-wraps --server`), once every row opens with
 *  it. A row still sealed under the old server's own key cannot be read here, so it refuses. */
export async function rewrapServer(pool: pg.Pool, ws: string, server: Buffer, data: Buffer): Promise<void> {
  await keyTx(pool, async (c) => {
    for (const r of (await c.query<Row>("select name, key_version, box from core.secrets where workspace_id = $1", [ws])).rows) {
      if (r.key_version !== KEY_VERSION) throw new Error(`secret ${r.name} is sealed under the old server's own key, which this server does not hold`);
      unseal({ server, data }, ws, r);
    }
    await c.query(
      `insert into core.key_wraps (workspace_id, kind, state, wrap) values ($1, 'server', 'current', $2)
       on conflict (workspace_id, kind, state) do update set wrap = excluded.wrap, made_at = now()`,
      [ws, JSON.stringify(serverWrap(server, data))],
    );
  });
}

/** `key` is the server key (`master.key`). */
export async function openVault(o: { store: Pick<Store, "pool" | "listen">; ws: WorkspaceId; key: Buffer; dir: string; listen?: boolean; log?(line: string): void }): Promise<DbVault> {
  const log = o.log ?? ((l: string) => kernelLog("error", "modhost", l));
  const pool = o.store.pool;
  const data = await dataKeyOf(pool, o.ws, o.key);
  const keys: Keys = data ? { server: o.key, data } : { server: o.key };
  // Writes go through a connection of their own: a caller awaiting a write inside its transaction holds a pooled connection,
  // so writes drawing on the same pool could wait on each other until it ran dry.
  const writer = new pg.Pool({ ...pool.options, max: 1 });
  writer.on("error", (e) => log(`vault: idle write connection failed: ${e.message}`));
  const cache = new Map<string, string>();
  // What the database holds: the projection writes from this, never from a write whose row is still (or was never) committed.
  const committed = new Map<string, string>();
  const pending = new Map<string, number>();
  let tail: Promise<void> = Promise.resolve();
  const commit = (name: string, value: string | undefined, after?: () => void): Promise<void> => {
    pending.set(name, (pending.get(name) ?? 0) + 1);
    const box = value === undefined ? null : seal(keys, o.ws, name, value);
    const run = async () => {
      // A connection failure is tried again until it lands (the database is the only copy), and said each time; never its value.
      // A permanent one is said once and thrown to the caller: acknowledging it would say a single-use token was saved.
      for (let tries = 0; ; tries++) {
        const wait = backoff(tries, { firstMs: 500, maxMs: 30_000 });
        try {
          await writer.query(box ? UPSERT : DELETE, box ? [o.ws, name, versionOf(keys), box] : [o.ws, name]);
        } catch (e) {
          if (!retryable(e)) {
            log(`vault: saving ${name} failed and is not retried (${errText(e)})`);
            throw e;
          }
          log(`vault: saving ${name} failed (${errText(e)}); trying again in ${wait / 1000} s`);
          await Bun.sleep(wait);
          continue;
        }
        if (value === undefined) committed.delete(name);
        else committed.set(name, value);
        // Outside the retry: a failure after the commit (the projected file) is the caller's, never a second write.
        after?.();
        return;
      }
    };
    // A rejected write never skips the ones queued after it: each caller sees its own result, and the chain carries on.
    const done = tail.then(run, run).finally(() => {
      const n = (pending.get(name) ?? 1) - 1;
      if (n > 0) pending.set(name, n);
      else pending.delete(name);
    });
    tail = done;
    return done;
  };
  // Another process's write: the name read again, unless this one has its own write of it still in flight.
  // One read at a time: a slower read started before a newer write must not land a stale row after the newer read.
  let reloadTail: Promise<void> = Promise.resolve();
  const reload = (names?: string[]): Promise<void> => {
    const run = reloadTail.then(async () => {
      const rows = (await pool.query<Row>(names ? `${ROWS} and name = any($2)` : ROWS, names ? [o.ws, names] : [o.ws])).rows;
      const seen = new Set(rows.map((r) => r.name));
      for (const row of rows) if (!pending.has(row.name)) {
        const value = unseal(keys, o.ws, row);
        cache.set(row.name, value);
        committed.set(row.name, value);
      }
      for (const name of names ?? [...cache.keys()]) if (!seen.has(name) && !pending.has(name)) {
        cache.delete(name);
        committed.delete(name);
      }
    });
    reloadTail = run.catch(() => undefined);
    return run;
  };
  const reloaded = (names?: string[]) => void reload(names).catch((e: unknown) => log(`vault: reading ${names?.join(", ") ?? "every secret"} again failed: ${errText(e)}`));
  // Subscribed before the snapshot, so a write committed meanwhile is never missed; what arrives before it is read again after.
  let early: Set<string> | undefined = new Set<string>();
  const listener = o.listen
    ? await o.store.listen(CHANNEL, { notify: (name) => (early ? early.add(name) : reloaded([name])), reconnected: () => reloaded() })
    : undefined;
  try {
    // Every row is decrypted before anything is written, so a wrong key fails the open and leaves the table as it was.
    for (const row of (await pool.query<Row>(ROWS, [o.ws])).rows) {
      const value = unseal(keys, o.ws, row);
      cache.set(row.name, value);
      committed.set(row.name, value);
    }
    // Then a file with no row is taken in, all in one statement: a value the vault holds is never replaced by a file.
    const adopt = filesIn(o.dir).filter(([name, value]) => !cache.has(name) && value.trim() !== "");
    if (adopt.length) {
      const taken = await pool.query<{ name: string }>(
        `with w as (insert into core.secrets (workspace_id, name, key_version, box) select $1, n, $2, b from unnest($3::text[], $4::bytea[]) as t(n, b)
         on conflict do nothing returning name) select name, pg_notify('${CHANNEL}', name) from w`,
        [o.ws, versionOf(keys), adopt.map(([n]) => n), adopt.map(([n, v]) => seal(keys, o.ws, n, v))],
      );
      const values = new Map(adopt);
      for (const { name } of taken.rows) {
        const value = values.get(name) ?? "";
        cache.set(name, value);
        committed.set(name, value);
      }
      log(`vault: took in ${taken.rowCount ?? 0} secret file(s) from ${o.dir}`);
      // A name another process wrote meanwhile: its row is read.
      for (const [name] of adopt) if (!cache.has(name)) early.add(name);
    }

    const missed = [...early];
    early = undefined;
    if (missed.length) await reload(missed);
  } catch (e) {
    await listener?.close();
    await writer.end();
    throw e;
  }

  const fileOf = (name: string) => secretPath(o.dir, name);
  // Not followed: a link in a mounted name's place is refused by `writeFile`, never written through.
  const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
  return {
    get: (name) => cache.get(checked(name))?.trim() || undefined,
    list: () => [...cache.keys()].sort(),
    async reread(name, db) {
      const n = checked(name);
      const { rows } = await db.query(`${ROWS} and name = any($2)`, [o.ws, [n]]);
      // A write of this name still in flight here is newer than the row.
      if (pending.has(n)) return;
      const got = rows[0];
      const row: Row | undefined = isMap(got) && typeof got.name === "string" && typeof got.key_version === "number" && Buffer.isBuffer(got.box) ? { name: got.name, key_version: got.key_version, box: got.box } : undefined;
      if (!row) {
        cache.delete(n);
        committed.delete(n);
        return;
      }
      const value = unseal(keys, o.ws, row);
      cache.set(n, value);
      committed.set(n, value);
    },
    // The row is queued before the file is touched, so a file that cannot be written never costs the stored value.
    put(name, value) {
      const path = fileOf(name);
      // An empty value unsets it; a container's file stays, empty, for its single-file mount.
      const unset = value.trim() === "";
      const before = cache.get(name);
      if (unset) cache.delete(name);
      else cache.set(name, value);
      // A cleared value empties the container's file before the row goes: a stop between the two must not leave a file the
      // next open takes back in. A set follows its commit, so a refused write never overwrites the stored value.
      if (unset && isFile(path)) writeFile(path, "", false);
      // The projected file follows the commit: it never holds a value the database refused. A refused write leaves the stored one.
      let saved = false;
      return commit(name, unset ? undefined : value, () => {
        saved = true;
        // A later write or clear for this name owns the file, even when this commit lands after it.
        if (!unset && cache.get(name) === value && isFile(path)) writeFile(path, value, false);
      }).catch((e: unknown) => {
        // Saved, but its file could not be written: the stored value stands (the next projection writes the file).
        if (!saved && (unset ? cache.get(name) === undefined : cache.get(name) === value)) {
          if (before !== undefined) cache.set(name, before);
          else cache.delete(name);
          if (isFile(path)) writeFile(path, before ?? "", false);
        }
        throw e;
      });
    },
    remove(name) {
      const path = fileOf(name);
      const before = cache.get(name);
      cache.delete(name);
      // The file goes first: a crash before the row's delete leaves a value with no file, never a file the next open re-adopts.
      rmSync(path, { force: true });
      return commit(name, undefined).catch((e: unknown) => {
        if (before !== undefined) cache.set(name, before);
        throw e;
      });
    },
    // On the same chain as the writes, and from what the database holds: a projection made while a secret's write is in flight
    // must never put the uncommitted value on disk (a failed write would leave it there for the next open to take in).
    project(name) {
      const path = fileOf(name);
      const write = () => writeFile(path, committed.get(name) ?? "", true);
      const done = tail.then(write, write);
      // A failed projection is its caller's to see; it never poisons the writes queued after it.
      tail = done.then(() => undefined, () => undefined);
      return done;
    },
    flush: () => tail,
    wrapKey(kind, secret) {
      if (!keys.data) throw new Error("this database has no key wraps yet: run `aidenhq migrate` first");
      return secretWrap(keys.data, kind, secret);
    },
    wrapsFile(dump, wraps) {
      if (!keys.data) throw new Error("this database has no key wraps yet: run `aidenhq migrate` first");
      return wrapsFile(keys.data, dump, wraps);
    },
    async close() {
      await tail;
      await listener?.close();
      await reloadTail;
      await writer.end();
    },
  };
}
