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

test("sources, connections down and the wake framing render only when they apply", () => {
  const c = ctx({
    sources: [{ connection: "glean", guide: "Start here for company facts." }, { connection: "github", guide: "Live PR state." }],
    down: [
      { connection: "hubspot", cause: "expired", since: "2026-12-01T08:00:00.000Z" },
      { connection: "google", cause: "expired", since: null, account: "work@example.com" },
    ],
    inputs: [
      { from: "other", label: "the system", sender: "", text: "{}", kind: "reminder" },
      { from: "other", label: "the system", sender: "", text: "{}", kind: "reminder" },
      { from: "other", label: "the system", sender: "", text: "{}", kind: "assigned" },
    ],
  });
  const blocks = contextBlocks(c);
  expect(blocks).toHaveLength(6);
  expect(blocks[3]).toStartWith("## Your sources\n\n");
  expect(blocks[3]).toContain("Start here for company facts.");
  expect(blocks[3]?.indexOf("`glean`")).toBeLessThan(blocks[3]?.indexOf("`github`") ?? 0);
  expect(blocks[3]).not.toMatch(/\n- `glean`: Start/);
  expect(blocks[4]).toBe(
    "## Connections down\n\n- hubspot: sign-in expired since 2026-12-01 (skip its tools)\n- google (account work@example.com): sign-in expired (skip that account, the others work)",
  );
  expect(blocks[5]).toStartWith("## Why you were woken\n\nA reminder you set on this task is due");
  expect(blocks[5]?.match(/A reminder/g)).toHaveLength(1);
  expect(contextBlocks(ctx())).toHaveLength(3);
});

test("a task's thread cuts each comment and notes those left out; a chat's history keeps each message whole", () => {
  const long = `${"y".repeat(7000)}END`;
  const c = ctx({ thread: [{ from: "owner", label: "", sender: "", text: long }], threadLeftOut: 3 });
  const task = render(c, { chat: false }).input.map((i) => String(i.content));
  expect(task).toContain("(3 older comments left out for length.)");
  expect(task.find((t) => t.startsWith("yyy"))).toBe(`${"y".repeat(6000)}\n… (cut)`);
  const chat = render(ctx({ thread: [{ from: "owner", label: "", sender: "", text: long }] }), { chat: true }).input.map((i) => String(i.content));
  expect(chat).toContain(long);
});
