import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHeldApps } from "../src/apps/index.ts";
import { HELD_APPS_MAX_AGE_MS } from "../src/kinds/index.ts";

test("apps.health holds the apps the updater's marker names, and ignores an absent or stale marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-held-apps-"));
  try {
    expect(readHeldApps(dir)).toEqual(new Set());
    expect(readHeldApps(undefined)).toEqual(new Set());
    writeFileSync(join(dir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: ["velocity", "roadmap-keeper"] }));
    expect(readHeldApps(dir)).toEqual(new Set(["velocity", "roadmap-keeper"]));
    // An updater that died mid-run must not hide a real outage forever.
    writeFileSync(join(dir, "held-apps.json"), JSON.stringify({ at: Date.now() - HELD_APPS_MAX_AGE_MS - 1, apps: ["velocity"] }));
    expect(readHeldApps(dir)).toEqual(new Set());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
