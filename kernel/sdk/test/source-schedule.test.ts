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

test("SourceStore.schedule: a pass past its deadline ends as failed and the writer's next pass still starts", async () => {
  const lines: string[] = [];
  const log = { info: (_f: object, m: string) => void lines.push(m), warn: (_f: object, m: string) => void lines.push(m) };
  const written: { text: string; values: unknown[] }[] = [];
  const fake = (query: (text: string, values: unknown[]) => Promise<unknown>) =>
    new SourceStore("src_x", { query, connect: async () => ({ query, release: () => undefined }) } as never);
  const store = fake(async (text, values) => {
    written.push({ text: String(text), values });
    return { rows: [] };
  });
  let n = 0;
  const hang = () => new Promise<never>(() => undefined);
  const pass = async () => {
    const mine = ++n;
    return store.run("x", "scope", async () => (mine === 1 ? hang() : mine), { deadlineMs: 15 });
  };
  const s = SourceStore.schedule("src_x sync", pass, { everyMs: 30, firstMs: 5, log });
  // Wait for the second pass rather than a fixed sleep: a worker that resumes the deadline late must not fail a correct retry.
  for (const until = Date.now() + 5_000; n < 2 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 10));
  s.stop();
  assert.ok(n >= 2, `the hung pass's deadline released its slot, so a later pass ran (${n})`);
  assert.deepEqual(lines.slice(0, 2), ["src_x sync failed", "src_x sync done"], "the timed-out pass is logged failed and the next one runs");
  const finish = written.filter((q) => !/status/.test(q.text));
  assert.match(String(finish[0]!.values[4]), /^ingest pass x\/scope ran past its 0 s deadline \(\d+ s elapsed\); ended as failed$/);
});
