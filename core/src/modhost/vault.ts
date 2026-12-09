// The secret vault: one row per secret in `core.secrets`, sealed with AES-256-GCM under the install's master key (32 random
// bytes in one file the installer shows once). Every row is decrypted at open, so a wrong or missing key fails the open and a
// secret never reads as unset because it could not be read. Reads come from memory; a write changes memory at once and is
// committed in order (its promise settles once it is), with a notification other processes' vaults reload the name from.
// The files directory holds only what containers mount as single files: a write to a name whose file exists rewrites it in
// place (a rename would leave the container holding the old file), and `project` makes one. A file there whose name has no
// row is taken in at open: a secret written before the database existed (the installer's, a cutover's).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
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
/** Names deleted on purpose, kept so a file a crash or an old projection left behind is never taken in again. */
const GONE = ".gone";
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

export type DbVault = Vault & {
  /** The name's file made (empty when unset) and holding the stored value, for a container to mount. */
  project(name: string): Promise<void>;
  /** Resolves once every write so far is committed. */
  flush(): Promise<void>;
  close(): Promise<void>;
};

const checked = (name: string) => {
  // A "." or ".." segment would name another path in the folder: two names could map to one file.
  if (!NAME.test(name) || name.split("/").some((p) => p === "." || p === "..")) throw new Error(`bad secret name ${name}`);
  return name;
};
const pgCode = (e: unknown): string => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "");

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
      if (name === STAGED || name === GONE) continue;
      if (e.isDirectory()) walk(name);
      else if (e.isFile() && NAME.test(name)) out.push([name, readFileSync(join(dir, name), "utf8")]);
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

