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
  expect(plan).toMatchObject({ requests: [{ body: { channel: "C0123ABCD", text: "On it.", username: "Aria" } }] });
  expect(JSON.stringify(slackPost({ channel: "C0123ABCD", text: "On it." }))).not.toContain("username");
});
