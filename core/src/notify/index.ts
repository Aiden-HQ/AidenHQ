import { createHash, randomUUID } from "node:crypto";
import { backoff } from "@aidenhq/core-sdk";
import { z } from "zod";
import { NOTICE_EVENT, NOTICE_KINDS, OwnerNotice, read } from "../events/index.ts";
import { isMap, NOT_A_DEFECT, RUN_CAUSE_SAYS, runCause, TaskId, taskIdentifier, type WorkspaceId, OPEN_TASK, RETRIED, log } from "../kinds/index.ts";
import type { RunCause } from "../kinds/telemetry.ts";
import { CAP_REFUSAL } from "../policy/index.ts";
import { ownerClock, zoneOr } from "../schedule/index.ts";
import { lockNotice, type Store, type Tx } from "../store/index.ts";
export { NOTIFY_LIMIT, notifyBrake } from "./brake.ts";
import { shownTexts } from "./tap.ts";
export { tapDecision, tapFromChannel, type TapDeps } from "./tap.ts";
import { decisionText } from "./text.ts";
import { endedText, expireQuestions, loadQuestion, QUESTION, questionText, type OwnerQuestionRow } from "./question.ts";
export { answerQuestion, askQuestion, loadQuestion, questionsOf, withdrawQuestion, type OwnerQuestionRow } from "./question.ts";
export { decisionText };
import { dueClock, type DueClock, type DueRows, type DueStep } from "../proc/index.ts";
import { boardLinks, clipMarkdown } from "../text/index.ts";
import { blocksAgentWork } from "../work/index.ts";
import type { ToolCall, ToolResult } from "../writes/index.ts";

// Owner notices ([R:core.writes-through-executor], [R:design.event-log]): whatever tells the owner something appends a
// `notice.owner` event through `recordNotice`; this module follows the log and gives each one a `core.notices` row, the dedupe record, the
// delivery queue and the ledger in one. A notice is committed with its channel order before any channel is tried; each
// try is a kernel-composed system write of that channel's `send` tool, so a try is recorded, keyed and reconciled like
// every vendor write, and a restart re-files the same try instead of sending again. The first channel that delivers
// wins, a failure moves on, an unknown outcome stops (never a second channel for an uncertain first), and a notice every
// channel failed waits and retries with backoff until one delivers. Routine notices (`done`, `info`) wait for the owner's
// 9:00 digest instead; the channel the owner last wrote from goes first.

/**
 * The one answer to "can this channel reach the owner", for delivery and the Board. `up` unless its connection is known and
 * not connected (a credential-free one, like push, is connected once loaded); `reaches` when it is up, the owner has paired
 * where its setup pairs them, and a device has push turned on where it sends to devices.
 */
export async function liveChannels<C extends Channel>(db: Pick<Tx, "query">, ws: WorkspaceId, channels: C[]): Promise<(C & { up: boolean; reaches: boolean })[]> {
  const { rows } = await db.query(`select ${UP} as up, ${REACHES} as reaches from ${CHANNELS("$1", "$2")} order by c.n`, [ws, JSON.stringify(channels)]);
  return channels.map((c, i) => ({ ...c, ...z.object({ up: z.boolean(), reaches: z.boolean() }).parse(rows[i]) }));
}
// The declared channels (`c`, a bound JSON list) as SQL conditions, one definition for `liveChannels` and the digest's due select.
const CHANNELS = (ws: string, list: string) => `(select ${ws}::uuid as ws, x.n, x.v->>'connection' as connection, x.v->>'pairs' as pairs, coalesce((x.v->>'devices')::boolean, false) as devices
  from jsonb_array_elements(${list}::jsonb) with ordinality x(v, n)) c`;
const UP = "not exists (select 1 from core.connections k where k.workspace_id = c.ws and k.name = c.connection and k.status <> 'connected')";
const REACHES = `(${UP} and (c.pairs is null or exists (select 1 from core.connection_owners o where o.workspace_id = c.ws and o.connection = c.pairs))
  and (not c.devices or exists (select 1 from core.push_subscriptions p where p.workspace_id = c.ws)))`;

type NoticeKind = (typeof NOTICE_KINDS)[number];
type Notice = OwnerNotice & { source: string; task?: TaskId; at: Date };
/** A held notice re-checked as the digest promotes it or a stale retry starts: its rebuilt text, `drop` when it no longer stands, undefined when it is not its kind. */
export type HeldReview = (notice: { subject: string | null; source: string; text: string }, context: { id: string; stale: boolean }) => Promise<{ text: string } | { drop: true } | undefined>;
/** A channel module's notice transport: its connection's declared `channel.send` tool, and its optional `typing` and
 *  `unpaired` tools, and the `settle` tool of one that shows a question's buttons. `pairs`: the connection a setup step pairs
 *  the owner on before this one has anyone to send to; `devices`: it sends to the owner's devices (web push). */
export type Channel = { module: string; connection: string; tool: string; silent: boolean; typing?: string; unpaired?: string; settle?: string; byEntry?: Record<string, string>; pairs?: string; devices?: true };
/** A notice transport, whether its connection can send now (`up`), and whether the owner would get it (`reaches`). */
type Live = Channel & { up: boolean; reaches: boolean };
type SystemWrite = (ws: WorkspaceId, w: ToolCall & { run: string; name: string; claim?: string }) => Promise<ToolResult>;
type SystemResume = (ws: WorkspaceId, w: { run: string; name: string; claim?: string }) => Promise<ToolResult | undefined>;
type Deps = {
  store: Store;
  ws: WorkspaceId;
  // Every declared channel.
  channels(): Channel[];
  // The module that owns a connection (the owner's words name the connection they came in on).
  moduleOf(connection: string): string | undefined;
  // A core setting's live value (`channels`, `notify_fyi`, `timezone`).
  setting(key: string): unknown;
  systemWrite: SystemWrite;
  systemResume: SystemResume;
  // May a phone's Approve and Reject decide a write on this connection (the owner's Phone approvals setting)?
  phoneDecides(tx: Tx, call: { connection: string; tool: string }): Promise<boolean>;
  // The Board's address, which a notice's links to Board pages carry in a channel.
  board?: string;
  now?: () => Date;
  clock?: DueClock;
  // Re-checks a held notice before the digest sends it (`upgradeProblems`); absent, each held row goes as recorded.
  review?: HeldReview;
};

