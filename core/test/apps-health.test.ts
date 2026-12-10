import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHeldApps } from "../src/apps/index.ts";
import { HELD_APPS_MAX_AGE_MS } from "../src/kinds/index.ts";

test("apps.health holds the apps the updater's marker names, and ignores an absent or stale marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-held-apps-"));
  try {
    expect(readHeldApps(dir)).toEqual({ down: new Set(), started: new Map() });
    expect(readHeldApps(undefined)).toEqual({ down: new Set(), started: new Map() });
    // The boxes an update still holds down: not judged while the marker is fresh.
    writeFileSync(join(dir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: ["velocity", "roadmap-keeper"] }));
    expect(readHeldApps(dir)).toEqual({ down: new Set(["velocity", "roadmap-keeper"]), started: new Map() });
    // The boxes it brought back carry when: the health tick holds each only through its own startup grace.
    const at = Date.now();
    writeFileSync(join(dir, "held-apps.json"), JSON.stringify({ at, apps: [], started: { at, apps: ["velocity"] } }));
    expect(readHeldApps(dir)).toEqual({ down: new Set(), started: new Map([["velocity", at]]) });
    // An updater that died mid-run must not hide a real outage forever.
    writeFileSync(join(dir, "held-apps.json"), JSON.stringify({ at: Date.now() - HELD_APPS_MAX_AGE_MS - 1, apps: ["velocity"], started: { at: Date.now(), apps: ["velocity"] } }));
    expect(readHeldApps(dir)).toEqual({ down: new Set(), started: new Map() });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
