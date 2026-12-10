import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceId } from "../src/kinds/index.ts";
import { newMasterKey, openVault, readMasterKey, type DbVault } from "../src/modhost/index.ts";
import { withDb } from "./harness.ts";

// An install's vault for the entries that open it from their environment (`aidenhq provision`, `secret`, `reset`): a database with its
// workspace, a master key file and the container files folder, as the updater hands them over.
export async function vaultWorld(): Promise<{ db: Awaited<ReturnType<typeof withDb>>; ws: WorkspaceId; dir: string; env: Record<string, string>; vault(): Promise<DbVault> }> {
  const db = await withDb();
  const ws = WorkspaceId.parse((await db.owner.pool.query("insert into core.workspaces (id) values (gen_random_uuid()) returning id")).rows[0].id);
  const dir = mkdtempSync(join(tmpdir(), "ahq-files-"));
  const keyFile = join(mkdtempSync(join(tmpdir(), "ahq-key-")), "master.key");
  writeFileSync(keyFile, `${newMasterKey()}\n`, { mode: 0o600 });
  const env = { DATABASE_URL: db.url, AIDENHQ_SECRETS: dir, AIDENHQ_MASTER_KEY_FILE: keyFile };
  return { db, ws, dir, env, vault: () => openVault({ store: db.owner, ws, key: readMasterKey(keyFile), dir }) };
}
