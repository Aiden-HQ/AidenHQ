import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, dockerHost, type Exec } from "../../src/updater/index.ts";

// A readiness probe that hangs (`docker compose exec` into a wedged kernel) is bounded by what is left of the wait: the upgrade
// reaches its recovery instead of waiting in preparation forever.
test("a hung probe is killed at the wait's deadline, and the wait fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  const bounds: (number | undefined)[] = [];
  // The probe never answers by itself: only its own timeout ends it, as the real exec's kill does.
  const run: Exec = async (_argv, o) => {
    bounds.push(o?.timeoutMs);
    if (o?.timeoutMs === undefined) return new Promise(() => undefined);
    await Bun.sleep(o.timeoutMs);
    return { code: 137, out: "", err: "killed" };
  };
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, opt: dir, data: dir }, exec: run, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  const started = Date.now();
  await expect(host.prepared(1_500)).rejects.toThrow("did not happen within");
  await expect(host.ready(1_500)).rejects.toThrow("did not happen within");
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(bounds.every((b) => b !== undefined && b <= 1_500)).toBe(true);
}, 30_000);
