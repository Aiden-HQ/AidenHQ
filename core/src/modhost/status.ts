import { randomUUID } from "node:crypto";
import { revokePolicies } from "../policy/index.ts";
import { z } from "zod";
import { append, recordNotice } from "../events/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { HealedBy, Reason } from "../kinds/telemetry.ts";
import { afterCommit, type Store, type Tx } from "../store/index.ts";
import { needSubject } from "../work/index.ts";
import { transportStatus, type ResolvedConnection } from "./connection.ts";

// One connection-status record (Decision 11, [R:core.connection-status]): `reportStatus` is the only writer of a
// connection's status in `core.connections`; every surface reads that row.

export type Status = "connected" | "needs_connect" | "problem" | "disabled";
/** The problem a module's connections carry while its worker keeps hanging. */
export const HANGING_PROBLEM = "keeps hanging";
/** What the problem of a refused module's connections starts with. */
export const REFUSED_PROBLEM = "module refused: ";
// `key`: a need's own name (`reportNeed`), so raising and clearing it touches only its line.
const StatusLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional(), key: z.string().optional() });
/** One saved account as a connection's status lists it: `core.connection_account_list` derives it from the account rows. */
export const StatusAccount = z.object({ id: z.string(), label: z.string(), state: z.enum(["ok", "expired"]), primary: z.boolean().optional() });
type Line = z.infer<typeof StatusLine>;

/** `lines`/`account` left out keep what the row holds; null clears. "Expired" is `needs_connect` once it had worked. */
type StatusReport = { status: Status; /** Given, it is stored whatever the status (a tool-list drift beside a working connection); left out, only `problem` carries one. */ problem?: string | null; account?: string | null; lines?: Line[] | null; at?: Date; /** When the observation behind this report began: older than the row's newest observation, it changes nothing. */ observedAt?: number; /** A write that only changes lines (a tool-list drift): the success timestamps stay as they are, and it orders nothing. */ keepSuccess?: true; /** Restoring a saved row after a hang: keep its original success marks instead of recording a new one. */ connectedAt?: Date | null; lastOkAt?: Date | null; /** Restoring a saved row after a hang: keep when a vendor outage began. */ outageSince?: Date; /** An explicit disconnect: the connection reads as never connected. */ forget?: true; /** Signed out only because the saved accounts no longer fit the destination; any other report clears it. */ unbound?: true; /** A `problem` that is the vendor not answering: `outage_since` keeps when it began; any other report clears it. */ outage?: true; /** Signed out because the vendor refused the sign-in app (its client id or secret): kept by a later `needs_connect` report. */ appRefused?: true; /** Why it moved, when the caller knows better than the report's own flags (`reasonOf`); null: a restore, which has no cause. */ reason?: Reason | null; /** A person finished this sign-in (or chose the account it now uses). */ signin?: SigninMark; /** What brought it back when no person did (a check, unless said). */ how?: HealedBy; /** A need of one part, raised or cleared with these lines. */ need?: { key: string; reason: Reason; open: boolean } };
/**
 * A person's sign-in, for product telemetry. `again`: over an earlier one (left out, the row's own history says); `cause`: why one that still worked
 * had to be signed in again; `borrowed`: this row only sends another connection's sign-in, so the sign-in itself is counted there.
 */
export type SigninMark = { again?: boolean; cause?: Reason; borrowed?: true };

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
const HangRow = z.object({ name: z.string(), account: z.string().nullable(), connected_at: z.date().nullable(), last_ok_at: z.date().nullable() });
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
  if (s.reason !== undefined) return s.reason;
  if (s.forget || s.status === "disabled") return "owner";
  if (s.status === "connected") return null;
  if (s.outage) return "unavailable";
  // Signed out only because the saved accounts no longer fit the destination: the sign-in app changed, nothing refused it.
  if (s.unbound) return "app_changed";
  if (s.status === "needs_connect") return "unauthorized";
  return s.problem === HANGING_PROBLEM ? "module_down" : "check_failed";
}

