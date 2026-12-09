import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserId } from "../../src/kinds/index.ts";
import { todayPort } from "../../src/board/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Home's Today card: the module that declares `board.reads` `calendar_today` (google does) supplies the owner's day; an open
// task whose words name an event is its prep; a read that fails leaves the card out; the answer is kept five minutes.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MANIFEST = `protocol: 2
version: 1.0.0
core: ^1.0.0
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

test("Today comes from the contributing module's read, with its prep task; a failing read leaves it out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-today-"));
  cpSync(new URL("../../modules/board", import.meta.url).pathname, join(dir, "board"), { recursive: true });
  mkdirSync(join(dir, "agenda", "src"), { recursive: true });
  writeFileSync(join(dir, "agenda", "manifest.yaml"), MANIFEST);
  writeFileSync(join(dir, "agenda", "src", "main.ts"), WORKER);
  const x = (h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000 }));
  if (!x.host.registry.modules.has("agenda")) throw new Error(`agenda did not load: ${JSON.stringify([...x.host.registry.refused])}`);
  const agent = await x.agent("prepper");
  await x.task(agent, { title: "Prep for the standup", body: "Meeting evt1: read the notes." });
  let at = 1_000_000;
  const port = todayPort(x.db.owner, x.host, () => at);
  const user = x.ownerId as UserId;
  expect(await port.today(x.ws, user)).toEqual({
    timezone: "Asia/Dubai",
    events: [
      { id: "evt1", start: "2026-12-06T13:00:00+04:00", title: "Standup", all_day: false, url: "https://meet.google.com/x", prep: expect.stringMatching(/^T-\d+$/) },
      { id: "evt2", start: "2026-12-06", title: "Offsite", all_day: true },
    ],
  });
  // Kept: the module is not asked again inside five minutes; after them it is, and its failure leaves the card out.
  at += 60_000;
  expect(await port.today(x.ws, user)).toMatchObject({ timezone: "Asia/Dubai" });
  at += 5 * 60_000;
  expect(await port.today(x.ws, user)).toBeUndefined();
}, 120_000);
