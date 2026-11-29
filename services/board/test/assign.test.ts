// Assigning and reassigning one of the owner's tasks is the issue update with `assignee` (and an optional note): the new holder,
// the end of the old holder's live run, the owner's note as a comment, and Today for a task handed back.
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import type { Issue, Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

const R = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TASK = "11111111-1111-4111-8111-111111111111";
const calls: string[] = [];
let issue: Issue;
const fresh = (over: Partial<Issue> = {}): Issue => ({ id: TASK, identifier: "WOR-1", title: "Plan the offsite", description: "", status: "todo", priority: "medium", assigneeUserId: null, assigneeAgentId: R, assigneeAdapterOverrides: null, labels: [], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...over }) as Issue;
const agent = (id: string, name: string, title: string) => ({ id, name, title, status: "idle", metadata: { setupKey: `aidenhq:${name}`, tier: "local" } });
const pc = new Proxy(
  {
    me: async () => "me",
    company: async () => ({ issuePrefix: "WOR" }),
    labels: async () => [],
    agents: async () => [agent(R, "Researcher", "Research and drafts"), agent(P, "Planner", "Plans events")],
    issue: async () => issue,
    updateIssue: async (_id: string, body: Record<string, unknown>) => (calls.push(`patch ${JSON.stringify(body)}`), (issue = { ...issue, ...body } as Issue)),
    addComment: async (_id: string, body: string, typed?: boolean) => (calls.push(`comment ${typed ? "as owner" : ""}: ${body}`), { id: "c1" }),
  },
  { get: (t, k) => (k in t ? (t as any)[k] : k === "then" ? undefined : async () => (/^(comments|attachments|children|openIssues)$/.test(String(k)) ? [] : undefined)) },
) as unknown as Paperclip;

describe("PATCH /api/issues/:ref with an assignee", () => {
  let stopFails = false;
  const work = { job: async () => null, task: async () => [], agent: async () => [], activity: async () => ({ running: [], recent: [], queued: [], parked: [], failing: [] }), stop: async (what: object, account: string) => (calls.push(`stop ${JSON.stringify(what)} by ${account}`), stopFails ? Promise.reject(new Error("kernel down")) : []) };
  const store = new Store(":memory:");
  const app = createApp({ work, paperclip: pc, store, log: pino({ level: process.env.LOUD ? "error" : "silent" }), allowedHosts: ["localhost:3120"], staticDir: "/nonexistent", timezone: "UTC", session: () => ({ accountId: "owner", role: "admin" as const }) });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  beforeEach(() => {
    calls.length = 0;
    stopFails = false;
    store.delMeta(`handoff:${TASK}`);
    issue = fresh();
  });
  const patch = (body: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "PATCH", path: `/api/issues/${issue.id}`, headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1", origin: "http://localhost:3120" } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });

  it("agent to agent: the new holder, the old run stopped, then the owner's note as a comment", async () => {
    const r = await patch({ assignee: P, note: "Start with the venue shortlist" });
    expect(r.status).toBe(200);
    expect(calls).toEqual([`patch ${JSON.stringify({ assigneeAgentId: P, assigneeUserId: null, assigneeAdapterOverrides: null })}`, `stop ${JSON.stringify({ task: issue.id, agent: R })} by owner`, "comment as owner: Start with the venue shortlist"]);
  });

  it("agent to me: no run left, back in Today", async () => {
    store.move(issue.id, "triage", "top");
    expect((await patch({ assignee: "me" })).status).toBe(200);
    // The stop names the outgoing agent, not every job on the task.
    expect(calls).toEqual([`patch ${JSON.stringify({ assigneeUserId: "me", assigneeAgentId: null, assigneeAdapterOverrides: null })}`, `stop ${JSON.stringify({ task: issue.id, agent: R })} by owner`]);
    expect(store.placements().get(issue.id)?.bucket).toBe("today");
  });

  it("me to agent: nothing to stop, and a parked task starts", async () => {
    issue = fresh({ assigneeAgentId: null, assigneeUserId: "me", status: "backlog" });
    expect((await patch({ assignee: P })).status).toBe(200);
    expect(calls).toEqual([`patch ${JSON.stringify({ assigneeAgentId: P, assigneeUserId: null, assigneeAdapterOverrides: null, status: "todo" })}`]);
  });

  it("a hand-off whose stop failed finishes on the retry with the retry's note", async () => {
    stopFails = true;
    expect((await patch({ assignee: P, note: "Start with the venue shortlist" })).status).toBe(502);
    expect(calls).toEqual([`patch ${JSON.stringify({ assigneeAgentId: P, assigneeUserId: null, assigneeAdapterOverrides: null })}`, `stop ${JSON.stringify({ task: issue.id, agent: R })} by owner`]);
    stopFails = false;
    calls.length = 0;
    expect((await patch({ assignee: P, note: "Use the smaller room" })).status).toBe(200);
    // The move is idempotent; the retry, which no longer looks like a hand-off, still stops the outgoing run and posts the note
    // the owner sent with it, not the one the failed first attempt recorded.
    expect(calls).toEqual([`patch ${JSON.stringify({ assigneeAgentId: P, assigneeUserId: null, assigneeAdapterOverrides: null })}`, `stop ${JSON.stringify({ task: issue.id, agent: R })} by owner`, "comment as owner: Use the smaller room"]);
  });

  it("refuses a finished task, a note to the owner and a note without a hand-off", async () => {
    issue = fresh({ status: "done" });
    expect((await patch({ assignee: P })).status).toBe(409);
    issue = fresh();
    expect((await patch({ assignee: "me", note: "hi" })).status).toBe(400);
    expect((await patch({ assignee: R, note: "hi" })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
