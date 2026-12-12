import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append, recordNotice } from "../events/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { needSubject } from "../work/index.ts";

// One connection-status record (Decision 11, [R:core.connection-status]): `reportStatus` is the only writer of a
// connection's status in `core.connections`; every surface reads that row.

export type Status = "connected" | "needs_connect" | "problem" | "disabled";
// `key`: a need's own name (`reportNeed`), so raising and clearing it touches only its line.
const StatusLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional(), key: z.string().optional() });
const StatusAccount = z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), state: z.enum(["ok", "expired", "unknown"]), primary: z.boolean().optional() });
type Line = z.infer<typeof StatusLine>;
type Account = z.infer<typeof StatusAccount>;

/** `lines`/`accounts`/`account` left out keep what the row holds; null clears. "Expired" is `needs_connect` once it had worked. */
export type StatusReport = { status: Status; /** Given, it is stored whatever the status (a tool-list drift beside a working connection); left out, only `problem` carries one. */ problem?: string | null; account?: string | null; lines?: Line[] | null; accounts?: Account[] | null; at?: Date; /** When the observation behind this report began: older than the row's newest observation, it changes nothing. */ observedAt?: number; /** A write that only changes lines (a tool-list drift): the success timestamps stay as they are, and it orders nothing. */ keepSuccess?: true; /** An explicit disconnect: the connection reads as never connected. */ forget?: true; /** Signed out only because the saved accounts no longer fit the destination; any other report clears it. */ unbound?: true };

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
// The instant each connection was explicitly signed out: `forget` clears the row's own timestamps, so this is what an
// observation begun before the sign-out is compared with. A disconnected row is never restored by a check still in flight.
const signedOutAt = new Map<string, number>();
// The newest observation applied to each connection, by when that observation began. A success records when it finished in
// `last_ok_at`, so ordering by that would let an earlier check that finishes later hide a newer one that failed. In memory
// only: a check in flight does not survive a restart.
const newestObservedAt = new Map<string, number>();

