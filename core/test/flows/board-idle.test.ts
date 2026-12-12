import { afterAll, expect, test } from "bun:test";
import type { BoardOpts } from "../../src/board/index.ts";
import { closeBoards, nextPing, setup } from "../board-world.ts";

afterAll(closeBoards);

// Bun's idle cut is real time (it checks sockets on a coarse tick), so these wait for it; both run at once.
test("the listener's idle cut ends neither a quiet event stream nor a slow page route", async () => {
  const stream = async () => {
    // Bun checks idle sockets on a coarse tick: a 1 s cut fires well before a ping 9 s out.
    const b = await setup({ sse: { pingMs: 9000, idleTimeout: 1 } });
    const cookie = await b.signIn();
    const res = await b.at("/api/events", { headers: { cookie } });
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    expect(await nextPing(res)).toBe("ping");
  };
  const slowRoute = async () => {
    const slow: ReturnType<NonNullable<BoardOpts["routes"]>>[number] = {
      method: "GET",
      path: "/api/probe/slow",
      auth: "none",
      seconds: 320,
      raw: async () => {
        await Bun.sleep(5000);
        return Response.json({ ok: true });
      },
    };
    const b = await setup({ idleTimeout: 1, routes: () => [slow] });
    const r = await b.at("/api/probe/slow");
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
  };
  await Promise.all([stream(), slowRoute()]);
}, 30_000);