const signinFields = (s: SigninMark, worked: boolean) => ({ by: "person" as const, ...(s.borrowed ? {} : { signin: (s.again ?? worked) ? ("again" as const) : ("first" as const) }), ...(s.cause ? { cause: s.cause } : {}) });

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
  const outageSince = s.keepSuccess ? was.outage_since : s.status === "problem" && s.outage ? (was.outage_since ?? s.outageSince ?? new Date(observedAt ?? at.getTime())) : null;
  const appRefused = s.keepSuccess ? was.app_refused : s.appRefused === true || (s.status === "needs_connect" && was.status === "needs_connect" && was.app_refused && !s.forget);
  const changed = Boolean(s.forget && (was.last_ok_at || was.connected_at)) || next.status !== was.status || next.problem !== was.problem || next.account !== was.account || !same(next.lines, was.lines) || (outageSince === null) !== (was.outage_since === null) || appRefused !== was.app_refused;
  const connectedAt = s.forget ? null : s.status === "connected" ? (s.connectedAt !== undefined ? s.connectedAt : s.keepSuccess ? was.connected_at : was.status === "connected" && was.connected_at ? was.connected_at : at) : was.connected_at;
  // A connected report never moves the newest success backwards, and a line-only one does not move it at all.
  const lastOk = s.forget ? null : s.status === "connected" ? (s.lastOkAt !== undefined ? s.lastOkAt : s.keepSuccess ? was.last_ok_at : was.last_ok_at && at < was.last_ok_at ? was.last_ok_at : at) : was.last_ok_at;
  if (!s.forget && !changed && same(lastOk, was.last_ok_at)) return { changed: false };
  // A fresh hang mark starts with no observations from an earlier episode; the readings survive a restore until its transaction commits.
  if (!(was.status === "problem" && was.problem === HANGING_PROBLEM) && next.status === "problem" && next.problem === HANGING_PROBLEM) afterCommit(tx, () => hangReadings.delete(`${ws}/${connection}`));
  await tx.query(
    // A disconnect also ends the setup that was asked for, so an on-demand service stops.
    "update core.connections set status = $3, problem = $4, account = $5, lines = $6, connected_at = $7, last_ok_at = $8, unbound = $9, outage_since = $10, app_refused = $11, setup_started_at = case when $12 then null else setup_started_at end, setup_problem = case when $12 then null else setup_problem end where workspace_id = $1 and name = $2",
    [ws, connection, next.status, next.problem, next.account, next.lines && JSON.stringify(next.lines), connectedAt, lastOk, s.unbound === true, outageSince, appRefused, s.forget === true],
  );
  // A connection coming or going wakes the host apply: a service that serves it (Whisper for the Telegram bot) is placed or removed at once.
  // The same eligibility `connectedValue` (services.ts) reads: connected, or a problem of a connection that worked.
  const serves = (status: string, ok: unknown) => status === "connected" || (status === "problem" && ok != null);
  if (s.forget || serves(next.status, lastOk) !== serves(was.status, was.last_ok_at)) await tx.query("select pg_notify('core_settings', $1)", [ws]);
  // The owner's off switch ends every service using the connection, in this transaction.
  if (next.status === "disabled" && was.status !== "disabled") await revokePolicies(tx, ws, { connection });
  // `from`, `reason`, `scope`, a sign-in's `by`, `signin` and `cause`, and `need` are product telemetry's (lifecycle/telemetry.ts): what
  // moved, from what, why as a literal, and who or what did it (`how`), or whether one that is down ever worked. A person's sign-in is logged though nothing shown changed.
  const worked = was.connected_at !== null || was.last_ok_at !== null;
  if (changed || (s.signin && !s.signin.borrowed)) await append(tx, ws, { source: "connections", sourceId: `${connection}:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module: z.string().parse(got.rows[0].module), status: next.status, from: was.status, reason: reasonOf(s), scope: "connection", ...(next.status !== "connected" ? { worked } : s.signin ? signinFields(s.signin, worked) : { how: s.how ?? "check" }), ...(s.need ? { need: s.need } : {}) } });
  return { changed };
}

/**
 * An agent's own app stopped and only its owner can mend it (`down`), the owner gave it new tokens (`reentered`), or it works again
 * (`up`, the owner's doing when they gave it tokens since): the connection's status is not the app's, so only the log says it, for
 * product telemetry. `module`: the connection's own, so a module speaks for no other's.
 */
export async function recordApp(tx: Tx, ws: WorkspaceId, module: string, connection: string, o: { down: Reason } | "reentered" | "up"): Promise<void> {
  const row = (await tx.query("select status from core.connections where workspace_id = $1 and name = $2 and module = $3", [ws, connection, module])).rows[0];
  if (!row) return;
  const mended = async () =>
    (await tx.query(
      `select body ? 'by' as person from events.log where workspace_id = $1 and kind = 'connection.status' and source = 'connections' and body->>'connection' = $2 and body->>'scope' = 'app'
       order by position desc limit 1`,
      [ws, connection],
    )).rows[0]?.person === true;
  const signed = signinFields({ again: true }, true);
  const said = o === "reentered" ? signed : o === "up" ? { open: false, ...((await mended()) ? signed : {}) } : { open: true, reason: o.down };
  await append(tx, ws, { source: "connections", sourceId: `${connection}:app:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection, module, status: row.status, scope: "app", ...said } });
}

