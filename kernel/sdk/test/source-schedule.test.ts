import { test } from "node:test";
import assert from "node:assert/strict";
import { SourceStore } from "../src/source-store.ts";

test("SourceStore.schedule: a first pass after firstMs, the next everyMs after it ends, failures logged and the timer kept", async () => {
  const lines: string[] = [];
  const log = { info: (_f: object, m: string) => void lines.push(m), warn: (_f: object, m: string) => void lines.push(m) };
  let n = 0;
  const s = SourceStore.schedule("src_x sync", async () => { if (++n === 2) throw new Error("down"); return n; }, { everyMs: 10, firstMs: 5, log });
  await new Promise((r) => setTimeout(r, 120));
  s.stop();
  const seen = n;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(n, seen, "stopped");
  assert.deepEqual(lines.slice(0, 3), ["src_x sync done", "src_x sync failed", "src_x sync done"]);
});