// An ask's notice is the question the task waits on: its source names that wait.
const REQUESTER = "core:requester:";
const OWNER_WAIT = "core:owner-wait:";
const DEDUPE_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const UNPAIRED_PER_MINUTE = 5;
// Longer than any channel's send can take, so a pass that still holds its notice is never taken for dead.
// Longer than the executor's 10-minute plan deadline, so a live send is never taken for a dead pass's.
const LEASE_MS = 12 * 60_000;
const BACKOFF_MS = { firstMs: 60_000, maxMs: 30 * 60_000 };
const RECENT_DAYS = 14;
const IN_FLIGHT_MS = 15_000;
// Channels clear "typing…" after about 5 s.
const TYPING_MS = 4_500;
// A run that outlives this shows no more "typing…".
const TYPING_CAP_MS = 2 * 3_600_000;
// A notice still queued after this has outlived the moment it was written for (a channel or the board was down): it is
// re-checked before it is sent.
const STALE_MS = 2 * 3_600_000;
const BATCH = 100;
// The digest: once a day at this owner-local hour, a line per notice, in messages that each fit the smallest channel
// whole (a push payload: DIGEST_BYTES as a JSON string, under the push channel's clip), so no line is ever cut off.
const DIGEST_HOUR = 9;
const DIGEST_BYTES = 2_200;
const LINE_MAX = 300;
// How far a line runs on to keep a link whole: with its task's link it still fits a message.
const LINE_LINK_MAX = 1_500;
/** The kinds that wait for the digest; a decision, an alert and a scheduled report go at once. */
const ROUTINE: readonly NoticeKind[] = ["done", "info"];

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const Row = z.object({ id: z.string(), source: z.string(), kind: z.enum(NOTICE_KINDS), prefer: z.string().nullable(), text: z.string(), task_id: z.string().nullable(), questions: z.array(z.string()).nullable(), channels: z.array(z.string()), channel: z.string().nullable(), to_channel: z.string().nullable(), to_thread: z.string().nullable(), to_entry: z.string().nullable(), at: z.number(), attempts: z.number(), decision_id: z.string().nullable(), subject: z.string().nullable(), created_at: z.date() });
const Viewed = z.object({ write_id: z.string(), digest: z.string(), open: z.boolean(), connection: z.string(), tool: z.string(), args: z.unknown(), rendered: z.unknown(), account: z.string().nullable(), reason: z.string().nullable() });

const Cursor = z.coerce.bigint();

/** The order to try: the channel the owner last wrote from, then the owner's channel setting among the connected channels
 *  (a saved name for no installed module falls back to every channel, in the modules' declared order); silent ones go
 *  last for what needs the owner now. An explicit empty setting tries none. */
export function channelOrder<C extends Channel>(setting: unknown, connected: C[], kind: NoticeKind, last?: string | null): C[] {
  const modules = connected.map((c) => c.module);
  const saved = z.array(z.string()).safeParse(setting);
  let listed: string[];
  if (!saved.success) listed = modules;
  else if (saved.data.length === 0) listed = [];
  else {
    const installed = saved.data.filter((m) => modules.includes(m));
    listed = installed.length > 0 ? installed : modules;
  }
  const order = last && listed.includes(last) ? [last, ...listed.filter((m) => m !== last)] : listed;
  const to = order.flatMap((m) => connected.filter((c) => c.module === m));
  return kind === "decision" || kind === "alert" ? [...to.filter((c) => !c.silent), ...to.filter((c) => c.silent)] : to;
}

/** The connection tool a notice's entry names (`slack:app:A0123` → `slack_app.send_notice`), or undefined when the module
 *  names none for that entry (the kernel's own send then). `*` matches the longest prefix a source names (`slack:app:*`). */
function entryTool(c: Channel, entry: string): { connection: string; tool: string } | undefined {
  const by = c.byEntry ?? {};
  const name = Object.hasOwn(by, entry) ? entry : Object.keys(by).filter((k) => k.endsWith("*") && entry.startsWith(k.slice(0, -1))).sort((a, b) => b.length - a.length)[0];
  const ref = name === undefined ? undefined : by[name];
  if (!ref) return undefined;
  const dot = ref.indexOf(".");
  return dot > 0 ? { connection: ref.slice(0, dot), tool: ref.slice(dot + 1) } : { connection: c.connection, tool: ref };
}

/** A reply's channel first, whenever it is a channel at all (even one the owner's setting leaves out: the owner asked
 *  there); the rest keep their order. */
const promote = (order: string[], prefer: string | null, channels: Channel[]) =>
  prefer && channels.some((c) => c.module === prefer) ? [prefer, ...order.filter((m) => m !== prefer)] : order;

