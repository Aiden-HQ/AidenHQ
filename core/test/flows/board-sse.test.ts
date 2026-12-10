import { expect, test } from "bun:test";
import { sseRoutes, startHub, type StreamBus } from "../../src/board/index.ts";
import { append, prune } from "../../src/events/index.ts";
import { AttemptId, TaskId, UserId, WorkspaceId } from "../../src/kinds/index.ts";
import { createStream } from "../../src/loop/index.ts";
import { withDb } from "../harness.ts";
import { until } from "../until.ts";

const sys = { kind: "system" } as const;
const yes = async () => true;
const req = () => {
  const ac = new AbortController();
  return { r: new Request("http://x/api/events", { signal: ac.signal }), abort: () => ac.abort() };
};

// Reads a Response body as text frames; `until` returns once the wanted frames have arrived.
function tap(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      text += dec.decode(value);
    }
  })();
  const frames = () => text.split("\n\n").filter((f) => f.includes("event: ") && !f.startsWith("event: ping")).map((f) => Object.fromEntries(f.split("\n").map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)])));
  // Resolves once the stream has named its starting position, i.e. it has joined and will see every later event.
  const joined = () => until("joined", async () => (/^id: \d+$/m.test(text) ? true : undefined));
  return { frames, raw: () => text, joined, stop: () => void reader.cancel() };
}

async function setup() {
  const db = await withDb();
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const user = crypto.randomUUID();
  await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    await tx.query("insert into core.users (workspace_id, id, email, name, role) values ($1, $2, 'o@x.test', 'O', 'owner')", [ws, user]);
  });
  const task = async () => {
    const id = TaskId.parse(crypto.randomUUID());
    await db.owner.tx((tx) => tx.query(
      "insert into core.tasks (workspace_id, id, number, title, assignee_user_id, created_by, created_authority) values ($1, $2, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 't', $3, '{\"kind\":\"system\"}', 'owner')",
      [ws, id, user],
    ));
    return id;
  };
  const emit = (kind: string, sourceId: string, taskId?: TaskId) =>
    db.store.tx((tx) => append(tx, ws, { source: "test", sourceId, kind, actor: sys, ...(taskId ? { taskId } : {}), body: null }));
  return { db, ws, user, task, emit };
}

test("a comment reaches an open stream as tasks and home", async () => {
  const { db, ws, task, emit } = await setup();
  const hub = startHub(db.store, { pingMs: 50 });
  const t = await task();
  const a = req();
  const s = tap(hub.stream(a.r, ws, yes));
  try {
    await s.joined();
    await emit("comment.added", "c1", t);
    await emit("test.other", "o1");
    const got = await until("frames", async () => (s.frames().length >= 2 ? s.frames() : undefined));
    expect(got).toEqual([
      // One position, two names: only the last frame carries its id, so a cut between them replays both.
      { event: "tasks", data: JSON.stringify({ task: t }) },
      { id: "1", event: "home", data: JSON.stringify({ task: t }) },
    ]);
    await until("ping", async () => (s.raw().includes("event: ping") ? true : undefined));
    expect(s.frames().length).toBe(2);
  } finally {
    s.stop();
    a.abort();
    await hub.close();
    await db.drop();
  }
});

test("reconnect resumes from Last-Event-ID", async () => {
  const { db, ws, emit } = await setup();
  const hub = startHub(db.store);
  const first = req();
  const s1 = tap(hub.stream(first.r, ws, yes));
  try {
    await s1.joined();
    await emit("attempt.started", "a1");
    await emit("attempt.done", "a2");
    await until("two", async () => (s1.frames().filter((f) => f.event === "fleet").length === 2 ? true : undefined));
    expect(s1.frames().filter((f) => f.event === "fleet").map((f) => f.id)).toEqual(["1", "2"]);
    s1.stop();
    first.abort();
    await emit("attempt.done", "a3");
    await emit("agent.updated", "a4");

    const second = req();
    const s2 = tap(hub.stream(second.r, ws, yes, 2n));
    await emit("attempt.done", "a5");
    const got = await until("resumed", async () => (s2.frames().filter((f) => f.event === "fleet").length === 3 ? s2.frames() : undefined));
    expect(got.filter((f) => f.event === "fleet").map((f) => f.id)).toEqual(["3", "4", "5"]);
    expect(got.some((f) => f.event === "reset")).toBe(false);
    // Ids across the gap are exactly 3, 4, 5: nothing missed, nothing repeated.
    expect(got.flatMap((f) => (f.id ? [f.id] : []))).toEqual(["3", "4", "5"]);
    s2.stop();
    second.abort();
  } finally {
    await hub.close();
    await db.drop();
  }
});

