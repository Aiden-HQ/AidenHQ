import { randomUUID } from "node:crypto";
import { revokePolicies } from "../policy/index.ts";
import { z } from "zod";
import { append, recordNotice } from "../events/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Reason } from "../kinds/telemetry.ts";
import type { Store, Tx } from "../store/index.ts";
import { needSubject } from "../work/index.ts";
import { transportStatus, type ResolvedConnection } from "./connection.ts";

// One connection-status record (Decision 11, [R:core.connection-status]): `reportStatus` is the only writer of a
// connection's status in `core.connections`; every surface reads that row.

export type Status = "connected" | "needs_connect" | "problem" | "disabled";
// `key`: a need's own name (`reportNeed`), so raising and clearing it touches only its line.
const StatusLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional(), key: z.string().optional() });
/** One saved account as a connection's status lists it: `core.connection_account_list` derives it from the account rows. */
export const StatusAccount = z.object({ id: z.string(), label: z.string(), state: z.enum(["ok", "expired"]), primary: z.boolean().optional() });
type Line = z.infer<typeof StatusLine>;

/** `lines`/`account` left out keep what the row holds; null clears. "Expired" is `needs_connect` once it had worked. */
type StatusReport = { status: Status; /** Given, it is stored whatever the status (a tool-list drift beside a working connection); left out, only `problem` carries one. */ problem?: string | null; account?: string | null; lines?: Line[] | null; at?: Date; /** When the observation behind this report began: older than the row's newest observation, it changes nothing. */ observedAt?: number; /** A write that only changes lines (a tool-list drift): the success timestamps stay as they are, and it orders nothing. */ keepSuccess?: true; /** An explicit disconnect: the connection reads as never connected. */ forget?: true; /** Signed out only because the saved accounts no longer fit the destination; any other report clears it. */ unbound?: true; /** A `problem` that is the vendor not answering: `outage_since` keeps when it began; any other report clears it. */ outage?: true; /** Signed out because the vendor refused the sign-in app (its client id or secret): kept by a later `needs_connect` report. */ appRefused?: true; /** Why it moved, when the caller knows better than the report's own flags (`reasonOf`). */ reason?: Reason };

export const StatusRow = z.object({
  status: z.enum(["connected", "needs_connect", "problem", "disabled"]),
  problem: z.string().nullable(),
  account: z.string().nullable(),
  lines: z.array(StatusLine).nullable(),
  connected_at: z.date().nullable(),
  last_ok_at: z.date().nullable(),
  outage_since: z.date().nullable(),
  app_refused: z.boolean(),
});
export const STATUS_COLS = "status, problem, account, lines, connected_at, last_ok_at, outage_since, app_refused";
const HangRow = z.object({ name: z.string(), account: z.string().nullable() });
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// The instant each connection was explicitly signed out: `forget` clears the row's own timestamps, so this is what an
// observation begun before the sign-out is compared with. A disconnected row is never restored by a check still in flight.
const signedOutAt = new Map<string, number>();
// The newest observation applied to each connection, by when that observation began. A success records when it finished in
// `last_ok_at`, so ordering by that would let an earlier check that finishes later hide a newer one that failed. In memory
// only: a check in flight does not survive a restart.
const newestObservedAt = new Map<string, number>();
// The newest observation that found something wrong. A healthy report is held back only by a newer failure: a newer answer
// agrees with it (a check's own probe, recorded where it was made, is newer than the check that started it). A report that
// names the account stays strictly ordered: a newer one may name another.
const newestFailedAt = new Map<string, number>();
// Consecutive no-answer exchanges per connection with no answer between. In memory only: a restart forgetting it is fine.
const unavailableStreak = new Map<string, { n: number; at: number }>();
/** Whether a no-answer exchange that began at or after `since` was counted for the connection, with no answer or status report since: a blip waiting for its second. */
export const hasUnavailableBlip = (ws: WorkspaceId, connection: string, since: number): boolean => (unavailableStreak.get(`${ws}/${connection}`)?.at ?? -1) >= since;
/** How many exchanges in a row must find the vendor not answering before the connection reads as an outage. One failed call among answered ones is a blip, not an outage. */
const OUTAGE_AFTER_FAILURES = 2;

