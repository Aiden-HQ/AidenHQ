import { callNow, sourceOps, type SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import type { ModuleHost } from "../../src/modhost/index.ts";
import { workerSourceCalls } from "../../src/runtime/index.ts";
import type { LoadedSource } from "../../src/sources/index.ts";

// The host's source calls and the SDK's `source` ops must agree on every request shape (strict schemas on both sides).
test("the host's start, scopes and fetch requests parse in the SDK's source ops", async () => {
  const seen: string[] = [];
  const impl: SourceImpl = {
    decl: { name: "feed" } as SourceImpl["decl"],
    scopes: async (account) => (seen.push(`scopes ${account}`), []),
    start: async (at, since) => (seen.push(`start ${at.scope} ${since === "now" ? "now" : "date"}`), { kind: "time", high: "2026-12-07T00:00:00.000Z" }),
    // A source clocked by `callNow` reads the kernel's now inside the call.
    fetch: async (at, _from, mode) => (seen.push(`fetch ${at.scope} ${mode} ${callNow().toISOString()}`), { items: [], next: { token: "t" } } as never),
  };
  const ops = sourceOps({ feed: impl });
  const host = {
    workers: { invoke: async (_m: string, op: string, input: unknown) => ({ ok: true, value: await ops(op.slice("source:".length), input as never, {} as never) }) },
  } as unknown as ModuleHost;
  const src = { module: "m", connection: "c", decl: { name: "feed" } } as unknown as LoadedSource;
  const calls = workerSourceCalls(host);
  await calls.scopes(src, "acct", 1000);
  const kernelNow = new Date("2026-12-07T01:02:03.000Z");
  await calls.start(src, "acct", "s1", "now", 1000, kernelNow);
  await calls.start(src, "acct", "s1", new Date("2026-11-01T00:00:00Z"), 1000, kernelNow);
  await calls.fetch(src, "acct", "s1", { since: "2026-11-01T00:00:00Z" }, "history", {}, 1000, kernelNow);
  expect(seen).toEqual(["scopes acct", "start s1 now", "start s1 date", `fetch s1 history ${kernelNow.toISOString()}`]);
});
