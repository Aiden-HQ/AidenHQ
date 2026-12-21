import { expect, test } from "bun:test";
import { renderRoutineBody } from "../src/work/index.ts";
import type { WorkspaceId } from "../src/kinds/index.ts";
import type { Tx } from "../src/store/index.ts";

// No settings are named and a zone is given, so the render never touches the database.
const w = { tx: { query: () => Promise.reject(new Error("no query expected")) } as unknown as Tx, ws: "w" as WorkspaceId };
const body = "{{date}} | {{timestamp}} | {{slot}}";

test("{{date}} is the slot's day in the routine's zone, {{timestamp}} the filing time and {{slot}} the slot", async () => {
  // 02:30 UTC on 2026-03-29 is 22:30 on the 28th in New York (before the DST change at 07:00 UTC).
  const slot = new Date("2026-03-29T02:30:00Z");
  const filed = new Date("2026-04-02T09:00:00Z");
  expect(await renderRoutineBody(w, { body }, filed, "America/New_York", slot)).toBe(`2026-03-28 | ${filed.toISOString()} | ${slot.toISOString()}`);
  expect(await renderRoutineBody(w, { body }, filed, "UTC", slot)).toBe(`2026-03-29 | ${filed.toISOString()} | ${slot.toISOString()}`);
});

test("across a DST day the slot's date follows the zone's wall clock on either side of the change", async () => {
  // Europe/Berlin springs forward on 2026-03-29 (01:00 UTC): 23:30 UTC on the 28th is already the 29th there, 22:30 UTC on the 29th is the 30th.
  const before = new Date("2026-03-28T23:30:00Z");
  const after = new Date("2026-03-29T22:30:00Z");
  expect(await renderRoutineBody(w, { body: "{{date}}" }, after, "Europe/Berlin", before)).toBe("2026-03-29");
  expect(await renderRoutineBody(w, { body: "{{date}}" }, after, "Europe/Berlin", after)).toBe("2026-03-30");
});

test("with no slot (a run now) every placeholder reads the filing time", async () => {
  const at = new Date("2026-05-01T10:00:00Z");
  expect(await renderRoutineBody(w, { body }, at, "UTC")).toBe(`2026-05-01 | ${at.toISOString()} | ${at.toISOString()}`);
});
