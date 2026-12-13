import { expect, test } from "bun:test";
import { Batch } from "../../src/kinds/telemetry.ts";
import { startTelemetry } from "../../src/lifecycle/index.ts";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";
import { settle, iso, PHASES, world as updaterWorld } from "../updater/telemetry-world.ts";
import { state } from "../updater/world.ts";

// What product telemetry costs a host: one kernel exporter pass over a 50,000-event log, and one updater drain of a full
// (1,000-event) journal. Each prints its numbers and holds a budget; the counts that bound the work are asserted too.
// CPU is this process's own (Postgres is another process, so wall time is the figure that includes it).

const fresh = sharedWorld(() => world());
const INSTALL = "7d1d1c55-8a0b-4a8e-9a43-3f5e0a2b9c11";
const ENV = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 240 } as const;
const T0 = Date.parse(`${new Date().toISOString().slice(0, 10)}T06:00:00Z`);

const measure = async (run: () => Promise<void>) => {
  const before = process.cpuUsage();
  const wall = performance.now();
  await run();
  const cpu = process.cpuUsage(before);
  return { cpu: Math.round((cpu.user + cpu.system) / 1000), wall: Math.round(performance.now() - wall) };
};

test("one exporter pass over a 50,000-event log stays within its CPU budget and a bounded number of requests", async () => {
  const w = await fresh();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'bench', 'official', 'd', 'loaded')", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'bench', 'bench', '{}', 'connected')", [w.ws]);
  const sent: Batch[] = [];
  const clock = { at: T0 };
  const t = startTelemetry({
    store: w.core.store,
    ws: w.ws,
    view: { get: () => undefined },
    host: async () => ({ install_id: INSTALL, off: false, off_reason: null, since: null, env: ENV }),
    release: "core-2026.12.13.1",
    fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
      const b = Batch.parse(JSON.parse(String(init?.body)));
      sent.push(b);
      return Response.json({ accepted: b.events.length, rejected: 0 });
    }) as typeof fetch,
    now: () => clock.at,
    random: () => 0,
  });
  clock.at += 2 * 3_600_000;
  await t.run();
  // 50,000 events after the cursor, 1,000 of them transitions of an official connection (the rest are kinds telemetry never reads).
  await w.q(
    `with h as (select position as p from events.heads where workspace_id = $1), n as (select generate_series(1, 50000) as i),
     ins as (insert into events.log (workspace_id, position, source, source_id, kind, actor, body, at)
       select $1, h.p + n.i, case when n.i % 50 = 0 then 'connections' else 'bench' end, 'bench:' || n.i, case when n.i % 50 = 0 then 'connection.status' else 'task.comment' end, '{"kind":"system"}'::jsonb,
         case when n.i % 100 = 0 then '{"connection":"bench","module":"bench","status":"connected","from":"problem","reason":null,"scope":"connection"}'::jsonb
              when n.i % 50 = 0 then '{"connection":"bench","module":"bench","status":"problem","from":"connected","reason":"http_5xx","scope":"connection"}'::jsonb
              else '{}'::jsonb end, now() from h, n returning position)
     update events.heads set position = (select max(position) from ins) where workspace_id = $1`,
    [w.ws],
  );
  const before = sent.length;
  clock.at += 2 * 3_600_000;
  const ms = await measure(() => t.run());
  const requests = sent.length - before;
  console.log(`telemetry exporter pass over 50,000 events: ${ms.cpu} ms CPU, ${ms.wall} ms wall, ${requests} requests`);
  expect(sent.slice(before).flatMap((b) => b.events).filter((e) => e.kind === "connection.transition")).toHaveLength(1000);
  expect(requests).toBeLessThanOrEqual(3);
  expect(ms.cpu).toBeLessThan(200);
  expect(ms.wall).toBeLessThan(2000);
});

test("one updater drain of a full 1,000-event journal stays within its CPU budget and a bounded number of requests", async () => {
  const t = updaterWorld();
  for (let i = 0; i < 1000; i++) await settle(t.w, state("good", { settled: true, attempt: iso(i * 1000), at: iso(i * 1000 + 500), phases: PHASES }));
  expect(t.journal().events).toHaveLength(1000);
  const ms = await measure(() => t.w.telemetry.drain());
  console.log(`updater drain of 1,000 journaled events: ${ms.cpu} ms CPU, ${ms.wall} ms wall, ${t.posts.length} requests`);
  expect(t.posts.length).toBeLessThanOrEqual(3);
  expect(t.journal().events).toHaveLength(0);
  expect(ms.cpu).toBeLessThan(200);
  expect(ms.wall).toBeLessThan(2000);
}, { timeout: 60_000 });
