import { expect, test } from "bun:test";
import { sourceWorld, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { primerSource } from "../src/source.ts";

const BASE = "https://primer.example.test";

async function primer(fn: (s: SourceWorld) => Promise<void>) {
  const s = await sourceWorld({ module: "primer", connection: "primer", impl: (now) => primerSource({ now }), at: new Date(), settings: { primer_mcp_url: `${BASE}/mcp` } });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

// The payloads of the legacy subscriber's tests: a comment, an automatic checkpoint, and Primer's event-row shape.
const comment = (c: string, o: { thread?: string; doc?: string; author?: string } = {}) => ({ type: "primer.comment.created", document_id: o.doc ?? "d1", version_id: "v1", thread_id: o.thread ?? "th1", comment_id: c, author_id: o.author ?? "u_someone" });
const version = (v: string, automatic = true) => ({ type: "primer.version.published", document_id: "d1", version_id: v, automatic, author_id: "u_editor" });
const row = (type: string, payload: Record<string, unknown>) => ({ namespace: "primer", type, documentId: "d1", payload });

const ids = async (s: SourceWorld) => (await s.events()).map((e) => e.source_id);

async function opened(s: SourceWorld, n = 1) {
  await s.keep();
  await until(`stream ${n} opened`, async () => s.streams.length >= n);
  return s.streams[n - 1]!;
}

test("primer: the held stream's comments and checkpoints become one event each, after the commit", () =>
  primer(async (s) => {
    await s.connect();
    const stream = await opened(s);
    expect(stream.req.url).toBe(`${BASE}/api/events/stream?scope=me`);
    stream.send(JSON.stringify(comment("c1")));
    stream.send(JSON.stringify(row("comment.created", { document_id: "d1", comment_id: "c2", thread_id: "th2", author_id: "u_owner" })));
    stream.send(JSON.stringify(version("v9")));
    // A frame twice is one event (Primer replays from Last-Event-ID); an event of another kind or without its ids is no event.
    stream.send(JSON.stringify(comment("c1")));
    stream.send(JSON.stringify({ type: "primer.document.renamed", document_id: "d1" }));
    stream.send(JSON.stringify({ type: "primer.comment.created", document_id: "d1" }));
    stream.send("not json");
    await until("three events", async () => (await s.events()).length === 3);
    const ev = await s.w.q("select body from events.log where source = 'primer' order by position");
    expect((await ids(s)).sort()).toEqual(["primer-comment:c1", "primer-comment:c2", "primer-version:v9"]);
    expect(ev.find((e) => e.body.id === "primer-comment:c1")?.body).toMatchObject({ kind: "primer.comment.created", resource: "d1", author: "u_someone", thread: "th1", data: { document_id: "d1", comment_id: "c1", thread_id: "th1", version_id: "v1", author_id: "u_someone" } });
    expect(ev.find((e) => e.body.id === "primer-version:v9")?.body).toMatchObject({ kind: "primer.version.published", data: { document_id: "d1", version_id: "v9", automatic: true, author_id: "u_editor" } });
  }), 30_000);

test("primer: a stream that ends is opened again with the last event id after a lost lease", () =>
  primer(async (s) => {
    await s.connect();
    const first = await opened(s);
    first.send(JSON.stringify({ ...comment("c1"), id: "evt-41" }));
    await until("the event is stored", async () => (await s.events()).length === 1);
    expect((await s.w.q("select position from core.source_accounts where source = 'primer'"))[0]?.position).toBe("evt-41");
    // The worker dies and its lease is lost: the next holder starts the stream again from the stored position.
    await s.w.q("update core.source_accounts set lease_holder = null, lease_until = null where source = 'primer'");
    first.send({ closed: "worker restarted" });
    const second = await opened(s, 2);
    expect(second.req.headers).toEqual({ "last-event-id": "evt-41" });
  }), 30_000);

test("primer: a replayed envelope equals the live one", () =>
  primer(async (s) => {
    await s.connect();
    const env = { type: "primer.event", payload: { account: "acct", frame: comment("c7") } };
    const r = await s.api?.replay(s.w.ws, "primer", "acct", [env]);
    expect(r).toEqual([{ committed: true }]);
    expect(await ids(s)).toEqual(["primer-comment:c7"]);
  }), 30_000);
