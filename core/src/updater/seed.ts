// The files an install creates once and never replaces: postgres.env and kernel.env (each holds a generated secret, so a rerun keeps
// the file it already wrote) and the vault's model key (written in place: containers mount each secret file).
import { chmodSync, chownSync, closeSync, existsSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Paths, UID } from "./compose.ts";

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export function seedFiles(paths: Paths, openrouterKey?: string): void {
  mkdirSync(paths.opt, { recursive: true });
  const pg = join(paths.opt, "postgres.env");
  const kernel = join(paths.opt, "kernel.env");
  // One generated password serves both files; a kept postgres.env keeps its own, so kernel.env is never written alone.
  if (!existsSync(pg)) {
    const password = secret();
    writeFileSync(pg, `POSTGRES_USER=postgres\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=aidenhq\n`, { mode: 0o600 });
    writeFileSync(kernel, `DATABASE_URL=postgres://postgres:${password}@postgres:5432/aidenhq\nAIDENHQ_PROBE_KEY=${secret()}\n`, { mode: 0o600 });
  } else if (!existsSync(kernel)) {
    throw new Error(`${kernel} is missing while ${pg} exists: its database password cannot be recovered; restore it from a backup`);
  }
  chmodSync(pg, 0o600);
  chmodSync(kernel, 0o600);
  if (openrouterKey) {
    const file = join(paths.secrets, "openrouter_key");
    // Never replaces a key already in the vault.
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      const fd = openSync(file, "w", 0o600);
      try {
        writeSync(fd, openrouterKey);
      } finally {
        closeSync(fd);
      }
      if (process.getuid?.() === 0) chownSync(file, UID, UID);
    }
  }
}