/** A `recentNotices` cursor: a notice's creation in microseconds and its id. */
export const NOTICE_CURSOR = /^(\d{1,17}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** What the owner was told in the last 14 days (`core__notify_recent`), newest first; `before` is an earlier row's
 *  `cursor` (its exact microsecond and id, so a page boundary inside one millisecond skips nothing). */
export async function recentNotices(tx: Tx, ws: WorkspaceId, now: Date, limit: number, before?: string): Promise<{ cursor: string; notice: { at: string; kind: string; text: string; task?: string; state: string; channel?: string } }[]> {
  const [us = null, id = null] = before?.match(NOTICE_CURSOR)?.slice(1) ?? [];
  if (before !== undefined && us === null) throw new Error("before is the more_before of an earlier page");
  const { rows } = await tx.query(
    `select (extract(epoch from created_at) * 1000000)::bigint::text as us, id, created_at, kind, text, task_id, state, channel from core.notices
      where workspace_id = $1 and created_at > $2 and ($4::bigint is null or ((extract(epoch from created_at) * 1000000)::bigint, id) < ($4::bigint, $5::uuid))
        and state in ('queued', 'delivered', 'unknown', 'digest', 'digested', 'muted')
      order by created_at desc, id desc limit $3`,
    [ws, new Date(now.getTime() - RECENT_DAYS * 86_400_000), limit, us, id],
  );
  return rows.map((r) => ({
    cursor: `${String(r.us)}:${String(r.id)}`,
    notice: { at: new Date(String(r.created_at)).toISOString(), kind: String(r.kind), text: String(r.text), ...(r.task_id ? { task: String(r.task_id) } : {}), state: String(r.state), ...(r.channel ? { channel: String(r.channel) } : {}) },
  }));
}

const jsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2;

/**
 * Records the owner's own board task as the page for a connection outage: the task is the work they already have, so a
 * later producer's request about the same connection is refused as already told, with no second message on a channel.
 * `source` is the filing's stable key, so a replay records nothing new.
 */
export async function recordBoardPage(tx: Tx, ws: WorkspaceId, o: { source: string; task: TaskId; text: string; subject: string }): Promise<void> {
  const dedupe = sha256(`${o.task}\nkey:board:${o.subject}`);
  await tx.query(
    `insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state, channels, subject)
     values ($1, $2, $3, 'alert', $4, $5, 'delivered', '{}', $6) on conflict (workspace_id, source) do nothing`,
    [ws, o.source, o.task, o.text, dedupe, o.subject],
  );
}

export function createNotices(d: Deps) {
  const now = d.now ?? (() => new Date());
  const channelsNow = () => liveChannels(d.store.pool, d.ws, d.channels());

  // One notice's columns, set by id (the column names are this module's own).
  const setNotice = (id: string, cols: Record<string, unknown>) => {
    const names = Object.keys(cols);
    return d.store.pool.query(`update core.notices set ${names.map((k, i) => `${k} = $${i + 3}`).join(", ")} where workspace_id = $1 and id = $2`, [d.ws, id, ...names.map((k) => cols[k])]);
  };

  // Records a notice once per source: queued for delivery, held for the digest (routine), muted (an info notice while the owner
  // mutes them) or a duplicate (the same key on the same task, by default the same words, within 10 minutes).
  async function record(tx: Tx, n: Notice, last: string | null, all: Channel[]): Promise<void> {
    // Within one task: the same key (or, without one, the same words) on another task is a different notice.
    const key = sha256(`${n.task ?? ""}\n${n.dedupe_key === undefined ? `text:${n.text}` : `key:${n.dedupe_key}`}`);
    // One writer per key at a time, so two notices with the same words can't both pass the dedupe.
    await lockNotice(tx, d.ws, key);
    // A held-back reply notice is stale once its task is closed: one whose event reached intake after the close starts hidden.
    const closedAsk = n.source.startsWith("core:ask:") && n.task !== undefined && !(await tx.query(`select 1 from core.tasks where workspace_id = $1 and id = $2 and ${OPEN_TASK()} for share`, [d.ws, n.task])).rowCount;
    // A notice with one-tap answers asks the owner something: muting news never hides it.
    const muted = n.kind === "info" && !n.questions && d.setting("notify_fyi") === "mute";
    // A notice with options waits for no digest: the owner is asked something.
    const routine = ROUTINE.includes(n.kind) && !n.questions;
    // Words still held for the digest don't stand in for a notice that goes now: nothing has reached the owner yet.
    const seen = routine ? ["queued", "delivered", "unknown", "digest", "digested"] : ["queued", "delivered", "unknown"];
    const dup = !muted && (await tx.query("select 1 from core.notices where workspace_id = $1 and dedupe_key = $2 and state = any($3::text[]) and created_at > $4", [d.ws, key, seen, new Date(now().getTime() - DEDUPE_MS)])).rowCount !== 0;
    const state = closedAsk ? "duplicate" : muted ? "muted" : dup ? "duplicate" : routine ? "digest" : "queued";
    // A reply goes first to the channel it answers, in every round, not to wherever the owner wrote last.
    const prefer = (n.via ? d.moduleOf(n.via) : undefined) ?? null;
    const order = promote(channelOrder(d.setting("channels"), all, n.kind, last).map((c) => c.module), prefer, all);
    await tx.query(
      `insert into core.notices (workspace_id, source, task_id, kind, text, questions, dedupe_key, state, channels, prefer, decision_id, to_channel, to_thread, to_entry, subject, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) on conflict (workspace_id, source) do nothing`,
      [d.ws, n.source, n.task ?? null, n.kind, n.text, n.questions ? JSON.stringify(n.questions) : null, key, state, order, prefer, n.decision ?? null, n.channel ?? null, n.thread ?? null, n.entry ?? null, n.subject ?? null, n.at],
    );
  }

  // A channel's own small sends the log asks for, each once (keyed by its event): "typing…" when a chat run starts on
  // the owner's word from that connection, and the private line for a chat that isn't the owner's. They go one at a
  // time on their own path after the intake commits, never holding up the notice queue; a failure is logged and never
  // retried (both are cosmetic).
  type Chore = { connection: string; tool: string; args: Record<string, unknown>; run: string; chat?: string; attempt?: string };
  function choresOf(rows: { kind: string; source: string; sourceId: string; actor: { kind: string; connection?: string }; body: unknown }[], all: Channel[]): Chore[] {
    return rows.flatMap((e): Chore[] => {
      const body = isMap(e.body) ? e.body : {};
      if (e.kind === "chat.working" && e.source === "core") {
        const c = all.find((x) => x.connection === body.connection && x.typing);
        return c?.typing ? [{ connection: c.connection, tool: c.typing, args: {}, run: `typing:${e.sourceId}`, attempt: e.sourceId.slice("chat.working:".length) }] : [];
      }
      if (e.kind === "unpaired" && e.actor.kind === "connector" && typeof body.resource === "string") {
        const c = all.find((x) => x.connection === e.actor.connection && x.unpaired);
        return c?.unpaired ? [{ connection: c.connection, tool: c.unpaired, args: { chat_id: body.resource }, run: `unpaired:${e.source}:${e.sourceId}`, chat: body.resource }] : [];
      }
      return [];
    });
  }
  // The private line goes to a chat once an hour, and to a few chats a minute per connection, in this kernel's memory.
  const told = new Map<string, number>();
  const recent = new Map<string, number[]>();
  const allowUnpaired = (connection: string, chat: string, at: number): boolean => {
    for (const [k, t] of told) if (at - t >= HOUR_MS) told.delete(k);
    const last = (recent.get(connection) ?? []).filter((t) => at - t < MINUTE_MS);
    if (told.has(`${connection}\n${chat}`) || last.length >= UNPAIRED_PER_MINUTE) return false;
    told.set(`${connection}\n${chat}`, at);
    recent.set(connection, [...last, at]);
    return true;
  };
  // "typing…" is shown by the channel for a few seconds: while the chat run's attempt is live and not waiting on the owner,
  // it is sent again on a timer of its own (a send is never on the intake's path), until the run ends or the cap. A send
  // that fails ends it (cosmetic, not retried).
  const typing = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;
  const keepTyping = (c: Chore) => {
    const attempt = c.attempt;
    if (!attempt || typing.has(attempt)) return;
    const every = TYPING_MS;
    const ticks = Math.floor(TYPING_CAP_MS / every);
    const later = (n: number) => {
      const t = setTimeout(() => void tick(n), every);
      t.unref();
      typing.set(attempt, t);
    };
    const tick = async (n: number): Promise<void> => {
      typing.delete(attempt);
      if (closed || n > ticks) return;
      const live = await d.store.pool.query("select waiting is not null as waiting from core.attempts where workspace_id = $1 and id = $2 and state = 'running'", [d.ws, attempt]).catch(() => undefined);
      if (!live?.rowCount || closed) return;
      // Waiting on the owner or a timer shows nothing, but the run may resume: keep checking.
      if (live.rows[0]?.waiting) return later(n + 1);
      const run = `${c.run}:${n}`;
      const r = await d.systemWrite(d.ws, { connection: c.connection, tool: c.tool, args: c.args, run, name: "send", claim: run }).catch(() => undefined);
      if (r?.kind !== "ok") return log("error", "notify", `${c.connection} ${c.tool} (${run}) did not go`);
      if (!closed) later(n + 1);
    };
    later(1);
  };
  let chores: Promise<void> = Promise.resolve();
  const sendChores = (list: Chore[]) => {
    chores = chores.then(async () => {
      for (const c of list) {
        const r = await d.systemWrite(d.ws, { connection: c.connection, tool: c.tool, args: c.args, run: c.run, name: "send", claim: c.run }).catch((err: unknown) => ({ kind: "failed" as const, error: String(err) }));
        if (r.kind !== "ok") log("error", "notify", `${c.connection} ${c.tool} (${c.run}) did not go: ${JSON.stringify(r).slice(0, 300)}`);
        else keepTyping(c);
      }
    });
  };

  // Follows the log from its own cursor, in the cursor's transaction: each `notice.owner` event becomes a notice, and
  // each message from the owner (attested by its connection) marks the channel module they last wrote from.
  async function intake(): Promise<boolean> {
    const found: Chore[] = [];
    const more = await d.store.tx(async (tx) => {
      await tx.query("insert into core.notice_cursor (workspace_id) values ($1) on conflict do nothing", [d.ws]);
      const locked = await tx.query("select position, last_channel from core.notice_cursor where workspace_id = $1 for update skip locked", [d.ws]);
      if (!locked.rowCount) return false;
      let last: string | null = typeof locked.rows[0]?.last_channel === "string" ? locked.rows[0].last_channel : null;
      const { rows, gap, prunedThrough } = await read(tx, d.ws, Cursor.parse(locked.rows[0]?.position), { limit: BATCH });
      // Every channel is kept in the notice's order, connected now or not: one that comes back later still gets it.
      const all = await channelsNow();
      found.push(...choresOf(rows, all));
      if (gap) log("error", "notify", `events up to ${prunedThrough} were pruned before the notice intake read them`);
      for (const e of rows) {
        if (e.actor.kind === "connector" && e.actor.attestedOwner) last = d.moduleOf(e.actor.connection) ?? last;
        // Only `recordNotice` writes this kind (the event log refuses it from anything else), so every one is a notice.
        if (e.kind !== NOTICE_EVENT) continue;
        const b = OwnerNotice.safeParse(e.body);
        if (!b.success) log("error", "notify", `event ${e.position} (${e.source}) is not a notice`, b.error);
        // Keyed by the id the recorder gave it, so the notice is the same one however often it was handed over.
        else {
          // Only the kernel's own notice names a decision to answer: from anything else the field is dropped.
          const { decision, ...said } = b.data;
          await record(tx, { ...said, ...(decision && e.source === "core" ? { decision } : {}), source: `${e.source}:${e.sourceId}`, at: e.at, ...(e.taskId ? { task: e.taskId } : {}) }, last, all);
        }
      }
      const end = rows.at(-1)?.position;
      const to = end !== undefined && end > prunedThrough ? end : gap ? prunedThrough : end;
      if (to !== undefined) await tx.query("update core.notice_cursor set position = $2, last_channel = $3 where workspace_id = $1", [d.ws, to.toString(), last]);
      return rows.length === BATCH;
    });
    // Only what a committed intake read.
    const at = now().getTime();
    const go = found.filter((c) => c.chat === undefined || allowUnpaired(c.connection, c.chat, at));
    if (go.length) sendChores(go);
    return more;
  }

  // Once a day at 9:00 owner-local, the routine notices held since the last digest go as one or more digest notices
  // through the ordinary queue; the held rows become `digested` in the same transaction, so each is in one digest.
  const today = () => ownerClock(zoneOr(d.setting("timezone")), now());
  const digestDue: DueRows = (bind) => {
    const local = today();
    if (local.hour < DIGEST_HOUR) return undefined;
    // While no channel can reach the owner the held rows wait, and are re-checked when one can: one catch-up, not one a day.
    const all = d.channels();
    const reached = all.length ? ` and exists (select 1 from ${CHANNELS(bind(d.ws), bind(JSON.stringify(channelOrder(d.setting("channels"), all, "report"))))} where ${REACHES})` : "";
    return `select 1 from core.notice_cursor where workspace_id = ${bind(d.ws)} and digest_date is distinct from ${bind(local.date)}${reached}`;
  };
  async function digest(): Promise<void> {
    const local = today();
    // Midnight passed since the check: the new day's digest waits for its hour.
    if (local.hour < DIGEST_HOUR) return;
    await d.store.tx(async (tx) => {
      const c = await tx.query("select digest_date, last_channel from core.notice_cursor where workspace_id = $1 for update", [d.ws]);
      if (!c.rowCount || c.rows[0]?.digest_date === local.date) return;
      const all = await tx.query("select n.id, n.source, n.text, n.dedupe_key, n.subject, t.number as task from core.notices n left join core.tasks t on t.id = n.task_id where n.workspace_id = $1 and n.state = 'digest' order by n.created_at, n.id for update of n", [d.ws]);
      // One line per notice key: a later line with the same key replaces the earlier (a brief's "updated" is the "ready" line's
      // successor), and a key the owner was already told another way (delivered, or on its way, as an alert) is not told again.
      const rows = all.rows.map((r) => z.object({ id: z.string(), source: z.string(), text: z.string(), dedupe_key: z.string(), subject: z.string().nullable(), task: z.coerce.number().nullable() }).parse(r));
      // Told: a notice of the same key sent or queued at or after the held line, so a recovery after an alert is still news; or
      // an alert or decision delivered about the same subject (a connection's need), from a day before the line on.
      const told = new Set(
        (
          await tx.query(
            `select distinct h.id from core.notices h join core.notices n on n.workspace_id = h.workspace_id and n.dedupe_key = h.dedupe_key and n.id <> h.id
              where h.workspace_id = $1 and h.id = any($2::uuid[]) and n.state in ('queued', 'delivered', 'unknown') and n.created_at >= h.created_at and n.created_at > $3
             union select h.id from core.notices h join core.notices a on a.workspace_id = h.workspace_id and a.subject = h.subject
              where h.workspace_id = $1 and h.id = any($2::uuid[]) and a.kind not in ('done', 'info') and a.state = 'delivered' and a.created_at > h.created_at - interval '1 day'`,
            [d.ws, rows.map((r) => r.id), new Date(now().getTime() - RECENT_DAYS * 86_400_000)],
          )
        ).rows.map((r) => String(r.id)),
      );
      const newest = new Map(rows.map((r) => [r.dedupe_key, r.id]));
      let kept = rows.filter((r) => !told.has(r.id) && newest.get(r.dedupe_key) === r.id);
      // A held notice whose content can go stale before the flush is re-checked here, not only when it was recorded: what no
      // longer stands is dropped, and what remains is rewritten before it becomes a line.
      const review = d.review;
      const rebuilt = new Map<string, string>();
      if (review) {
        const gone: string[] = [];
        for (const r of kept) {
          const v = await review({ subject: r.subject, source: r.source, text: r.text }, { id: r.id, stale: false });
          if (v === undefined) continue;
          if ("drop" in v) gone.push(r.id);
          else {
            rebuilt.set(r.id, v.text);
            await tx.query("update core.notices set text = $3 where workspace_id = $1 and id = $2", [d.ws, r.id, v.text]);
          }
        }
        if (gone.length) kept = kept.filter((r) => !gone.includes(r.id));
      }
      const dropped = rows.filter((r) => !kept.includes(r));
      if (dropped.length) await tx.query("update core.notices set state = 'duplicate' where workspace_id = $1 and id = any($2::uuid[])", [d.ws, dropped.map((r) => r.id)]);
      // A line cut short links its task, where the whole text is. The address goes in before the lines are packed by size.
      const lines = kept.map((r) => {
        const whole = (rebuilt.get(r.id) ?? r.text).replace(/\s+/g, " ").trim();
        const line = clipMarkdown(whole, LINE_MAX, LINE_LINK_MAX);
        return boardLinks(`- ${line}${line !== whole && r.task !== null ? ` [Open](#/t/${taskIdentifier(r.task)})` : ""}`, d.board);
      });
      const owed = await stillWaiting(tx, d.ws, now());
      if (owed) lines.push(`- ${owed}`);
      const failing = await failedRuns(tx, d.ws, now());
      if (failing) lines.push(`- ${failing}`);
      const batches: string[][] = [];
      for (const l of lines) {
        const b = batches.at(-1);
        if (b && jsonBytes([...b, l].join("\n")) <= DIGEST_BYTES) b.push(l);
        else batches.push([l]);
      }
      const last = typeof c.rows[0]?.last_channel === "string" ? c.rows[0].last_channel : null;
      const order = channelOrder(d.setting("channels"), await channelsNow(), "report", last).map((ch) => ch.module);
      for (const [i, b] of batches.entries()) {
        const head = `Digest${batches.length > 1 ? ` (${i + 1}/${batches.length})` : ""}: ${b.length} update${b.length > 1 ? "s" : ""}`;
        await tx.query(
          `insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, channels) values ($1, $2, 'report', $3, $2, 'queued', $4) on conflict (workspace_id, source) do nothing`,
          [d.ws, `digest:${local.date}:${i}`, `${head}\n\n${b.join("\n")}`, order],
        );
      }
      if (kept.length) await tx.query("update core.notices set state = 'digested' where workspace_id = $1 and id = any($2::uuid[])", [d.ws, kept.map((r) => r.id)]);
      await tx.query("update core.notice_cursor set digest_date = $2 where workspace_id = $1", [d.ws, local.date]);
    });
  }

  /**
 * "Still waiting on you", computed from the rows now: what the owner alone can move that agent work waits on (their tasks an agent's
 * work is blocked on, and asks to them). An agent's reply wait is not the owner's, nor is a chat carried over from the retired product. Undefined when there is none.
 */
async function stillWaiting(tx: Tx, ws: WorkspaceId, at: Date): Promise<string | undefined> {
  const { rows } = await tx.query(
    // An owner task's wait began when the first agent task blocked on it (else when it was last touched), an ask's when it was asked.
    `select count(*) as n, min(coalesce((select min(b.since) from core.task_blockers b where b.workspace_id = t.workspace_id and b.blocker_id = t.id), t.updated_at)) as since from core.tasks t
     where t.workspace_id = $1 and (
       (t.assignee_user_id in (select id from core.users where workspace_id = $1 and role = 'owner') and ${OPEN_TASK("t")} and ${blocksAgentWork("t")})
       or (t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'owner'
         and t.waiting_on->>'wait' is distinct from 'import:chat'))`,
    [ws],
  );
  const n = Number(rows[0]?.n ?? 0);
  const since = rows[0]?.since;
  if (!n || !(since instanceof Date)) return undefined;
  const days = Math.max(0, Math.floor((at.getTime() - since.getTime()) / 86_400_000));
  return `Still waiting on you: ${n} item${n === 1 ? "" : "s"}, the oldest for ${days} day${days === 1 ? "" : "s"}.`;
}

// How many runs, and what share of those that ended, must fail in a day before the digest says so.
const FAILED_RUNS = 5;
const FAILED_SHARE = 1 / 3;

const EndedRuns = z.array(z.object({ state: z.string(), code: z.string().nullable(), meant: z.boolean(), outcome: z.string().nullable(), status: z.number().nullable(), provider: z.string().nullable(), n: z.number().int() }));

/** The day's failed runs and their most common cause, when enough of them failed to tell the owner. A stop someone meant is no failure. */
async function failedRuns(tx: Tx, ws: WorkspaceId, at: Date): Promise<string | undefined> {
  const { rows } = await tx.query(
    `select a.state, a.outcome->>'code' as code, (a.why is not distinct from 'stopped by the owner' or starts_with(coalesce(a.why, ''), $4)) as meant, lc.outcome, lc.http_status as status, lc.provider, count(*)::int as n
       from core.attempts a
       left join lateral (select s.outcome, s.http_status, s.provider from core.spend s where s.workspace_id = a.workspace_id and s.attempt_id = a.id and s.outcome is not null
                           order by s.at desc limit 1) lc on true
      where a.workspace_id = $1 and a.ended_at > $2 and a.ended_at <= $3 and not ${RETRIED("a")}
      group by 1, 2, 3, 4, 5, 6`,
    [ws, new Date(at.getTime() - 86_400_000), at, CAP_REFUSAL],
  );
  let ended = 0;
  let failed = 0;
  const causes = new Map<RunCause, number>();
  for (const { n, code, ...r } of EndedRuns.parse(rows)) {
    ended += n;
    if (r.meant || (code !== null && (code === "stopped" || NOT_A_DEFECT.has(code)))) continue;
    const cause = runCause(code, r.state, { outcome: r.outcome, status: r.status, provider: r.provider });
    if (!cause) continue;
    failed += n;
    causes.set(cause, (causes.get(cause) ?? 0) + n);
  }
  if (failed < FAILED_RUNS || failed < ended * FAILED_SHARE) return undefined;
  const [top] = [...causes].sort((a, b) => b[1] - a[1]);
  // "other" names no reason, so it is left unsaid.
  const reason = top && top[0] !== "other" ? ` The most common reason: ${RUN_CAUSE_SAYS[top[0]]}.` : "";
  return `${failed} of ${ended} runs failed in the last day.${reason}`;
}

// A decision notice as a channel gets it: the request read in whole (or a pointer to the Board), the card's address, and,
  // while the owner can still make it from a notification and Phone approvals cover it, the id and digest a tap binds to.
  async function decisionView(id: string | null, summary: string, connection: string): Promise<{ text: string; decision: { write: string; id?: string; digest?: string; pending?: number; before?: number } } | undefined> {
    if (!id) return undefined;
    return d.store.tx(async (tx) => {
      const { rows } = await tx.query(
        `select x.write_id, x.digest, x.state = 'pending' and x.expires_at > now() as open, w.connection, w.tool, w.args, w.rendered, w.account,
         (select e.body->>'reason' from events.log e where e.workspace_id = x.workspace_id and e.source = 'core' and e.source_id = 'decision.opened:' || x.id::text) as reason from core.decisions x
         join core.writes w on w.workspace_id = x.workspace_id and w.id = x.write_id where x.workspace_id = $1 and x.id = $2`,
        [d.ws, id],
      );
      const r = Viewed.safeParse(rows[0]);
      if (!r.success) return undefined;
      const view = decisionText(summary, r.data);
      const answerable = view.whole && r.data.open && (await d.phoneDecides(tx, r.data));
      // How many decisions wait on this channel with this one (the others' notifications were delivered here): a channel with
      // buttons offers to decide them together.
      let pending = 1;
      if (answerable) {
        const others = await tx.query(
          `select distinct x.id, w.connection, w.tool from core.decisions x join core.writes w on w.workspace_id = x.workspace_id and w.id = x.write_id
           join core.notices n on n.workspace_id = x.workspace_id and n.decision_id = x.id join core.writes nw on nw.workspace_id = n.workspace_id and nw.id = n.write_id and nw.connection = $3 and nw.state = 'delivered'
           where x.workspace_id = $1 and x.state = 'pending' and x.expires_at > now() and x.id <> $2`,
          [d.ws, id, connection],
        );
        // Only what a button here can decide: covered by Phone approvals and shown whole in its own notification.
        for (const o of others.rows) if ((await d.phoneDecides(tx, { connection: String(o.connection), tool: String(o.tool) })) && (await shownTexts(tx, d.ws, String(o.id))).some((v) => v.whole)) pending++;
      }
      return { text: view.text, decision: { write: r.data.write_id, ...(answerable ? { id, digest: r.data.digest, ...(pending > 1 ? { pending, before: Date.now() } : {}) } : {}) } };
    });
  }

  // A module's question as a channel gets it: with its buttons where the owner lets a notification decide (Phone approvals,
  // `push_decide`), else with where to answer. A channel that knows no questions (no `settle`) draws Markdown, so it gets the
  // module's own words and never the quoted ones.
  async function questionView(q: OwnerQuestionRow, c: Channel): Promise<{ text: string; page: string; question?: ReturnType<typeof asked> }> {
    const page = await chatPage(q);
    const answer = `Answer on the Board${d.board ? `: ${d.board}/${page}` : ""}`;
    if (!c.settle) return { text: `${q.text}\n\n${q.quote === null ? "" : "What it quotes is on the Board. "}${answer}`, page };
    const buttons = await d.store.tx((tx) => d.phoneDecides(tx, { connection: q.module, tool: "question" }));
    return buttons ? { text: questionText(q), page, question: asked(q) } : { text: `${questionText(q)}\n\n${answer}`, page, question: { ...asked(q), options: [] } };
  }
  // The Board's address of the chat a question is asked in.
  const chatPage = async (q: OwnerQuestionRow): Promise<string> => {
    const { rows } = await d.store.pool.query("select g.key from core.tasks t join core.agents g on g.workspace_id = t.workspace_id and g.id = t.chat_agent where t.workspace_id = $1 and t.id = $2", [d.ws, q.task_id]);
    return rows[0] ? `#/agents/t/${String(rows[0].key)}/c/${q.task_id}` : "#/";
  };
  // `options`: its buttons. `quote`: where the quoted words are in its text, so a channel can show them as text that links to nothing.
  const asked = (q: OwnerQuestionRow) => ({ id: q.id, options: q.options, ...(q.quote === null ? {} : { quote: { offset: q.text.length + 2, length: questionText(q).length - q.text.length - 2 } }) });

  // The message that asked a question says how it ended, where its channel can (`settle`): its buttons go with it. A send that
  // fails is tried again after as long as it has been since the end, for a day; a tap on the old buttons is refused either way.
  const questionsEnded: DueRows = (bind) => `select q.id, extract(epoch from coalesce(q.settle_after, q.ended_at)) as due, n.channel, w.outcome from core.owner_questions q
         join core.notices n on n.workspace_id = q.workspace_id and n.source = ${bind(QUESTION)} || q.id::text left join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id
        where q.workspace_id = ${bind(d.ws)} and q.state <> 'open' and q.settled_at is null and n.state = 'delivered'
          and q.ended_at > now() - interval '1 day' and coalesce(q.settle_after, q.ended_at) <= now()`;
  async function settleQuestions(rows: Record<string, unknown>[]): Promise<void> {
    const by = new Map((await channelsNow()).map((c) => [c.module, c]));
    for (const r of rows) {
      const q = await loadQuestion(d.store.pool, d.ws, String(r.id));
      const c = by.get(String(r.channel));
      if (q && c?.settle) {
        const run = `question-ended:${q.id}:${String(r.due)}`;
        const sent = await d.systemWrite(d.ws, { connection: c.connection, tool: c.settle, args: { text: questionText(q), ended: endedText(q), page: await chatPage(q), sent: r.outcome, question: asked(q) }, run, name: "send", claim: run });
        if (sent.kind !== "ok" && sent.kind !== "unknown") {
          log("error", "notify", `${c.connection} ${c.settle} (${run}) did not go: ${JSON.stringify(sent).slice(0, 300)}`);
          await d.store.pool.query("update core.owner_questions set settle_after = now() + greatest(now() - ended_at, interval '1 minute') where workspace_id = $1 and id = $2", [d.ws, r.id]);
          continue;
        }
      }
      await d.store.pool.query("update core.owner_questions set settled_at = now() where workspace_id = $1 and id = $2", [d.ws, r.id]);
    }
  }

  // A notice that waited out its moment (an outage held it) is settled by what is true now, one rule for every kind: a decision
  // or a question goes only while it is still open; an alert goes unless the same re-check as a held notice's says it no
  // longer stands (its text rebuilt if it changed); news (a report, a done, an info) goes into the next digest instead of a
  // burst. With no channel that can reach the owner, an alert waits for that digest too. Returns true when it was settled here
  // (dropped or held), false when it goes now.
  async function stale(n: z.infer<typeof Row>, reachable: boolean): Promise<boolean> {
    const settle = async (state: "duplicate" | "digest") => {
      await d.store.pool.query("update core.notices set state = $3 where workspace_id = $1 and id = $2 and state = 'queued'", [d.ws, n.id, state]);
      return true;
    };
    // A notice with one-tap answers asks something whatever its kind: it goes only while still open.
    if (n.kind === "decision" || n.questions) return (await stillOpen(n)) ? false : settle("duplicate");
    // A digest is the catch-up itself (one message a day), and a reply is the answer to what the owner asked: both go.
    if (n.source.startsWith("digest:") || n.kind === "reply") return false;
    if (n.kind !== "alert") return settle("digest");
    const v = await d.review?.({ subject: n.subject, source: n.source, text: n.text }, { id: n.id, stale: true });
    if (v && "drop" in v) return settle("duplicate");
    if (v) {
      n.text = v.text;
      await setNotice(n.id, { text: v.text });
    }
    return reachable ? false : settle("digest");
  }

  // Is what a decision notice asks still open: its decision pending, its question still what the task waits on, its owner-wait
  // still blocking agent work. A question tied to none of these is never judged closed.
  async function stillOpen(n: z.infer<typeof Row>): Promise<boolean> {
    const q = async (sql: string, args: unknown[]) => (await d.store.pool.query(sql, [d.ws, ...args])).rowCount !== 0;
    if (n.decision_id) return q("select 1 from core.decisions where workspace_id = $1 and id = $2 and state = 'pending' and expires_at > now()", [n.decision_id]);
    if (!n.task_id) return true;
    if (n.source.startsWith(REQUESTER)) return q("select 1 from core.tasks where workspace_id = $1 and id = $2 and status = 'waiting_owner' and waiting_on->>'wait' = $3", [n.task_id, n.source.slice(REQUESTER.length)]);
    // The owner's task an agent's work was blocked on: still theirs, open and blocking.
    if (n.source.startsWith(OWNER_WAIT)) return q(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and t.assignee_user_id in (select id from core.users where workspace_id = $1 and role = 'owner') and ${OPEN_TASK("t")} and ${blocksAgentWork("t")}`, [n.task_id]);
    // Any other question isn't tied to its task's state (the agent may have finished): it goes.
    return true;
  }

  // One notice: from its current channel on. A try already filed (a pass that died) is settled as it stands first,
  // before anything about the channel is looked at again, so it is never rendered or sent a second time.
  async function attempt(row: z.infer<typeof Row>): Promise<void> {
    const by = new Map((await channelsNow()).map((c) => [c.module, c]));
    // A round no try has started in takes the channels as they are now (one installed or reordered since counts);
    // once a try is filed the round keeps its order, so that try is settled before any other channel is tried.
    let n = row;
    if (n.at === 0 && n.channel === null && n.attempts > 0) {
      const last = (await d.store.pool.query("select last_channel from core.notice_cursor where workspace_id = $1", [d.ws])).rows[0]?.last_channel;
      const channels = promote(channelOrder(d.setting("channels"), [...by.values()], n.kind, typeof last === "string" ? last : null).map((c) => c.module), n.prefer, [...by.values()]);
      await setNotice(n.id, { channels });
      n = { ...n, channels };
    }
    // A notice whose round has not started and that waited past STALE_MS is re-checked first, once per round start.
    if (n.at === 0 && n.channel === null && now().getTime() - n.created_at.getTime() > STALE_MS && (await stale(n, n.channels.some((m) => by.get(m)?.reaches === true)))) return;
    // A question that is no longer open (or whose row is gone) is never asked: its notice ends here, whatever channels there are.
    const asks = n.source.startsWith(QUESTION);
    const live = async () => {
      const q = await loadQuestion(d.store.pool, d.ws, n.source.slice(QUESTION.length));
      return q?.state === "open" && q.expires_at > now() ? q : undefined;
    };
    if (asks && !n.channels.length && !(await live())) return void (await setNotice(n.id, { state: "duplicate" }));
    for (let i = n.at; i < n.channels.length; i++) {
      const module = n.channels[i] ?? "";
      const run = `notice:${n.id}:${module}:${n.attempts}`;
      // The notice's lease is the claim: a pass that took it up after a crash settles the try the dead pass left.
      const claim = `notice:${n.id}`;
      let r = await d.systemResume(d.ws, { run, name: "send", claim });
      if (!r) {
        const question = asks ? await live() : undefined;
        if (asks && !question) return void (await setNotice(n.id, { state: "duplicate" }));
        const c = by.get(module);
        // A channel that can't reach the owner now is passed over on this round; a reply into the thread they asked in needs
        // only its connection.
        if (!c?.up || (!c.reaches && !(n.to_channel && n.to_thread && module === n.prefer))) continue;
        await setNotice(n.id, { at: i, channel: module });
        // A thread answered through the identity that received it: the notice's entry names another connection tool of this
        // module (`slack:app:<id>`: that app's bot, the only one in that DM). Its own account is pinned by the module's hook.
        const via = n.to_channel && n.to_thread && module === n.prefer && n.to_entry && c.byEntry ? entryTool(c, n.to_entry) : undefined;
        const send = via ?? { connection: c.connection, tool: c.tool };
        const view = question ? await questionView(question, c) : await decisionView(n.decision_id, n.text, send.connection);
        // Where the owner asked, in a thread, the chat and the thread root go to that channel's send, so a reply lands in
        // the thread it answers. Another channel gets the words alone.
        const to = n.to_channel && n.to_thread && module === n.prefer ? { channel: n.to_channel, thread: n.to_thread, ...(n.to_entry ? { entry: n.to_entry } : {}) } : {};
        // A decision's words go as composed: a tap is checked against them.
        const args = { kind: n.kind, text: view?.text ?? boardLinks(n.text, d.board), ...(n.task_id ? { task: n.task_id } : {}), ...(n.source.startsWith(REQUESTER) ? { wait: n.source.slice(REQUESTER.length) } : {}), ...(n.questions ? { questions: n.questions } : {}), ...(view && "decision" in view ? { decision: view.decision } : {}), ...(view && "page" in view ? { page: view.page, ...(view.question ? { question: view.question } : {}) } : {}), ...to };
        r = await d.systemWrite(d.ws, { connection: send.connection, tool: send.tool, args, run, name: "send", claim });
      }
      const write = (await d.store.pool.query("select id from core.writes where workspace_id = $1 and origin->>'run' = $2", [d.ws, run])).rows[0]?.id ?? null;
      // The same try is still being sent (a kernel that died mid-send, until the write is old enough to reconcile): come
      // back to this very try later, never move on to the next channel.
      if (r.kind === "refused" && r.code === "in_flight") {
        await setNotice(n.id, { next_at: new Date(now().getTime() + IN_FLIGHT_MS) });
        return;
      }
      if (r.kind === "ok" || r.kind === "unknown") {
        await setNotice(n.id, { state: r.kind === "ok" ? "delivered" : "unknown", write_id: write });
        return;
      }
      await setNotice(n.id, { write_id: write });
    }
    // Every channel failed (or none is connected): the notice waits, 1 minute doubling to 30, and starts over.
    const wait = backoff(n.attempts, BACKOFF_MS);
    await d.store.pool.query("update core.notices set at = 0, channel = null, attempts = attempts + 1, next_at = $3 where workspace_id = $1 and id = $2 and state = 'queued'", [d.ws, n.id, new Date(now().getTime() + wait)]);
  }

  // Claims due notices one at a time under a lease, so a pass that died is picked up again once its lease runs out.
  async function deliver(): Promise<void> {
    for (;;) {
      const claimed = await d.store.tx(async (tx) => {
        const { rows } = await tx.query(
          `select id, source, kind, prefer, text, task_id, questions, channels, channel, to_channel, to_thread, to_entry, at, attempts, decision_id, subject, created_at from core.notices where workspace_id = $1 and state = 'queued' and next_at <= $2 order by next_at limit 1 for update skip locked`,
          [d.ws, now()],
        );
        if (!rows[0]) return undefined;
        await tx.query("update core.notices set next_at = $3 where workspace_id = $1 and id = $2", [d.ws, rows[0].id, new Date(now().getTime() + LEASE_MS)]);
        return Row.parse(rows[0]);
      });
      if (!claimed) return;
      await attempt(claimed);
    }
  }

  const steps: DueStep[] = [
    expireQuestions(d.store, d.ws),
    {
      name: "intake",
      due: (bind) => `select 1 from events.heads h left join core.notice_cursor c on c.workspace_id = h.workspace_id where h.workspace_id = ${bind(d.ws)} and (c.position is null or c.position < h.position)`,
      run: async () => {
        while (await intake());
      },
    },
    { name: "digest", due: digestDue, run: digest },
    { name: "delivery", due: (bind) => `select 1 from core.notices where workspace_id = ${bind(d.ws)} and state = 'queued' and next_at <= ${bind(now())} limit 1`, run: deliver },
    { name: "ended questions", due: questionsEnded, run: settleQuestions },
  ];
  let loop: ReturnType<DueClock["lane"]> | undefined;
  let listening: Promise<{ close(): Promise<void> }> | undefined;
  return {
    /**
     * One fixed test message through one channel alone, whatever the owner's order: the channel's own answer. Not a notice (it
     * is not recorded, queued or retried), so the owner sees at once whether that channel works.
     */
    async test(module: string): Promise<{ sent: boolean; off?: true; reason?: string }> {
      const c = (await channelsNow()).find((x) => x.module === module);
      if (!c) return { sent: false, off: true, reason: "that channel isn't installed" };
      if (!c.up) return { sent: false, off: true, reason: "it isn't connected yet" };
      const r = await d.systemWrite(d.ws, { connection: c.connection, tool: c.tool, args: { kind: "info", text: "A test from AidenHQ: this channel reaches you." }, run: `notice-test:${randomUUID()}`, name: "send" });
      if (r.kind === "ok") return { sent: true };
      if (r.kind === "unknown") return { sent: false, reason: "it may have been sent: check the channel before trying again" };
      return { sent: false, reason: r.kind === "refused" ? r.why : r.error };
    },
    /** Every installed notice transport and whether it can reach the owner now: the Board's set-up dot. */
    async ready(): Promise<{ module: string; up: boolean }[]> {
      return (await channelsNow()).map((c) => ({ module: c.module, up: c.reaches }));
    },
    /** Takes in every new notice and delivers every due one; resolves when the pass is done. */
    pass: async () => loop?.run(),
    start() {
      if (loop) return;
      const l = (d.clock ?? dueClock(d.store.pool)).lane("notify", steps);
      loop = l;
      listening = d.store.listen("events", { notify: l.kick, reconnected: l.kick });
    },
    async stop() {
      closed = true;
      for (const t of typing.values()) clearTimeout(t);
      typing.clear();
      if (listening) await (await listening).close();
      await loop?.close();
      loop = undefined;
      listening = undefined;
    },
  };
}
export type Notices = ReturnType<typeof createNotices>;
