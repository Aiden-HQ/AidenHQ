// The files an install creates once and never replaces: postgres.env and kernel.env (each holds a generated secret, so a rerun keeps
// the file it already wrote) and the vault's model key (written in place: containers mount each secret file).
import { chmodSync, chownSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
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
    // An interrupted first install wrote one file: kernel.env is rebuilt from the password postgres.env holds (never a new one).
    const password = /^POSTGRES_PASSWORD=(.+)$/m.exec(readFileSync(pg, "utf8"))?.[1];
    if (!password) throw new Error(`${pg} holds no database password to rebuild ${kernel} from`);
    writeFileSync(kernel, `DATABASE_URL=postgres://postgres:${password}@postgres:5432/aidenhq\nAIDENHQ_PROBE_KEY=${secret()}\n`, { mode: 0o600 });
  }
  chmodSync(pg, 0o600);
  chmodSync(kernel, 0o600);
  seedSecrets(paths);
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

/** The secrets the kernel cannot start without (Better Auth's signing secret, the agent-token key and the check receipts' key):
 *  made once, written in place, and never replaced (a cutover seeds `auth_secret` from the old install before the first start,
 *  so imported authenticators still decrypt). Every install and every upgrade runs it, so a key a release adds exists before it starts. */
export function seedSecrets(paths: Pick<Paths, "secrets">): void {
  mkdirSync(paths.secrets, { recursive: true });
  for (const name of ["auth_secret", "agent_token_key", "receipt_secret"]) {
    const file = join(paths.secrets, name);
    if (existsSync(file) && statSync(file).size > 0) continue;
    const fd = openSync(file, "w", 0o600);
    try {
      writeSync(fd, secret());
    } finally {
      closeSync(fd);
    }
    if (process.getuid?.() === 0) chownSync(file, UID, UID);
  }
}
