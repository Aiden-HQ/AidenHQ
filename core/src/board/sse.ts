import { z } from "zod";
import { read } from "../events/index.ts";
import type { Identity } from "../identity/index.ts";
import type { StreamBus as LoopStream } from "../loop/index.ts";
import { TaskId, WorkspaceId, log } from "../kinds/index.ts";
import { singleFlight } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { rawRoute, type RawRoute } from "./route.ts";

const BOARD_EVENTS = ["approvals", "tasks", "chat", "fleet", "connections", "setup", "home", "settings", "updates", "apps"] as const;
type BoardEvent = (typeof BOARD_EVENTS)[number];
const APP_STATUS = new Set(["app.deploying", "app.deployed", "app.incident", "app.recovered", "app.changed"]);

/** The loop's live-text bus, of which the Board only listens. */
export type StreamBus = Pick<LoopStream, "subscribe">;

/** The Board names one log event reaches. `chatTasks` are the task ids that are one of an agent's chats. */
function boardEventOf(kind: string, task?: string | null, chatTasks?: ReadonlySet<string>): BoardEvent[] {
  const is = (...p: string[]) => p.some((x) => kind.startsWith(`${x}.`));
  const names: BoardEvent[] = [];
  if (is("decision", "write")) names.push("approvals", "home");
  if (is("task", "comment", "attempt")) names.push("tasks", "home");
  if (is("task", "comment") && task && chatTasks?.has(task)) names.push("chat");
  // A module's question to the owner, asked or ended: it shows in the lead's chat and in Needs you.
  if (kind === "question.open" || kind === "question.answered" || kind === "question.expired" || kind === "question.withdrawn") names.push("chat", "tasks", "home");
  if (is("attempt", "agent", "module")) names.push("fleet");
  // A second account's sign-in is an account event, not a status change: the page waiting on it wakes on either.
  if (kind === "connection.status" || kind === "connection.account" || kind === "connection.signin_failed") names.push("connections", "home");
  // A connection's web hosts ride the board read (`appHosts`), which opens links in the vendor's app.
  if (kind === "connection.hosts") names.push("tasks");
  // A source that fell behind or was repaired changes the Connections page's warehouse sources.
  if (kind === "source.resync_needed" || kind === "source.resynced" || kind === "source.replayed") names.push("connections");
  if (is("setup")) names.push("setup", "home");
  // A host-applied setting settles later, on the updater's answer: the Settings page waits on `settings.applied`.
  if (kind === "settings.changed" || kind === "settings.applied") names.push("settings");
  // Home's Since digest lists the owner's notices; its Today card is the board's own calendar slot (`board.today`).
  if (kind === "notice.owner" || kind === "board.today") names.push("home");
  // Settings' Updates row (the running release, the updater's last error) changes with a release that settled or a problem an update found.
  if (kind === "upgrade.problem" || kind === "deploy.settled") names.push("updates");
  // An app's state changed (a deploy under way or done, an outage or its recovery): the Apps page reads it again.
  if (APP_STATUS.has(kind)) names.push("apps");
  return [...new Set(names)];
}

type Sink = { send(chunk: string): void; end(): void };
// Asked before each ping: false (the session was revoked or expired) ends the stream.
type Alive = () => Promise<boolean>;
type Hub = {
  stream(req: Request, ws: WorkspaceId, alive: Alive, lastId?: bigint): Response;
  taskStream(req: Request, ws: WorkspaceId, task: TaskId, live: { bus: StreamBus; alive: Alive }): Response;
  ready: Promise<void>;
  close(): Promise<void>;
};
// `joining`: streams between finding the room and adding their sink, so the last leaver never detaches it under them.
type Room = { head: bigint | undefined; sinks: Set<Sink>; chain: Promise<void>; joining: number };

