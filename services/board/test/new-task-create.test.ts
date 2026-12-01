// POST /api/issues: a create that fails answers its error and leaves a log line for its start and its failure, so a
// failed create is never a request that just hangs with no trace.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";

const cfg = mkdtempSync(join(tmpdir(), "new-task-create-"));
writeFileSync(join(cfg, "paperclip.yaml"), "agents: {}\n");
process.env.BOARD_PAPERCLIP_CONFIG = join(cfg, "paperclip.yaml");
process.env.AIDENHQ_GRANTS_FILE = join(cfg, "grants.json");

const lines: { level: number; msg: string; bucket?: string; err?: string; issue?: string }[] = [];
const logger = pino({ level: "info" }, { write: (line: string) => void lines.push(JSON.parse(line)) });

describe("POST /api/issues", () => {
  let create: () => Promise<{ id: string; identifier: string }> = async () => ({ id: "i1", identifier: "WOR-1" });
  const pc = {
    me: async () => "me-1",
    agents: async () => [],
    labels: async () => [{ id: "l1", name: "todo", color: "#000" }],
    company: async () => ({ issuePrefix: "WOR" }),
    createIssue: async () => create(),
  } as unknown as Paperclip;
  const app = createApp({
    taskStates: { read: async () => ({ as_of: new Date().toISOString(), tasks: [], counts: { needs_you: 0, failed: 0, unexplained_idle: 0 } }), issues: async () => [] } as never,
    paperclip: pc,
    store: new Store(":memory:"),
    records: fakeRecords([]),
    log: logger,
    allowedHosts: ["localhost:3120"],
    staticDir: "/nonexistent",
    timezone: "UTC",
    session: () => ({ accountId: "owner", role: "admin" as const }),
  });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/issues`, { method: "POST", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" }, body: JSON.stringify(body) });

  it("logs the start and answers the create", async () => {
    lines.length = 0;
    const res = await post({ title: "test", bucket: "triage" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "i1", identifier: "WOR-1" });
    expect(lines.map((l) => l.msg)).toEqual(["task create started", "task created"]);
    expect(lines[0]).toMatchObject({ bucket: "triage" });
  });

  it("answers the failure and leaves a warn line naming it, instead of a request left open", async () => {
    lines.length = 0;
    create = async () => Promise.reject(new Error("upstream said no"));
    const res = await post({ title: "test", bucket: "triage" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "upstream said no" });
    // The handler's own warn line, then the generic 5xx line the listener adds.
    expect(lines.slice(0, 2).map((l) => l.msg)).toEqual(["task create started", "task create failed"]);
    expect(lines[1]).toMatchObject({ level: 40, bucket: "triage", err: "upstream said no" });
    create = async () => ({ id: "i1", identifier: "WOR-1" });
  });
});
