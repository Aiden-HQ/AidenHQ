// The secret vault: one row per secret in `core.secrets`, sealed with AES-256-GCM under the install's master key (32 random
// bytes in one file the installer shows once). Every row is decrypted at open, so a wrong or missing key fails the open and a
// secret never reads as unset because it could not be read. Reads come from memory; a write changes memory at once and is
// committed in order (its promise settles once it is), with a notification other processes' vaults reload the name from.
// The files directory holds only what containers mount as single files: a write to a name whose file exists rewrites it in
// place (a rename would leave the container holding the old file), and `project` makes one. A file there whose name has no
// row is taken in at open: a secret written before the database existed (the installer's, a cutover's).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import type { WorkspaceId } from "../kinds/index.ts";
import { errText } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { Vault } from "./moddb.ts";

const KEY_VERSION = 1;
export const MASTER_KEY_FILE = "/var/lib/aidenhq/master.key";
const CHANNEL = "aidenhq_secrets";
/** Legacy's vault in transit during a cutover, read as files by the tail stage: never taken in. */
const STAGED = "cutover-legacy";
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

export type DbVault = Vault & {
  /** The name's file made (empty when unset) and holding the stored value, for a container to mount. */
  project(name: string): Promise<void>;
  /** Resolves once every write so far is committed. */
  flush(): Promise<void>;
  close(): Promise<void>;
};

/** No `.` or `..` segment: either maps two names to one file, and `..` would leave the folder. */
const valid = (name: string) => NAME.test(name) && !name.split("/").some((s) => s === "." || s === "..");
const checked = (name: string) => {
  if (!valid(name)) throw new Error(`bad secret name ${name}`);
  return name;
};

export const newMasterKey = (): string => randomBytes(32).toString("base64");

export function readMasterKey(file: string): Buffer {
  if (!existsSync(file)) throw new Error(`the master key ${file} is missing: the secrets cannot be read without it`);
  const text = readFileSync(file, "utf8").trim();
  const key = Buffer.from(text, "base64");
  if (key.length !== 32 || key.toString("base64") !== text) throw new Error(`${file} does not hold a master key (32 bytes, base64)`);
  return key;
}

const aad = (ws: string, name: string, version: number) => Buffer.from(`${ws}\n${name}\n${version}`);

function seal(key: Buffer, ws: string, name: string, value: string): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(aad(ws, name, KEY_VERSION));
  const body = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]);
}

function unseal(key: Buffer, ws: string, row: { name: string; key_version: number; box: Buffer }): string {
  if (row.key_version !== KEY_VERSION) throw new Error(`secret ${row.name} is sealed with key version ${row.key_version}, which this release does not hold`);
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
      if (name === STAGED) continue;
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

export async function openVault(o: { store: Pick<Store, "pool" | "listen">; ws: WorkspaceId; key: Buffer; dir: string; listen?: boolean; log?(line: string): void }): Promise<DbVault> {
  const log = o.log ?? ((l: string) => console.error(l));
  const pool = o.store.pool;
  type Row = { name: string; key_version: number; box: Buffer };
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
    const box = value === undefined ? null : seal(o.key, o.ws, name, value);
    const run = async () => {
      // A connection failure is tried again until it lands (the database is the only copy), and said each time; never its value.
      // A permanent one is said once and thrown to the caller: acknowledging it would say a single-use token was saved.
      for (let wait = 500; ; wait = Math.min(wait * 2, 30_000)) {
        try {
          await writer.query(box ? UPSERT : DELETE, box ? [o.ws, name, KEY_VERSION, box] : [o.ws, name]);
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
        const value = unseal(o.key, o.ws, row);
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
      const value = unseal(o.key, o.ws, row);
      cache.set(row.name, value);
      committed.set(row.name, value);
    }
    // Then a file with no row is taken in, all in one statement: a value the vault holds is never replaced by a file.
    const adopt = filesIn(o.dir).filter(([name, value]) => !cache.has(name) && value.trim() !== "");
    if (adopt.length) {
      const taken = await pool.query<{ name: string }>(
        `with w as (insert into core.secrets (workspace_id, name, key_version, box) select $1, n, $2, b from unnest($3::text[], $4::bytea[]) as t(n, b)
         on conflict do nothing returning name) select name, pg_notify('${CHANNEL}', name) from w`,
        [o.ws, KEY_VERSION, adopt.map(([n]) => n), adopt.map(([n, v]) => seal(o.key, o.ws, n, v))],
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
    async close() {
      await tail;
      await listener?.close();
      await reloadTail;
      await writer.end();
    },
  };
}