/** A refused module's connections report its problem; one that needs connecting keeps that state, which the refusal says nothing of. All its rows are locked before the first event, so a single report racing it never waits on the event head while holding one. */
export async function reportModuleStatus(tx: Tx, ws: WorkspaceId, module: string, s: StatusReport): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 and status <> 'needs_connect' order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), s);
}

/** Marks a module's connected connections `keeps hanging`: a row already needing a connection, disabled or showing its own problem keeps that state. All its rows are locked before the first event. */
export async function markHangProblem(tx: Tx, ws: WorkspaceId, module: string, observedAt: number): Promise<void> {
  const { rows } = await tx.query(`select name from core.connections where workspace_id = $1 and module = $2 and status = 'connected' order by name collate "C" for update`, [ws, module]);
  for (const r of rows) await reportStatus(tx, ws, z.string().parse(r.name), { status: "problem", problem: HANGING_PROBLEM, observedAt });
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
    "select name, account, connected_at, last_ok_at from core.connections where workspace_id = $1 and module = $2 and status = 'problem' and problem = $3 order by name",
    [ws, module, HANGING_PROBLEM],
  );
  if (!rows.length) return;
  const next = new Map<string, StatusReport>();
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
    const status = saved ? ("connected" as const) : ("needs_connect" as const);
    const prior: StatusReport = {
      status,
      ...(saved && row.connected_at ? { connectedAt: row.connected_at } : {}),
      ...(saved && row.last_ok_at ? { lastOkAt: row.last_ok_at } : {}),
    };
    const restored = reconciledStatus(ws, row.name, prior);
    // Restoring what the row held before the hang is no authorization failure: no reason goes with it.
    next.set(row.name, restored.status === "problem" ? restored : { ...restored, reason: null });
  }
  if (!next.size) return;
  await store.tx(async (tx) => {
    const { rows: held } = await tx.query(
      `select name from core.connections where workspace_id = $1 and module = $2 and status = 'problem' and problem = $3 and name = any($4) order by name collate "C" for update`,
      [ws, module, HANGING_PROBLEM, [...next.keys()]],
    );
    for (const r of held) {
      const connection = z.string().parse(r.name);
      const report = next.get(connection);
      if (report) await reportStatus(tx, ws, connection, { how: "module", ...report, observedAt: report.observedAt ?? observedAt });
    }
  });
  forgetHangReadings(ws, next.keys());
}

/** The needs only a person at the vendor can meet, by their key's prefix; any other (a setup step, a setting) is no lost access. */
const NEED_REASON: Record<string, Reason> = { "sso:": "sso_required", "restricted:": "org_approval", "app:": "app_access", "ci-runners:": "app_access" };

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
  const reason = NEED_REASON[key.slice(0, key.indexOf(":") + 1)];
  const r = await reportStatus(tx, ws, connection, { status: was.status, ...(was.problem ? { problem: was.problem } : {}), lines: next.length ? next : null, keepSuccess: true, ...(was.last_ok_at ? { at: was.last_ok_at } : {}), ...(reason && Boolean(need) !== Boolean(had) ? { need: { key, reason, open: need !== null } } : {}) });
  if ("kind" in r) return r;
  // Once a day at most per need, however often it comes and goes (a public repo's answer clears what a private one raised).
  // A need the owner dismissed stays on the row (the Board hides it) and never tells them again.
  if (need && !had && !dismissed.includes(key)) await recordNotice(tx, ws, { source: "connections", key: `need:${connection}:${key}:${new Date().toISOString().slice(0, 10)}`, actor: { kind: "system" }, notice: { kind: "info", text: `${need.value}${need.hint ? `: ${need.hint.startsWith("#/") ? `[${need.label}](${need.hint})` : need.hint}` : ""}`, subject: needSubject(connection, key) } });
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

