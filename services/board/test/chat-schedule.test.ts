// Aiden's `task_create` with `recurring.owner_words` and a structured `schedule`: the board checks the owner's message is the owner's own
// (its content is never parsed), validates the spec, and sets the repeat once per message.
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { asAgent } from "./caller.js";
import type { Agent, Comment, Issue, Paperclip, Routine } from "../src/paperclip.js";
import { Store } from "../src/store.js";

const ME = "user-1";
const agents: Agent[] = [
  { id: "00000000-0000-0000-0000-0000000000d1", name: "Chief of Staff", status: "idle", companyId: "co", metadata: { engine: "codex", setupKey: "aidenhq:chief-of-staff" } },
  { id: "00000000-0000-0000-0000-00000000000a", name: "Researcher", status: "idle", companyId: "co", metadata: { engine: "codex", setupKey: "aidenhq:assistant" } },
  { id: "00000000-0000-0000-0000-0000000000d2", name: "Scout", status: "idle", companyId: "co", metadata: { engine: "codex", setupKey: "aidenhq:scout" } },
];
const [COS, RESEARCHER, SCOUT] = agents.map((a) => a.id) as [string, string, string];
const dir = mkdtempSync(join(tmpdir(), "chat-schedule-"));
const grantsFile = join(dir, "grants.json");
const granted = { tools: { paperclip_tasks: ["task_create"] }, roles: ["kernel.board-writer"] };
writeFileSync(grantsFile, JSON.stringify({ agents: { [COS]: { key: "chief-of-staff", ...granted }, [SCOUT]: { key: "scout", tools: { paperclip_tasks: ["task_create"] }, roles: [] } } }));
process.env.AIDENHQ_GRANTS_FILE = grantsFile;