test("pruned gap sends reset", async () => {
  const { db, ws, emit } = await setup();
  const hub = startHub(db.store);
  try {
    await emit("task.created", "a");
    await emit("task.created", "b");
    await emit("task.created", "c");
    await db.owner.tx((tx) => tx.query("update events.log set at = at - interval '1 day' where position <= 2"));
    expect(await prune(db.store, ws, new Date(Date.now() - 3_600_000))).toBe(2);

    const old = req();
    const s = tap(hub.stream(old.r, ws, yes, 1n));
    const got = await until("reset", async () => (s.frames().length >= 3 ? s.frames() : undefined));
    expect(got[0]?.event).toBe("reset");
    expect(got.slice(1).map((f) => f.id)).toEqual([undefined, "3"]);
    s.stop();

    const ahead = req();
    const s2 = tap(hub.stream(ahead.r, ws, yes, 99n));
    await until("reset ahead", async () => (s2.frames().length >= 1 ? true : undefined));
    expect(s2.frames()).toEqual([{ event: "reset", data: "{}" }]);
    s2.stop();
    old.abort();
    ahead.abort();
  } finally {
    await hub.close();
    await db.drop();
  }
});

test("one listener serves many streams", async () => {
  const { db, ws, emit } = await setup();
  const listeners = async () => {
    const { rows } = await db.owner.tx((tx) => tx.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and query = 'listen \"events\"'"));
    return z_n(rows[0]);
  };
  const before = await listeners();
  const hub = startHub(db.store);
  const taps = Array.from({ length: 50 }, () => tap(hub.stream(req().r, ws, yes)));
  try {
    await hub.ready;
    // A stream joins at the head it finds, so keep emitting until the last one has joined.
    let n = 0;
    await until("every stream got an event", async () => {
      await emit("task.created", `x${n++}`);
      return taps.every((t) => t.frames().length >= 2) ? true : undefined;
    });
    expect(await listeners()).toBe(before + 1);
  } finally {
    for (const t of taps) t.stop();
    await hub.close();
    expect(await listeners()).toBe(before);
    await db.drop();
  }
}, 30_000);

function z_n(row: unknown): number {
  if (typeof row === "object" && row !== null && "n" in row && typeof row.n === "number") return row.n;
  throw new Error("no count");
}

test("progress deltas reach only that task's stream", async () => {
  const { db, ws, user, task } = await setup();
  const hub = startHub(db.store);
  const bus = createStream();
  let subscribed = 0;
  const counted: StreamBus = {
    subscribe(w, t, fn) {
      subscribed++;
      return bus.subscribe(w, t, fn);
    },
  };
  const [one, two] = [await task(), await task()];
  const route = sseRoutes(db.store, hub, counted, { session: async () => ({ id: crypto.randomUUID(), user: UserId.parse(user), workspace: ws, role: "owner" }) }).find((r) => r.path === "/api/tasks/:id/stream")!;
  const open = async (t: string) => { const r = req().r; return tap(await route.raw(r, { ws, via: "board", params: { id: t }, req: r })); };
  const a = await open(one);
  const b = await open(two);
  try {
    await until("both subscribed", async () => (subscribed === 2 ? true : undefined));
    const at1 = { ws, task: TaskId.parse(one), attempt: AttemptId.parse("at1") };
    bus.publish(at1, "hel");
    bus.done(at1);
    bus.publish({ ws, task: TaskId.parse(two), attempt: AttemptId.parse("at2") }, "other");
    await until("a", async () => (a.frames().length >= 2 ? true : undefined));
    await until("b", async () => (b.frames().length >= 1 ? true : undefined));
    expect(a.frames()).toEqual([{ event: "delta", data: JSON.stringify({ attempt: "at1", delta: "hel" }) }, { event: "done", data: JSON.stringify({ attempt: "at1" }) }]);
    expect(b.frames()).toEqual([{ event: "delta", data: JSON.stringify({ attempt: "at2", delta: "other" }) }]);

    const r = req().r;
    const missing = await route.raw(r, { ws, via: "board", params: { id: crypto.randomUUID() }, req: r });
    expect(missing.status).toBe(404);
  } finally {
    a.stop();
    b.stop();
    await hub.close();
    await db.drop();
  }
});

test("a stream joining while the last one leaves still gets live events", async () => {
  const { db, ws, emit } = await setup();
  const hub = startHub(db.store);
  const a = req();
  const sa = tap(hub.stream(a.r, ws, yes));
  // Released in `finally` too, so a failed check reports itself instead of hanging the pool's close.
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let holder: Promise<unknown> | undefined;
  try {
    await sa.joined();
    await emit("attempt.started", "x1");
    await until("a joined", async () => (sa.frames().length ? true : undefined));
    // Hold B inside its join (its catch-up read waits on this lock) while A, the room's last stream, leaves.
    hold = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const held = hold;
    holder = db.owner.tx(async (tx) => {
      await tx.query("lock table core.tasks in access exclusive mode");
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    const b = req();
    const sb = tap(hub.stream(b.r, ws, yes));
    await until("b waits in its join", async () => {
      const { rows } = await db.owner.tx((tx) => tx.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"));
      return z_n(rows[0]) > 0 ? true : undefined;
    });
    sa.stop();
    a.abort();
    hold.resolve();
    await holder;
    await emit("attempt.done", "x2");
    await until("b got the live event", async () => (sb.frames().some((f) => f.event === "fleet") ? true : undefined));
    sb.stop();
    b.abort();
  } finally {
    hold?.resolve();
    await holder;
    await hub.close();
    await db.drop();
  }
});

test("a fresh stream names its position at once, so a reconnect in a quiet spell misses nothing", async () => {
  const { db, ws, emit } = await setup();
  const hub = startHub(db.store);
  try {
    await emit("attempt.started", "a1");
    await emit("attempt.done", "a2");
    const first = req();
    const s1 = tap(hub.stream(first.r, ws, yes));
    // An id with no event: the browser keeps it as its Last-Event-ID and dispatches nothing.
    await until("checkpoint", async () => (s1.raw().includes("id: 2\n\n") ? true : undefined));
    expect(s1.frames()).toEqual([]);
    s1.stop();
    first.abort();
    await emit("attempt.done", "a3");
    const second = req();
    const s2 = tap(hub.stream(second.r, ws, yes, 2n));
    const got = await until("missed", async () => (s2.frames().some((f) => f.id) ? s2.frames() : undefined));
    expect(got.map((f) => [f.event, f.id])).toEqual([["tasks", undefined], ["home", undefined], ["fleet", "3"]]);
    s2.stop();
    second.abort();
  } finally {
    await hub.close();
    await db.drop();
  }
});

test("an app's committed status change reaches an open stream as apps: the Apps page reads again on it, with no poll", async () => {
  const { db, ws, emit } = await setup();
  const hub = startHub(db.store, { pingMs: 50 });
  const a = req();
  const s = tap(hub.stream(a.r, ws, yes));
  try {
    await s.joined();
    for (const [i, kind] of ["app.deploying", "app.deployed", "app.incident", "app.recovered", "app.changed", "app.unrelated"].entries()) await emit(kind, `a${i}`);
    const got = await until("frames", async () => (s.frames().length >= 5 ? s.frames() : undefined));
    expect(got.map((f) => f.event)).toEqual(["apps", "apps", "apps", "apps", "apps"]);
  } finally {
    s.stop();
    a.abort();
    await hub.close();
    await db.drop();
  }
});