/** The connections a check of ours is asking now: the answer it gets is the check's, not a real call's. */
const checking = new Map<string, number>();
export async function asCheck<T>(ws: WorkspaceId, connection: string, check: () => Promise<T>): Promise<T> {
  const key = `${ws}/${connection}`;
  checking.set(key, (checking.get(key) ?? 0) + 1);
  try {
    return await check();
  } finally {
    const left = (checking.get(key) ?? 1) - 1;
    if (left) checking.set(key, left);
    else checking.delete(key);
  }
}

/** What one exchange with a vendor showed: it answered (`ok`), or it did not (`unavailable`: no answer, a timeout or a 5xx). */
export type Health = "ok" | "unavailable";
/** How long a vendor may be unavailable before the owner hears of it, once a day from then on. */
export const OUTAGE_NOTICE_MS = 24 * 3_600_000;
// Vendor observations made while a connection carries a module's hanging mark: the mark hides the connection's own state
// until the module answers, so the observations are kept and replayed through `stepHealth` on restore.
type HangReading = { health: Health; observedAt: number; why: string; at: number };
const hangReadings = new Map<string, HangReading[]>();
type HealthBase = { status: Status; outage_since: Date | null };
type FailureStreak = { n: number; at: number };

/** One vendor exchange's effect on a connection's outage state, in observation order. */
function stepHealth(base: HealthBase, failures: FailureStreak | undefined, h: { health: Health; observedAt: number; why: string; at?: number }): { report?: StatusReport; failures: FailureStreak | undefined } {
  if (h.health === "ok") {
    return {
      ...(base.status === "problem" && base.outage_since ? { report: { status: "connected", observedAt: h.observedAt, ...(h.at === undefined ? {} : { at: new Date(h.at) }) } } : {}),
      failures: undefined,
    };
  }
  if (base.status !== "connected") return { failures };
  // Two reports of one exchange (a 401 and its failed refresh) share a start time: only a strictly later start is another exchange.
  if (failures && h.observedAt <= failures.at) return { failures };
  const next = { n: (failures?.n ?? 0) + 1, at: h.observedAt };
  if (next.n < OUTAGE_AFTER_FAILURES) return { failures: next };
  return { report: { status: "problem", problem: h.why, outage: true, observedAt: h.observedAt }, failures: next };
}

/** The saved state when a module answers, with the vendor observations made during the hang applied in order. */
function reconciledStatus(ws: WorkspaceId, connection: string, prior: StatusReport): StatusReport {
  const readings = hangReadings.get(`${ws}/${connection}`);
  if (!readings?.length) return prior;
  const latestObservedAt = readings.reduce((latest, h) => Math.max(latest, h.observedAt), 0);
  let state: HealthBase & { problem: string | null } = {
    status: prior.status,
    problem: prior.problem ?? null,
    outage_since: prior.outage === true && prior.outageSince ? prior.outageSince : null,
  };
  let failures: FailureStreak | undefined;
  let answeredAt: number | undefined;
  for (const h of readings) {
    const step = stepHealth(state, failures, h);
    failures = step.failures;
    if (!step.report) continue;
    if (step.report.status === "connected") {
      state = { status: "connected", problem: null, outage_since: null };
      answeredAt = h.at;
    } else if (step.report.status === "problem") {
      state = { status: "problem", problem: step.report.problem ?? null, outage_since: new Date(h.observedAt) };
    }
  }
  const priorOutage = prior.outage === true && prior.outageSince ? prior.outageSince.getTime() : null;
  const stateOutage = state.outage_since ? state.outage_since.getTime() : null;
  if (state.status !== prior.status || stateOutage !== priorOutage) {
    const at = Math.max(Date.now(), latestObservedAt);
    if (state.status === "connected") return { status: "connected", ...(answeredAt === undefined ? {} : { at: new Date(answeredAt) }), observedAt: at };
    if (state.status === "problem" && state.outage_since) return { status: "problem", problem: state.problem, outage: true, outageSince: state.outage_since, observedAt: at };
  }
  return prior;
}

