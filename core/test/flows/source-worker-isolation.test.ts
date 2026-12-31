import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fixtures, hostWorld, probe } from "../modhost-world.ts";
import { until } from "../until.ts";

// A source module whose fetch blocks its worker's event loop, beside the unrelated probe module. Both are official modules;
// the source module runs in a source worker of its own.
function officialWithBlocker(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-src-isolation-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  const dir = join(root, "blocker");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: blocker
title: Blocker
description: A source module whose fetch blocks its worker event loop.
worker: { entry: src/main.ts }
connections:
  blocker:
    transport: { kind: worker }
    tools: { read: [] }
sources:
  blocked: { connection: blocker }
`,
  );
  writeFileSync(
    join(dir, "src", "main.ts"),
    `import { defineModule } from "@aidenhq/core-sdk";

const decl = {
  name: "blocked",
  tables: [{ name: "item", key: ["id"], cols: { id: "text", updated_at: "timestamptz" }, announce: { kind: "item", resource: "id" } }],
  cursor: "time",
  overlapMs: 0,
  historyDays: 0,
  everyMs: 60000,
};

export default defineModule({
  tools: {},
  ops: {
    source: (rest) => {
      if (rest.endsWith(".decl")) return { decl };
      if (rest.endsWith(".scopes")) return [];
      if (rest.endsWith(".start")) return { kind: "time", high: new Date().toISOString() };
      if (rest.endsWith(".fetch")) {
        const end = Date.now() + 60000;
        while (Date.now() < end) {}
        return { page: { items: [], done: true } };
      }
      return {};
    },
  },
});
`,
  );
  return root;
}

test("one blocking source call cannot fail another module's in-flight call", async () => {
  const h = await hostWorld({ dirs: { official: officialWithBlocker() }, livenessMs: 2_000 });
  try {
    expect(h.host.workers.workerOf("blocker")).toBe("src:blocker");
    expect(h.host.workers.workerOf("probe")).toBe("official");
    const gate = Promise.withResolvers<void>();
    let entered = false;
    h.host.registerHostFn("test.gate", z.object({}), async () => ((entered = true), await gate.promise, null), (m) => m.name === "probe");
    const probePid = h.host.workers.pid("official");
    const inFlight = probe(h, [{ fn: "test.gate", args: {} }], { deadlineMs: 30_000 });
    await until("the unrelated call in flight", async () => entered, 5_000);
    const sourcePid = h.host.workers.pid("src:blocker");
    const blocked = h.host.workers.invoke("blocker", "source:blocked.fetch", { account: "acct", scope: "all", from: { token: "0" }, mode: "live", state: {} }, 30_000, { bound: { connection: "blocker", account: "acct" } });
    // The blocking source call is killed in its own worker; the unrelated module's worker is never replaced.
    await until("the blocker worker to be replaced", async () => h.host.workers.pid("src:blocker") !== undefined && h.host.workers.pid("src:blocker") !== sourcePid, 12_000);
    expect(await blocked).toMatchObject({ error: expect.stringMatching(/worker_restarted|failed/) });
    expect(h.host.workers.pid("official")).toBe(probePid);
    gate.resolve();
    expect(await inFlight).toEqual({ ok: true, value: [{ ok: null }] });
    expect(h.host.workers.pid("official")).toBe(probePid);
    expect(await h.host.workers.invoke("probe", "tool:probe.peek", { x: 1 }, 5_000)).toEqual({ ok: true, value: { peeked: { x: 1 } } });
  } finally {
    await h.close();
  }
}, 60_000);
