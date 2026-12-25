import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserId } from "../../src/kinds/index.ts";
import { todayPort } from "../../src/board/index.ts";
import { boardModulesWorld } from "../board-world.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Home's Today card: the module that declares `board.reads` `calendar_today` (google does) supplies the owner's day through the board's own
// pass, never on a request; an open task whose words name an event is its prep; a failed read keeps the last answer beside its error; the
// answer is read again after five minutes, when its day has ended and when the connection is not the one it was read from.

let h: HostWorld | undefined;
const boards: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await h?.close();
  h = undefined;
  for (const b of boards.splice(0)) await b.close();
});

const MANIFEST = `protocol: 2
version: 1.0.0
core: ^3.0.0
name: agenda
title: Agenda
description: A calendar written by a test.
requires:
  - board
worker: { entry: src/main.ts }
connections:
  agenda:
    transport: { kind: worker }
    returns: untrusted
    tools: { read: [calendar_today] }
contributes:
  board.reads?:
    - { id: calendar_today, connection: agenda, tool: calendar_today }
`;
const WORKER = `import { defineModule } from "@aidenhq/core-sdk";
let calls = 0;
export default defineModule({
  tools: { agenda: { calendar_today: async () => { calls++; if (calls === 2) throw new Error("calendar down"); return { timezone: "Asia/Dubai", events: [{ id: "evt1", start: "2026-12-06T09:00:00.000Z", end: "2026-12-06T09:30:00.000Z", title: "Standup", all_day: false, url: "https://meet.google.com/x" }, { id: "evt2", start: "2026-12-06", title: "Offsite", all_day: true }] }; } } },
  hooks: { tools: () => ({ agenda: { calendar_today: { description: "Today's events.", input_schema: { type: "object", properties: {}, additionalProperties: false } } } }) },
});
`;

test("Today is read by the board's own pass, kept with its age, and a request never calls the module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-today-"));
  cpSync(new URL("../../modules/board", import.meta.url).pathname, join(dir, "board"), { recursive: true });
  mkdirSync(join(dir, "agenda", "src"), { recursive: true });
  writeFileSync(join(dir, "agenda", "manifest.yaml"), MANIFEST);
  writeFileSync(join(dir, "agenda", "src", "main.ts"), WORKER);
  const x = (h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000 }));
  if (!x.host.registry.modules.has("agenda")) throw new Error(`agenda did not load: ${JSON.stringify([...x.host.registry.refused])}`);
  const agent = await x.agent("prepper");
  await x.task(agent, { title: "Prep for the standup", body: "Meeting evt1: read the notes." });
  let at = Date.parse("2026-12-06T05:00:00Z");
  const port = todayPort(x.db.owner, x.host, () => at);
  const user = x.ownerId as UserId;
  const events = async () => Number((await x.db.owner.pool.query("select count(*) from events.log where workspace_id = $1 and kind = 'board.today'", [x.ws])).rows[0]?.count);
  // Nothing is read until the pass runs: a request has no vendor to ask.
  expect(await port.today(x.ws, user)).toEqual({ read: { at: null, error: null } });
  await port.tick();
  expect(await port.today(x.ws, user)).toEqual({
    read: { at: "2026-12-06T05:00:00.000Z", error: null },
    today: {
      timezone: "Asia/Dubai",
      events: [
        { id: "evt1", start: "2026-12-06T13:00:00+04:00", end: "2026-12-06T09:30:00.000Z", title: "Standup", all_day: false, url: "https://meet.google.com/x", prep: expect.stringMatching(/^T-\d+$/) },
        { id: "evt2", start: "2026-12-06", title: "Offsite", all_day: true },
      ],
    },
  });
  // The Board is told once that the card changed.
  expect(await events()).toBe(1);
  // Not read again inside five minutes (the module's second call is the one that fails).
  at += 60_000;
  await port.tick();
  expect((await port.today(x.ws, user))?.read.error).toBeNull();
  expect(await events()).toBe(1);
  // The next read fails: the answer stays, with its age and the error beside it.
  at += 5 * 60_000;
  await port.tick();
  const failed = await port.today(x.ws, user);
  expect(failed?.read).toEqual({ at: "2026-12-06T05:00:00.000Z", error: expect.stringContaining("calendar down") });
  expect(failed?.today?.events).toHaveLength(2);
  expect(await events()).toBe(2);
  // It recovers on the pass after.
  at += 5 * 60_000;
  await port.tick();
  expect((await port.today(x.ws, user))?.read.error).toBeNull();
  // The day it was read for ends: its events are not today's before the pass has read again, and the pass tells the Board.
  const before = await events();
  at += 30 * 3_600_000 - 5 * 60_000;
  expect((await port.today(x.ws, user))?.today).toBeUndefined();
  await port.tick();
  expect(await events()).toBeGreaterThan(before);
  expect((await port.today(x.ws, user))?.today?.events).toHaveLength(2);
  // Read once more, then not again a minute later: only a different account moves it before its five minutes.
  at += 6 * 60_000;
  await port.tick();
  const readAt = (await port.today(x.ws, user))?.read.at;
  expect(readAt).toBe(new Date(at).toISOString());
  at += 60_000;
  await port.tick();
  expect((await port.today(x.ws, user))?.read.at).toBe(readAt);
  // The account is another one now: what was read from the old one is not shown, even before the pass; the pass reads again at once.
  await x.db.owner.pool.query("update core.connections set account = 'other' where workspace_id = $1 and name = 'agenda'", [x.ws]);
  expect(await port.today(x.ws, user)).toEqual({ read: { at: null, error: null } });
  at += 60_000;
  await port.tick();
  expect((await port.today(x.ws, user))?.read.at).toBe(new Date(at).toISOString());
  // A lost connection still has its card (it says why); one that never worked has none, so an empty install shows no error.
  const set = (connectedAt: string | null) => x.db.owner.pool.query("update core.connections set status = 'needs_connect', connected_at = $2 where workspace_id = $1 and name = 'agenda'", [x.ws, connectedAt]);
  await set("2026-12-01T00:00:00Z");
  expect(await port.today(x.ws, user)).toBeDefined();
  await set(null);
  expect(await port.today(x.ws, user)).toBeUndefined();
}, 120_000);

