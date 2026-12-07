import { expect, test } from "bun:test";
import { launcherJobs, type LauncherClient } from "../../src/sandbox/index.ts";

// A cold image pull outlasts the client's own request limit: the job runner asks again instead of failing the render.

const spec = { image: "example.test/img@sha256:" + "a".repeat(64), command: ["true"], input: "{}", timeoutMs: 5_000, network: "boxes" as const, resultMax: 1000 };

test("a launch request that timed out client-side while the launcher kept pulling is asked again", async () => {
  let puts = 0;
  const launcher = {
    async put() {
      puts++;
      if (puts === 1) throw Object.assign(new Error("the operation timed out"), { name: "TimeoutError" });
      if (puts === 2) return { busy: true as const };
      return { id: "x" };
    },
    async result() {
      return { result: { exitCode: 0, timedOut: false, log: "" } };
    },
    async file() {
      return new TextEncoder().encode('{"ok":true}');
    },
    async stop() {},
  } as unknown as LauncherClient;
  const r = await launcherJobs(launcher, { pollMs: 1 }).run(spec);
  expect(puts).toBe(3);
  expect(r).toMatchObject({ exitCode: 0, timedOut: false, output: '{"ok":true}' });
});

test("an error that is not a timeout still fails the job", async () => {
  const launcher = { async put() { throw new Error("boom"); }, async stop() {} } as unknown as LauncherClient;
  await expect(launcherJobs(launcher, { pollMs: 1 }).run(spec)).rejects.toThrow("boom");
});

test("a caller's deadline ends the wait for the launcher to stage the image, and the job is never started late", async () => {
  let puts = 0;
  const launcher = { async put() { puts++; return { busy: true as const }; }, async stop() {} } as unknown as LauncherClient;
  const started = Date.now();
  await expect(launcherJobs(launcher, { pollMs: 1 }).run({ ...spec, stageBy: started + 50 })).rejects.toThrow("before the caller's deadline");
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(puts).toBeGreaterThan(1);
});
