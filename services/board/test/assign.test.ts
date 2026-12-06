// Assigning and reassigning one of the owner's tasks is the issue update with `assignee` (and an optional note): the new holder,
// the end of the old holder's live run, the owner's note as a comment, and Today for a task handed back.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Issue, Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { startBoard } from "./board.js";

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
  let board: Awaited<ReturnType<typeof startBoard>> | undefined;
  beforeAll(async () => {
    board = await startBoard({ work, paperclip: pc, store });
  });
  afterAll(() => board?.close());
  beforeEach(() => {
    calls.length = 0;
    stopFails = false;
    store.delMeta(`handoff:${TASK}`);
    issue = fresh();
  });
  const patch = async (body: unknown) => {
    const r = await board!.request("PATCH", `/api/issues/${issue.id}`, body, { origin: "http://localhost:3120" });
    return { status: r.status, body: r.json ?? null };
  };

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

  it("masks a key the owner types into the hand-off note", async () => {
    const token = ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
    const r = await patch({ assignee: P, note: `use ${token}` });
    expect(r.status).toBe(200);
    const comment = calls.find((c) => c.startsWith("comment as owner"))!;
    expect(comment).toBe("comment as owner: use [secret masked]");
    expect(comment).not.toContain(token);
    expect(store.meta(`handoff:${TASK}`)).toBeUndefined();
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
