// "typing…" while the task's run is live: an action at once and every 4 s, the state read every 5 s, one loop per task.
import { describe, expect, it } from "bun:test";
import { makeTyping } from "../src/typing.js";

function rig(states: { kind: string; reason: string }[] | "fail") {
  let clock = 0, reads = 0;
  const actions: number[] = [];
  const fetcher = (async (url: string) => (String(url).endsWith("sendChatAction") && actions.push(clock), new Response("{}"))) as unknown as typeof fetch;
  const kernel = { taskState: async () => { if (states === "fail") throw new Error("down"); return { tasks: [states[Math.min(reads++, states.length - 1)]!] }; } };
  const sleep = async (ms: number) => { clock += ms; await Promise.resolve(); };
  const typing = makeTyping({ token: "t", chatId: () => "42", kernel, fetcher, now: () => clock, sleep });
  const done = async () => { for (let i = 0; i < 3000; i++) await Promise.resolve(); };
  return { typing, actions, done, clock: () => clock };
}
const working = { kind: "working", reason: "job_running" }, idle = { kind: "idle", reason: "chat_turn" };

describe("typing indicator", () => {
  it("types while the run is live and ends when it ends", async () => {
    const r = rig([working, working, working, idle]);
    r.typing.start("t1");
    r.typing.start("t1");
    await r.done();
    expect(r.actions[0]).toBe(0);
    expect(r.actions.length).toBeGreaterThan(2);
    expect(r.clock()).toBeLessThan(30_000);
  });
  it("gives a run that never appears 30 s, then stops", async () => {
    const r = rig([idle]);
    r.typing.start("t1");
    await r.done();
    expect(r.clock()).toBeGreaterThanOrEqual(30_000);
    expect(r.clock()).toBeLessThan(40_000);
  });
  it("a failing state read never throws", async () => {
    const r = rig("fail");
    r.typing.start("t1");
    await r.done();
    expect(r.actions.length).toBeGreaterThan(0);
  });
});