const PAGE = 500;
const enc = new TextEncoder();
// An id with no data moves the browser's Last-Event-ID without dispatching an event: a stream that joins, or skips a
// pruned gap, names its position at once, so a reconnect during a quiet spell resumes there instead of at a newer head.
const checkpoint = (id: bigint) => `id: ${id}\n\n`;
// A client this far behind (bytes queued unread) is cut; it reconnects with its Last-Event-ID.
const MAX_QUEUED = 8 * 1024 * 1024;
const frame = (event: string, data: unknown, id?: bigint) => `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" };
const Pos = z.coerce.bigint();
const ConnectionIds = z.object({ connection: z.string(), module: z.string(), account: z.string().optional() });

function sse(req: Request, open: (sink: Sink) => (() => void) | Promise<() => void>, o: { pingMs: number; track: (s: Sink) => () => void; alive: Alive }): Response {
  const { pingMs, track, alive } = o;
  let release: (() => void) | undefined;
  let done = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(timer);
    release?.();
    try { ctl?.close(); } catch { /* already closed by the client */ }
  };
  const sink: Sink = {
    send(chunk) {
      if (done) return;
      try {
        ctl?.enqueue(enc.encode(chunk));
        if ((ctl?.desiredSize ?? 0) < -MAX_QUEUED) finish();
      } catch {
        finish();
      }
    },
    end: finish,
  };
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      ctl = c;
      const check = singleFlight(() => alive().then((ok) => (ok ? sink.send(frame("ping", {})) : finish()), finish));
      timer = setInterval(() => void check.run(), pingMs);
      const untrack = track(sink);
      req.signal.addEventListener("abort", finish);
      try {
        const r = await open(sink);
        release = () => { r(); untrack(); };
        if (done) release();
      } catch (err) {
        untrack();
        finish();
        c.error(err);
      }
    },
    cancel: finish,
  }, new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }));
  return new Response(body, { headers: HEADERS });
}

/** One `events` listener per process feeds every open stream; each workspace keeps one head so a hint reads the log once. */
export function startHub(store: Store, o: { pingMs?: number } = {}): Hub {
  const pingMs = o.pingMs ?? 25_000;
  const rooms = new Map<WorkspaceId, Room>();
  const all = new Set<Sink>();
  const track = (s: Sink) => { all.add(s); return () => void all.delete(s); };

  const serial = <T>(room: Room, fn: () => Promise<T>): Promise<T> => {
    const run = room.chain.then(fn);
    room.chain = run.then(() => undefined, () => undefined);
    return run;
  };

  const batch = async (ws: WorkspaceId, after: bigint) => store.tx(async (tx) => {
    const r = await read(tx, ws, after, { limit: PAGE });
    const ids = [...new Set(r.rows.flatMap((e) => (e.taskId ? [e.taskId] : [])))];
    const chats = await tx.query("select id from core.tasks where workspace_id = $1 and id = any($2::uuid[]) and chat_agent is not null", [ws, ids]);
    return { ...r, chatTasks: new Set<string>(chats.rows.map((c) => z.string().parse(c.id))) };
  });
  const headOf = async (ws: WorkspaceId) => store.tx(async (tx) => {
    const { rows } = await tx.query("select position from events.heads where workspace_id = $1", [ws]);
    return rows[0] ? Pos.parse(rows[0].position) : 0n;
  });
  // Only a position's last frame carries its id, so a stream cut mid-position replays the whole position on reconnect.
  // A connection's status change names the connection and its module, so a page waiting on that sign-in knows its own.
  const frames = (rows: Awaited<ReturnType<typeof batch>>["rows"], chatTasks: ReadonlySet<string>) =>
    rows.flatMap((e) => {
      const names = boardEventOf(e.kind, e.taskId, chatTasks);
      const conn = e.kind === "connection.status" || e.kind === "connection.account" || e.kind === "connection.signin_failed" ? ConnectionIds.safeParse(e.body) : undefined;
      const data = { ...(e.taskId ? { task: e.taskId } : {}), ...(conn?.success ? { connection: conn.data.connection, module: conn.data.module, ...(conn.data.account ? { account: conn.data.account } : {}) } : {}) };
      return names.map((n, i) => frame(n, data, i === names.length - 1 ? e.position : undefined));
    });

  // Reads past the room's head and fans out; a room is advanced only here, in its own chain.
  const advance = async (ws: WorkspaceId, room: Room): Promise<bigint> => {
    // A room's first stream starts at the head it finds; nothing earlier is replayed without a Last-Event-ID.
    room.head ??= await headOf(ws);
    for (;;) {
      const r = await batch(ws, room.head);
      const last = r.rows.at(-1);
      const text = frames(r.rows, r.chatTasks).join("");
      if (r.gap) for (const s of room.sinks) s.send(frame("reset", {}) + (last ? "" : checkpoint(r.prunedThrough)));
      if (text) for (const s of room.sinks) s.send(text);
      room.head = last ? last.position : r.gap ? r.prunedThrough : room.head;
      if (r.rows.length < PAGE) return room.head;
    }
  };
  const kick = (ws: WorkspaceId) => {
    const room = rooms.get(ws);
    // A failed read ends the room's streams: each reconnects from the last position it was sent, so nothing is skipped.
    if (room) void serial(room, () => advance(ws, room)).catch((err: unknown) => {
      log("error", "board sse", "read failed", err);
      for (const s of [...room.sinks]) s.end();
    });
  };

  const listening = store.listen("events", {
    notify(payload) {
      const ws = WorkspaceId.safeParse(payload);
      if (ws.success) kick(ws.data);
    },
    reconnected() { for (const ws of rooms.keys()) kick(ws); },
  });

  const join = async (ws: WorkspaceId, sink: Sink, lastId: bigint | undefined) => {
    await listening;
    let room = rooms.get(ws);
    if (!room) {
      room = { head: undefined, sinks: new Set(), chain: Promise.resolve(), joining: 0 };
      rooms.set(ws, room);
    }
    const r = room;
    const leave = () => {
      if (!r.sinks.size && !r.joining && rooms.get(ws) === r) rooms.delete(ws);
    };
    r.joining++;
    try {
      await serial(r, async () => {
        const head = await advance(ws, r);
        if (lastId !== undefined) {
          if (lastId > head) sink.send(frame("reset", {}));
          else {
            let after = lastId;
            for (;;) {
              const p = await batch(ws, after);
              if (p.gap) { sink.send(frame("reset", {})); after = p.prunedThrough; continue; }
              const rows = p.rows.filter((e) => e.position <= head);
              const text = frames(rows, p.chatTasks).join("");
              if (text) sink.send(text);
              if (p.rows.length < PAGE || rows.length < p.rows.length) break;
              after = rows.at(-1)?.position ?? after;
            }
          }
        }
        // Where this stream now stands (its replay's last frame already said so, unless it replayed nothing).
        sink.send(checkpoint(head));
        r.sinks.add(sink);
      });
    } finally {
      r.joining--;
      leave();
    }
    return () => {
      r.sinks.delete(sink);
      leave();
    };
  };

  return {
    ready: listening.then(() => undefined),
    stream: (req, ws, alive, lastId) => sse(req, (sink) => join(ws, sink, lastId), { pingMs, track, alive }),
    taskStream: (req, ws, task, { bus, alive }) =>
      sse(req, (sink) => bus.subscribe(ws, task, (e) => sink.send("done" in e ? frame("done", { attempt: e.attempt }) : "step" in e ? frame("step", { attempt: e.attempt, step: e.step }) : frame("delta", { attempt: e.attempt, delta: e.delta }))), { pingMs, track, alive }),
    async close() {
      for (const s of [...all]) s.end();
      rooms.clear();
      await (await listening).close();
    },
  };
}

const lastEventId = (req: Request): bigint | undefined => {
  const v = req.headers.get("last-event-id");
  const p = v ? /^\d+$/.test(v) && Pos.safeParse(v) : undefined;
  return p && p.success ? p.data : undefined;
};

/** `GET /api/events` and `GET /api/tasks/:id/stream`: the HTTP gate checks the session at open, each ping after. */
export function sseRoutes(store: Store, hub: Hub, bus: StreamBus, identity: Pick<Identity, "session">): RawRoute[] {
  const aliveFor = (req: Request, ws: WorkspaceId): Alive => async () => {
    const s = await identity.session(req.headers.get("cookie") ?? "");
    return s?.role === "owner" && s.workspace === ws;
  };
  return [
    rawRoute({ method: "GET", path: "/api/events", auth: "session", raw: async (req, ctx) => hub.stream(req, ctx.ws, aliveFor(req, ctx.ws), lastEventId(req)) }),
    rawRoute({
      method: "GET",
      path: "/api/tasks/:id/stream",
      auth: "session",
      raw: async (req, ctx) => {
        const task = TaskId.safeParse(ctx.params.id);
        const found = task.success && (await store.pool.query("select 1 from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, task.data])).rowCount;
        if (!task.success || !found) return Response.json({ code: "not_found", why: "no such task" }, { status: 404 });
        return hub.taskStream(req, ctx.ws, task.data, { bus, alive: aliveFor(req, ctx.ws) });
      },
    }),
  ];
}
