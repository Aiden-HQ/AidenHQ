// A fact batch the kernel couldn't take (a passing 5xx) is kept and retried by a flush, so a shutdown's flush does not drop it.
import { describe, expect, it } from "bun:test";
import { factEmitter } from "../src/kernel-client.ts";

const fact = (n: number) => ({ type: "review.ended", subject: "t", version: "1", at: new Date(Date.UTC(2026, 10, 29, n)).toISOString() });

describe("factEmitter flush", () => {
  it("waits between attempts, then retries a batch the kernel refused with a 503, so a shutdown does not drop it", async () => {
    const bodies: unknown[] = [];
    const at: number[] = [];
    let fail = 1;
    const client = {
      call: async (_m: string, _p: string, body: { facts: unknown[] }) => {
        at.push(Date.now());
        if (fail-- > 0) throw Object.assign(new Error("kernel POST /v1/facts → 503"), { status: 503 });
        bodies.push(body.facts);
        return {};
      },
    } as never;
    const f = factEmitter(client, () => {});
    f.emit(fact(1));
    await f.flush();
    expect(bodies).toEqual([[expect.objectContaining({ type: "review.ended" })]]);
    expect(at.length).toBe(2);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(200); // the retry waits out a brief outage, not a tight loop
    f.stop();
  });

  it("makes at most two attempts, so a flush cannot loop on an outage", async () => {
    let calls = 0;
    const client = { call: async () => { calls++; throw Object.assign(new Error("kernel POST /v1/facts → 503"), { status: 503 }); } } as never;
    const f = factEmitter(client, () => {});
    f.emit(fact(1));
    await f.flush();
    expect(calls).toBe(2);
    f.stop();
  });

  it("does not retry a batch the kernel refused with a 4xx (resending cannot help)", async () => {
    let calls = 0;
    const client = { call: async () => { calls++; throw Object.assign(new Error("kernel POST /v1/facts → 422"), { status: 422 }); } } as never;
    const f = factEmitter(client, () => {});
    f.emit(fact(1));
    await f.flush();
    expect(calls).toBe(1);
    f.stop();
  });
});