/** A durable marker that the name was deleted: written before its row goes, so a file left after a crash is not a new secret. */
function markGone(dir: string, name: string) {
  const path = join(dir, GONE, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, "gone\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Every folder between the marker and the vault folder, so the marker outlives a power loss that keeps the delete.
  for (let d = dirname(path); ; d = dirname(d)) {
    const dfd = openSync(d, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
    if (d === dir) break;
  }
}
const unmarkGone = (dir: string, name: string) => rmSync(join(dir, GONE, name), { force: true });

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
  const pending = new Map<string, number>();
  let tail: Promise<void> = Promise.resolve();
  const commit = (name: string, value: string | undefined, after?: () => void): Promise<void> => {
    pending.set(name, (pending.get(name) ?? 0) + 1);
    const box = value === undefined ? null : seal(o.key, o.ws, name, value);
    const run = async () => {
      // A failed write is tried again until it lands (the database is the only copy), and said each time; never its value.
      for (let wait = 500; ; wait = Math.min(wait * 2, 30_000)) {
        try {
          await writer.query(box ? UPSERT : DELETE, box ? [o.ws, name, KEY_VERSION, box] : [o.ws, name]);
          break;
        } catch (e) {
          // An integrity or access-rule refusal (42xxx/23xxx) never clears by waiting: reject it so later writes and close() go on.
          if (/^(23|42)/.test(pgCode(e))) {
            log(`vault: saving ${name} was refused (${errText(e)}); it is not retried`);
            throw e;
          }
          log(`vault: saving ${name} failed (${errText(e)}); trying again in ${wait / 1000} s`);
          await Bun.sleep(wait);
        }
      }
      after?.();
    };
    // A permanent failure of an earlier write never skips this one: the chain carries on and each caller sees its own result.
    const done = tail.then(run, run).finally(() => {
      const n = (pending.get(name) ?? 1) - 1;
      if (n > 0) pending.set(name, n);
      else pending.delete(name);
    });
    tail = done;
    return done;
  };
  // Another process's write: the name read again, unless this one has its own write of it still in flight.
  // One at a time: a slower read started before a newer write must not land a stale row after the newer read.
  let reloadTail: Promise<void> = Promise.resolve();
  const reload = (names?: string[]): Promise<void> => {
    const run = reloadTail.then(async () => {
      const rows = (await pool.query<Row>(names ? `${ROWS} and name = any($2)` : ROWS, names ? [o.ws, names] : [o.ws])).rows;
      const seen = new Set(rows.map((r) => r.name));
      for (const row of rows) if (!pending.has(row.name)) cache.set(row.name, unseal(o.key, o.ws, row));
      for (const name of names ?? [...cache.keys()]) if (!seen.has(name) && !pending.has(name)) cache.delete(name);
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
    for (const row of (await pool.query<Row>(ROWS, [o.ws])).rows) cache.set(row.name, unseal(o.key, o.ws, row));
    // A name deleted on purpose is never taken in again from a file left behind: its row gone, its file is cleared here.
    // A row under it means the name was written again, so the marker goes.
    const gone = new Set(filesIn(join(o.dir, GONE)).map(([name]) => name));
    for (const name of gone) {
      if (cache.has(name)) {
        unmarkGone(o.dir, name);
        continue;
      }
      try {
        const path = secretPath(o.dir, name);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) writeFile(path, "", false);
      } catch (e) {
        log(`vault: clearing deleted secret ${name}'s file failed (${errText(e)}); it is not taken in`);
      }
    }
    // Then a file with no row is taken in, all in one statement: a value the vault holds is never replaced by a file.
    const adopt = filesIn(o.dir).filter(([name, value]) => !gone.has(name) && !cache.has(name) && value.trim() !== "");
    if (adopt.length) {
      const taken = await pool.query<{ name: string }>(
        `with w as (insert into core.secrets (workspace_id, name, key_version, box) select $1, n, $2, b from unnest($3::text[], $4::bytea[]) as t(n, b)
         on conflict do nothing returning name) select name, pg_notify('${CHANNEL}', name) from w`,
        [o.ws, KEY_VERSION, adopt.map(([n]) => n), adopt.map(([n, v]) => seal(o.key, o.ws, n, v))],
      );
      const values = new Map(adopt);
      for (const { name } of taken.rows) cache.set(name, values.get(name) ?? "");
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
  const rowOf = async (name: string) => (await pool.query<Row>(`${ROWS} and name = $2`, [o.ws, name])).rows[0];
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
      // The marker goes in before the row: a delete that commits can never leave a populated file that reads as a new secret.
      if (unset) markGone(o.dir, name);
      // The file follows the commit: a projection can never write a value under it that the database does not hold.
      return commit(name, unset ? undefined : value, () => {
        if (isFile(path)) writeFile(path, unset ? "" : value, false);
        if (!unset) unmarkGone(o.dir, name);
      }).catch((e: unknown) => {
        // A refused write leaves the stored value in place: this vault reads it again rather than a value it no longer holds.
        if (before !== undefined) cache.set(name, before);
        else cache.delete(name);
        throw e;
      });
    },
    remove(name) {
      const path = fileOf(name);
      const before = cache.get(name);
      markGone(o.dir, name);
      cache.delete(name);
      return commit(name, undefined, () => rmSync(path, { force: true })).catch((e: unknown) => {
        if (before !== undefined) cache.set(name, before);
        throw e;
      });
    },
    async project(name) {
      const path = fileOf(name);
      // A row committed by another process may be newer than this vault's cache; write what the row holds, then check that no
      // write landed between the read and the write (a writer's own file write follows its commit, so this converges).
      for (;;) {
        if (!pending.has(name)) {
          const row = await rowOf(name);
          if (row) cache.set(name, unseal(o.key, o.ws, row));
          else cache.delete(name);
        }
        const value = cache.get(name) ?? "";
        writeFile(path, value, true);
        if (pending.has(name)) return;
        const now = await rowOf(name);
        if ((now ? unseal(o.key, o.ws, now) : undefined) === (cache.get(name) ?? undefined)) return;
      }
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
