// A task's page reads its sub-tasks and their latest words in one kernel call, not one per task: the lineage strip of a task
// with 20 sub-tasks (each with one of its own) and the feature cost of the same tree. Real Paperclip client over a fake fetch
// standing for the kernel's /v1/cp routes, which counts every call it gets.
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";
import { fakeStates } from "./fake-states.js";
import { stubGlobal, unstubAllGlobals } from "./stubs.js";

const CO = "00000000-0000-4000-8000-000000000001";
const KEY = "the-boards-kernel-key";
const ME = "me";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const issue = (n: number, parentId: string | null) => ({ id: id(n), identifier: `WOR-${n}`, title: `Task ${n}`, description: null, status: "in_progress", priority: "medium", assigneeUserId: parentId ? null : ME, assigneeAgentId: parentId ? "aiden" : null, assigneeAdapterOverrides: null, parentId, createdAt: "2026-11-12T08:00:00.000Z", updatedAt: "2026-11-12T08:00:00.000Z" });
const KIDS = 20;
// WOR-1 holds WOR-2..21, and each of those holds one more (WOR-22..41).
const all = [issue(1, null), ...Array.from({ length: KIDS }, (_, i) => issue(i + 2, id(1))), ...Array.from({ length: KIDS }, (_, i) => issue(i + KIDS + 2, id(i + 2)))];
const comment = (task: string) => ({ id: `c-${task}`, body: "done with my part", authorType: "agent", authorAgentId: "aiden", createdAt: "2026-11-12T09:00:00.000Z" });
const agents = [{ id: "aiden", name: "Aiden", status: "idle", metadata: { setupKey: "aidenhq:chief-of-staff" } }];

/** Every kernel call the board made, as "METHOD path". */
const calls: string[] = [];
const fakeFetch = (async (url: URL, init: RequestInit = {}) => {
  const method = init.method ?? "GET";
  const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
  calls.push(`${method} ${url.pathname}`);
  if (url.pathname === "/v1/cp/tasks") {
    const b = JSON.parse(String(init.body)) as { ids: string[]; depth: number; comments: number };
    const kids = (p: string) => all.filter((i) => i.parentId === p);
    const children: Record<string, unknown[]> = {}, comments: Record<string, unknown[]> = {};
    let level = b.ids;
    for (let d = 0; d < b.depth; d++) {
      for (const p of level) children[p] = kids(p);
      level = level.flatMap((p) => kids(p).map((k) => k.id));
      if (b.comments) for (const k of level) comments[k] = [comment(k)];
    }
    return json({ children, comments, truncated: false });
  }
  const path = url.pathname.replace(/^\/v1\/cp\/read/, "");
  const one = /^\/api\/issues\/([^/]+)$/.exec(path);
  if (path === "/api/cli-auth/me") return json({ userId: ME });
  if (path === `/api/companies/${CO}`) return json({ issuePrefix: "WOR" });
  if (path === `/api/companies/${CO}/agents`) return json(agents);
  if (path === `/api/companies/${CO}/issues`) { const p = url.searchParams.get("parentId"); return json(p ? all.filter((i) => i.parentId === p) : all); }
  if (/^\/api\/issues\/[^/]+\/comments$/.test(path)) return json([comment(path.split("/")[3]!)]);
  if (one) return json(all.find((i) => i.id === one[1] || i.identifier === one[1]));
  return json([]);
}) as unknown as typeof fetch;

describe("a task's page reads its sub-tasks in one kernel call", () => {
  const app = createApp({ taskStates: fakeStates(), paperclip: new Paperclip("http://kernel", CO, KEY, fakeFetch), store: new Store(":memory:"), records: fakeRecords(), gateway: { url: "http://gateway", token: "t" }, log: pino({ level: "silent" }), allowedHosts: ["localhost:3120"], staticDir: "/nonexistent", timezone: "UTC", session: () => ({ accountId: "owner", role: "admin" as const }) });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
    // The kernel's cost report (a global fetch call, not the Paperclip client's): no usage.
    stubGlobal("fetch", async (url: string) => Response.json(String(url).endsWith("/runs") ? { tasks: [], unattributed: null } : []));
  });
  afterAll(() => (app.close(), unstubAllGlobals()));
  const get = (path: string) =>
    new Promise<any>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path, headers: { host: "localhost:3120" } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(JSON.parse(text)));
      });
      req.on("error", reject);
      req.end();
    });

  it("the lineage strip: one call for two levels of sub-tasks and each one's latest word", async () => {
    calls.length = 0;
    const view = await get("/api/issues/WOR-1/lineage");
    expect(view.children).toHaveLength(KIDS);
    expect(view.children[0].children).toHaveLength(1);
    expect(view.children[0].latest.text).toBe("done with my part");
    expect(view.children[0].children[0].latest.text).toBe("done with my part");
    expect(calls.filter((c) => c === "POST /v1/cp/tasks")).toHaveLength(1);
    expect(calls.filter((c) => /issues\?|comments/.test(c))).toEqual([]);
  });

  it("the feature cost: the whole tree in one call", async () => {
    calls.length = 0;
    const view = await get("/api/issues/WOR-1/feature-cost");
    expect(view.cost.tasks).toBe(1 + 2 * KIDS);
    expect(calls.filter((c) => c === "POST /v1/cp/tasks")).toHaveLength(1);
    expect(calls.filter((c) => /issues$/.test(c) || /comments/.test(c))).toEqual([]);
  });
});