/** Drops the vendor observations kept for connections whose hang restore committed. */
function forgetHangReadings(ws: WorkspaceId, connections: Iterable<string>): void {
  for (const connection of connections) hangReadings.delete(`${ws}/${connection}`);
}

/**
 * A vendor exchange's health, applied under the row's lock in observation order. Only the outage moves: `unavailable` opens
 * one on a connected row (keeping when it began) once `OUTAGE_AFTER_FAILURES` in a row found no answer, `ok` clears one and resets the count. A sign-out, an owner's `disabled` and a problem the
 * module raised are never touched. An exchange that changes nothing still counts as the newest observation, so an older
 * failure that lands after it changes nothing either. While a connection carries its module's hanging mark, the mark stays
 * and the observations are kept to replay when the module answers.
 */
export async function reportHealth(tx: Tx, ws: WorkspaceId, connection: string, h: { health: Health; observedAt: number; why: string }): Promise<{ changed: boolean }> {
  const got = await tx.query("select status, problem, outage_since from core.connections where workspace_id = $1 and name = $2 for update", [ws, connection]);
  const row = got.rows[0] === undefined ? undefined : StatusRow.pick({ status: true, problem: true, outage_since: true }).parse(got.rows[0]);
  if (!row || !ordered(ws, connection, h.observedAt, h.health === "ok")) return { changed: false };
  const key = `${ws}/${connection}`;
  if (row.status === "problem" && row.problem === HANGING_PROBLEM) {
    const reading = { ...h, at: Date.now() };
    afterCommit(tx, () => {
      const readings = hangReadings.get(key) ?? [];
      readings.push(reading);
      hangReadings.set(key, readings);
    });
    return { changed: false };
  }
  const step = stepHealth(row, unavailableStreak.get(key), h);
  if (step.failures) unavailableStreak.set(key, step.failures);
  else unavailableStreak.delete(key);
  if (!step.report) return { changed: false };
  const r = await reportStatus(tx, ws, connection, { ...step.report, how: checking.has(key) ? "check" : "call" });
  return "kind" in r ? { changed: false } : r;
}

/**
 * Tells the owner of each connection whose vendor has not answered for `OUTAGE_NOTICE_MS`: once per outage (`outage_told` is
 * the start of the one told), rechecked under the row's lock so an outage that ended meanwhile is not told. Returns the
 * connections told.
 */
export async function reportOutages(store: Store, ws: WorkspaceId, now: number, title: (connection: string) => string): Promise<string[]> {
  const cutoff = new Date(now - OUTAGE_NOTICE_MS);
  const { rows } = await store.pool.query("select name from core.connections where workspace_id = $1 and status = 'problem' and outage_since <= $2 and outage_told is distinct from outage_since order by name", [ws, cutoff]);
  const told: string[] = [];
  for (const r of rows) {
    const name = z.string().parse(r.name);
    const sent = await store.tx(async (tx) => {
      const cur = await tx.query("select module, outage_since from core.connections where workspace_id = $1 and name = $2 and status = 'problem' and outage_since <= $3 and outage_told is distinct from outage_since for update", [ws, name, cutoff]);
      const since = cur.rows[0] === undefined ? undefined : z.date().parse(cur.rows[0].outage_since);
      if (!since) return false;
      const outage = `outage:${name}:${since.getTime()}`;
      const when = `${since.toISOString().slice(0, 16).replace("T", " ")} UTC`;
      await recordNotice(tx, ws, { source: "connections", key: outage, actor: { kind: "system" }, notice: { kind: "info", text: `${title(name)} has not answered since ${when}. AidenHQ keeps retrying it; calls to it fail meanwhile.`, subject: needSubject(name) } });
      // The tile moves to Needs you now (its view reads the outage's age): an open Connections page reads it again.
      await append(tx, ws, { source: "connections", sourceId: `${name}:${outage}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: name, module: z.string().parse(cur.rows[0]?.module), status: "problem" } });
      await tx.query("update core.connections set outage_told = outage_since where workspace_id = $1 and name = $2", [ws, name]);
      return true;
    });
    if (sent) told.push(name);
  }
  return told;
}
