// Routines that need connections (routine-needs.ts): a waiting connection keeps the routine's schedule off, so no tick fires and
// no task is made; once it connects, the schedule is re-saved on (its next tick from now); an unknown answer changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoutineNeeds } from "../src/routine-needs.ts";

test("a routine's schedule stays off while a connection it needs is missing and turns on once it is connected", async () => {
  const health: Record<string, { ok: boolean; state?: string } | undefined> = { google_workspace: { ok: false, state: "missing" }, apps: { ok: true, state: "empty" } };
  const triggers = [
    { id: "t1", kind: "schedule", label: "daily", enabled: true, cronExpression: "0 9 * * *", timezone: "UTC" },
    { id: "t2", kind: "schedule", label: "old", enabled: false, cronExpression: "0 1 * * *" }, // setup disabled it: not the kernel's
  ];
  const patches: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown) => {
    if (method === "GET") return { status: 200, json: { id: "r1", triggers } };
    patches.push([path, body]);
    Object.assign(triggers.find((t) => path.endsWith(t.id))!, body);
    return { status: 200, json: {} };
  };
  const needs = { r1: { needs: ["google_workspace"], schedules: ["daily"] }, r2: { needs: ["apps"], schedules: [] } };
  const r = createRoutineNeeds({ needs: () => needs, probe: async (c) => health[c], api });

  await r.reconcile();
  assert.deepEqual(patches, [["/api/routine-triggers/t1", { enabled: false }]]);
  // Unreachable: no verdict, nothing moves.
  health.google_workspace = undefined;
  await r.reconcile();
  assert.equal(patches.length, 1);
  // Connected: the schedule is re-saved on; the trigger setup turned off stays off.
  health.google_workspace = { ok: false, state: "expired" }; // signed in once: it runs, and the expiry reaches the owner
  await r.reconcile();
  assert.deepEqual(patches[1], ["/api/routine-triggers/t1", { enabled: true }]);
  assert.equal(triggers[1]!.enabled, false);
  await r.reconcile();
  assert.equal(patches.length, 2, "an unchanged state writes nothing");
});
