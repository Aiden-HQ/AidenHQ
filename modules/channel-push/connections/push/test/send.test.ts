import { describe, expect, it } from "bun:test";
import { transportSend, type Push } from "../src/send.js";
import { openStore } from "../src/store.js";

const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "p", auth: "a" } });
const kernel = { card: async () => ({ id: "c1", identifier: "WOR-1", sentence: "Merge?", tokens: { approve: "ap", reject: "rj" } }) };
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
  it("a retry carries the tokens the kernel just issued (the earlier pair no longer works)", async () => {
    const store = openStore(":memory:");
    store.addDevice(sub(1), "p");
    const bodies: string[] = [];
    let n = 0;
    const k = { card: async () => ({ ...(await kernel.card()), tokens: { approve: `ap${n++}`, reject: "rj" } }) };
    const m = { kind: "decision", text: "Merge?", card: { id: "c1", identifier: "WOR-1", sentence: "Merge?", url: "u" } };
    await transportSend(store, k, async (_s, b) => void bodies.push(b), m);
    await transportSend(store, k, async (_s, b) => void bodies.push(b), m);
    expect(JSON.parse(bodies[1]!).tokens).toEqual({ approve: "ap1", reject: "rj" });
  });
  it("a generic write's push shows its target and arguments beside Approve", async () => {
    const store = openStore(":memory:");
    store.addDevice(sub(1), "p");
    const bodies: string[] = [];
    const k = { card: async () => ({ ...(await kernel.card()), sentence: "Call slack.slack_send_message.", target: "#ops", details: "channel: #ops\ntext: hello" }) };
    const m = { kind: "decision", text: "x", card: { id: "c1", identifier: "WOR-1", sentence: "Call slack.slack_send_message.", url: "u" } };
    await transportSend(store, k, async (_s, b) => void bodies.push(b), m);
    const p = JSON.parse(bodies[0]!);
    expect(p.body).toContain("Target: #ops");
    expect(p.body).toContain("text: hello");
    expect(p.actions).toHaveLength(2);
  });
});
