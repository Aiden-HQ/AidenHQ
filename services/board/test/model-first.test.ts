// Home works without a model, and a model-backed send says so (src/app.ts requireModel, read with the board key): a new chat and a fast-lane message are
// refused with "Connect a model first" before any task or message exists; once a model is ready the same send goes through.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { MODEL_FIRST } from "../src/model-first.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";
import { fakeStates } from "./fake-states.js";

const cfg = mkdtempSync(join(tmpdir(), "model-first-"));
writeFileSync(join(cfg, "paperclip.yaml"), "agents:\n  chief-of-staff: { name: Aiden, teammate: { job: Chief of staff, sample: Ask me, staff: [], controls: [], face: null } }\n");
writeFileSync(join(cfg, "grants.json"), JSON.stringify({ agents: { cos: { key: "chief-of-staff" } } }));
process.env.BOARD_PAPERCLIP_CONFIG = join(cfg, "paperclip.yaml");
process.env.AIDENHQ_GRANTS_FILE = join(cfg, "grants.json");

describe("a send before a model is connected", () => {
  let ready = false;
  const created: unknown[] = [];
  const pc = {
    me: async () => "me-1",
    agents: async () => [{ id: "cos", name: "Aiden", status: "idle", metadata: { engine: "codex", setupKey: "aidenhq:chief-of-staff" } }],
    labels: async () => [{ id: "l1", name: "chat", color: "#0ea5e9" }],
    company: async () => ({ issuePrefix: "WOR" }),
    openIssues: async () => [],
    createIssue: async (i: unknown) => (created.push(i), { id: "i1", identifier: "WOR-1" }),
  } as unknown as Paperclip;
  const who = { account: { id: "owner", email: "o@example.com", name: "Sam", role: "admin", owner: true }, session: { id: "s", expiresAt: "" }, ready: true, token: "t" };
  const accounts = { sessionOf: async () => who, modelReady: async () => ({ ready, model_state: "ready" }) };
  const app = createApp({ taskStates: fakeStates([]), paperclip: pc, store: new Store(":memory:"), records: fakeRecords([]), log: pino({ level: "silent" }), allowedHosts: ["localhost:3120"], staticDir: "/nonexistent", timezone: "UTC", session: () => ({ accountId: "owner", role: "admin" as const }), accounts: accounts as never });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" }, body: JSON.stringify(body) });

  it("answers Connect a model first and creates nothing, then goes through once a model is ready", async () => {
    const no = await post("/api/chats", { text: "What can you do?" });
    expect(no.status).toBe(409);
    expect(((await no.json()) as { error: string }).error.startsWith(MODEL_FIRST)).toBe(true);
    expect((await post("/api/lane/chief-of-staff/messages", { text: "hello" })).status).toBe(409);
    expect(created).toEqual([]);

    ready = true;
    const yes = await post("/api/chats", { text: "What can you do?" });
    expect(yes.status).toBe(200);
    expect(created).toHaveLength(1);
  });
});

describe("a reply to an existing chat before a model is connected", () => {
  const chatLabel = { id: "33333333-3333-3333-3333-333333333333", name: "chat", color: "#0ea5e9" };
  const base = { priority: "medium", assigneeUserId: null, assigneeAdapterOverrides: null, createdAt: "2026-11-10T10:00:00.000Z", updatedAt: "2026-11-10T10:05:00.000Z" };
  const chat = { ...base, id: "11111111-1111-1111-1111-111111111111", identifier: "WOR-10", title: "Move the brief", description: "", status: "todo", assigneeAgentId: "cos", labels: [chatLabel] };
  const task = { ...base, id: "22222222-2222-2222-2222-222222222222", identifier: "WOR-11", title: "My task", description: "", status: "todo", assigneeAgentId: null, assigneeUserId: "me-1" };
  const posted: string[] = [];
  const updates: { id: string; body: unknown }[] = [];
  const pc = {
    me: async () => "me-1",
    agents: async () => [{ id: "cos", name: "Aiden", status: "idle", metadata: { engine: "codex", setupKey: "aidenhq:chief-of-staff" } }],
    labels: async () => [chatLabel],
    company: async () => ({ issuePrefix: "WOR" }),
    openIssues: async () => [chat, task],
    issue: async (ref: string) => [chat, task].find((i) => i.id === ref || i.identifier === ref) ?? Promise.reject(new Error("404")),
    comments: async () => [],
    addComment: async (_id: string, body: string) => (posted.push(body), { id: `p${posted.length}` }),
    updateIssue: async (id: string, body: unknown) => void updates.push({ id, body }),
  } as unknown as Paperclip;
  const who = { account: { id: "owner", email: "o@example.com", name: "Sam", role: "admin", owner: true }, session: { id: "s", expiresAt: "" }, ready: true, token: "t" };
  const accounts = { sessionOf: async () => who, modelReady: async () => ({ ready: false, model_state: "none" }) };
  const states = fakeStates([]);
  const app = createApp({ taskStates: states, paperclip: pc, store: new Store(":memory:"), records: fakeRecords([]), log: pino({ level: "silent" }), allowedHosts: ["localhost:3120"], staticDir: "/nonexistent", timezone: "UTC", session: () => ({ accountId: "owner", role: "admin" as const }), accounts: accounts as never });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" }, body: JSON.stringify(body) });

  it("is refused with Connect a model first, storing nothing and reopening nothing", async () => {
    const no = await post("/api/issues/WOR-10/comments", { body: "hello", brief: true });
    expect(no.status).toBe(409);
    expect(((await no.json()) as { error: string }).error.startsWith(MODEL_FIRST)).toBe(true);
    expect(posted).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("still accepts an ordinary task comment with no model", async () => {
    const yes = await post("/api/issues/WOR-11/comments", { body: "hello", brief: true });
    expect(yes.status).toBe(200);
    expect(posted).toEqual(["hello"]);
  });

  it("refuses a chat's answer from the question form before it is claimed or posted", async () => {
    const no = await post("/api/issues/WOR-10/answer", { body: "Wait", wait_since: "2026-11-10T10:00:00.000Z" });
    expect(no.status).toBe(409);
    expect(((await no.json()) as { error: string }).error.startsWith(MODEL_FIRST)).toBe(true);
    expect(posted).toEqual(["hello"]);
    expect(states.claims).toEqual([]);
  });

  it("still takes an ordinary task's answer with no model", async () => {
    const yes = await post("/api/issues/WOR-11/answer", { body: "Wait", wait_since: "2026-11-10T10:00:00.000Z" });
    expect(yes.status).toBe(200);
    expect(posted).toEqual(["hello", "Wait"]);
    expect(states.claims).toEqual([`claim ${task.id} 2026-11-10T10:00:00.000Z`]);
  });
});
