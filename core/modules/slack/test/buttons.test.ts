import { expect, test } from "bun:test";
import { slackPost, tapBlock } from "../src/main.ts";

const TASK = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

test("a notice's options about a task become buttons that carry the label, the task and the wait", () => {
  const block = tapBlock(["Ship it (recommended)", "Hold"], TASK, "reply:w1");
  expect(block).toMatchObject({ type: "actions" });
  const els = (block as { elements: { action_id: string; text: { text: string }; value: string; style?: string }[] }).elements;
  expect(els.map((e) => [e.action_id, e.text.text, e.style])).toEqual([["owner_tap:0", "Ship it (recommended)", "primary"], ["owner_tap:1", "Hold", undefined]]);
  expect(JSON.parse(els[0]?.value ?? "")).toEqual({ l: "Ship it (recommended)", t: TASK, w: "reply:w1" });
  expect(JSON.parse(els[1]?.value ?? "")).toEqual({ l: "Hold", t: TASK, w: "reply:w1" });
});

test("no buttons without a task, past five options, or for a label that is not plain printable text", () => {
  expect(tapBlock(["Yes"], undefined, undefined)).toBeUndefined();
  expect(tapBlock(["Yes"], "not-a-task", undefined)).toBeUndefined();
  expect(tapBlock(["1", "2", "3", "4", "5", "6"], TASK, undefined)).toBeUndefined();
  expect(tapBlock(["Yes‮"], TASK, undefined)).toBeUndefined();
  expect(tapBlock(["x".repeat(76)], TASK, undefined)).toBeUndefined();
});

test("an agent's post goes out under the agent's own name", () => {
  const plan = slackPost({ channel: "C0123ABCD", text: "On it." }, "Aria");
  expect(plan).toMatchObject({ requests: [{ body: { channel: "C0123ABCD", markdown_text: "On it.", username: "Aria" } }] });
  expect(JSON.stringify(slackPost({ channel: "C0123ABCD", text: "On it." }))).not.toContain("username");
});

test("a button answers its wait exactly", async () => {
  const { handle } = await import("../src/owner.ts");
  const value = JSON.stringify({ l: "Ship it", t: TASK, w: "reply:w1" });
  const db = { tx: async (f: (t: { query: (sql: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => Promise<unknown>) => f({ query: async (sql: string) => ({ rows: sql.startsWith("select position") ? [{ position: "5", label: "Ship it", outcome: null, message: null }] : [] }) }), query: async () => ({ rows: [] }) };
  const out = await handle("owner_input", { events: [{ position: "5", source: "slack", kind: "slack.action", actor: { kind: "connector", connection: "slack", attestedOwner: true }, body: { data: { action: "owner_tap:0", value, channel: "D1", message_ts: "1.2", trigger: "t" } } }] }, { db } as never);
  expect(out).toEqual([{ kind: "reply", position: "5", task: TASK, wait: "reply:w1", exact: true, body: "Ship it" }]);
});

test("the event deliveries of a settled press and a pairing only record and emit slack.due: no Slack or kernel call", async () => {
  const { handle } = await import("../src/owner.ts");
  const value = JSON.stringify({ l: "Ship it", t: TASK });
  const db = { tx: async (f: (t: { query: (sql: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => Promise<unknown>) => f({ query: async (sql: string) => ({ rows: sql.startsWith("select position") ? [{ position: "4", label: "Ship it", outcome: "applied", message: null }] : [] }) }), query: async () => ({ rows: [] }) };
  const ctx = { db, host: () => Promise.reject(new Error("db_only")), http: { fetch: () => Promise.reject(new Error("db_only")) } };
  const owner = { kind: "connector", connection: "slack", attestedOwner: true };
  const out = await handle("owner_input", { events: [
    { position: "5", source: "slack", kind: "slack.action", actor: owner, body: { data: { action: "owner_tap:0", value, channel: "D1", message_ts: "1.2", trigger: "t" } } },
    { position: "6", source: "slack", kind: "slack.pair", actor: { kind: "connector", connection: "slack" }, body: { data: { key: "D1:9" } } },
  ] }, ctx as never);
  expect(out).toEqual([
    { kind: "emit", position: "5", event: "slack.due", body: { redraw: "t", key: "D1:1.2" } },
    { kind: "emit", position: "6", event: "slack.due", body: { pair: "D1:9" } },
  ]);
});
