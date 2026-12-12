import { describe, expect, test } from "bun:test";
import { serialize } from "../../core/src/kinds/telemetry.ts";
import { createIngest, type Table } from "../ingest/server.ts";
import { batch, events, id } from "./fixture.ts";

const INSTALL = "8a6f2c1e-4b7d-4e2a-9c3f-1d2e3f4a5b6c";
const NOW = Date.parse("2026-12-12T09:00:00Z");
const IP = "203.0.113.77";

function world(o: { fail?: Table; limits?: { perInstall: number; perIp: number; keys: number } } = {}) {
  const rows: Record<Table, Record<string, unknown>[]> = { events: [], receipts: [], contacts: [] };
  const logs: string[] = [];
  const err = console.error;
  const app = createIngest({
    async insert(table, rs) {
      if (o.fail === table) throw new Error("ClickHouse is down");
      rows[table].push(...rs);
    },
    healthy: async () => true,
    now: () => NOW,
    blocked: new Set(["0d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"]),
    ...(o.limits ? { limits: o.limits } : {}),
  });
  const post = async (body: string, ip = IP) => {
    console.error = (...a: unknown[]) => void logs.push(a.join(" "));
    try {
      return await app.fetch(new Request("https://telemetry.example.com/v1/batch", { method: "POST", body, headers: { "content-type": "application/json", "cf-connecting-ip": ip, "x-forwarded-for": ip } }));
    } finally {
      console.error = err;
    }
  };
  return { app, rows, logs, post };
}

const day = events(INSTALL, "2026-12-11");

describe("POST /v1/batch", () => {
  test("a valid batch is stored once per table, and the sender's IP is nowhere", async () => {
    const w = world();
    const r = await w.post(serialize(batch(INSTALL, "kernel", day.kernel, { email: "owner@polygon.technology" })));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ accepted: 10, rejected: 0 });
    expect(w.rows.events.map((e) => e.kind)).toEqual(["connection.transition", "connection.transition", "upgrade.problem", "usage.daily", "run.hourly", "run.hourly", "model.hourly", "model.hourly", "tool.hourly", "setup.milestone"]);
    expect(w.rows.receipts).toHaveLength(1);
    expect(w.rows.contacts).toEqual([{ install_id: INSTALL, email: "owner@polygon.technology", seen_at: new Date(NOW).toISOString() }]);
    expect(JSON.stringify(w.rows)).not.toContain(IP);
    expect(JSON.stringify(w.rows.events)).not.toContain("polygon.technology");
    expect(w.logs.join("")).not.toContain(IP);
  });

  test("an unknown, foreign or malformed event is rejected alone and the valid ones are stored", async () => {
    const w = world();
    const b = { ...batch(INSTALL, "kernel", day.kernel.slice(0, 1)), events: [day.kernel[0], { kind: "chat.message", id: id("x"), at: day.kernel[0]!.at, text: "hello" }, day.updater[0], { ...day.kernel[1], problem: "vendor text" }] };
    const r = await w.post(JSON.stringify(b));
    expect(await r.json()).toEqual({ accepted: 1, rejected: 3 });
    expect(w.rows.events.map((e) => e.id)).toEqual([day.kernel[0]!.id]);
    expect(w.rows.receipts[0]).toMatchObject({ accepted: 1, rejected: 3, rejected_kind: 1, rejected_producer: 1, rejected_shape: 1 });
  });

  test("an event far from the receiver's clock is rejected, so one insert spans few partitions", async () => {
    const w = world();
    const old = { ...day.kernel[0]!, id: id("old"), at: "2025-01-01T00:00:00.000Z" };
    const ahead = { ...day.kernel[0]!, id: id("ahead"), at: "2026-12-20T00:00:00.000Z" };
    const r = await w.post(serialize(batch(INSTALL, "kernel", [old, ahead, day.kernel[0]!])));
    expect(await r.json()).toEqual({ accepted: 1, rejected: 2 });
    expect(w.rows.receipts[0]).toMatchObject({ rejected_time: 2 });
  });

  test("a bad envelope is refused whole", async () => {
    const w = world();
    expect((await w.post("{not json")).status).toBe(400);
    expect((await w.post(JSON.stringify({ ...batch(INSTALL, "kernel", day.kernel), hostname: "box-1" }))).status).toBe(400);
    expect((await w.post(JSON.stringify({ ...batch(INSTALL, "kernel", day.kernel), events: [] }))).status).toBe(400);
    expect(w.rows.events).toEqual([]);
  });

  test("a batch over the byte limit is refused", async () => {
    const w = world();
    expect((await w.post(" ".repeat(300 * 1024))).status).toBe(413);
  });

  test("a store failure answers 503 for a retry, and the retry keeps the same ids and batch key", async () => {
    const failing = world({ fail: "receipts" });
    const body = serialize(batch(INSTALL, "updater", day.updater));
    expect((await failing.post(body)).status).toBe(503);
    expect(failing.logs.join("")).toContain("storing a batch failed");
    const w = world();
    await w.post(body);
    await w.post(serialize(batch(INSTALL, "updater", day.updater, { sentAt: "2026-12-12T09:05:00.000Z" })));
    expect(failing.rows.events.map((e) => e.id)).toEqual(w.rows.events.slice(0, 2).map((e) => e.id));
    expect(w.rows.receipts[0]!.batch_key).toBe(w.rows.receipts[1]!.batch_key);
  });

  test("hourly limits per install and per IP, with bounded state", async () => {
    const w = world({ limits: { perInstall: 2, perIp: 3, keys: 2 } });
    const body = serialize(batch(INSTALL, "kernel", day.kernel));
    expect([(await w.post(body)).status, (await w.post(body)).status, (await w.post(body)).status]).toEqual([200, 200, 429]);
    const other = "1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b";
    expect((await w.post(serialize(batch(other, "kernel", day.kernel)))).status).toBe(429); // the IP's third... fourth request
    // Two IPs fill the map; a third distinct IP in the same hour is refused rather than remembered.
    expect((await w.post(serialize(batch(other, "kernel", day.kernel)), "198.51.100.2")).status).toBe(200);
    expect((await w.post(serialize(batch(other, "kernel", day.kernel)), "198.51.100.3")).status).toBe(429);
  });

  test("a blocked install is acknowledged and nothing is stored", async () => {
    const w = world();
    const r = await w.post(serialize(batch("0d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a", "kernel", day.kernel)));
    expect(r.status).toBe(204);
    expect(w.rows.events).toEqual([]);
  });
});

describe("routes", () => {
  test("healthz probes ClickHouse at most once per 10 s", async () => {
    let probes = 0;
    let now = NOW;
    const app = createIngest({ insert: async () => undefined, healthy: async () => {
        probes++;
        return true;
      }, now: () => now, blocked: new Set() });
    for (let i = 0; i < 50; i++) expect((await app.fetch(new Request("https://telemetry.example.com/healthz"))).status).toBe(200);
    now += 10_000;
    await app.fetch(new Request("https://telemetry.example.com/healthz"));
    expect(probes).toBe(2);
  });

  test("healthz and unknown paths", async () => {
    const w = world();
    expect((await w.app.fetch(new Request("https://telemetry.example.com/healthz"))).status).toBe(200);
    expect((await w.app.fetch(new Request("https://telemetry.example.com/v1/batch"))).status).toBe(405);
    expect((await w.app.fetch(new Request("https://telemetry.example.com/"))).status).toBe(404);
  });
});
