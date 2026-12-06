import { z } from "zod";
import { read } from "../events/index.ts";
import { TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { type RawRoute } from "./route.ts";

const BOARD_EVENTS = ["approvals", "tasks", "chat", "fleet", "connections", "setup", "home", "settings"] as const;
export type BoardEvent = (typeof BOARD_EVENTS)[number];

/** Phase 2's live-text bus; the kernel injects it. */
export type StreamBus = {
  subscribe(ws: WorkspaceId, task: TaskId, fn: (e: { attempt: string; delta: string } | { attempt: string; done: true }) => void): () => void;
};

/** The Board names one log event reaches. `chatTasks` are the task ids that are some agent's chat. */
export function boardEventOf(kind: string, task?: string | null, chatTasks?: ReadonlySet<string>): BoardEvent[] {
  const is = (...p: string[]) => p.some((x) => kind.startsWith(`${x}.`));
  const names: BoardEvent[] = [];
  if (is("decision", "write")) names.push("approvals", "home");
  if (is("task", "comment", "attempt")) names.push("tasks", "home");
  if (is("task", "comment") && task && chatTasks?.has(task)) names.push("chat");
  if (is("attempt", "agent")) names.push("fleet");
  if (kind === "connection.status") names.push("connections", "home");
  if (is("setup")) names.push("setup", "home");
  if (kind === "settings.changed") names.push("settings");
  return [...new Set(names)];
}

type Sink = { send(chunk: string): void; end(): void };
type Hub = {
  stream(req: Request, ws: WorkspaceId, lastId?: bigint): Response;
  taskStream(req: Request, ws: WorkspaceId, task: TaskId, bus: StreamBus): Response;
  ready: Promise<void>;
  close(): Promise<void>;
};
type Room = { head: bigint | undefined; sinks: Set<Sink>; chain: Promise<void> };

const PAGE = 500;
const enc = new TextEncoder();
const frame = (event: string, data: unknown, id?: bigint) => `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" };
const Pos = z.coerce.bigint();

function sse(req: Request, open: (sink: Sink) => (() => void) | Promise<() => void>, pingMs: number, track: (s: Sink) => () => void): Response {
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
      try { ctl?.enqueue(enc.encode(chunk)); } catch { finish(); }
    },
    end: finish,
  };
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      ctl = c;
      timer = setInterval(() => sink.send(frame("ping", {})), pingMs);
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
  });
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
    const chats = await tx.query("select chat_task from core.agents where workspace_id = $1 and chat_task is not null", [ws]);
    return { ...r, chatTasks: new Set<string>(chats.rows.map((c) => z.string().parse(c.chat_task))) };
  });
  const headOf = async (ws: WorkspaceId) => store.tx(async (tx) => {
    const { rows } = await tx.query("select position from events.heads where workspace_id = $1", [ws]);
    return rows[0] ? Pos.parse(rows[0].position) : 0n;
  });
  const frames = (rows: Awaited<ReturnType<typeof batch>>["rows"], chatTasks: ReadonlySet<string>) =>
    rows.flatMap((e) => boardEventOf(e.kind, e.taskId, chatTasks).map((n) => frame(n, e.taskId ? { task: e.taskId } : {}, e.position)));

  // Reads past the room's head and fans out; a room is advanced only here, in its own chain.
  const advance = async (ws: WorkspaceId, room: Room): Promise<bigint> => {
    // A room's first stream starts at the head it finds; nothing earlier is replayed without a Last-Event-ID.
    room.head ??= await headOf(ws);
    for (;;) {
      const r = await batch(ws, room.head);
      const last = r.rows.at(-1);
      const text = frames(r.rows, r.chatTasks).join("");
      if (r.gap) for (const s of room.sinks) s.send(frame("reset", {}));
      if (text) for (const s of room.sinks) s.send(text);
      room.head = last ? last.position : r.gap ? r.prunedThrough : room.head;
      if (r.rows.length < PAGE) return room.head;
    }
  };
  const kick = (ws: WorkspaceId) => {
    const room = rooms.get(ws);
    if (room) void serial(room, () => advance(ws, room)).catch((err: unknown) => console.error("board sse: read failed", err));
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
      room = { head: undefined, sinks: new Set(), chain: Promise.resolve() };
      rooms.set(ws, room);
    }
    const r = room;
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
      r.sinks.add(sink);
    });
    return () => {
      r.sinks.delete(sink);
      if (!r.sinks.size && rooms.get(ws) === r) rooms.delete(ws);
    };
  };

  return {
    ready: listening.then(() => undefined),
    stream: (req, ws, lastId) => sse(req, (sink) => join(ws, sink, lastId), pingMs, track),
    taskStream: (req, ws, task, bus) =>
      sse(req, (sink) => bus.subscribe(ws, task, (e) => sink.send("done" in e ? frame("done", { attempt: e.attempt }) : frame("delta", { attempt: e.attempt, delta: e.delta }))), pingMs, track),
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

/** `GET /api/events` and `GET /api/tasks/:id/stream`; the HTTP gate has already checked the session. */
export function sseRoutes(store: Store, hub: Hub, bus: StreamBus): RawRoute[] {
  return [
    { method: "GET", path: "/api/events", auth: "session", raw: async (req, ctx) => hub.stream(req, ctx.ws, lastEventId(req)) },
    {
      method: "GET",
      path: "/api/tasks/:id/stream",
      auth: "session",
      raw: async (req, ctx) => {
        const task = TaskId.safeParse(ctx.params.id);
        const found = task.success && (await store.pool.query("select 1 from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, task.data])).rowCount;
        if (!task.success || !found) return Response.json({ code: "not_found", why: "no such task" }, { status: 404 });
        return hub.taskStream(req, ctx.ws, task.data, bus);
      },
    },
  ];
}
