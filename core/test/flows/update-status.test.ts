import { expect, test } from "bun:test";
import { ownerUpdates } from "../../src/lifecycle/index.ts";

// The Board's Updates page reads one status: what runs, what waits with its compare link, the install night and the last run.

const state = (o: Record<string, unknown>) => ({ running: "core-2026.12.01", running_kernel: "aaa", started: "2026-12-01T22:00:00Z", settled: true, why: null, good: "core-2026.12.01", previous: "core-2026.11.20", available: null, config: null, phase: "good", failed: null, retry: null, last_run: { phases: {} }, disk: { free: 1, reserve: 1 }, alerts: [], ...o });
const status = (s: Record<string, unknown>, settings: Record<string, unknown> = {}) =>
  ownerUpdates({ client: { state: async () => s }, view: { get: (_ws: unknown, k: string) => settings[k] }, ws: "w" } as never).status();

test("a waiting release comes with every change since the running one, and the install night in the owner's zone", async () => {
  const s = await status(state({ available: { release: "core-2026.12.05", kernel: "bbb", notes: ["Faster boards"] } }), { timezone: "Asia/Dubai" });
  expect(s).toMatchObject({ running: "core-2026.12.01", auto: true, timezone: "Asia/Dubai", window: { from: 2, to: 5 }, available: { release: "core-2026.12.05", compare: "https://github.com/Aiden-HQ/AidenHQ/compare/aaa...bbb" } });
  expect((await status(state({}), { auto_update: "off" })).auto).toBe(false);
});

test("the last update is the installed release, or the one that failed with its reason", async () => {
  expect((await status(state({}))).last).toEqual({ release: "core-2026.12.01", outcome: "installed", at: "2026-12-01T22:00:00Z", why: null });
  expect((await status(state({ phase: "failed:health", failed: "core-2026.12.05", why: "the health check failed" }))).last).toMatchObject({ release: "core-2026.12.05", outcome: "failed", why: "the health check failed" });
  expect((await status(state({ previous: null }))).last).toBeNull();
});

test("a release already running is not offered as waiting", async () => {
  expect((await status(state({ available: { release: "core-2026.12.01", kernel: "aaa", notes: [] } }))).available).toBeNull();
});
