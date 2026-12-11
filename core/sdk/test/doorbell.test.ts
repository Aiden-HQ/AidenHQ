import { expect, test } from "bun:test";
import { feedDoorbell, type ListenCtx } from "../src/source-module.ts";

test("the doorbell rings once per head move, first on start, and asks again from the head it rang for", async () => {
  const stop = new AbortController();
  const heads = ["5", "5", "6", "9"];
  const asked: unknown[] = [];
  const rings: string[] = [];
  const ctx = {
    call: { signal: stop.signal },
    tools: {
      call: async (_connection: string, _tool: string, args: unknown) => {
        asked.push(args);
        const head = heads.shift();
        if (head === undefined) stop.abort();
        return { kind: "ok", result: { head: head ?? "9" } };
      },
    },
    host: async (fn: string) => (rings.push(fn), { woken: true }),
  } as unknown as ListenCtx; // as: only the parts the doorbell uses
  await feedDoorbell(ctx, "telegram_account", "telegram_wait");
  expect(rings).toEqual(["sources.wake", "sources.wake", "sources.wake"]);
  expect(asked.slice(0, 4)).toEqual([{ wait_ms: 20_000 }, { after: "5", wait_ms: 20_000 }, { after: "5", wait_ms: 20_000 }, { after: "6", wait_ms: 20_000 }]);
});
