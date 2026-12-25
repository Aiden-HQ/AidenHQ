import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WorkspaceId } from "../src/kinds/index.ts";
import { openVault, readMasterKey, type DbVault, type Vault } from "../src/modhost/index.ts";
import { withDb } from "./harness.ts";

// A vault of one file per secret, for tests that read or plant a secret as a file (a sandbox test checks the folder stays out
// of every worker's reach). The product's vault is `openVault` (Postgres).
export function fileVault(dir: string): Vault {
  const path = (name: string) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(name) || name.split("/").includes("..")) throw new Error(`bad secret name ${name}`);
    return join(dir, name);
  };
  return {
    get(name) {
      const p = path(name);
      const text = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
      return text === "" ? undefined : text;
    },
    async put(name, value) {
      const p = path(name);
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      const fd = openSync(p, "w", 0o600);
      try {
        writeSync(fd, value);
      } finally {
        closeSync(fd);
      }
    },
    async remove(name) {
      rmSync(path(name), { force: true });
    },
    list() {
      const out: string[] = [];
      const walk = (rel: string, open: Set<string>) => {
        const here = realpathSync(join(dir, rel));
        if (open.has(here)) return;
        const seen = new Set(open).add(here);
        for (const e of readdirSync(join(dir, rel))) {
          const name = rel ? `${rel}/${e}` : e;
          const st = statSync(join(dir, name), { throwIfNoEntry: false });
          if (st?.isDirectory()) walk(name, seen);
          else if (st?.isFile()) out.push(name);
        }
      };
      if (existsSync(dir)) walk("", new Set());
      return out.sort();
    },
  };
}

// An install's vault for the entries that open it from their environment (`aidenhq provision`, `secret`, `reset`): a database with its
// workspace, a master key file and the container files folder, as the updater hands them over.
export async function vaultWorld(): Promise<{ db: Awaited<ReturnType<typeof withDb>>; ws: WorkspaceId; dir: string; env: Record<string, string>; vault(): Promise<DbVault> }> {
  const db = await withDb();
  const ws = WorkspaceId.parse((await db.owner.pool.query("insert into core.workspaces (id) values (gen_random_uuid()) returning id")).rows[0].id);
  const dir = mkdtempSync(join(tmpdir(), "ahq-files-"));
  const keyFile = join(mkdtempSync(join(tmpdir(), "ahq-key-")), "master.key");
  writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
  const env = { DATABASE_URL: db.url, AIDENHQ_SECRETS: dir, AIDENHQ_MASTER_KEY_FILE: keyFile };
  return { db, ws, dir, env, vault: () => openVault({ store: db.owner, ws, key: readMasterKey(keyFile), dir }) };
}
