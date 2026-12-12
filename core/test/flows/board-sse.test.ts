import { afterEach, expect, test } from "bun:test";
import { append, prune } from "../../src/events/index.ts";
import { AttemptId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { createStream } from "../../src/loop/index.ts";
import { boardWorld, closeBoards, setup } from "../board-world.ts";
import { until } from "../until.ts";

afterEach(closeBoards);

const sys = { kind: "system" } as const;

// A live stream over HTTP, as the page opens it: the owner's cookie, an optional Last-Event-ID, frames read as they arrive.
function tap(res: Response, abort: () => void) {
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
  return { frames, raw: () => text, joined, stop: () => (void reader.cancel(), abort()) };
}

async function board(o: Parameters<typeof setup>[0] = {}) {
  const b = await setup(o);
  const cookie = await b.signIn();
  const { w } = b;
  const open = async (path = "/api/events", last?: bigint | string) => {
    const ac = new AbortController();
    const res = await fetch(`${b.base}${path}`, { headers: { cookie, ...(last === undefined ? {} : { "last-event-id": String(last) }) }, signal: ac.signal });
    return tap(res, () => ac.abort());
  };
  const task = async () => {
    const id = TaskId.parse(crypto.randomUUID());
    await w.db.owner.tx((tx) => tx.query("insert into core.tasks (workspace_id, id, number, title, assignee_user_id, created_by, created_authority) values ($1, $2, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 't', $3, '{\"kind\":\"system\"}', 'owner')", [w.ws, id, w.ownerId]));
    return id;
  };
  const emit = async (kind: string, sourceId: string, taskId?: TaskId): Promise<string> => {
    const r = await w.core.store.tx((tx) => append(tx, w.ws, { source: "test", sourceId, kind, actor: sys, ...(taskId ? { taskId } : {}), body: null }));
    if (!("position" in r)) throw new Error("duplicate");
    return String(r.position);
  };
  const head = async () => String((await w.q("select position from events.heads where workspace_id = $1", [w.ws]))[0]?.position ?? 0);
  return { ...b, cookie, open, task, emit, head, w };
}

test("a comment reaches an open stream as tasks and home", async () => {
  const b = await board({ sse: { pingMs: 50 } });
  const t = await b.task();
  const s = await b.open();
  await s.joined();
  const id = await b.emit("comment.added", "c1", t);
  await b.emit("test.other", "o1");
  const got = await until("frames", async () => (s.frames().some((f) => f.id === id) ? s.frames() : undefined));
  expect(got).toEqual([
    // One position, two names: only the last frame carries its id, so a cut between them replays both.
    { event: "tasks", data: JSON.stringify({ task: t }) },
    { id, event: "home", data: JSON.stringify({ task: t }) },
  ]);
  await until("ping", async () => (s.raw().includes("event: ping") ? true : undefined));
  expect(s.frames().length).toBe(2);
  s.stop();
});

// One stream's life: it names its position at once (so a reconnect in a quiet spell misses nothing), a reconnect resumes from
// Last-Event-ID with nothing missed or repeated, and a Last-Event-ID the log no longer holds, or one ahead of it, resets.
test("a stream names its position at once, resumes from Last-Event-ID, and resets over a pruned gap or an id ahead", async () => {
  const b = await board();
  const first1 = await b.emit("attempt.started", "a1");
  const second1 = await b.emit("attempt.done", "a2");
  const head = await b.head();
  const first = await b.open();
  // An id with no event: the browser keeps it as its Last-Event-ID and dispatches nothing.
  await until("checkpoint", async () => (first.raw().includes(`id: ${head}\n\n`) ? true : undefined));
  expect(first.frames()).toEqual([]);
  const a3 = await b.emit("attempt.done", "a3");
  expect(await until("live", async () => (first.frames().some((f) => f.id) ? first.frames() : undefined))).toEqual([
    // One position, several names: only the last frame carries its id, so a cut between them replays them all.
    { event: "tasks", data: "{}" },
    { event: "home", data: "{}" },
    { id: a3, event: "fleet", data: "{}" },
  ]);
  first.stop();

  const a4 = await b.emit("attempt.done", "a4");
  const a5 = await b.emit("agent.updated", "a5");
  const second = await b.open("/api/events", a3);
  const a6 = await b.emit("attempt.done", "a6");
  const resumed = await until("resumed", async () => (second.frames().filter((f) => f.event === "fleet").length === 3 ? second.frames() : undefined));
  // Ids across the gap are exactly the three emitted after it: nothing missed, nothing repeated.
  expect(resumed.flatMap((f) => (f.id ? [f.id] : []))).toEqual([a4, a5, a6]);
  expect(resumed.some((f) => f.event === "reset")).toBe(false);
  second.stop();

  // Everything up to the second attempt event ages out: a Last-Event-ID before the pruned span's end cannot be replayed.
  await b.w.db.owner.tx((tx) => tx.query("update events.log set at = at - interval '1 day' where position <= $1", [second1]));
  expect(await prune(b.w.core.store, b.w.ws, new Date(Date.now() - 3_600_000))).toBeGreaterThan(0);
  const old = await b.open("/api/events", first1);
  const reset = await until("reset", async () => (old.frames().some((f) => f.id === a6) ? old.frames() : undefined));
  expect(reset[0]?.event).toBe("reset");
  old.stop();
  const ahead = await b.open("/api/events", BigInt(a6) + 99n);
  await until("reset ahead", async () => (ahead.frames().length >= 1 ? true : undefined));
  expect(ahead.frames()).toEqual([{ event: "reset", data: "{}" }]);
  ahead.stop();
});

test("one listener serves many streams", async () => {
  const b = await board();
  const listeners = async () => Number((await b.w.q("select count(*)::int as n from pg_stat_activity where datname = current_database() and query = 'listen \"events\"'"))[0]?.n);
  const before = await listeners();
  const taps = await Promise.all(Array.from({ length: 50 }, () => b.open()));
  // A stream joins at the head it finds, so keep emitting until the last one has joined.
  let n = 0;
  await until("every stream got an event", async () => {
    await b.emit("task.created", `x${n++}`);
    return taps.every((t) => t.frames().length >= 2) ? true : undefined;
  });
  expect(await listeners()).toBe(before);
  for (const t of taps) t.stop();
}, 30_000);

test("progress deltas reach only that task's stream", async () => {
  const bus = createStream();
  // A task's stream sends nothing until a delta or a ping, and the fetch resolves on that first byte: a short ping opens it at once.
  const w = await boardWorld({ board: { stream: bus, pingMs: 50 } });
  const cookie = await w.cookie();
  const open = async (path: string) => {
    const ac = new AbortController();
    const res = await fetch(`${w.http.url}${path}`, { headers: { cookie }, signal: ac.signal });
    return { res, ...tap(res, () => ac.abort()) };
  };
  const mk = async () => {
    const id = TaskId.parse(crypto.randomUUID());
    await w.db.owner.tx((tx) => tx.query("insert into core.tasks (workspace_id, id, number, title, assignee_user_id, created_by, created_authority) values ($1, $2, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 't', $3, '{\"kind\":\"system\"}', 'owner')", [w.ws, id, w.ownerId]));
    return id;
  };
  try {
    const [one, two] = [await mk(), await mk()];
    const a = await open(`/api/tasks/${one}/stream`);
    const b = await open(`/api/tasks/${two}/stream`);
    // The streams subscribe as their request opens: publish until each has seen its first delta.
    const at1 = { ws: w.ws, task: one, attempt: AttemptId.parse("at1") };
    const at2 = { ws: w.ws, task: two, attempt: AttemptId.parse("at2") };
    let sent = false;
    await until("both subscribed", async () => {
      if (a.frames().length && b.frames().length) return true;
      if (!sent) {
        sent = true;
        bus.publish(at1, "hel");
        bus.done(at1);
        bus.publish(at2, "other");
      }
      return undefined;
    });
    await until("a", async () => (a.frames().length >= 2 ? true : undefined));
    expect(a.frames()).toEqual([{ event: "delta", data: JSON.stringify({ attempt: "at1", delta: "hel" }) }, { event: "done", data: JSON.stringify({ attempt: "at1" }) }]);
    expect(b.frames()).toEqual([{ event: "delta", data: JSON.stringify({ attempt: "at2", delta: "other" }) }]);
    expect(await w.call("GET", "/api/tasks/:id/stream", { params: { id: crypto.randomUUID() } }).catch(() => undefined)).toMatchObject({ status: 404 });
    a.stop();
    b.stop();
  } finally {
    await w.close();
  }
});

test("a stream joining while the last one leaves still gets live events", async () => {
  const b = await board();
  const sa = await b.open();
  // Released in `finally` too, so a failed check reports itself instead of hanging the pool's close.
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let holder: Promise<unknown> | undefined;
  try {
    await sa.joined();
    await b.emit("attempt.started", "x1");
    await until("a joined", async () => (sa.frames().length ? true : undefined));
    // Hold B inside its join (its catch-up read waits on this lock) while A, the room's last stream, leaves.
    hold = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const held = hold;
    holder = b.w.db.owner.tx(async (tx) => {
      await tx.query("lock table core.tasks in access exclusive mode");
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    const opening = b.open();
    await until("b waits in its join", async () => {
      const { rows } = await b.w.db.owner.tx((tx) => tx.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"));
      return Number(rows[0]?.n) > 0 ? true : undefined;
    });
    sa.stop();
    hold.resolve();
    await holder;
    const sb = await opening;
    await sb.joined();
    await b.emit("attempt.done", "x2");
    await until("b got the live event", async () => (sb.frames().some((f) => f.event === "fleet") ? true : undefined));
    sb.stop();
  } finally {
    hold?.resolve();
    await holder;
  }
});

test("an app's committed status change reaches an open stream as apps: the Apps page reads again on it, with no poll", async () => {
  const b = await board({ sse: { pingMs: 50 } });
  const s = await b.open();
  await s.joined();
  for (const [i, kind] of ["app.deploying", "app.deployed", "app.incident", "app.recovered", "app.changed", "app.unrelated"].entries()) await b.emit(kind, `a${i}`);
  const got = await until("frames", async () => (s.frames().length >= 5 ? s.frames() : undefined));
  expect(got.map((f) => f.event)).toEqual(["apps", "apps", "apps", "apps", "apps"]);
  s.stop();
});
