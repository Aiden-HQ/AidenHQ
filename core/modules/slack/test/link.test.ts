import type { HostApi } from "@aidenhq/core-sdk";
import { afterEach, expect, jest, test } from "bun:test";
import { until } from "../../../test/until.ts";
import { forgetAll } from "../src/cache.ts";
import { connectLoop, type Link } from "../src/link.ts";
import { CLAIM, listen, RENEW } from "../src/socket.ts";

// The socket loop against a host that records what it is asked: each connection plays a script of Slack frames, and every
// `sources.gap` is kept, so what a reconnect owes is something the test reads.
const NOW = Date.now();
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const STORED = [
  { channel_id: "C1", last_at: iso(60_000) },
  { channel_id: "D2", last_at: iso(3 * 86_400_000) },
  { channel_id: "C3", last_at: iso(30 * 86_400_000) },
];

type Frame = string | { closed: string };
// `closes`: whether the host's close is answered by the socket's end.
function world(scripts: Frame[][], closes = true) {
  const gaps: unknown[] = [];
  const seen = new Set<string>();
  const sockets = { opened: 0, held: false };
  let heard: (f: unknown) => void = () => undefined;
  const ctx = {
    http: { fetch: async () => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, team_id: "T1", user_id: "UBOT" }) }) },
    // The feed's record of where it delivered (mod_slack.feed_seen); every other query answers nothing.
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("insert into mod_slack.feed_seen")) seen.add(String(params[0]));
        if (sql.startsWith("select scope from mod_slack.feed_seen")) return { rows: [...seen].map((scope) => ({ scope })), rowCount: seen.size };
        return { rows: [], rowCount: 0 };
      },
    },
    host: async (fn: string, args: unknown) => {
      if (fn === "sources.read") return { rows: STORED };
      if (fn === "sources.push") return { committed: true };
      if (fn === "sources.gap") {
        gaps.push(args);
        return { owed: true };
      }
      throw new Error(`unexpected host call ${fn}`);
    },
    stream: {
      async open(_req: unknown, onFrame: (f: unknown) => void) {
        if (sockets.held) throw new Error("this call already holds a stream named instance");
        sockets.held = true;
        const script = scripts[sockets.opened++] ?? [];
        heard = (f) => {
          if (typeof f !== "string") sockets.held = false;
          onFrame(f);
        };
        // In order, once the socket is open.
        queueMicrotask(() => script.forEach(heard));
      },
      send: async () => undefined,
      close: async () => {
        if (closes && sockets.held) heard({ closed: "closed" });
      },
    },
  } as unknown as HostApi; // as: the loop reaches only these parts of the host
  const delivered: unknown[] = [];
  const link: Link = { name: "instance", address: async () => "wss://slack.test/link", envelope: async (type, payload) => (delivered.push(payload), { type, payload }) };
  return { ctx, link, gaps, delivered, sockets, hear: (f: Frame) => heard(f) };
}
const hello = JSON.stringify({ type: "hello", num_connections: 1 });
const disconnect = JSON.stringify({ type: "disconnect", reason: "refresh_requested" });
// An event after a hello is handled only once that hello's own step (and any gap it owes) is done.
const event = JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { event: { type: "message", channel: "C1" } } });
const owed = { scopes: ["reactions:T1", "C1", "D2"] };

afterEach(() => forgetAll());

const agentDm = JSON.stringify({ type: "events_api", envelope_id: "e2", payload: { event: { type: "message", channel: "DAPP" } } });

test("a connection that begins with a gap owes the pins and the recently active conversations, never every scope", async () => {
  const w = world([[hello, agentDm, { closed: "dropped" }], [hello]]);
  const stop = new AbortController();
  const done = connectLoop(w.ctx, stop.signal, w.link);
  // The listen's first connection, then the one after a drop: each may have missed events, so each owes.
  await until("two gaps", async () => w.gaps.length === 2);
  stop.abort();
  await done;
  // The second also owes the DM the feed delivered into, which no stored message shows.
  expect(w.gaps).toEqual([owed, { scopes: [...owed.scopes, "DAPP"] }]);
});

test("a refresh Slack asked for, replaced at once, owes nothing", async () => {
  const w = world([[hello, disconnect, { closed: "refresh" }], [hello, event]]);
  const stop = new AbortController();
  const done = connectLoop(w.ctx, stop.signal, w.link);
  await until("the replacement's event", async () => w.delivered.length === 1);
  stop.abort();
  await done;
  expect(w.gaps).toEqual([owed]);
});

const flush = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve();
};
const pass = async (seconds: number) => {
  for (let s = 0; s < seconds; s++) {
    jest.advanceTimersByTime(1_000);
    await flush();
  }
};

