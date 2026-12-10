// The files an install creates once and never replaces: postgres.env and kernel.env (each holds a generated secret, so a rerun keeps
// the file it already wrote), the master key, and the secrets made before the database exists (`auth_secret`, the model key), left
// as files the vault takes in at its first open.
import { chmodSync, chownSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { masterKeyFile, type Paths, UID } from "./compose.ts";

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** `skip`: vault secrets another step writes (a cutover copies legacy's `auth_secret` after the layout, before the first start).
 *  Returns the master key when this call made it (a new install), for the installer to show once. `firstRun`: no release runs
 *  here, so the vault may hold no `auth_secret` (a first install that rolled back restored its empty database after provision
 *  took the file in and pruned it); its file is written again. A vault that holds one never takes a file in over it. */
export function seedFiles(paths: Paths, openrouterKey?: string, o: { skip?: readonly string[]; firstRun?: boolean } = {}): string | null {
  mkdirSync(paths.opt, { recursive: true });
  // The kernel's own folder (provision runs as its uid); one that exists is left as it is (an old install's encrypted mount).
  if (!existsSync(paths.secrets)) {
    mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
    if (process.getuid?.() === 0) chownSync(paths.secrets, UID, UID);
  }
  // `auth_secret` before the key: a new install's, or a first install's again (a file kept is never replaced).
  if (o.firstRun || !existsSync(masterKeyFile(paths))) seedSecrets(paths, o.skip);
  const key = seedMasterKey(paths);
  const pg = join(paths.opt, "postgres.env");
  const kernel = join(paths.opt, "kernel.env");
  // One generated password serves both files; a kept postgres.env keeps its own, so kernel.env is never written alone.
  if (!existsSync(pg)) {
    const password = secret();
    writeFileSync(pg, `POSTGRES_USER=postgres\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=aidenhq\n`, { mode: 0o600 });
    writeFileSync(kernel, `DATABASE_URL=postgres://postgres:${password}@postgres:5432/aidenhq\nAIDENHQ_PROBE_KEY=${secret()}\n`, { mode: 0o600 });
  } else if (!existsSync(kernel)) {
    // An interrupted first install wrote one file: kernel.env is rebuilt from the password postgres.env holds (never a new one).
    const password = /^POSTGRES_PASSWORD=(.+)$/m.exec(readFileSync(pg, "utf8"))?.[1];
    if (!password) throw new Error(`${pg} holds no database password to rebuild ${kernel} from`);
    writeFileSync(kernel, `DATABASE_URL=postgres://postgres:${password}@postgres:5432/aidenhq\nAIDENHQ_PROBE_KEY=${secret()}\n`, { mode: 0o600 });
  }
  chmodSync(pg, 0o600);
  chmodSync(kernel, 0o600);
  // Never replaces a key already in the vault.
  if (openrouterKey) seedFile(join(paths.secrets, "openrouter_key"), openrouterKey);
  return key;
}

/** The secret the kernel cannot start without that no later step may make: Better Auth's signing secret (it decrypts the TOTP
 *  secrets, so a cutover seeds legacy's own instead, `skip`). Written where the vault takes in a file it has no row for, at its first
 *  open; the kernel's other keys are made by `aidenhq provision` (the database exists by then). */
function seedSecrets(paths: Pick<Paths, "secrets">, skip: readonly string[] = []): void {
  for (const name of ["auth_secret"].filter((n) => !skip.includes(n))) seedFile(join(paths.secrets, name), secret());
}

/** A secret file root writes into the kernel's folder: only a missing or empty regular file (an install cut short between the
 *  create and the write), never through a link, owned by the kernel through the open file (the folder is the kernel's). */
function seedFile(file: string, value: string): void {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.size > 0)) return;
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | (st ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    // What was opened, not what the path held a moment before: still an empty file of its own (no other name links to it).
    const at = fstatSync(fd);
    if (!at.isFile() || at.size > 0 || at.nlink !== 1) return;
    writeSync(fd, value);
    if (process.getuid?.() === 0) fchownSync(fd, UID, UID);
  } finally {
    closeSync(fd);
  }
}

/** The master key, made once and never replaced: 32 random bytes, base64, readable by root and the kernel's group only, synced to
 *  disk before anything is sealed with it. Returns the key when this call made it (the installer shows it once), else null. */
export function seedMasterKey(paths: Pick<Paths, "data">): string | null {
  const file = masterKeyFile(paths);
  if (existsSync(file)) return null;
  mkdirSync(paths.data, { recursive: true });
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  // Whole or not at all: written and synced under another name, then linked into place (a link never replaces a key there).
  const partial = `${file}.${process.pid}.${Date.now()}.partial`;
  const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o640);
  try {
    fchmodSync(fd, 0o640);
    if (process.getuid?.() === 0) fchownSync(fd, 0, UID);
    writeSync(fd, `${key}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(partial, file);
    // The link itself must reach disk before anything is sealed with the key: syncing the file does not persist its directory entry.
    const dir = openSync(dirname(file), constants.O_RDONLY);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch (e) {
    // Another run linked its key first: that one stands.
    if (existsSync(file)) return null;
    throw e;
  } finally {
    rmSync(partial, { force: true });
  }
  return key;
}