describe("task_create recurring.owner_words", () => {
  let issues: Issue[];
  let comments: Map<string, Comment[]>;
  let routines: Map<string, Routine & { triggers: NonNullable<Routine["triggers"]> }>;
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const make = (over: Partial<Issue>): Issue => ({ id: uuid(), identifier: `WOR-${seq}`, title: "t", description: "", status: "todo", priority: "medium", assigneeUserId: null, assigneeAgentId: null, assigneeAdapterOverrides: null, labels: [], ...over } as Issue);
  const say = (issue: Issue, body: string, over: Partial<Comment> = {}) => {
    const c: Comment = { id: uuid(), body, authorType: "user", authorUserId: ME, createdAt: new Date().toISOString(), ...over };
    comments.set(issue.id, [...(comments.get(issue.id) ?? []), c]);
    return c;
  };
  const pc = {
    me: async () => ME,
    agents: async () => agents,
    labels: async () => [],
    company: async () => ({ issuePrefix: "WOR" }),
    companyId: "co",
    issue: async (ref: string) => issues.find((i) => i.id === ref || i.identifier === ref) ?? Promise.reject(new Error("404")),
    openIssues: async () => issues.filter((i) => !["done", "cancelled"].includes(i.status)),
    comments: async (id: string) => comments.get(id) ?? [],
    updateIssue: async () => {},
    routine: async (id: string) => routines.get(id)!,
    request: async (method: string, path: string, body: Record<string, unknown>) => {
      if (method === "POST" && path === "/api/companies/co/routines") {
        const r = { id: uuid(), title: String(body.title), status: "active", triggers: [] };
        routines.set(r.id, r);
        return r;
      }
      const t = /^\/api\/routines\/([^/]+)\/triggers$/.exec(path);
      if (t && method === "POST") routines.get(t[1]!)!.triggers.push({ id: uuid(), kind: "schedule", enabled: true, label: String(body.label), cronExpression: String(body.cronExpression), timezone: String(body.timezone), nextRunAt: "2026-12-01T04:00:00Z" });
      return {};
    },
  } as unknown as Paperclip;
  const store = new Store(":memory:");
  const TOKEN = "t".repeat(64);
  const app = createApp({ paperclip: pc, store, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", allowedHosts: ["board:3122"], mode: "internal", internalToken: TOKEN });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (path: string, body: unknown, key = COS) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { "content-type": "application/json", host: "board:3122", authorization: `Bearer ${TOKEN}`, ...asAgent(key) } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });

  let chat: Issue, task: Issue;
  beforeEach(() => {
    issues = [];
    comments = new Map();
    routines = new Map();
    chat = make({ assigneeAgentId: COS, labels: [{ id: "l1", name: "chat" } as never] });
    task = make({ assigneeUserId: ME, title: "Summarise my GitHub PRs" });
    issues.push(chat, task);
  });
  const SPEC = { every: "2 hours", between: ["09:00", "17:00"], days: ["weekdays"], timezone: "Asia/Dubai" };
  const both = async (commentId: string, key = COS, schedule: Record<string, unknown> | null | undefined = undefined) => {
    const spec = schedule === undefined ? { at: "08:00", days: ["weekdays"] } : schedule;
    const body = { comment_id: commentId, ...(spec ? { schedule: spec } : {}) };
    const check = await post("/internal/recurring/chat", body, key);
    return check.status === 200 ? { check, set: await post(`/internal/issues/${task.identifier}/recurring-chat`, body, key) } : { check };
  };

  it("sets the task's repeat from the owner's own words and the structured schedule, once per message", async () => {
    const c = say(chat, "[telegram] every weekday at 8, summarise my GitHub PRs");
    task.description = `Summarise my PRs.\n\n<!-- source:owner-words:${c.id} -->`;
    const first = await both(c.id);
    expect(first.check.json.schedule.words).toBe("Mon–Fri at 8:00 AM");
    expect(first.set!.status).toBe(200);
    expect(first.set!.json.schedule).toEqual({ words: "Mon–Fri at 8:00 AM", nextRunAt: "2026-12-01T04:00:00Z" });
    expect([...routines.values()].map((r) => r.triggers.map((t) => t.cronExpression))).toEqual([["0 8 * * 1-5"]]);
    const again = await both(c.id);
    expect(again.set!.status).toBe(200);
    expect(routines.size).toBe(1);
    expect(store.recurring(task.id)?.schedule).toBe("on weekdays at 08:00");
    // A replay of the original filing leaves what the owner did since: stopped stays stopped.
    store.stopRecurring(task.id);
    const replay = await both(c.id);
    expect(replay.set!.json).toMatchObject({ schedule: null, recurring: null });
    expect(store.recurring(task.id)).toBeUndefined();
    expect(routines.size).toBe(1);
  });

  it("refuses a task that wasn't filed from that message", async () => {
    const c = say(chat, "every weekday at 8, summarise my PRs");
    task.description = "Another task.";
    expect((await both(c.id)).set!.status).toBe(403);
    expect(routines.size).toBe(0);
  });

  it("refuses a message that isn't the owner's or the caller can't use, and a missing or invalid schedule", async () => {
    const c = say(chat, "every weekday at 8, summarise my PRs");
    task.description = `Summarise.\n\n<!-- source:owner-words:${c.id} -->`;
    // No spec: the board refuses and names the accepted shape with examples; nothing is created.
    const none = await both(c.id, COS, null);
    expect(none.check.status).toBe(400);
    expect(none.check.json.error).toMatch(/every: "2 hours"/);
    expect(none.check.json.error).toMatch(/Try "\{ every: "2 hours"/);
    // An invalid spec is the same 400.
    const bad = await both(c.id, COS, { every: "2 hours" });
    expect(bad.check.status).toBe(400);
    expect(bad.check.json.error).toMatch(/needs between/);
    // A comment that isn't the owner's is a 403 whatever the spec.
    const agentSaid = say(chat, "every weekday at 8", { authorType: "agent", authorUserId: null, authorAgentId: COS });
    expect((await both(agentSaid.id)).check.status).toBe(403);
    // A voice note is refused.
    const voice = say(chat, "[telegram voice] every weekday at 8");
    expect((await both(voice.id)).check.status).toBe(403);
    // A caller without the board-writer role is refused before any schedule is read.
    expect((await both(c.id, SCOUT)).check.status).toBe(403);
    expect(routines.size).toBe(0);
  });

  it("still creates the repeat from an owner message more than 2 hours old", async () => {
    const old = new Date(Date.now() - 5 * 3600_000).toISOString();
    const c = say(chat, "[telegram] every 2 hours on weekdays between 9am and 5pm, Dubai time", { createdAt: old });
    task.description = `Summarise my PRs.\n\n<!-- source:owner-words:${c.id} -->`;
    const first = await both(c.id, COS, SPEC);
    expect(first.check.status).toBe(200);
    expect(first.check.json.schedule.words).toBe("Every 2 hours, Mon–Fri, 9:00 AM to 5:00 PM");
    expect(first.set!.status).toBe(200);
    expect(first.set!.json.schedule).toEqual({ words: "Every 2 hours, Mon–Fri, 9:00 AM to 5:00 PM", nextRunAt: "2026-12-01T04:00:00Z" });
    // The triggers: 09, 11, 13 and 15 in Asia/Dubai, Mon–Fri, the end excluded.
    const [r] = [...routines.values()];
    expect(r!.triggers.map((t) => [t.cronExpression, t.timezone])).toEqual([["0 9-15/2 * * 1-5", "Asia/Dubai"]]);
    expect(store.recurring(task.id)).toMatchObject({ crons: ["0 9-15/2 * * 1-5"], zone: "Asia/Dubai" });
  });
});
