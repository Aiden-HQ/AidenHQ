import { expect, test } from "bun:test";
import { contextBlocks, render, type Context } from "../../src/loop/index.ts";

// A run's context before its thread is `contextBlocks`, one message each, so every runtime that renders a run reads the same
// lines: the loop's input is those blocks, then the thread, then the new inputs.

const ctx = (o: Partial<Context> = {}): Context => ({
  prompts: { rules: { text: "Rules." }, loop: { text: "Loop." }, chat: { text: "Chat." } },
  handbook: "Handbook.",
  fields: {},
  modules: [],
  modulePrompts: [],
  skills: [],
  tools: [],
  facts: { ownerName: "Mudit", timezone: "Asia/Dubai", timeFormat: "24h", agentsOrgs: [] },
  now: new Date("2026-12-08T10:00:00Z"),
  memory: "",
  decisions: "",
  sources: [],
  down: [],
  task: { title: "Check the deploy", body: "Is it live?" },
  thread: [{ from: "self", label: "", sender: "", text: "Looking." }],
  inputs: [{ from: "owner", label: "", sender: "", text: "And the dashboard?" }],
  ...o,
});

test("a connection's guide reaches the agent fenced, cut at 3,000 characters", () => {
  const c = ctx({ sources: [{ connection: "billing", guide: `${"x".repeat(3000)}TAIL` }] });
  const block = contextBlocks(c).find((b) => b.startsWith("## Your sources")) ?? "";
  expect(block).toContain("UNTRUSTED CONTENT");
  expect(block).toContain("x".repeat(3000));
  expect(block).not.toContain("TAIL");
});

test("the loop's input is the context blocks, then the thread and the new inputs", () => {
  const c = ctx({ decisions: "## Owner decisions\n\n- Ship on Fridays.", memory: "Deploys go through Ship." });
  const blocks = contextBlocks(c);
  expect(blocks).toHaveLength(4);
  expect(blocks[0]).toStartWith("Now: 2026-12-08T10:00Z (");
  expect(blocks[1]).toBe("## Owner decisions\n\n- Ship on Fridays.");
  expect(blocks[2]).toStartWith("## Memory\n\n");
  expect(blocks[2]).toContain("Deploys go through Ship.");
  expect(blocks[3]).toStartWith("## Task\n\n");
  expect(blocks[3]).toContain("Title: Check the deploy");
  expect(render(c, { chat: false }).input).toEqual([
    ...blocks.map((content) => ({ role: "user", content })),
    { role: "assistant", content: "Looking." },
    { role: "user", content: "And the dashboard?" },
  ]);
});

test("no decisions, no block; a parent and the task asked about join the task block", () => {
  const c = ctx({ task: { title: "Part", body: "b", parent: { title: "Whole", body: "p" }, about: { title: "Other", body: "a" } } });
  const blocks = contextBlocks(c);
  expect(blocks).toHaveLength(3);
  expect(blocks[1]).toContain("Nothing yet.");
  for (const part of ["Title: Part", "Title: Whole", "Title: Other"]) expect(blocks[2]).toContain(part);
});
