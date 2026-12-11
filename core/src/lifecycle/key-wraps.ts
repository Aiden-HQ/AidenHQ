// `aidenhq key-wraps`, the updater's door to the data key's wraps (docs/design/master-key.md). Run in the kernel image, as the owner
// role, where the database and the server key are: the updater holds neither.
import { createHash } from "node:crypto";
import { z } from "zod";
import { createIdentity } from "../identity/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { openServerWrap, openWrapsFile, parseWrapsFile, readMasterKey, rewrapServer, serverWrap, Wrap, MASTER_KEY_FILE, type WrapsFile } from "../modhost/index.ts";
import { envVault, withWorkspace, type Env } from "./links.ts";

/** What a backup asks for: the owner's portable wraps with a stamp of what they were read from, or what must happen first. */
export type KeyWrapsAnswer =
  | { need: "first-run" | "signin" | "password" | "wrong-password" | "recovery" }
  | { stamp: string; wraps: Wrap[]; file?: WrapsFile };

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const Snapshot = z.object({ live: z.boolean().nullable(), owner_at: z.date().nullable(), open: z.boolean(), login: z.unknown(), login_rev: z.number().nullable(), cred: z.string().nullable(), cred_at: z.date().nullable() });
const WrapRow = z.object({ kind: z.enum(["password", "recovery"]), wrap: Wrap, bound_to: z.string().nullable(), made_at: z.date() });

/** The owner's state, the credential and the current wraps, from one snapshot, so a stamp names one moment: the sign-in setting's
 *  revision (it moves on an undo too), the owner's row (an authenticator reset and its re-enrolment move it), the credential and
 *  each wrap. */
async function snapshot(store: Parameters<Parameters<typeof withWorkspace>[1]>[0]["store"], ws: WorkspaceId): Promise<KeyWrapsAnswer> {
  return store.tx(async (tx) => {
    await tx.query("set transaction isolation level repeatable read");
    const s = Snapshot.parse(
      (
        await tx.query(
          `select (select u.disabled_at is null and (u.two_factor_enabled or exists (select 1 from auth.account a where a."userId" = u.id and a."providerId" like 'oidc:%'))
                     from core.users u where u.workspace_id = $1 and u.role = 'owner') as live,
                  (select u.updated_at from core.users u where u.workspace_id = $1 and u.role = 'owner') as owner_at,
                  exists (select 1 from core.setup_tokens where workspace_id = $1 and consumed_at is null and expires_at > now()) as open,
                  (select value from core.settings where workspace_id = $1 and key = 'login') as login,
                  (select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:login') as login_rev,
                  (select a.password from auth.account a join core.users u on u.id = a."userId" where u.workspace_id = $1 and u.role = 'owner' and a."providerId" = 'credential') as cred,
                  (select a."updatedAt" from auth.account a join core.users u on u.id = a."userId" where u.workspace_id = $1 and u.role = 'owner' and a."providerId" = 'credential') as cred_at`,
          [ws],
        )
      ).rows[0],
    );
    if (!s.live || s.open) return { need: "first-run" };
    const rows = (await tx.query("select kind, wrap, bound_to, made_at from core.key_wraps where workspace_id = $1 and kind <> 'server' and state = 'current' order by kind", [ws])).rows.map((r) => WrapRow.parse(r));
    const password = rows.find((r) => r.kind === "password" && s.cred !== null && r.bound_to === sha256(s.cred));
    const recovery = rows.find((r) => r.kind === "recovery");
    const oidc = s.login === "oidc";
    if (oidc && !recovery) return { need: "recovery" };
    if (!oidc && s.cred === null) return { need: "signin" };
    if (!oidc && !password) return { need: "password" };
    const kept = [password, recovery].filter((r) => r !== undefined);
    const at = (d: Date | null) => d?.toISOString() ?? null;
    return { stamp: JSON.stringify([s.login, s.login_rev, at(s.owner_at), at(s.cred_at), ...kept.map((r) => [r.kind, at(r.made_at)])]), wraps: kept.map((r) => r.wrap) };
  });
}

/** The owner's portable wraps, enrolling first with the password `enrol` reads (stdin) when none is bound to the stored hash.
 *  With `dump`, the backup's file for that generation: its check is made under the data key. */
export async function runKeyWraps(env: Env, o: { dump?: string; enrol?(): Promise<string> }): Promise<KeyWrapsAnswer> {
  return withWorkspace(env, async ({ store, ws }) => {
    const vault = await envVault(env, store, ws);
    try {
      let answer = await snapshot(store, ws);
      if ("need" in answer && answer.need === "password" && o.enrol) {
        const id = createIdentity(store, (n) => vault.get(n) ?? "", false, (kind, pw) => vault.wrapKey(kind, pw));
        if (!(await id.enrolOwner(ws, await o.enrol()))) return { need: "wrong-password" };
        answer = await snapshot(store, ws);
      }
      if ("need" in answer || !o.dump) return answer;
      return { ...answer, file: vault.wrapsFile(o.dump, answer.wraps) };
    } finally {
      await vault.close();
    }
  });
}

/** A restored database's data key wrapped again under this server's key (`aidenhq key-wraps --server`): `wrap` is a server wrap the
 *  updater made under this server's key, so the raw data key never crosses the process boundary. */
export async function runServerRewrap(env: Env, wrap: string): Promise<void> {
  const server = readMasterKey(env.AIDENHQ_MASTER_KEY_FILE ?? MASTER_KEY_FILE);
  const data = openServerWrap(server, Wrap.parse(JSON.parse(wrap)));
  if (!data) throw new Error("the wrap does not open under this server's master key");
  await withWorkspace(env, ({ store, ws }) => rewrapServer(store.pool, ws, server, data));
}

/** Restore's unwrap (`aidenhq key-wraps --open`), with no database: the password or recovery code opens the data key from a backup's
 *  wraps file, which must be the one written for the dump `dump`; the answer is that key wrapped under this server's master key, so
 *  neither key leaves this process. Undefined when the secret or the file does not fit. */
export async function runOpenWraps(env: Env, o: { file: string; dump: string; secret: string }): Promise<Wrap | undefined> {
  const f = parseWrapsFile(o.file);
  if (f.dump !== o.dump) return undefined;
  const data = await openWrapsFile(f, o.secret);
  return data ? serverWrap(readMasterKey(env.AIDENHQ_MASTER_KEY_FILE ?? MASTER_KEY_FILE), data) : undefined;
}