// Whether an observation begun at `observedAt` is the newest for the connection, recording it as such when it is. Called with
// the row's lock held, so the check and the record are one step for every writer.
function ordered(ws: WorkspaceId, connection: string, observedAt: number, healthy: boolean): boolean {
  const key = `${ws}/${connection}`;
  const outAt = signedOutAt.get(key);
  if (outAt !== undefined && observedAt <= outAt) return false;
  const bar = (healthy ? newestFailedAt : newestObservedAt).get(key);
  if (bar !== undefined && bar > observedAt) return false;
  newestObservedAt.set(key, Math.max(newestObservedAt.get(key) ?? observedAt, observedAt));
  if (!healthy) newestFailedAt.set(key, Math.max(newestFailedAt.get(key) ?? observedAt, observedAt));
  return true;
}

/** `reportStatus` in its own transaction, stamped `now`: what a provider sign-in writes its connection through. */
export const statusWriter = (store: Store, now: () => number = Date.now) => (ws: WorkspaceId, connection: string, s: StatusReport) =>
  store.tx((tx) => reportStatus(tx, ws, connection, { ...s, at: new Date(now()) }));

/**
 * The one writer of a connection's status. An update, plus a `connection.status` event only when something the Board
 * shows changed (a probe that finds it still connected moves `last_ok_at` and nothing else). A connection the owner
 * turned off stays off: only a `disabled` report touches it.
 */
