import { describe, expect, it } from "bun:test";
import { transportSend, type Push } from "../src/send.js";
import { openStore } from "../src/store.js";

const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "p", auth: "a" } });
const kernel = { card: async () => ({ id: "c1", identifier: "WOR-1", sentence: "Merge?", tokens: { approve: "ap", reject: "rj" } }), needsYou: async () => 2 };
const gone = (statusCode: number) => Object.assign(new Error("gone"), { statusCode });

describe("send", () => {
  it("no devices is off", async () => {
    const r = await transportSend(openStore(":memory:"), kernel, async () => {}, { kind: "fyi", text: "x" });
    expect(r).toEqual({ sent: false, off: true });
  });
  it("a 410 deletes that subscription, and the others still get it", async () => {
    const store = openStore(":memory:");
    store.addDevice(sub(1), "old");
    store.addDevice(sub(2), "new");
    const push: Push = async (s) => { if (s.endpoint.endsWith("/1")) throw gone(410); };
    expect(await transportSend(store, kernel, push, { kind: "done", text: "ok" })).toEqual({ sent: true });
    expect(store.devices().map((d) => d.label)).toEqual(["new"]);
  });
  it("a card's tokens are fetched once and reused", async () => {
    const store = openStore(":memory:");
    store.addDevice(sub(1), "p");
    const bodies: string[] = [];
    let fetched = 0;
    const k = { ...kernel, card: async () => (fetched++, kernel.card()) };
    const m = { kind: "decision", text: "Merge?", card: { id: "c1", identifier: "WOR-1", sentence: "Merge?", url: "u" } };
    await transportSend(store, k, async (_s, b) => void bodies.push(b), m);
    await transportSend(store, k, async (_s, b) => void bodies.push(b), m);
    expect(fetched).toBe(1);
    expect(JSON.parse(bodies[1]!).tokens).toEqual({ approve: "ap", reject: "rj" });
  });
});
