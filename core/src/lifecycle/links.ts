// The two owner-recovery entries of `aidenhq` (plan p7 Task 7): a setup link, and a reset of a lost authenticator. Both run inside the
// kernel container, where the database and the vault are, as the owner role.
import { issueSetupLink } from "../board/index.ts";
import { createIdentity } from "../identity/index.ts";
import { WorkspaceId } from "../kinds/index.ts";
import { loadConfig } from "../config/index.ts";
import { MASTER_KEY_FILE, openVault, readMasterKey, type DbVault } from "../modhost/index.ts";
import { openStore } from "../store/index.ts";

type Env = Record<string, string | undefined>;

/** The install's vault, opened on this store for `ws` with the master key and the container files the environment names. */
export const envVault = (env: Env, store: ReturnType<typeof openStore>, ws: WorkspaceId, o: { listen?: boolean } = {}): Promise<DbVault> =>
  openVault({ store, ws, key: readMasterKey(env.AIDENHQ_MASTER_KEY_FILE ?? MASTER_KEY_FILE), dir: env.AIDENHQ_SECRETS ?? "/var/lib/aidenhq/secrets", ...o });

/** A one-shot's vault: every write it made is committed before it returns. */
export async function withVault<T>(env: Env, fn: (vault: DbVault, ws: WorkspaceId) => Promise<T> | T): Promise<T> {
  return withWorkspace(env, async ({ store, ws }) => {
    const vault = await envVault(env, store, ws);
    try {
      return await fn(vault, ws);
    } finally {
      await vault.close();
    }
  });
}

async function withWorkspace<T>(env: Env, fn: (a: { store: ReturnType<typeof openStore>; ws: WorkspaceId }) => Promise<T>): Promise<T> {
  const store = openStore(loadConfig(env), { role: "owner" });
  try {
    const row = (await store.pool.query("select id from core.workspaces order by created_at limit 1")).rows[0];
    if (!row) throw new Error("this install has no workspace yet: run `aidenhq migrate` first");
    return await fn({ store, ws: WorkspaceId.parse(row.id) });
  } finally {
    await store.close();
  }
}

/** `aidenhq setup-link [--hash <sha256 hex>] [--email <e>] [--name <n>]`: the one-time `/setup?token=` path, or (with `--hash`, one-click) nothing,
 * because only the caller holds the raw token. An owner who never enrolled an authenticator is removed first (a forgotten password
 * at first run, whose link this one replaces), so the new link starts over; an enrolled owner is never touched. */
export async function runSetupLink(env: Env, o: { hash?: string; email?: string; name?: string }): Promise<string> {
  return withWorkspace(env, async ({ store, ws }) => {
    // issueSetupLink removes an owner whose first run never finished, in the same transaction as the replacement.
    const l = await issueSetupLink(store, ws, { ...(o.hash ? { hash: o.hash } : {}), ...(o.email ? { email: o.email } : {}), ...(o.name ? { name: o.name } : {}) });
    return l.path ?? "stored";
  });
}

/** `aidenhq reset <email>`: the account's sessions, paired devices and MCP grants end, its authenticator goes and the lockout lifts;
 * the printed link, bound to that email, lets the owner enrol again. */
export async function runReset(env: Env, email: string): Promise<string> {
  return withWorkspace(env, async ({ store, ws }) => {
    const vault = await envVault(env, store, ws);
    const secret = (n: string) => vault.get(n) ?? "";
    await vault.close();
    const id = createIdentity(store, secret);
    const user = (await store.pool.query("select id from core.users where workspace_id = $1 and email = $2 and role = 'owner'", [ws, email.toLowerCase()])).rows[0]?.id;
    if (!user || !(await id.resetAuthenticator(email))) throw new Error(`there is no owner account for ${email}: reset works on the workspace's owner only`);
    const l = await issueSetupLink(store, ws, { email, pendingUser: user });
    return l.path ?? "";
  });
}