test("a calendar that answers after the board gave up replaces the error with its answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-today-"));
  cpSync(new URL("../../modules/board", import.meta.url).pathname, join(dir, "board"), { recursive: true });
  mkdirSync(join(dir, "agenda", "src"), { recursive: true });
  writeFileSync(join(dir, "agenda", "manifest.yaml"), MANIFEST);
  writeFileSync(join(dir, "agenda", "src", "main.ts"), WORKER.replace("calls++;", "await new Promise((r) => setTimeout(r, 600)); calls++;"));
  const x = (h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000 }));
  if (!x.host.registry.modules.has("agenda")) throw new Error("agenda did not load");
  const port = todayPort(x.db.owner, x.host, () => Date.parse("2026-12-06T05:00:00Z"), 100);
  const user = x.ownerId as UserId;
  await port.tick();
  expect((await port.today(x.ws, user))?.read.error).toContain("did not answer");
  for (let i = 0; i < 100 && (await port.today(x.ws, user))?.read.error !== null; i++) await Bun.sleep(100);
  const got = await port.today(x.ws, user);
  expect(got?.read.error).toBeNull();
  expect(got?.today?.events).toHaveLength(2);
}, 60_000);

// The same card through the running Board: the pass that starts with it reads the calendar once, and Home only reads the slot.
test("Home shows the day the board's own pass read, with an open task naming an event as its prep, and requests never call the module", async () => {
  const w = await boardModulesWorld({ agenda: { manifest: MANIFEST, worker: WORKER } });
  boards.push(w);
  const agent = await w.agent("prepper");
  await w.task(agent, { title: "Prep for the standup", body: "Meeting evt1: read the notes." });
  const home = async () => (await w.call("GET", "/api/home")).body as { today?: { timezone: string; events: unknown[] }; todayRead?: { at: string | null; error: string | null } };
  const got = await until("the pass read the calendar", async () => ((await home()).today ? await home() : undefined));
  expect(got.today).toEqual({
    timezone: "Asia/Dubai",
    events: [
      { id: "evt1", start: "2026-12-06T13:00:00+04:00", end: "2026-12-06T09:30:00.000Z", title: "Standup", all_day: false, url: "https://meet.google.com/x", prep: expect.stringMatching(/^T-\d+$/) },
      { id: "evt2", start: "2026-12-06", title: "Offsite", all_day: true },
    ],
  });
  expect(got.todayRead).toEqual({ at: expect.any(String), error: null });
  // Requests read the slot: the module's second call is the one that fails, and none of these made it.
  for (let i = 0; i < 3; i++) expect((await home()).todayRead?.error).toBeNull();
}, 60_000);

test("a calendar that fails with nothing read yet shows its error and no day", async () => {
  const w = await boardModulesWorld({ agenda: { manifest: MANIFEST, worker: WORKER.replace("calls++;", "calls++; throw new Error('calendar down');") } });
  boards.push(w);
  const home = async () => (await w.call("GET", "/api/home")).body as { today?: unknown; todayRead?: { at: string | null; error: string | null } };
  const got = await until("the pass failed", async () => ((await home()).todayRead?.error ? await home() : undefined));
  expect(got.todayRead?.error).toContain("calendar down");
  expect(got.today).toBeUndefined();
}, 60_000);
