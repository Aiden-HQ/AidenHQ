// End to end against a fake Primer event stream and a fake kernel: a comment wakes its document's task once (a replay after a
// restart doesn't); a burst is one wake until the agent's next reply or version; the connector's own authorization's writes
// never wake; a version covers the comments pending when it started; people's live edits wake like a comment; notices say
// whether the owner wrote; a client's `primer`-namespace event is not a lifecycle row; a closed task gets one Revisions task.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { COALESCE_MS, createSubscriber, type Kernel } from "../src/subscriber.js";

const T1 = "11111111-1111-4111-8111-111111111111";
const OTHER = { kind: "oauth_grant", authId: "auth-org", label: "Primer CLI", agent: null, ownAct: false };
const OWN = { kind: "oauth_grant", authId: "auth-own", label: "AidenHQ", agent: { id: "agent-1", label: "Agent One" }, ownAct: false };
const SESSION = { kind: "session", authId: null, label: null, agent: null, ownAct: true };

function harness(closed = new Set<string>(), gone = new Set<string>(), me: Record<string, unknown> | null = { id: "u_owner" }) {
  const clock = { t: 1_000_000 };
  const wakes: { task: string; text: string }[] = [], filed: any[] = [];
  const owners: Record<string, { task: string; agent: string }> = { d1: { task: T1, agent: "agent-1" } };
  const kernel: Kernel = {
    wake: async (task, text) => {
      if (gone.has(task)) throw Object.assign(new Error("no task"), { status: 404 });
      return closed.has(task) ? { posted: false, closed: true } : (wakes.push({ task, text }), { posted: true });
    },
    file: async (b) => (filed.push(b), { id: `rev-${filed.length}` }),
  };
  // Primer's stream: each connection gets the events after its Last-Event-ID, then stays open until the test closes it.
  const events: string[] = [];
  const streams: { ctl: ReadableStreamDefaultController<Uint8Array>; from: number }[] = [];
  const seen: (string | null)[] = [];
  let authStatus: number | undefined; // when set, GET /api/authorizations answers this instead
  const fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/api/documents/d1")) return new Response(JSON.stringify({ title: "Q3 plan" }));
    if (String(url).endsWith("/api/me")) return me ? new Response(JSON.stringify(me)) : new Response("{}", { status: 503 });
    if (String(url).endsWith("/api/authorizations")) return authStatus ? new Response("{}", { status: authStatus }) : new Response(JSON.stringify({ authorizations: [{ kind: "oauth_grant", id: "auth-own", label: "AidenHQ" }] }));
    const h = new Headers(init.headers);
    seen.push(h.get("last-event-id"));
    const from = Number(h.get("last-event-id") ?? 0);
    const body = new ReadableStream<Uint8Array>({ start: (ctl) => { streams.push({ ctl, from }); events.slice(from).forEach((e) => ctl.enqueue(new TextEncoder().encode(e))); } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
  /** A stream frame. `audience: null` (or omitted for an old Primer) leaves out `audience`, and the namespace marks it. */
  const emit = (payload: Record<string, unknown>, row: { namespace?: string; type?: string; audience?: string | null; via?: unknown; authorId?: string } = {}) => {
    const n = events.length + 1;
    const frame = {
      id: n,
      ...(row.namespace === undefined ? { namespace: "primer" } : row.namespace ? { namespace: row.namespace } : {}),
      type: row.type ?? "comment.created",
      payload,
      ...(row.audience === null ? {} : { audience: row.audience ?? "readers" }),
      ...(row.via === undefined ? {} : { via: row.via }),
      ...(row.authorId ? { authorId: row.authorId } : {}),
    };
    const e = `id: ${n}\ndata: ${JSON.stringify(frame)}\n\n`;
    events.push(e);
    streams.at(-1)?.ctl.enqueue(new TextEncoder().encode(e));
    return e;
  };
  const stateFile = join(mkdtempSync(join(tmpdir(), "primer-sub-")), "comments.json");
  const make = (over: Partial<Parameters<typeof createSubscriber>[0]> = {}) => createSubscriber({ primer: "http://primer-server:3000", headers: async () => ({ authorization: "Bearer primer_pat_test" }), kernel, owner: (d) => owners[d], recordOwner: (d, o) => void (owners[d] = o), stateFile, log: () => {}, fetch, now: () => clock.t, ...over });
  const later = () => void (clock.t += COALESCE_MS + 1);
  return { wakes, filed, emit, streams, seen, make, owners, later, auth: (status?: number) => void (authStatus = status) };
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const until = async (ok: () => boolean): Promise<void> => { for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); };
const c = (comment_id: string, thread_id = "th1", document_id = "d1", author_id = "u_someone") => ({ document_id, version_id: "v1", thread_id, comment_id, author_id });

describe("the comment wake loop", () => {
  it("wakes the publishing task once per comment, with ids only; a replay after a restart wakes nobody", async () => {
    const h = harness();
    const s = h.make();
    void s.run();
    await settle();
    h.emit({ ...c("c1"), body: "Please cut section 2" }, { via: OTHER });
    h.emit(c("x1", "th9", "unmapped-doc"), { via: OTHER }); // a document no agent published: nothing
    await settle();
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]!.task).toBe(T1);
    expect(h.wakes[0]!.text).toMatch(/document d1 \(thread th1, comment c1;/);
    expect(h.wakes[0]!.text).not.toMatch(/section 2/);
    expect(h.wakes[0]!.text).toMatch(/^New comment by someone else on/);
    // Later, while the agent's run is live: a second notice on the same task (dispatch delivers it into that run).
    h.later();
    h.emit(c("c2", "th2"), { via: OTHER });
    await settle();
    expect(h.wakes.map((w) => w.task)).toEqual([T1, T1]);
    expect(h.wakes[1]!.text).toMatch(/comment c2; 2 comments not yet addressed/);
    s.stop();
    // A restart resumes after the last handled event; even a full replay is no second wake.
    const again = h.make();
    void again.run();
    await settle();
    expect(h.seen.at(-1)).toBe("3");
    await again.handle({ id: "1", type: "primer.comment.created", data: c("c1"), audience: "readers", namespace: "primer", via: OTHER });
    expect(h.wakes).toHaveLength(2);
    again.stop();
  });

  it("says when the owner wrote, by the session provenance, and the owner's comment always wakes", async () => {
    const h = harness();
    const s = h.make();
    void s.run();
    await settle();
    h.emit(c("c1"), { via: OTHER });
    await settle();
    // Inside the coalescing window: a non-owner comment would wait, an owner's wakes now. The session must be the
    // principal the connector acts for.
    h.emit(c("c2", "th2", "d1", "u_owner"), { via: SESSION });
    await settle();
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1]!.text).toMatch(/^New comment by the owner on/);
    // A grant holding `decide` counts as the owner's own word too.
    h.emit(c("c3", "th3", "d1", "u_owner"), { via: { ...OTHER, ownAct: true } });
    await settle();
    expect(h.wakes).toHaveLength(3);
    expect(h.wakes[2]!.text).toMatch(/^New comment by the owner on/);
    // Another person's own session or `decide` grant on the same shared document is not the owner.
    h.later();
    h.emit(c("c4", "th4", "d1", "u_other"), { via: SESSION });
    await settle();
    h.later();
    h.emit(c("c5", "th5", "d1", "u_other"), { via: { ...OTHER, ownAct: true } });
    await settle();
    expect(h.wakes).toHaveLength(5);
    expect(h.wakes[3]!.text).toMatch(/^New comment by someone else on/);
    expect(h.wakes[4]!.text).toMatch(/^New comment by someone else on/);
    s.stop();
  });

  it("recognises the owner's own comment when the connector is a self-host agent user", async () => {
    const h = harness(new Set<string>(), new Set<string>(), { id: "u_agents", kind: "agent", viaUserId: "u_owner" });
    const s = h.make();
    void s.run();
    await settle();
    h.emit(c("c1"), { via: OTHER });
    await settle();
    h.emit(c("c2", "th2", "d1", "u_owner"), { via: SESSION });
    await settle();
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[0]!.text).toMatch(/^New comment by someone else on/);
    // Inside the coalescing window the first comment opened, the owner's comment still wakes.
    expect(h.wakes[1]!.text).toMatch(/^New comment by the owner on/);
    s.stop();
  });

  it("does not wake on its own agent identity's checkpoint when provenance is present", async () => {
    const h = harness(new Set<string>(), new Set<string>(), { id: "u_agents", kind: "agent", viaUserId: "u_owner" });
    const s = h.make();
    void s.run();
    await settle();
    h.emit({ document_id: "d1", version_id: "v30", author_id: "u_agents", automatic: true }, { type: "version.published", via: SESSION });
    await settle();
    expect(h.wakes).toHaveLength(0);
    s.stop();
  });

  it("holds the stream's first event until its authorization check answers", async () => {
    const h = harness();
    h.auth(503);
    const s = h.make();
    void s.run();
    await settle();
    h.emit(c("c1"), { via: OTHER });
    await settle();
    expect(h.wakes).toHaveLength(0);
    expect(s.state().held?.id).toBe("1");
    h.auth();
    await new Promise((r) => setTimeout(r, 1200)); // the reconnect backoff, then the held event is handled
    expect(h.wakes).toHaveLength(1);
    expect(s.state().held).toBeUndefined();
    expect(s.state().cursor).toBe("1");
    s.stop();
  });

  it("opens the stream once the address is saved after boot", async () => {
    const h = harness();
    let base = "";
    const s = h.make({
      primer: () => base,
      headers: async () => {
        if (!base) throw new Error("not signed in yet");
        return { authorization: "Bearer primer_pat_test" };
      },
    });
    void s.run();
    await settle();
    expect(h.streams).toHaveLength(0);
    base = "http://primer-server:3000";
    await until(() => h.streams.length === 1);
    expect(h.streams).toHaveLength(1);
    s.stop();
  });

  it("does not replay forever when /api/authorizations refuses permanently", async () => {
    const h = harness();
    h.auth(403);
    const s = h.make();
    const row = { id: "1", type: "primer.comment.created", data: c("c1"), audience: "readers", via: OTHER };
    expect(await s.handle(row)).toBe(true);
    expect(h.wakes).toHaveLength(1);
    expect(s.state().cursor).toBe("1");
    s.stop();
  });

  it("never wakes on the connector's own authorization's writes", async () => {
    const h = harness();
    const s = h.make();
    void s.run();
    await settle();
    h.emit(c("own1"), { via: OWN });
    await settle();
    expect(h.wakes).toHaveLength(0);
    // A different authorization (another instance, or a CLI acting as the owner) does wake.
    h.emit(c("other1"), { via: OTHER });
    await settle();
    expect(h.wakes).toHaveLength(1);
    s.stop();
  });

  it("replays an event rather than wake on its own write when the authorization check is unavailable", async () => {
    const h = harness();
    const s = h.make();
    const row = { id: "1", type: "primer.comment.created", data: c("own1"), audience: "readers", via: OWN };
    h.auth(503);
    // The connector can't tell whose write this is, so the event stays unacknowledged: no wake, no cursor advance.
    expect(await s.handle(row)).toBe(false);
    expect(h.wakes).toHaveLength(0);
    expect(s.state().cursor).toBeUndefined();
    expect(s.state().processed).not.toContain("own1");
    // Once /api/authorizations answers, the replayed event is the connector's own: acknowledged, still no wake.
    h.auth();
    expect(await s.handle(row)).toBe(true);
    expect(h.wakes).toHaveLength(0);
    expect(s.state().cursor).toBe("1");
    expect(s.state().processed).toContain("own1");
  });

  it("tells lifecycle rows apart by the readers audience, never by the primer namespace", async () => {
    const h = harness();
    const s = h.make();
    void s.run();
    await settle();
    // A client may write the primer namespace: its rows are not lifecycle and wake nobody.
    h.emit({ document_id: "d1", note: "client data" }, { namespace: "primer", type: "custom", audience: "collaborators", via: OTHER });
    h.emit(c("client-row"), { namespace: "primer", type: "comment.created", audience: "author", via: OTHER });
    await settle();
    expect(h.wakes).toHaveLength(0);
    // The same row shapes, with the server-only readers audience, are lifecycle.
    h.emit(c("lifecycle"), { namespace: "primer", type: "comment.created", audience: "readers", via: OTHER });
    await settle();
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]!.text).toMatch(/comment lifecycle;/);
    s.stop();
  });

  it("files one Revisions task for a closed publishing task and reuses it", async () => {
    const h = harness(new Set([T1]));
    const s = h.make();
    await s.handle({ id: "1", type: "primer.comment.created", data: c("c1"), audience: "readers", via: OTHER });
    h.later();
    await s.handle({ id: "2", type: "primer.comment.created", data: c("c2", "th2"), audience: "readers", via: OTHER });
    expect(h.filed).toHaveLength(1);
    expect(h.filed[0]).toMatchObject({ title: "Revisions: Q3 plan", agent: "agent-1", source: "primer-revisions:d1:0", parent: T1 });
    expect(h.filed[0].description).toMatch(/document d1/);
    // The new task starts its agent by itself; the next comment is a notice on it.
    expect(h.wakes).toEqual([{ task: "rev-1", text: expect.stringMatching(/comment c2;/) }]);
    expect(h.owners.d1).toEqual({ task: "rev-1", agent: "agent-1" }); // its versions and replies there are the agent's own
  });

  it("wakes on a person's live-edit checkpoint, not on an explicit publish, and never on the connector's own edit", async () => {
    const h = harness();
    const s = h.make();
    const version = (version_id: string, author_id = "u_someone") => ({ document_id: "d1", version_id, number: 2, author_id, automatic: true });
    await s.handle({ id: "1", type: "primer.version.published", data: version("v9"), audience: "readers", via: OTHER });
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]!.text).toMatch(/edited directly by someone else.*checkpoint version v9/);
    await s.handle({ id: "2", type: "primer.version.published", data: { ...version("v10"), automatic: false }, audience: "readers", via: OTHER });
    expect(h.wakes).toHaveLength(1);
    h.later(); // the first wake makes the document coalesce for a burst; a later checkpoint wakes again
    await s.handle({ id: "3", type: "primer.version.published", data: version("v11", "u_owner"), audience: "readers", via: SESSION });
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1]!.text).toMatch(/edited directly by the owner/);
    await s.handle({ id: "4", type: "primer.version.published", data: version("v12"), audience: "readers", via: OWN });
    expect(h.wakes).toHaveLength(2);
  });

  it("keeps the bundled Primer's /api/me rule when provenance is absent", async () => {
    const h = harness(new Set<string>(), new Set<string>(), { id: "u_agents", kind: "agent", viaUserId: "u_owner" });
    const s = h.make();
    // No via and no audience: the old stream shape, read by viaUserId/author id.
    await s.handle({ id: "1", type: "primer.comment.created", data: c("old-owner", "th1", "d1", "u_owner"), namespace: "primer" });
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]!.text).toMatch(/^New comment by the owner on/);
    h.later(); // the owner's wake coalesces the agent's burst on the same document
    await s.handle({ id: "2", type: "primer.comment.created", data: c("old-agent", "th2", "d1", "u_someone"), namespace: "primer" });
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1]!.text).toMatch(/^New comment by someone else on/);
    // Its own agent identity's automatic checkpoint is not a person's live edit.
    await s.handle({ id: "3", type: "primer.version.published", data: { document_id: "d1", version_id: "v20", author_id: "u_agents", automatic: true }, namespace: "primer" });
    expect(h.wakes).toHaveLength(2);
  });
});
