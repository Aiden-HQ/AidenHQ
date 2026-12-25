import { UserId, type WorkspaceId } from "../kinds/index.ts";

// Either a transaction or the pool: an unlocked check on a hot path is one query, not a transaction.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

// Who the owner is, by the database: the workspace's one user with role `owner` (the `users_one_owner` index allows no second)
// that is not disabled. `lock` takes that row's lock, so the answer holds to the end of the transaction.
type Lock = { lock?: "share" | "update" };
const locked = (o: Lock) => (o.lock ? ` for ${o.lock}` : "");

/** The workspace's owner, none while the owner is disabled or not made yet. */
export async function ownerId(tx: Q, ws: WorkspaceId, o: Lock = {}): Promise<UserId | undefined> {
  const { rows } = await tx.query(`select id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null limit 1${locked(o)}`, [ws]);
  return rows[0] ? UserId.parse(rows[0].id) : undefined;
}

/** Whether `user` is the workspace's owner. */
export async function isOwner(tx: Q, ws: WorkspaceId, user: string, o: Lock = {}): Promise<boolean> {
  const { rowCount } = await tx.query(`select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null${locked(o)}`, [ws, user]);
  return rowCount === 1;
}
