import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../events/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// One connection-status record (Decision 11, [R:core.connection-status]): `reportStatus` is the only writer of a
// connection's status in `core.connections`; every surface reads that row.

export type Status = "connected" | "needs_connect" | "problem" | "disabled";
const StatusLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional() });
const StatusAccount = z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), state: z.enum(["ok", "expired", "unknown"]), primary: z.boolean().optional() });
type Line = z.infer<typeof StatusLine>;
type Account = z.infer<typeof StatusAccount>;

/** `lines`/`accounts`/`account` left out keep what the row holds; null clears. "Expired" is `needs_connect` once it had worked. */
export type StatusReport = { status: Status; problem?: string; account?: string | null; lines?: Line[] | null; accounts?: Account[] | null; at?: Date; /** An explicit disconnect: the connection reads as never connected. */ forget?: true; /** Signed out only because the saved accounts no longer fit the destination; any other report clears it. */ unbound?: true };

export const StatusRow = z.object({
  status: z.enum(["connected", "needs_connect", "problem", "disabled"]),
  problem: z.string().nullable(),
  account: z.string().nullable(),
  lines: z.array(StatusLine).nullable(),
  accounts: z.array(StatusAccount).nullable(),
  connected_at: z.date().nullable(),
  last_ok_at: z.date().nullable(),
});
export const STATUS_COLS = "status, problem, account, lines, accounts, connected_at, last_ok_at";
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The one writer of a connection's status. An update, plus a `connection.status` event only when something the Board
 * shows changed (a probe that finds it still connected moves `last_ok_at` and nothing else). A connection the owner
 * turned off stays off: only a `disabled` report touches it.
 */
export async function reportStatus(tx: Tx, ws: WorkspaceId, connection: string, s: StatusReport): Promise<{ changed: boolean } | Refusal> {
  const got = await tx.query(`select module, ${STATUS_COLS} from core.connections where workspace_id = $1 and name = $2 for update`, [ws, connection]);
  if (!got.rows[0]) return refuse("unknown_connection", `no connection ${connection}`);
  const was = StatusRow.parse(got.rows[0]);
  if (was.status === "disabled" && s.status !== "disabled") return { changed: false };
  const at = s.at ?? new Date();
  const next = {
    status: s.status,
    problem: s.status === "problem" ? (s.problem?.slice(0, 500) || "it failed its last check") : null,
    account: s.account === undefined ? was.account : s.account,
    lines: s.lines === undefined ? was.lines : s.lines,
    accounts: s.accounts === undefined ? was.accounts : s.accounts,
  };
  const changed = Boolean(s.forget && (was.last_ok_at || was.connected_at)) || next.status !== was.status || next.problem !== was.problem || next.account !== was.account || !same(next.lines, was.lines) || !same(next.accounts, was.accounts);
  const connectedAt = s.forget ? null : s.status === "connected" ? (was.status === "connected" && was.connected_at ? was.connected_at : at) : was.connected_at;
  const lastOk = s.forget ? null : s.status === "connected" ? at : was.last_ok_at;
  if (!changed && same(lastOk, was.last_ok_at)) return { changed: false };
  await tx.query(
    "update core.connections set status = $3, problem = $4, account = $5, lines = $6, accounts = $7, connected_at = $8, last_ok_at = $9, unbound = $10 where workspace_id = $1 and name = $2",
    [ws, connection, next.status, next.problem, next.account, next.lines && JSON.stringify(next.lines), next.accounts && JSON.stringify(next.accounts), connectedAt, lastOk, s.unbound === true],
  );
  if (changed) await append(tx, ws, { source: "connections", sourceId: `${connection}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: z.string().parse(got.rows[0].module), status: next.status } });
  return { changed };
}

/** Every connection of one module reports the same status (a refused or hanging module). All its rows are locked before the first event, so a single report racing it never waits on the event head while holding one. */
export async function reportModuleStatus(tx: Tx, ws: WorkspaceId, module: string, s: StatusReport): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), s);
}