/** `reportStatus` in its own transaction, stamped `now`: what a provider sign-in writes its connection through. */
export const statusWriter = (store: Store, now: () => number = Date.now) => (ws: WorkspaceId, connection: string, s: StatusReport) =>
  store.tx((tx) => reportStatus(tx, ws, connection, { ...s, at: new Date(now()) }));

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
  // A check or refresh that began before a newer sign-in or check says nothing about the newer one (the `markSignedOut` rule).
  // Order by when the observation began, never by when a success finished: overlapping checks are ordered by their start.
  // A lines-only write observed nothing about the connection's health, so it orders nothing.
  const observedAt = s.observedAt ?? (s.keepSuccess ? undefined : at.getTime());
  if (observedAt !== undefined && s.status !== "disabled" && !s.forget) {
    const key = `${ws}/${connection}`;
    const outAt = signedOutAt.get(key);
    if (outAt !== undefined && observedAt <= outAt) return { changed: false };
    const newest = newestObservedAt.get(key);
    if (newest !== undefined && newest > observedAt) return { changed: false };
    newestObservedAt.set(key, observedAt);
  }
  if (s.forget) signedOutAt.set(`${ws}/${connection}`, Date.now());
  const next = {
    status: s.status,
    // A sign-in that no longer fits says why; only a failed check carries a default one.
    problem: s.problem === undefined ? (s.status === "problem" ? "it failed its last check" : null) : s.problem ? s.problem.slice(0, 500) : null,
    account: s.account === undefined ? was.account : s.account,
    lines: s.lines === undefined ? was.lines : s.lines,
    accounts: s.accounts === undefined ? was.accounts : s.accounts,
  };
  const changed = Boolean(s.forget && (was.last_ok_at || was.connected_at)) || next.status !== was.status || next.problem !== was.problem || next.account !== was.account || !same(next.lines, was.lines) || !same(next.accounts, was.accounts);
  const connectedAt = s.forget ? null : s.status === "connected" ? (s.keepSuccess ? was.connected_at : was.status === "connected" && was.connected_at ? was.connected_at : at) : was.connected_at;
  // A connected report never moves the newest success backwards, and a line-only one does not move it at all.
  const lastOk = s.forget ? null : s.status === "connected" ? (s.keepSuccess ? was.last_ok_at : was.last_ok_at && at < was.last_ok_at ? was.last_ok_at : at) : was.last_ok_at;
  if (!changed && same(lastOk, was.last_ok_at)) return { changed: false };
  await tx.query(
    "update core.connections set status = $3, problem = $4, account = $5, lines = $6, accounts = $7, connected_at = $8, last_ok_at = $9, unbound = $10 where workspace_id = $1 and name = $2",
    [ws, connection, next.status, next.problem, next.account, next.lines && JSON.stringify(next.lines), next.accounts && JSON.stringify(next.accounts), connectedAt, lastOk, s.unbound === true],
  );
  // A connection coming or going wakes the host apply: a service that serves it (Whisper for the Telegram bot) is placed or removed at once.
  // The same eligibility `connectedValue` (services.ts) reads: connected, or a problem of a connection that worked.
  const serves = (status: string, ok: unknown) => status === "connected" || (status === "problem" && ok != null);
  if (serves(next.status, lastOk) !== serves(was.status, was.last_ok_at)) await tx.query("select pg_notify('core_settings', $1)", [ws]);
  if (changed) await append(tx, ws, { source: "connections", sourceId: `${connection}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: z.string().parse(got.rows[0].module), status: next.status } });
  return { changed };
}

/** Every connection of one module reports the same status (a refused or hanging module). All its rows are locked before the first event, so a single report racing it never waits on the event head while holding one. */
export async function reportModuleStatus(tx: Tx, ws: WorkspaceId, module: string, s: StatusReport): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), s);
}

/**
 * A need of one part of a working connection (an organization's single sign-on): a warning line under `key`, never
 * `problem`, since the rest still works. The owner is told when it appears; `null` clears it. Returns the keys
 * raised now.
 */
export async function reportNeed(tx: Tx, ws: WorkspaceId, connection: string, key: string, need: { label: string; value: string; hint?: string; time?: string } | null): Promise<{ keys: string[] } | Refusal> {
  const got = await tx.query(`select ${STATUS_COLS}, dismissed from core.connections where workspace_id = $1 and name = $2 for update`, [ws, connection]);
  if (!got.rows[0]) return refuse("unknown_connection", `no connection ${connection}`);
  const was = StatusRow.parse(got.rows[0]);
  const dismissed = z.array(z.string()).parse(got.rows[0].dismissed);
  const lines = was.lines ?? [];
  const had = lines.find((l) => l.key === key);
  const next = need ? [...lines.filter((l) => l.key !== key), { label: need.label, value: need.value, ...(need.time ? { time: need.time } : {}), state: "warn" as const, ...(need.hint ? { hint: need.hint } : {}), key }] : lines.filter((l) => l.key !== key);
  const keysOf = (ls: Line[]) => ls.flatMap((l) => (l.key ? [l.key] : []));
  if (was.status === "disabled") return { keys: keysOf(lines) };
  const keys = keysOf(next);
  if (need ? same(had, next.at(-1)) : !had) return { keys };
  const r = await reportStatus(tx, ws, connection, { status: was.status, ...(was.problem ? { problem: was.problem } : {}), lines: next.length ? next : null, keepSuccess: true, ...(was.last_ok_at ? { at: was.last_ok_at } : {}) });
  if ("kind" in r) return r;
  // Once a day at most per need, however often it comes and goes (a public repo's answer clears what a private one raised).
  // A need the owner dismissed stays on the row (the Board hides it) and never tells them again.
  if (need && !had && !dismissed.includes(key)) await recordNotice(tx, ws, { source: "connections", key: `need:${connection}:${key}:${new Date().toISOString().slice(0, 10)}`, actor: { kind: "system" }, notice: { kind: "info", text: `${need.value}${need.hint ? `: ${need.hint}` : ""}`, subject: needSubject(connection, key) } });
  return { keys };
}

/** The import report's words for a sign-in legacy itself had signed out (its row: kind `connection`, ref `<connection>/<account>`). */
export const LEGACY_SIGNED_OUT = "legacy itself had it signed out";

/**
 * The `<connection>/<account>` refs the import named as signed out in legacy, still holding the sign-in it carried: probing them only
 * asks the vendor what legacy knew. An account the owner connected again since (its sign-in saved after the report named it) is not one.
 */
export async function legacySignedOut(db: Pick<Tx, "query">, ws: WorkspaceId): Promise<Set<string>> {
  const { rows } = await db.query(
    `select r.ref from cutover.report r where r.workspace_id = $1 and r.kind = 'connection' and starts_with(r.why, $2)
       and not exists (select 1 from core.connection_accounts a where a.workspace_id = r.workspace_id and a.connection || '/' || a.account = r.ref and a.connected_at > r.at)`,
    [ws, LEGACY_SIGNED_OUT],
  );
  return new Set(rows.map((r) => String(r.ref)));
}

/**
 * A plan provider answered that its sign-in is no good: the connection reads as needing a reconnect, as a failed Test does.
 * A call that began before the connection's latest sign-in says nothing about the new login and changes nothing.
 */
export async function markSignedOut(tx: Tx, ws: WorkspaceId, id: string, callStartedAt: number): Promise<void> {
  // A check that passed since the call began (a replaced key's save, a Test) is newer than the call's failure.
  await reportStatus(tx, ws, id, { status: "needs_connect", observedAt: callStartedAt });
}