test("a refresh whose old socket Slack leaves open is closed here and replaced, and owes nothing", async () => {
  jest.useFakeTimers();
  const w = world([[hello, disconnect], [hello, event]]);
  const stop = new AbortController();
  try {
    const done = connectLoop(w.ctx, stop.signal, w.link);
    await pass(28);
    // Until it is closed, the old socket still delivers.
    w.hear(event);
    await flush();
    expect(w.delivered).toHaveLength(1);
    expect(w.sockets.opened).toBe(1);
    await pass(5);
    expect(w.sockets.opened).toBe(2);
    expect(w.delivered).toHaveLength(2);
    expect(w.gaps).toEqual([owed]);
    stop.abort();
    await done;
  } finally {
    jest.useRealTimers();
  }
});

test("a delivery that arrives while the old socket is closing is a gap", async () => {
  jest.useFakeTimers();
  const w = world([[hello, disconnect], [hello, event]], false);
  const stop = new AbortController();
  try {
    const done = connectLoop(w.ctx, stop.signal, w.link);
    await pass(31);
    w.hear(event);
    w.hear({ closed: "closed" });
    await pass(3);
    expect(w.delivered).toHaveLength(1);
    expect(w.gaps).toEqual([owed, owed]);
    stop.abort();
    await done;
  } finally {
    jest.useRealTimers();
  }
});

test("a socket whose close is never confirmed ends the listen, and no second one opens beside it", async () => {
  jest.useFakeTimers();
  const w = world([[hello, disconnect], [hello]], false);
  try {
    let failed: unknown;
    void connectLoop(w.ctx, new AbortController().signal, w.link).catch((err: unknown) => (failed = err));
    await pass(70);
    expect(String(failed)).toContain("did not close");
    expect(w.sockets.opened).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

// The whole listen on the fake clock, against a claim row whose renewals the test answers when it chooses (a slow database):
// a renewal lands only on the beat it was sent with, as the real compare-and-swap does.
async function slowClaim() {
  jest.useFakeTimers();
  const seen = { claims: 0, renewals: 0, opened: 0, closed: 0 };
  const row = { beat: "" };
  const slow: (() => void)[] = [];
  let beats = 0;
  let frames: (f: unknown) => void = () => undefined;
  const stop = new AbortController();
  const ctx = {
    call: { signal: stop.signal },
    http: { fetch: async () => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, team_id: "T1", user_id: "UBOT", url: "wss://slack.test/link" }) }) },
    db: {
      query: (sql: string, params: unknown[] = []) => {
        const beat = () => ({ rows: [{ beat: (row.beat = `b${++beats}`) }], rowCount: 1 });
        // Another sign-in holds the row once it is taken: it is claimed only once by this listen.
        if (sql === CLAIM) return Promise.resolve(row.beat === "theirs" ? { rows: [], rowCount: 0 } : (seen.claims++, beat()));
        if (sql !== RENEW) return Promise.resolve({ rows: [], rowCount: 0 });
        seen.renewals++;
        return new Promise((resolve) => slow.push(() => resolve(params[2] === row.beat ? beat() : { rows: [], rowCount: 0 })));
      },
    },
    host: async (fn: string, args: { keys?: string[] }) =>
      fn === "settings.read" ? Object.fromEntries((args.keys ?? []).map((k) => [k, { value: k === "slack_events" ? "socket" : [] }])) : {},
    stream: {
      open: async (_req: unknown, onFrame: (f: unknown) => void) => void (seen.opened++, (frames = onFrame)),
      send: async () => undefined,
      close: async () => void (seen.closed++, frames({ closed: "closed" })),
    },
  } as unknown as HostApi; // as: the listen reaches only these parts of the host
  const done = listen({ account: "default", position: null }, ctx);
  await flush();
  return {
    seen,
    row,
    async pass(seconds: number) {
      for (let s = 0; s < seconds; s += 5) {
        jest.advanceTimersByTime(5_000);
        await flush();
      }
    },
    async answer() {
      for (const a of slow.splice(0)) a();
      await flush();
    },
    async end() {
      stop.abort();
      await flush();
      for (const a of slow.splice(0)) a();
      await done;
      jest.useRealTimers();
    },
  };
}

test("a slow claim renewal keeps the sockets: no beat starts while one is in flight, and only the row says the claim is lost", async () => {
  const c = await slowClaim();
  try {
    expect(c.seen).toMatchObject({ claims: 1, opened: 1, closed: 0 });
    // Longer than the hold's own age with the first renewal unanswered: nobody else claimed, so the sockets stay.
    await c.pass(120);
    expect(c.seen).toMatchObject({ claims: 1, renewals: 1, opened: 1, closed: 0 });
    await c.answer();
    await c.pass(20);
    await c.answer();
    expect(c.seen).toMatchObject({ claims: 1, renewals: 2, opened: 1, closed: 0 });
    // Another sign-in took the row: the next renewal finds it and the sockets go.
    c.row.beat = "theirs";
    await c.pass(20);
    await c.answer();
    expect(c.seen).toMatchObject({ claims: 1, closed: 1 });
  } finally {
    await c.end();
  }
});
