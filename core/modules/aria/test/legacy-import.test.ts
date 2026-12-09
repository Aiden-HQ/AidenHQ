import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { ARIA_STATE } from "../src/legacy-import.ts";
import { ariaWorld } from "./world.ts";

let h: Awaited<ReturnType<typeof ariaWorld>> | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("legacy state imports and re-imports idempotently", async () => {
  h = await ariaWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-aria-"));
  mkdirSync(dirname(join(root, ARIA_STATE)), { recursive: true });
  writeFileSync(join(root, ARIA_STATE), JSON.stringify({ suggestion: { at: "2026-12-01T10:00:00.000Z", working_hours: { start: "09:00", end: "17:00" } } }));
  for (let i = 0; i < 2; i++) expect(await legacyInvoke(h, "aria", root, [ARIA_STATE])).toMatchObject({ ok: true, value: { counts: { suggestion: { read: 1, carried: 1 } } } });
  const rows = (await h.db.owner.pool.query("select body, at from mod_aria.suggestion")).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.body).toEqual({ working_hours: { start: "09:00", end: "17:00" } });
});
