import { expect, it } from "bun:test";
import { pressHandler, tapBlock } from "../src/buttons.js";
import { transportSend } from "../src/send.js";

const head = { agent: "Aiden", task: "WOR-1", issue: "iss-1" };

it("builds buttons from actions, or from a bound answer, with one primary", () => {
  const b = tapBlock({ answer: { options: ["Send (recommended)", "Not now"], since: "w1" }, head }) as any;
  expect(b.elements.map((e: any) => e.text.text)).toEqual(["Send (recommended)", "Not now"]);
  expect(b.elements.filter((e: any) => e.style === "primary")).toHaveLength(1);
  expect(JSON.parse(b.elements[0].value)).toEqual({ l: "Send (recommended)", t: "iss-1", s: "w1" });
  expect(JSON.parse((tapBlock({ actions: ["Ok"] }) as any).elements[0].value)).toEqual({ l: "Ok" });
  expect(tapBlock({ answer: { options: ["A", "B"], since: "w1" } })).toBeUndefined(); // an answer needs its task
  expect(tapBlock({ actions: ["x".repeat(76)] })).toBeUndefined();
  // What the owner sees must be what is sent: a bidi override or a zero-width character would show other words than the label delivered.
  expect(tapBlock({ actions: ["Approve \u202Eevorppa"] })).toBeUndefined();
  expect(tapBlock({ actions: ["Approve\u200B now"] })).toBeUndefined();
  expect(tapBlock({ actions: ["Approve"] })).toBeDefined();
});

it("posts the buttons under the message, and the text alone when there are none", async () => {
  const real = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_u: string, init: any) => (bodies.push(JSON.parse(init.body)), new Response('{"ok":true}'))) as unknown as typeof fetch;
  try {
    const cfg = { botToken: "xoxb-test", ownerId: "U1" };
    await transportSend(cfg, { kind: "decision", text: "Send?", head, answer: { options: ["Yes", "No"], since: "w1" } });
    await transportSend(cfg, { kind: "fyi", text: "Done." });
    await transportSend(cfg, { kind: "alert", text: "Incident: act now", actions: ["Restart the worker"] });
    expect(bodies[0].blocks.map((b: any) => b.type)).toEqual(["section", "actions"]);
    expect(bodies[1].blocks).toBeUndefined();
    expect(bodies[2].blocks.map((b: any) => b.type)).toEqual(["header", "section", "actions"]);
    expect(bodies[2].blocks[2].elements[0].text.text).toBe("Restart the worker");
  } finally {
    globalThis.fetch = real;
  }
});

function press(user: string, label = "Yes", value?: object) {
  return { type: "block_actions", user: { id: user }, response_url: "https://hooks.example/r", container: { channel_id: "D1", message_ts: "1.2" },
    message: { text: "Send?", blocks: [{ type: "section" }, { type: "actions" }] },
    actions: [{ action_id: "owner_tap:0", value: JSON.stringify(value ?? { l: label, t: "iss-1", s: "w1" }) }] };
}

function harness(claim: "ok" | "stale" | "taken") {
  const kv = new Map<string, string>();
  const calls = { delivered: [] as any[], responded: [] as any[], released: 0 };
  const run = pressHandler({
    owner: () => "U1", store: { getKv: (k) => kv.get(k), setKv: (k, v) => void kv.set(k, v), delKv: (k) => void kv.delete(k) },
    claim: async () => claim, release: async () => void calls.released++,
    deliver: async (m) => void calls.delivered.push(m), respond: async (_u, b) => void calls.responded.push(b),
  });
  return { run, calls };
}

it("a press by the owner claims the wait, sends the label as theirs and removes the buttons", async () => {
  const { run, calls } = harness("ok");
  await run(press("U1"));
  await run(press("U1")); // a repeat is one answer
  expect(calls.delivered).toEqual([{ text: "Yes", task: "iss-1", key: "slack_tap:D1:1.2" }]);
  expect(calls.responded[0].blocks.map((b: any) => b.type)).toEqual(["section", "context"]);
});

it("a retry after an uncertain delivery (its release also failed) reuses the first label, so a second option can't be shown as chosen", async () => {
  const kv = new Map<string, string>();
  const delivered: any[] = [];
  let fail = true;
  const run = pressHandler({
    owner: () => "U1", store: { getKv: (k) => kv.get(k), setKv: (k, v) => void kv.set(k, v), delKv: (k) => void kv.delete(k) },
    claim: async () => "ok", release: async () => { throw new Error("kernel down"); },
    deliver: async (m) => { if (fail) { fail = false; throw new Error("timeout"); } delivered.push(m); },
    respond: async () => {},
  });
  await run(press("U1", "Yes")); // the release failed too, so whether the kernel recorded "Yes" is unknown
  await run(press("U1", "No"));
  expect(delivered).toEqual([{ text: "Yes", task: "iss-1", key: "slack_tap:D1:1.2" }]);
});

it("a definite failure clears the mark, so the next press sends the option the owner actually chose", async () => {
  const kv = new Map<string, string>();
  const delivered: any[] = [];
  let fail = true;
  const run = pressHandler({
    owner: () => "U1", store: { getKv: (k) => kv.get(k), setKv: (k, v) => void kv.set(k, v), delKv: (k) => void kv.delete(k) },
    claim: async () => "ok", release: async () => {},
    deliver: async (m) => { if (fail) { fail = false; throw new Error("500"); } delivered.push(m); },
    respond: async () => {},
  });
  await run(press("U1", "Yes")); // fails; its claim was released, so nothing was recorded
  await run(press("U1", "No"));
  expect(delivered).toEqual([{ text: "No", task: "iss-1", key: "slack_tap:D1:1.2" }]);
});

it("ignores anyone but the owner, and says so when the question was already answered", async () => {
  const other = harness("ok");
  await other.run(press("U2"));
  expect(other.calls.delivered).toHaveLength(0);
  expect(other.calls.responded).toHaveLength(0);
  const stale = harness("stale");
  await stale.run(press("U1"));
  expect(stale.calls.delivered).toHaveLength(0);
  expect(JSON.stringify(stale.calls.responded[0])).toContain("Already answered");
});
