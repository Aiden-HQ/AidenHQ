import { createHash } from "node:crypto";
import { z } from "zod";
import { read } from "../events/index.ts";
import { TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { serialPass } from "../work/index.ts";
import type { ToolCall, ToolResult } from "../writes/index.ts";

// Owner notices ([R:core.writes-through-executor], [R:design.event-log]): whatever tells the owner something appends a
// `notice.owner` event; this module follows the log and gives each one a `core.notices` row, the dedupe record, the
// delivery queue and the ledger in one. A notice is committed with its channel order before any channel is tried; each
// try is a kernel-composed system write of that channel's `send` tool, so a try is recorded, keyed and reconciled like
// every vendor write, and a restart re-files the same try instead of sending again. The first channel that delivers
// wins, a failure moves on, an unknown outcome stops (never a second channel for an uncertain first), and a notice every
// channel failed waits and retries with backoff until one delivers.

export const NOTICE_KINDS = ["decision", "done", "fyi", "alert", "report"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
/** The body every `notice.owner` event carries (beside any fields of its own): what the owner reads, and how urgent. */
export const NoticeBody = z.object({ notice: z.enum(NOTICE_KINDS), text: z.string().trim().min(1).max(4000), dedupe_key: z.string().min(1).max(200).optional() });
export type NoticeBody = z.infer<typeof NoticeBody>;
type Notice = NoticeBody & { source: string; task?: TaskId };
/** A channel module's notice transport: its connection's declared `channel.send` tool. */
export type Channel = { module: string; connection: string; tool: string; silent: boolean };
type SystemWrite = (ws: WorkspaceId, w: ToolCall & { run: string; name: string }) => Promise<ToolResult>;
type Deps = {
  store: Store;
  ws: WorkspaceId;
  // The channels whose connection is connected now.
  channels(): Promise<Channel[]>;
  // A core setting's live value (`channels`, `notify_fyi`).
  setting(key: string): unknown;
  systemWrite: SystemWrite;
  now?: () => Date;
  backstopMs?: number;
};

const DEDUPE_MS = 10 * 60_000;
const LEASE_MS = 2 * 60_000;
const BACKOFF_MS = { first: 60_000, max: 30 * 60_000 };
const RECENT_DAYS = 14;
const BATCH = 100;
/** Today's order (owner-channel's notify_transports) when the setting holds none. */
export const DEFAULT_CHANNELS = ["slack", "channel-telegram", "channel-push", "whatsapp"];

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const Row = z.object({ id: z.string(), kind: z.enum(NOTICE_KINDS), text: z.string(), task_id: z.string().nullable(), channels: z.array(z.string()), at: z.number(), attempts: z.number() });
const Cursor = z.coerce.bigint();

/** The order to try: the owner's channel setting among the connected channels, silent ones last for what needs the owner now. */
export function channelOrder(setting: unknown, connected: Channel[], kind: NoticeKind): Channel[] {
  const order = Array.isArray(setting) && setting.every((x) => typeof x === "string") ? setting : DEFAULT_CHANNELS;
  const to = order.flatMap((m) => connected.filter((c) => c.module === m));
  return kind === "decision" || kind === "alert" ? [...to.filter((c) => !c.silent), ...to.filter((c) => c.silent)] : to;
}

/** What the owner was told in the last 14 days (`core__notify_recent`). */
export async function recentNotices(tx: Tx, ws: WorkspaceId, now: Date): Promise<{ at: string; kind: string; text: string; task?: string; state: string; channel?: string }[]> {
  const { rows } = await tx.query(
    `select created_at, kind, text, task_id, state, channel from core.notices where workspace_id = $1 and created_at > $2 and state in ('queued', 'delivered', 'unknown') order by created_at desc limit 200`,
    [ws, new Date(now.getTime() - RECENT_DAYS * 86_400_000)],
  );
  return rows.map((r) => ({ at: new Date(String(r.created_at)).toISOString(), kind: String(r.kind), text: String(r.text), ...(r.task_id ? { task: String(r.task_id) } : {}), state: String(r.state), ...(r.channel ? { channel: String(r.channel) } : {}) }));
}

export function createNotices(d: Deps) {
  const now = d.now ?? (() => new Date());

  // Records a notice once per source: queued for delivery, muted (an fyi while the owner mutes them) or a duplicate (the
  // same key, by default the same words about the same task, within 10 minutes).
  async function record(tx: Tx, n: Notice): Promise<void> {
    const key = n.dedupe_key ?? sha256(`${n.task ?? ""}\n${n.text}`);
    // One writer per key at a time, so two notices with the same words can't both pass the dedupe.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`core.notices:${d.ws}:${key}`]);
    const muted = n.notice === "fyi" && d.setting("notify_fyi") === "mute";
    const dup = !muted && (await tx.query("select 1 from core.notices where workspace_id = $1 and dedupe_key = $2 and state in ('queued', 'delivered', 'unknown') and created_at > $3", [d.ws, key, new Date(now().getTime() - DEDUPE_MS)])).rowCount !== 0;
    const order = channelOrder(d.setting("channels"), await d.channels(), n.notice).map((c) => c.module);
    await tx.query(
      `insert into core.notices (workspace_id, source, task_id, kind, text, dedupe_key, state, channels) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (workspace_id, source) do nothing`,
      [d.ws, n.source, n.task ?? null, n.notice, n.text, key, muted ? "muted" : dup ? "duplicate" : "queued", order],
    );
  }

  // Follows the log from its own cursor: each `notice.owner` event becomes a notice in the cursor's transaction.
  async function intake(): Promise<boolean> {
    return d.store.tx(async (tx) => {
      await tx.query("insert into core.notice_cursor (workspace_id) values ($1) on conflict do nothing", [d.ws]);
      const locked = await tx.query("select position from core.notice_cursor where workspace_id = $1 for update skip locked", [d.ws]);
      if (!locked.rowCount) return false;
      const { rows, gap, prunedThrough } = await read(tx, d.ws, Cursor.parse(locked.rows[0]?.position), { kinds: ["notice.owner"], limit: BATCH });
      if (gap) console.error(`notify: notices up to event ${prunedThrough} were pruned before they were delivered`);
      for (const e of rows) {
        const b = NoticeBody.safeParse(e.body);
        // A producer that wrote no notice body is a bug in that producer: say so, and keep the queue moving.
        if (!b.success) console.error(`notify: event ${e.position} (${e.source}) is not a notice: ${b.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
        else await record(tx, { ...b.data, source: `event:${e.position}`, ...(e.taskId ? { task: e.taskId } : {}) });
      }
      const last = rows.at(-1)?.position;
      const to = last !== undefined && last > prunedThrough ? last : gap ? prunedThrough : last;
      if (to !== undefined) await tx.query("update core.notice_cursor set position = $2 where workspace_id = $1", [d.ws, to.toString()]);
      return rows.length === BATCH;
    });
  }

  // One notice: from its current channel on. A try re-filed after a restart answers with what it already did.
  async function attempt(n: z.infer<typeof Row>): Promise<void> {
    const by = new Map((await d.channels()).map((c) => [c.module, c]));
    for (let i = n.at; i < n.channels.length; i++) {
      const module = n.channels[i] ?? "";
      const c = by.get(module);
      // A channel turned off since the notice was queued is skipped, never tried.
      if (!c) continue;
      const run = `notice:${n.id}:${module}:${n.attempts}`;
      await d.store.pool.query("update core.notices set at = $3, channel = $4 where workspace_id = $1 and id = $2", [d.ws, n.id, i, module]);
      const r = await d.systemWrite(d.ws, { connection: c.connection, tool: c.tool, args: { kind: n.kind, text: n.text, ...(n.task_id ? { task: n.task_id } : {}) }, run, name: "send" });
      const write = (await d.store.pool.query("select id from core.writes where workspace_id = $1 and origin->>'run' = $2", [d.ws, run])).rows[0]?.id ?? null;
      if (r.kind === "ok" || r.kind === "unknown") {
        await d.store.pool.query("update core.notices set state = $3, write_id = $4 where workspace_id = $1 and id = $2", [d.ws, n.id, r.kind === "ok" ? "delivered" : "unknown", write]);
        return;
      }
      await d.store.pool.query("update core.notices set write_id = $3 where workspace_id = $1 and id = $2", [d.ws, n.id, write]);
    }
    // Every channel failed (or none is connected): the notice waits, 1 minute doubling to 30, and starts over.
    const wait = Math.min(BACKOFF_MS.max, BACKOFF_MS.first * 2 ** n.attempts);
    await d.store.pool.query("update core.notices set at = 0, channel = null, attempts = attempts + 1, next_at = $3 where workspace_id = $1 and id = $2 and state = 'queued'", [d.ws, n.id, new Date(now().getTime() + wait)]);
  }

  // Claims due notices one at a time under a lease, so a pass that died is picked up again once its lease runs out.
  async function deliver(): Promise<void> {
    for (;;) {
      const claimed = await d.store.tx(async (tx) => {
        const { rows } = await tx.query(
          `select id, kind, text, task_id, channels, at, attempts from core.notices where workspace_id = $1 and state = 'queued' and next_at <= $2 order by next_at limit 1 for update skip locked`,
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

  const pass = async () => {
    while (await intake());
    await deliver();
  };
  let loop: ReturnType<typeof serialPass> | undefined;
  let listening: Promise<{ close(): Promise<void> }> | undefined;
  return {
    /** Takes in every new notice and delivers every due one; resolves when the pass is done. */
    pass: () => (loop ? loop.run() : pass()),
    start() {
      if (loop) return;
      const l = serialPass("notify", pass, d.backstopMs ?? 5000);
      loop = l;
      listening = d.store.listen("events", { notify: l.kick, reconnected: l.kick });
    },
    async stop() {
      if (listening) await (await listening).close();
      await loop?.close();
      loop = undefined;
      listening = undefined;
    },
  };
}
export type Notices = ReturnType<typeof createNotices>;