/** Why a report moved a connection, from its own typed flags: never from a problem's text. */
function reasonOf(s: StatusReport): Reason | null {
  if (s.reason) return s.reason;
  if (s.forget || s.status === "disabled") return "owner";
  if (s.status === "connected") return null;
  if (s.outage) return "unavailable";
  // Signed out only because the saved accounts no longer fit the destination: the sign-in app changed, nothing refused it.
  if (s.unbound) return "app_changed";
  if (s.status === "needs_connect") return "unauthorized";
  return "unknown";
}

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
  if (observedAt !== undefined && s.status !== "disabled" && !s.forget && !ordered(ws, connection, observedAt, s.status === "connected" && s.account === undefined)) return { changed: false };
  if (s.forget) signedOutAt.set(`${ws}/${connection}`, Date.now());
  // Any report but a lines-only write is a new fact about the connection (a sign-in lapsed or renewed, a check passed): the count starts over.
  if (!s.keepSuccess) unavailableStreak.delete(`${ws}/${connection}`);
  const next = {
    status: s.status,
    // A sign-in that no longer fits says why. A `problem` row always carries words (`connections_problem`): a reporter with none
    // (an error whose message came back empty) reads as a failed check.
    problem: s.problem ? s.problem.slice(0, 500) : s.status === "problem" ? "it failed its last check" : null,
    account: s.account === undefined ? was.account : s.account,
    lines: s.lines === undefined ? was.lines : s.lines,
  };
  // A lines-only write keeps both marks; an outage keeps the instant it began; a refused app stays marked while the row stays signed out.
  const outageSince = s.keepSuccess ? was.outage_since : s.status === "problem" && s.outage ? (was.outage_since ?? new Date(observedAt ?? at.getTime())) : null;
  const appRefused = s.keepSuccess ? was.app_refused : s.appRefused === true || (s.status === "needs_connect" && was.status === "needs_connect" && was.app_refused && !s.forget);
  const changed = Boolean(s.forget && (was.last_ok_at || was.connected_at)) || next.status !== was.status || next.problem !== was.problem || next.account !== was.account || !same(next.lines, was.lines) || (outageSince === null) !== (was.outage_since === null) || appRefused !== was.app_refused;
  const connectedAt = s.forget ? null : s.status === "connected" ? (s.keepSuccess ? was.connected_at : was.status === "connected" && was.connected_at ? was.connected_at : at) : was.connected_at;
  // A connected report never moves the newest success backwards, and a line-only one does not move it at all.
  const lastOk = s.forget ? null : s.status === "connected" ? (s.keepSuccess ? was.last_ok_at : was.last_ok_at && at < was.last_ok_at ? was.last_ok_at : at) : was.last_ok_at;
  if (!changed && same(lastOk, was.last_ok_at)) return { changed: false };
  await tx.query(
    "update core.connections set status = $3, problem = $4, account = $5, lines = $6, connected_at = $7, last_ok_at = $8, unbound = $9, outage_since = $10, app_refused = $11 where workspace_id = $1 and name = $2",
    [ws, connection, next.status, next.problem, next.account, next.lines && JSON.stringify(next.lines), connectedAt, lastOk, s.unbound === true, outageSince, appRefused],
  );
  // A connection coming or going wakes the host apply: a service that serves it (Whisper for the Telegram bot) is placed or removed at once.
  // The same eligibility `connectedValue` (services.ts) reads: connected, or a problem of a connection that worked.
  const serves = (status: string, ok: unknown) => status === "connected" || (status === "problem" && ok != null);
  if (serves(next.status, lastOk) !== serves(was.status, was.last_ok_at)) await tx.query("select pg_notify('core_settings', $1)", [ws]);
  // The owner's off switch ends every service using the connection, in this transaction.
  if (next.status === "disabled" && was.status !== "disabled") await revokePolicies(tx, ws, { connection });
  // `from`, `reason` and `scope` are product telemetry's (lifecycle/telemetry.ts): what moved, from what, and why as a literal.
  if (changed) await append(tx, ws, { source: "connections", sourceId: `${connection}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: z.string().parse(got.rows[0].module), status: next.status, from: was.status, reason: reasonOf(s), scope: "connection" } });
  return { changed };
}

/** Every connection of one module reports the same status (a refused or hanging module). All its rows are locked before the first event, so a single report racing it never waits on the event head while holding one. */
export async function reportModuleStatus(tx: Tx, ws: WorkspaceId, module: string, s: StatusReport): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), s);
}

/** Marks a module's connected connections `keeps hanging`: a row already needing a connection, disabled or showing its own problem keeps that state. All its rows are locked before the first event. */
export async function markHangProblem(tx: Tx, ws: WorkspaceId, module: string, observedAt: number): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 and status = 'connected' order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), { status: "problem", problem: "keeps hanging", observedAt });
}

/**
 * Clears the kernel's `keeps hanging` mark from a module's connections once its code answers again: the rows it marked
 * were connected when it did, so they read connected again unless their saved sign-in is gone meanwhile, when they
 * read `needs_connect`. A connection the module no longer serves keeps its problem; a `disabled` row and another
 * problem text are left alone. Candidates are read outside the lock, then rechecked and locked in name order before
 * reports.
 */
export async function clearHangProblem(
  store: Store,
  ws: WorkspaceId,
  module: string,
  source: { connection(name: string): ResolvedConnection | undefined; accounts(name: string): Promise<{ account: string }[]> },
  observedAt: number,
): Promise<void> {
  const { rows } = await store.pool.query(
    "select name, account from core.connections where workspace_id = $1 and module = $2 and status = 'problem' and problem = 'keeps hanging' order by name",
    [ws, module],
  );
  if (!rows.length) return;
  const next = new Map<string, "connected" | "needs_connect">();
  for (const r of rows) {
    const row = HangRow.parse(r);
    const c = source.connection(row.name);
    if (!c) continue;
    const initial = transportStatus(c.module, c.decl);
    if (initial.status === "problem") continue;
    // The transport implies its starting status; only sign-ins, pairings and secret maps need a saved credential.
    const saved =
      c.transport === "adapter"
        ? row.account !== null
        : c.auth.kind === "secret_map" || initial.status === "needs_connect"
          ? (await source.accounts(row.name)).length > 0
          : true;
    next.set(row.name, saved ? "connected" : "needs_connect");
  }
  if (!next.size) return;
  await store.tx(async (tx) => {
    const { rows: held } = await tx.query(
      `select name from core.connections where workspace_id = $1 and module = $2 and status = 'problem' and problem = 'keeps hanging' and name = any($3) order by name collate "C" for update`,
      [ws, module, [...next.keys()]],
    );
    for (const r of held) {
      const connection = z.string().parse(r.name);
      const status = next.get(connection);
      if (status) await reportStatus(tx, ws, connection, { status, observedAt });
    }
  });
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

/**
 * A plan provider answered that its sign-in is no good: the connection reads as needing a reconnect, as a failed Test does.
 * A call that began before the connection's latest sign-in says nothing about the new login and changes nothing.
 */
export async function markSignedOut(tx: Tx, ws: WorkspaceId, id: string, callStartedAt: number): Promise<void> {
  // A check that passed since the call began (a replaced key's save, a Test) is newer than the call's failure.
  await reportStatus(tx, ws, id, { status: "needs_connect", observedAt: callStartedAt });
}

/** What one exchange with a vendor showed: it answered (`ok`), or it did not (`unavailable`: no answer, a timeout or a 5xx). */
export type Health = "ok" | "unavailable";
/** How long a vendor may be unavailable before the owner hears of it, once a day from then on. */
export const OUTAGE_NOTICE_MS = 24 * 3_600_000;

/**
 * A vendor exchange's health, applied under the row's lock in observation order. Only the outage moves: `unavailable` opens
 * one on a connected row (keeping when it began) once `OUTAGE_AFTER_FAILURES` in a row found no answer, `ok` clears one and resets the count. A sign-out, an owner's `disabled` and a problem the
 * module raised are never touched. An exchange that changes nothing still counts as the newest observation, so an older
 * failure that lands after it changes nothing either.
 */
export async function reportHealth(tx: Tx, ws: WorkspaceId, connection: string, h: { health: Health; observedAt: number; why: string }): Promise<{ changed: boolean }> {
  const got = await tx.query("select status, outage_since from core.connections where workspace_id = $1 and name = $2 for update", [ws, connection]);
  const row = got.rows[0] === undefined ? undefined : StatusRow.pick({ status: true, outage_since: true }).parse(got.rows[0]);
  if (!row || !ordered(ws, connection, h.observedAt, h.health === "ok")) return { changed: false };
  const key = `${ws}/${connection}`;
  if (h.health === "ok") unavailableStreak.delete(key);
  else if (row.status === "connected") {
    // Two reports of one exchange (a 401 and its failed refresh) share a start time: only a strictly later start is another exchange.
    const was = unavailableStreak.get(key);
    if (!was || h.observedAt > was.at) unavailableStreak.set(key, { n: (was?.n ?? 0) + 1, at: h.observedAt });
  }
  const r =
    h.health === "ok"
      ? row.status === "problem" && row.outage_since ? await reportStatus(tx, ws, connection, { status: "connected", observedAt: h.observedAt }) : { changed: false }
      : row.status === "connected" && (unavailableStreak.get(key)?.n ?? 0) >= OUTAGE_AFTER_FAILURES ? await reportStatus(tx, ws, connection, { status: "problem", problem: h.why, outage: true, observedAt: h.observedAt }) : { changed: false };
  return "kind" in r ? { changed: false } : r;
}

/**
 * Tells the owner of each connection whose vendor has not answered for `OUTAGE_NOTICE_MS`: at most once per connection per
 * UTC day, rechecked under the row's lock so an outage that ended meanwhile is not told. Returns the connections asked about.
 */
export async function reportOutages(store: Store, ws: WorkspaceId, now: number, title: (connection: string) => string): Promise<string[]> {
  const cutoff = new Date(now - OUTAGE_NOTICE_MS);
  const day = new Date(now).toISOString().slice(0, 10);
  const { rows } = await store.pool.query("select name from core.connections where workspace_id = $1 and status = 'problem' and outage_since <= $2 order by name", [ws, cutoff]);
  const told: string[] = [];
  for (const r of rows) {
    const name = z.string().parse(r.name);
    const sent = await store.tx(async (tx) => {
      const cur = await tx.query("select module, outage_since from core.connections where workspace_id = $1 and name = $2 and status = 'problem' and outage_since <= $3 for update", [ws, name, cutoff]);
      const since = cur.rows[0] === undefined ? undefined : z.date().parse(cur.rows[0].outage_since);
      if (!since) return false;
      const when = `${since.toISOString().slice(0, 16).replace("T", " ")} UTC`;
      await recordNotice(tx, ws, { source: "connections", key: `outage:${name}:${day}`, actor: { kind: "system" }, notice: { kind: "info", text: `${title(name)} has not answered since ${when}. AidenHQ keeps retrying it; calls to it fail meanwhile.`, subject: needSubject(name) } });
      // The tile moves to Needs you now (its view reads the outage's age): an open Connections page reads it again.
      await append(tx, ws, { source: "connections", sourceId: `${name}:outage:${day}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: name, module: z.string().parse(cur.rows[0]?.module), status: "problem" } });
      return true;
    });
    if (sent) told.push(name);
  }
  return told;
}
